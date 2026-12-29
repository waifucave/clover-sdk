// Bounded, policy-enforcing HTTP. Policy frozen as of P6 T2's merge (R6-12).
// The transport hook sends each hop; turnActivity only timestamps existing body reads.
//
// WS-13 §13's per-request floor, in one place so no adapter has to re-implement it:
// cancellation, timeouts, connection and body limits, manual redirects with revalidation, and no
// credential forwarding across an origin change (R6-11).
//
// Three decisions worth stating, because each has an obvious-looking alternative that is wrong:
//
//   `redirect: "manual"`, NOT `"follow"`. The platform's own redirect following replays request
//     headers — including `Authorization` — to whatever host the `Location` names. That is precisely
//     the manoeuvre R6-11 forbids, and it is invisible from the call site. Following redirects by
//     hand is what makes the revalidation possible at all.
//
//   THE BODY CAP LIVES IN THE READ PATH, not on `Content-Length`. A streamed or chunked response has
//     no `Content-Length` — which is exactly the shape every provider stream takes — so a
//     header-based cap would bound only the responses that were never the risk.
//
//   `timeoutMs` BOUNDS HEADERS, NOT THE WHOLE RESPONSE. A generation legitimately runs far longer
//     than any sane connect budget; the timer is cleared the moment headers arrive, and mid-stream
//     silence is the stall watchdog's job (`parseSse`, `providerStallTimeoutMs`).

import { AsyncLocalStorage } from "node:async_hooks";
import { turnActivity } from "./turn-pool.ts";
import type { ProviderError } from "./types.ts";
import { stripCredentialHeaders, type EndpointPolicy } from "./endpoint-policy.ts";

/**
 * What sends one hop of a `boundedFetch` (Clover A-M2): the platform's `fetch`, unless the call runs inside
 * `runWithProviderTransport`. A model plugin's adapter that runs keyless in the plugin host (§5.2) runs its family's
 * `ProviderAdapter` with such a transport, which sends every request through the plugin's keyed fetch
 * (`adapter-interface/keyed-bridge.ts`). Every rule above still applies to the hop: the header deadline, the body
 * cap, manual redirects with revalidation.
 */
export type ProviderTransport = (url: string, init: RequestInit) => Promise<Response>;

const transports = new AsyncLocalStorage<ProviderTransport>();

/** Runs `fn` with `transport` sending every `boundedFetch` hop it makes, however deep in its async calls. */
export function runWithProviderTransport<T>(transport: ProviderTransport, fn: () => T): T {
  return transports.run(transport, fn);
}

/**
 * True while the call runs inside `runWithProviderTransport`. A path that cannot go through the transport (the
 * Responses WebSocket mode) must not be taken then: every request of such a call goes through the transport.
 */
export function providerTransportActive(): boolean {
  return transports.getStore() !== undefined;
}

/** Following more than this many hops is a loop, not a route. */
export const DEFAULT_MAX_REDIRECTS = 5;

// A diagnostic may add detail to a refusal, but it must not hold up the
// status indefinitely. Successful generations keep their own stall clock.
const REFUSAL_BODY_MS = 5_000;

/**
 * A `ProviderError` that is also a real `Error` — so it carries a stack, and `normalizeThrown`
 * passes it through untouched (it satisfies `isProviderError` structurally).
 */
export class ProviderRequestError extends Error implements ProviderError {
  readonly code: ProviderError["code"];
  readonly retryable: boolean;
  // `declare`, not an ordinary optional field, and that is load-bearing under
  // `useDefineForClassFields` (implied by target ES2022): a plain `readonly status?: number` is
  // EMITTED as a field initialiser, so every instance gets an own `status` key holding `undefined`.
  // With `exactOptionalPropertyTypes` on, that is precisely the shape the codebase forbids — and it
  // is observable: `"status" in err` becomes true for a connection error that has no HTTP status,
  // which is exactly the case the pinned `api_retry.error_status: number | null` distinguishes.
  // `declare` emits nothing, and the conditional Object.assign below writes only present keys.
  declare readonly status?: number;
  declare readonly providerCode?: string;
  declare readonly retryAfterMs?: number;
  declare readonly noResend?: true;
  // WS-23 (reasoning-state): carried like the three above, so a context-overflow verdict made by
  // `normalizeHttpError` survives into the error the fold converts (it used to be dropped here, and only
  // the Anthropic adapter, which re-assigns it by hand, ever delivered one).
  declare readonly contextOverflow?: true;
  /** Code-mode images: carried like `contextOverflow` (see `ProviderError.imageOverflow`). */
  declare readonly imageOverflow?: true;
  declare readonly mayFallBack?: true;
  constructor(fields: ProviderError) {
    super(fields.message);
    this.name = "ProviderRequestError";
    this.code = fields.code;
    this.retryable = fields.retryable;
    Object.assign(this, {
      ...(fields.status !== undefined ? { status: fields.status } : {}),
      ...(fields.providerCode !== undefined ? { providerCode: fields.providerCode } : {}),
      ...(fields.retryAfterMs !== undefined ? { retryAfterMs: fields.retryAfterMs } : {}),
      ...(fields.noResend === true ? { noResend: true } : {}),
      ...(fields.contextOverflow === true ? { contextOverflow: true } : {}),
      ...(fields.imageOverflow === true ? { imageOverflow: true } : {}),
      ...(fields.mayFallBack === true ? { mayFallBack: true } : {}),
    });
  }
}

