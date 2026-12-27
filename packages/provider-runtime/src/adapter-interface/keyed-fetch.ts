// THE REFERENCE KEYED FETCH: spec §5.4's `net.fetch`, as one function over a plugin's declared hosts and
// its `auth` entries. The daemon's plugin API implements the same door (lane B's `net.fetch`); the
// conformance kit's keyed-fetch cases (`runKeyedFetchConformance`) hold both to the same behaviour:
//
//   1. ONLY DECLARED HOSTS. The request URL's host and port must be one of the plugin's `network:`
//      hosts (`network-hosts.ts`), checked before anything is sent. `https:` only, except plain `http:`
//      to this computer's loopback (a model served locally, a test's fake). No user info in a URL.
//   2. THE KEY IS ADDED HERE, WHERE ITS ENTRY SAYS. Each `auth` entry carries its placement, declared
//      once (the plugin's manifest, held by the core) and taken from a closed list: `authorization`
//      with a scheme (default `Bearer`), `x-api-key`, `api-key`, `x-goog-api-key` or `xi-api-key`. A request names
//      only WHICH entry; it never chooses where the key goes, so it can never steer the key into a
//      header a server reflects (`origin`, `x-request-id`) or one that changes the request (`host`). A
//      request that sets its entry's header itself is refused (`credential_header`).
//   3. THE KEY NEVER COMES BACK. Every response header whose value contains a key or token sent in
//      this exchange is removed before the caller sees the response.
//   4. REDIRECTS ARE FOLLOWED BY HAND. Each hop's target is held to rule 1, so a redirect elsewhere is
//      refused (`redirect_refused`); a hop to another origin drops the key (the token was minted for
//      the first); 303 (and 301/302 of a POST) turns into a GET with no body; a streamed body cannot be
//      sent twice, so a hop that would replay one is refused. A refused hop's error never names its
//      target: the server wrote that URL, and it was sent the key, so it can spell a host from it.
//   5. NO TIME LIMIT WHILE DATA FLOWS. One idle watchdog, re-armed by every chunk sent, received or
//      read: a generation may stream for an hour, and only silence (five minutes by default) ends it, as
//      `idle_timeout`. A request may name its own `idleTimeoutMs`, held to 1 s - 30 min
//      (`clampKeyedIdleTimeoutMs`). Cancelling the body releases the socket at once. (Bun drains a Response's body as it arrives whether or not the caller reads, so
//      an abandoned body runs until the server ends or goes silent.)
//   6. A 401 GETS ONE RETRY. The entry's token source is asked for a token newer than the one sent (the
//      core's refresher, §8.5); when there is one and the body can be sent again, the request is
//      retried once with it. Otherwise the 401 is the answer.
//
// The caller's abort reaches every wait, the token source's included. Every failure is a
// `KeyedFetchError` with a closed `code`, and none carries a key, a token or a response body. Nothing
// here logs.
import type { KeyedFetch, KeyedFetchInit, KeyedFetchOptions } from "./types.ts";
import { networkAddresses, turnActivity, TurnPools } from "../turn-pool.ts";
import { hostAllowed, isLoopbackHost, parseNetworkHosts } from "./network-hosts.ts";
import { DEFAULT_KEYED_IDLE_TIMEOUT_MS, KeyedFetchError, checkedAuthEntries, clampKeyedIdleTimeoutMs, currentToken, keyHeaderValue, pickAuthEntry, raceAbort, type CheckedAuthEntry, type KeyedAuthEntry, type KeyedToken } from "./keyed-rules.ts";

// The shared rules live in `keyed-rules.ts` (the keyed socket reads them too); every name stays importable from here.
export { AUTH_SCHEME_RE, DEFAULT_KEYED_IDLE_TIMEOUT_MS, DEFAULT_KEY_PLACEMENT, KEY_HEADERS, KeyedFetchError, MAX_KEYED_IDLE_TIMEOUT_MS, MIN_KEYED_IDLE_TIMEOUT_MS, clampKeyedIdleTimeoutMs } from "./keyed-rules.ts";
export type { KeyHeader, KeyPlacement, KeyedAuthEntry, KeyedFetchErrorCode, KeyedToken, KeyedTokenSource } from "./keyed-rules.ts";


export interface KeyedFetchConfig {
  /** The plugin's `network:` hosts. An entry that is not a host refuses the whole config (TypeError). */
  hosts: readonly string[];
  /** The plugin's `auth` entries, by `secret` name. A placement off the closed list refuses the config (TypeError). */
  auth?: Readonly<Record<string, KeyedAuthEntry>>;
  /**
   * The host's own idle limit: no data either way for this long ends a request that names none. Default
   * `DEFAULT_KEYED_IDLE_TIMEOUT_MS`. It is the host's setting, not the plugin's, so it is not clamped (a
   * test sets it short); a request's own `idleTimeoutMs` is (`clampKeyedIdleTimeoutMs`).
   */
  idleTimeoutMs?: number;
  /** Hops followed before refusing. Default 5. */
  maxRedirects?: number;
  /**
   * False: a 3xx is returned as it came, for a caller that follows redirects by hand and checks each
   * hop itself (each hop then comes back through this fetch and its host check). Default true.
   */
  followRedirects?: boolean;
  /** The platform fetch (a test seam). */
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

const DEFAULT_MAX_REDIRECTS = 5;
const pools = new TurnPools();
/** Re-arms the watchdog on every chunk read from `source` (the upload side). */
function tapUpload(source: ReadableStream<Uint8Array>, onChunk: () => void): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      onChunk();
      controller.enqueue(value);
    },
    cancel(reason) {
      void reader.cancel(reason).catch(() => {});
    },
  });
}

/**
 * A copy of `headers` without any whose value contains one of `secrets`, as sent or %-encoded (rule 3; the same
 * rule as the core's `net.fetch`, lane B's `stripEchoedKey`). Each `set-cookie` line is judged on its own.
 */
function withoutEchoes(headers: Headers, secrets: ReadonlySet<string>): Headers {
  const forms = new Set<string>();
  for (const secret of secrets) if (secret.length > 0) { forms.add(secret); forms.add(encodeURIComponent(secret)); }
  const out = new Headers();
  headers.forEach((value, name) => {
    for (const form of forms) if (value.includes(form)) return;
    out.append(name, value);
  });
  return out;
}