/** Thrown while READING a response body that exceeded `maxBodyBytes`. Not retryable: the peer is oversized, and a retry gets the same oversized answer. */
export class ProviderBodyLimitError extends ProviderRequestError {
  constructor(maxBodyBytes: number) {
    super({ code: "capability", message: `provider response body exceeded the ${maxBodyBytes}-byte limit`, retryable: false });
    this.name = "ProviderBodyLimitError";
  }
}

/** Once a refusal has arrived, a torn diagnostic body must not turn a permanent 4xx into a network retry. */
export async function readRefusalBody(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch (err) {
    if (err instanceof ProviderBodyLimitError || (err instanceof Error && err.name === "AbortError")) throw err;
    return "";
  }
}

export interface BoundedFetchInit extends Omit<RequestInit, "redirect" | "signal"> {
  /** Milliseconds allowed for RESPONSE HEADERS to arrive. Cleared once they do. */
  timeoutMs: number;
  /** `fetchDocument` only: milliseconds for the document to arrive once its headers have; `timeoutMs` when absent. */
  documentTimeoutMs?: number;
  maxBodyBytes: number;
  policy: EndpointPolicy;
  signal?: AbortSignal;
  maxRedirects?: number;
}

/** What a caller's own stop is reported as, before an answer or in the middle of one. */
export function callerStopped(): ProviderRequestError {
  return new ProviderRequestError({ code: "aborted", message: "provider request aborted by the caller", retryable: false });
}

function policyRefusal(reason: string): ProviderRequestError {
  return new ProviderRequestError({ code: "capability", message: reason, retryable: false });
}

/**
 * Wraps a body so the cap is enforced as bytes are consumed, whatever the headers claimed, and so
 * the caller's abort keeps reaching the stream AFTER headers have arrived.
 *
 * The header deadline is cleared once headers land (a generation legitimately runs far longer than
 * any connect budget), and the caller's abort listener went with it — which left a caller that
 * simply does `await res.text()` with no way to cancel at all. The listener is re-attached here for
 * the body's lifetime instead, so `interrupt` reaches a streaming read and a buffering one alike.
 */
function capBody(body: ReadableStream<Uint8Array>, maxBodyBytes: number, signal: AbortSignal | undefined, abortHop: () => void, onData?: () => void, deadlineMs?: number): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let seen = 0;
  let onAbort: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const detach = (): void => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    if (signal !== undefined && onAbort !== undefined) signal.removeEventListener("abort", onAbort);
    onAbort = undefined;
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const stop = (error: Error) => {
        detach();
        controller.error(error);
        abortHop();
        void reader.cancel().catch(() => {});
      };
      if (deadlineMs !== undefined) {
        timer = setTimeout(() => stop(new ProviderRequestError({
          code: "timeout", message: "The provider did not finish its response. Check the connection and try again.", retryable: false,
        })), deadlineMs);
      }
      if (signal === undefined) return;
      const abortError = (): Error => {
        const err = new Error("provider response body aborted by the caller");
        err.name = "AbortError";
        return err;
      };
      // The hop's own signal is aborted as well as the body cancelled: a transport the host supplies may stop its
      // request on its signal and not on a body cancel (or the other way round), and the request must drop either way.
      if (signal.aborted) return stop(abortError());
      onAbort = () => stop(abortError());
      signal.addEventListener("abort", onAbort, { once: true });
    },
    async pull(controller) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch (error) {
        detach();
        throw error;
      }
      if (stopped) return;
      const { done, value } = chunk;
      onData?.();
      if (done) {
        detach();
        controller.close();
        return;
      }
      seen += value.byteLength;
      if (seen > maxBodyBytes) {
        // Cancel the source before erroring: leaving an oversized response draining in the
        // background is how a "limit" turns into a limit on what the caller SEES rather than on
        // what the process actually pulls down.
        detach();
        void reader.cancel().catch(() => {});
        controller.error(new ProviderBodyLimitError(maxBodyBytes));
        return;
      }
      controller.enqueue(value);
    },
    cancel(reason) {
      detach();
      void reader.cancel(reason).catch(() => {});
    },
  });
}

/**
 * True for a request body that CANNOT be sent a second time.
 *
 * Both spellings are checked, and the second is not theoretical: Bun accepts a plain async iterable
 * as a body, and such a body has no `getReader` — so a `ReadableStream`-only guard let it through
 * and "replayed" an iterator the first attempt had already drained, silently sending a truncated
 * request or an empty one.
 */
function isNonReplayableBody(body: BodyInit | null | undefined): boolean {
  if (body === undefined || body === null || typeof body !== "object") return false;
  const candidate = body as object;
  return "getReader" in candidate || Symbol.asyncIterator in candidate;
}

/** Normalizes whatever `fetch` threw into a typed provider error, distinguishing a caller abort from our own header deadline. */
/** Bun names a refused connection on the error; Node on its cause. */
function isRefusedConnection(err: unknown): boolean {
  const { code, cause } = (err ?? {}) as { code?: unknown; cause?: { code?: unknown } | null };
  return [code, cause?.code].some((c) => c === "ECONNREFUSED" || c === "ConnectionRefused");
}

function transportError(err: unknown, callerAborted: boolean, timedOut: boolean, timeoutMs: number, localUrl?: string): ProviderRequestError {
  if (callerAborted) return callerStopped();
  if (timedOut) return new ProviderRequestError({ code: "timeout", message: `provider did not send response headers within ${timeoutMs}ms`, retryable: true });
  // 0.0.65: a transport hook's own typed refusal (the keyed bridge's: a host the plugin didn't declare) stands as it
  // is, never a retryable network failure.
  if (err instanceof ProviderRequestError) return err;
  // A server on this computer or this network that refuses the connection is one that isn't running.
  if (localUrl !== undefined && isRefusedConnection(err)) return new ProviderRequestError({ code: "network", providerCode: "connection_refused", message: `Nothing answers at ${new URL(localUrl).origin}. Start the model server there, or check its address.`, retryable: true });
  return new ProviderRequestError({ code: "network", message: err instanceof Error ? err.message : String(err), retryable: true });
}

export function boundedFetch(url: string, init: BoundedFetchInit): Promise<Response> {
  return fetchResponse(url, init, false);
}

/** JSON operations have no stream reader to enforce a stall timeout. Allow
 * their own header budget again for the document, never for a generation. */
export function fetchDocument(url: string, init: BoundedFetchInit): Promise<Response> {
  return fetchResponse(url, init, true);
}