export function createKeyedFetch(config: KeyedFetchConfig): KeyedFetch {
  const hosts = parseNetworkHosts(config.hosts);
  const entries = checkedAuthEntries(config.auth);
  const defaultIdleMs = config.idleTimeoutMs ?? DEFAULT_KEYED_IDLE_TIMEOUT_MS;
  const maxRedirects = config.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const followRedirects = config.followRedirects !== false;
  const platformFetch = config.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));

  // The request URL is the caller's own, so its refusal names the host. A redirect target is the SERVER's,
  // and the server was sent the key: it can spell a host from it, so a refused hop names nothing of it.
  const checkUrl = (raw: string, hop: "request" | "redirect"): URL => {
    const request = hop === "request";
    const what = request ? "the request URL" : "the redirect target";
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new KeyedFetchError(request ? "insecure_url" : "redirect_refused", `${what} is not an absolute URL`);
    }
    if (url.username !== "" || url.password !== "") {
      throw new KeyedFetchError(request ? "insecure_url" : "redirect_refused", `${what} carries user info`);
    }
    if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url))) {
      throw new KeyedFetchError(request ? "insecure_url" : "redirect_refused", `${request ? `${url.protocol}//${url.host}` : what} is not https (plain http reaches only this computer's loopback)`);
    }
    if (!hostAllowed(url, hosts)) {
      throw new KeyedFetchError(request ? "host_not_declared" : "redirect_refused", `${request ? url.host : "the redirect target's host"} is not one of this plugin's network hosts`);
    }
    return url;
  };

  return async (rawUrl: string, init: KeyedFetchInit = {}, options: KeyedFetchOptions = {}): Promise<Response> => {
    const signal = init.signal;
    if (signal?.aborted === true) throw new KeyedFetchError("aborted", "the request was aborted before it was sent");
    const idleMs = options.idleTimeoutMs === undefined ? defaultIdleMs : clampKeyedIdleTimeoutMs(options.idleTimeoutMs);

    // ONE controller for the whole exchange, every hop and the body: the watchdog and the caller abort it.
    const controller = new AbortController();
    let idleFired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onCallerAbort = (): void => controller.abort();
    signal?.addEventListener("abort", onCallerAbort, { once: true });
    const arm = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        idleFired = true;
        controller.abort();
        signal?.removeEventListener("abort", onCallerAbort);
      }, idleMs);
      // The watchdog never holds a process open by itself: a response its caller abandoned (body never read)
      // must not keep a one-shot host alive for the whole idle limit. A live exchange keeps its own handles.
      (timer as { unref?: () => void }).unref?.();
    };
    const pause = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    };
    const finish = (): void => {
      pause();
      signal?.removeEventListener("abort", onCallerAbort);
    };
    const failure = (err: unknown): KeyedFetchError => {
      if (idleFired) return new KeyedFetchError("idle_timeout", `no data moved for ${idleMs} ms`);
      if (signal?.aborted === true) return new KeyedFetchError("aborted", "the request was aborted by the caller");
      if (err instanceof KeyedFetchError) return err;
      return new KeyedFetchError("network", err instanceof Error ? `${err.name}: the request failed in transport` : "the request failed in transport");
    };

    try {
      let url = checkUrl(rawUrl, "request");

      const entry: CheckedAuthEntry | undefined = pickAuthEntry(entries, options.auth);

      let headers: Headers;
      try {
        headers = new Headers(init.headers ?? {});
      } catch {
        throw new KeyedFetchError("refused", "the request's headers are not valid HTTP headers");
      }
      if (entry !== undefined && headers.has(entry.header)) {
        throw new KeyedFetchError("credential_header", `the request sets ${entry.header} itself; the keyed fetch adds the key there`);
      }
      let token: KeyedToken | null = entry === undefined ? null : await currentToken(entry, signal);
      const sentSecrets = new Set<string>();

      let method = (init.method ?? "GET").toUpperCase();
      let body: KeyedFetchInit["body"] = init.body ?? undefined;
      const streamedBody = body instanceof ReadableStream;
      if (streamedBody) body = tapUpload(body as ReadableStream<Uint8Array>, arm);
      let keyOn = entry !== undefined;
      let retried = false;
      let hops = 0;

      for (;;) {
        const sent = new Headers(headers);
        if (keyOn && token !== null && entry !== undefined) {
          sent.set(entry.header, keyHeaderValue(entry, token));
          sentSecrets.add(token.value);
        }
        arm();
        let response: Response;
        let onData: (() => void) | undefined;
        try {
          const requestInit: RequestInit & { duplex?: "half" } = { method, headers: sent, redirect: "manual", signal: controller.signal };
          const connection = sent.get("connection")?.toLowerCase();
          if (body !== undefined && body !== null) {
            requestInit.body = body as BodyInit;
            if (streamedBody) requestInit.duplex = "half";
          }
          const target = url.toString();
          if (connection === "keep-alive" || connection === "close") {
            const addresses = isLoopbackHost(url) ? undefined : networkAddresses();
            response = await pools.send(url.origin, addresses, connection === "close", options => {
              const hop = { ...requestInit, ...options };
              onData = turnActivity(hop);
              return platformFetch(target, hop);
            });
          } else {
            response = await platformFetch(target, requestInit);
          }
        } catch (err) {
          throw failure(err);
        }

        const location = followRedirects && response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
        if (location !== null) {
          void response.body?.cancel().catch(() => {});
          hops += 1;
          if (hops > maxRedirects) throw new KeyedFetchError("redirect_refused", `more than ${maxRedirects} redirects`);
          let target: URL;
          try {
            target = checkUrl(new URL(location, url).toString(), "redirect");
          } catch (err) {
            throw err instanceof KeyedFetchError ? err : new KeyedFetchError("redirect_refused", "the redirect target is not a URL");
          }
          if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
            method = method === "HEAD" ? "HEAD" : "GET";
            body = undefined;
            headers = new Headers(headers);
            headers.delete("content-type");
            headers.delete("content-length");
          } else if (streamedBody && body !== undefined) {
            throw new KeyedFetchError("redirect_refused", "the redirect would send a streamed body a second time");
          }
          if (target.origin !== url.origin) keyOn = false;
          url = target;
          continue;
        }

        if (response.status === 401 && keyOn && token !== null && entry !== undefined && !retried && !streamedBody) {
          retried = true;
          let next: KeyedToken | null;
          try {
            next = await raceAbort(entry.source.newer(token.generation), signal);
          } catch (err) {
            void response.body?.cancel().catch(() => {});
            if (err instanceof KeyedFetchError) throw err;
            throw new KeyedFetchError("no_credential", "a newer key or token for this plugin's auth entry could not be read");
          }
          if (next !== null && next.generation > token.generation) {
            void response.body?.cancel().catch(() => {});
            token = next;
            continue;
          }
        }

        const safeHeaders = withoutEchoes(response.headers, sentSecrets);
        if (response.body === null) {
          finish();
          return new Response(null, { status: response.status, statusText: response.statusText, headers: safeHeaders });
        }
        // The body: the watchdog runs from the headers on and is re-armed by every chunk read, so a
        // silent server and a caller that stopped reading both end as `idle_timeout`, socket released.
        const reader = response.body.getReader();
        arm();
        const tapped = new ReadableStream<Uint8Array>({
          async pull(streamController) {
            let chunk: Awaited<ReturnType<typeof reader.read>>;
            try {
              chunk = await reader.read();
              onData?.();
            } catch (err) {
              finish();
              streamController.error(failure(err));
              return;
            }
            if (chunk.done) {
              finish();
              streamController.close();
              return;
            }
            arm();
            streamController.enqueue(chunk.value);
          },
          cancel(reason) {
            finish();
            void reader.cancel(reason).catch(() => {});
          },
        }, { highWaterMark: 0 });
        return new Response(tapped, { status: response.status, statusText: response.statusText, headers: safeHeaders });
      }
    } catch (err) {
      finish();
      controller.abort();
      throw failure(err);
    }
  };
}