async function fetchResponse(url: string, init: BoundedFetchInit, document: boolean): Promise<Response> {
  const maxRedirects = init.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  // `body` and `method` are pulled OUT of the spread: a redirect can change either, and spreading
  // `requestInit` verbatim across a hop would silently re-add the original of each.
  const { timeoutMs, documentTimeoutMs, maxBodyBytes, policy, signal, maxRedirects: _ignored, body: initialBody, method: initialMethod, ...requestInit } = init;

  // The FIRST url must be ON the policy's own origin, and that is stricter than the redirect rule on
  // purpose. An adapter builds its request URL from the connection profile the policy was built
  // from, so a first hop that lands anywhere else is a construction bug or an injected value — not
  // a route the provider chose. Cross-origin is reachable only by following a Location header the
  // provider itself sent, where `evaluateRedirect` applies and credentials are dropped.
  const firstHop = policy.evaluateRedirect(url);
  if (!firstHop.ok) throw policyRefusal(firstHop.reason);
  if (!firstHop.sameOrigin) {
    throw policyRefusal(`request URL origin ${firstHop.origin} is not this connection's endpoint origin ${policy.origin}`);
  }

  let currentUrl = url;
  let headers = new Headers(requestInit.headers ?? {});
  let method = initialMethod ?? "GET";
  let body: BodyInit | null | undefined = initialBody;

  for (let hop = 0; ; hop++) {
    const controller = new AbortController();
    // A host may be waiting on its own IPC or credentials and never observe
    // the signal. Release the caller independently, still signalling the hop.
    let interrupt!: () => void;
    let timedOut = false;
    let callerAborted = signal?.aborted === true;
    const onCallerAbort = (): void => {
      callerAborted = true;
      interrupt();
    };
    if (callerAborted) throw transportError(undefined, true, false, timeoutMs);
    signal?.addEventListener("abort", onCallerAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      interrupt();
    }, timeoutMs);

    let response: Response;
    try {
      // `body` is spread CONDITIONALLY: exactOptionalPropertyTypes forbids an explicit `undefined`,
      // and a GET carrying `body: undefined` is rejected by the platform anyway.
      const send = transports.getStore() ?? fetch;
      response = await new Promise<Response>((resolve, reject) => {
        interrupt = () => {
          controller.abort();
          reject(controller.signal.reason);
        };
        const sent = send(currentUrl, { ...requestInit, method, ...(body !== undefined && body !== null ? { body } : {}), headers, redirect: "manual", signal: controller.signal });
        void sent.then(late => {
          if (controller.signal.aborted) void late.body?.cancel().catch(() => {});
          else resolve(late);
        }, reject);
      });
    } catch (err) {
      throw transportError(err, callerAborted, timedOut, timeoutMs, policy.local ? currentUrl : undefined);
    } finally {
      // Cleared whether or not headers arrived. Leaving it armed would abort the controller
      // mid-BODY, killing exactly the long generations `timeoutMs` was never meant to bound.
      clearTimeout(timer);
      signal?.removeEventListener("abort", onCallerAbort);
    }

    const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
    if (location === null) {
      if (response.body === null) return response;
      const deadlineMs = response.ok ? (document ? (documentTimeoutMs ?? timeoutMs) : undefined) : Math.min(timeoutMs, REFUSAL_BODY_MS);
      return new Response(capBody(response.body, maxBodyBytes, signal, () => controller.abort(), turnActivity(init), deadlineMs), {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }

    if (hop >= maxRedirects) throw policyRefusal(`provider request exceeded ${maxRedirects} redirects — refusing to follow further`);

    // Resolve relative Locations against the CURRENT url (the standard), then revalidate the
    // ABSOLUTE result. `evaluateRedirect` itself refuses a relative string, which is why resolution
    // happens here rather than being pushed into the policy.
    let target: string;
    try {
      target = new URL(location, currentUrl).toString();
    } catch {
      throw policyRefusal(`provider returned an unparseable Location header`);
    }
    const verdict = policy.evaluateRedirect(target);
    if (!verdict.ok) throw policyRefusal(verdict.reason);
    // Drain the 3xx body so the connection can be reused rather than left half-read.
    void response.body?.cancel().catch(() => {});
    // METHOD AND BODY FIRST, then the cross-origin rule. The order is load-bearing: a 303 DROPS the
    // body, so evaluating the cross-origin body refusal before that drop refused a cross-origin 303
    // of a POST that was, by then, going to carry no payload at all — over-strict, and with a
    // message that described a re-send which would not have happened.
    if (response.status === 303) {
      // 303 means "go GET this other thing" — the classic POST-then-redirect-to-a-result shape.
      // Replaying the original method and body would re-submit the request against a URL that
      // explicitly asked for a GET, which for a turn request means submitting it twice.
      method = "GET";
      body = undefined;
      // A body-shaped header on a request that no longer has one is a lie the server may act on.
      headers.delete("content-type");
      headers.delete("content-length");
    } else if (isNonReplayableBody(body)) {
      // 307/308 (and a 301/302 kept as-is) must replay the body verbatim — and a streaming body is
      // already partly consumed by the first attempt, so "replaying" it would send a truncated
      // request or none at all. Refused with a typed error rather than silently mangled; an adapter
      // that needs redirect-following must buffer its body.
      throw policyRefusal(`provider redirected a request whose body is a stream, which cannot be replayed — buffer the body or point the connection at the final URL`);
    }

    if (!verdict.sameOrigin) {
      // A CROSS-ORIGIN redirect of a request that STILL has a body is refused outright, not merely
      // stripped of its credentials.
      //
      // Dropping the Authorization header protects the KEY. It does nothing for the PAYLOAD, and a
      // provider turn body is not innocuous: it replays `nativeState.items` (OpenAI
      // `encrypted_content`, Gemini `thoughtSignature`), thinking blocks with their real signatures,
      // the system prompt, and the whole conversation. Global Constraints are categorical that
      // opaque provider state reaches the sidecar and nothing else — re-POSTing it to a host the
      // provider named in a Location header is precisely the disclosure that rule exists to prevent.
      //
      // Nor is there a legitimate case to preserve: no provider in the cohort answers a turn request
      // with a cross-origin redirect. A GET (discovery, a token endpoint) still follows with its
      // credentials stripped — and so does a 303, which has already become one.
      if (body !== undefined && body !== null) {
        throw policyRefusal(
          `provider redirected a request WITH A BODY from ${policy.origin} to ${verdict.origin}; refusing to re-send the request payload (which may carry conversation content and opaque provider state) to another origin`,
        );
      }
      headers = stripCredentialHeaders(headers);
    }
    currentUrl = target;
  }
}
