// A FAMILY ADAPTER ON THE KEYED FETCH (Clover spec §5.2, §5.4; A-M2): `modelAdapterFromProviderAdapter` turns one of
// the SDK's `ProviderAdapter`s, which read a credential store and write the key into a header themselves, into a
// `ModelAdapter` that never holds a key, so a model plugin can run it in the shared plugin host.
//
// HOW. Each call hands the family adapter a credential store holding a SENTINEL: a random string, fresh per call, in
// the material shape the family reads (`api-key`, `bearer`, `oauth`). The adapter builds its request as it always
// does, with the sentinel where the key would go, and sends it through `boundedFetch`, whose hop this call's
// transport (`runWithProviderTransport`) takes over. The transport:
//   * takes the sentinel out of the one header the family put it in (any of `KEY_HEADERS`), and sends the request
//     through `ctx.fetch` with this adapter's `auth` entry, so the CORE adds the real key, where the plugin's
//     manifest says (§5.4);
//   * refuses a request that carries the sentinel anywhere else (a URL's query, another header): the keyed fetch
//     places keys in a header only, and a key copied elsewhere would leave the core's control;
//   * sends a request with no sentinel at all with `auth: false` (a public endpoint).
// So the plugin sees the sentinel and never the key; the response comes back through the keyed fetch, with every
// header that echoes the key already taken out.
//
// THE SOCKET DOOR. When the context has a keyed socket (`ctx.socket`), the call also runs with a socket door
// (`runWithProviderSocket`), so a family path that streams over a WebSocket (the Responses mode) opens it through
// the plugin's keyed socket, with the same sentinel handling: the key goes on the handshake where the manifest
// says, never anywhere else. The door names a socket by its headers WITHOUT the sentinel (a fresh one per call)
// and with the `auth` entry instead, so the turns of one conversation find the socket the first one opened.
// Without `ctx.socket` there is no door, and such a path runs over HTTP.
//
// WHAT CROSSES. Non-secret fields a family reads off its material beside the secret (a ChatGPT account id names the
// `chatgpt-account-id` header) come from the connection (`ConnectionProfile.account`), which the host fills from its
// own sign-in record. Expiry is "not soon", so no family tries to refresh on its own: the keyed fetch's 401 retry,
// with a newer token from the core's refresher, is the only refresh (§3.3).
import { randomUUID } from "node:crypto";
import { ProviderRequestError, runWithProviderTransport, type ProviderTransport } from "../http.ts";
import { freshTurn } from "../turn-pool.ts";
import { runWithProviderSocket, type ProviderSocketDoor, type ProviderWebSocketLike } from "../socket-transport.ts";
import type { CredentialMaterial, CredentialRef, CredentialStatus, CredentialStore, ProviderAdapter, ProviderContext, ProviderEvent, TurnRequest } from "../types.ts";
import { KEY_HEADERS } from "./keyed-fetch.ts";
import { MAX_KEYED_SOCKET_MESSAGE_BYTES } from "./keyed-socket.ts";
import { MODEL_ADAPTER_INTERFACE_VERSION, type AdapterContext, type KeyedFetch, type KeyedFetchInit, type KeyedSocket, type KeyedSocketOpen, type ModelAdapter } from "./types.ts";

export interface KeyedBridgeOptions {
  /**
   * The plugin's `auth` entry the family's credential is (its `secret` name), and the material shape the family
   * reads. Absent: the adapter runs with no credential at all (a local runner).
   */
  auth?: { name: string; material: "api-key" | "bearer" | "oauth" };
  /** The adapter id to present. Default: the family adapter's own. */
  id?: string;
}

/** How long a sentinel `oauth`/`bearer` material reads as valid: long enough that no family refreshes on its own. */
const SENTINEL_LIFETIME_MS = 24 * 60 * 60 * 1000;

function sentinelMaterial(kind: "api-key" | "bearer" | "oauth", sentinel: string, connection: ProviderContext["connection"]): CredentialMaterial {
  const expiresAt = Date.now() + SENTINEL_LIFETIME_MS;
  if (kind === "api-key") return { kind: "api-key", key: sentinel };
  if (kind === "bearer") return { kind: "bearer", token: sentinel, expiresAt };
  return { kind: "oauth", accessToken: sentinel, expiresAt, ...(connection.account !== undefined ? { accountId: connection.account } : {}) };
}

/** A store that answers every read with the call's sentinel and refuses every write: a keyless worker writes nothing. */
function sentinelStore(material: CredentialMaterial | null): CredentialStore {
  const refuse = async (): Promise<never> => {
    throw new ProviderRequestError({ code: "capability", message: "a model plugin's adapter holds no credential; the core keeps and refreshes it (spec §3.3)", retryable: false });
  };
  return {
    get: async () => material,
    set: refuse,
    delete: refuse,
    refresh: async () => {
      if (material === null) return refuse();
      return material;
    },
  };
}

function capability(message: string): ProviderRequestError {
  return new ProviderRequestError({ code: "capability", message, retryable: false });
}

/** A request body as the keyed fetch takes it. */
async function keyedBody(body: BodyInit | null | undefined): Promise<NonNullable<KeyedFetchInit["body"]> | null> {
  if (body === undefined || body === null) return null;
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (body instanceof ReadableStream) return body as ReadableStream<Uint8Array>;
  if (body instanceof URLSearchParams) return body.toString();
  return new Uint8Array(await new Response(body).arrayBuffer());
}

/**
 * A request's headers with the sentinel taken out of the one key header it went in (`carried`), as a plain record.
 * The sentinel in the URL or in any other header is refused: keys go only where the plugin's manifest says.
 */
function withoutSentinel(url: string, init: HeadersInit | undefined, sentinel: string | undefined): { plain: Record<string, string>; carried: boolean } {
  const headers = new Headers(init);
  let carried = false;
  if (sentinel !== undefined) {
    if (url.includes(sentinel) || url.includes(encodeURIComponent(sentinel))) throw capability("the adapter put its credential in a URL; the keyed fetch places keys only in a header (spec §5.4)");
    for (const name of KEY_HEADERS) {
      const value = headers.get(name);
      if (value !== null && value.includes(sentinel)) {
        headers.delete(name);
        carried = true;
      }
    }
    headers.forEach((value, name) => {
      if (value.includes(sentinel)) throw capability(`the adapter put its credential in the ${name} header; the keyed fetch places keys only where the plugin's manifest says (spec §5.4)`);
    });
  }
  const plain: Record<string, string> = {};
  headers.forEach((value, name) => {
    plain[name] = value;
  });
  return { plain, carried };
}

/** The transport one call runs with: every hop through `fetch` with `authName`'s key in place of `sentinel`. */
export function keyedTransport(fetch: KeyedFetch, sentinel: string | undefined, authName: string | undefined): ProviderTransport {
  return async (url, init) => {
    const { plain, carried } = withoutSentinel(url, init.headers, sentinel);
    // A session cannot cross the host boundary. Pass connection intent
    // through the existing header channel; the host owns the actual pool.
    if (init.keepalive === false || freshTurn in init) plain["connection"] = "close";
    else if ("session" in init) plain["connection"] ??= "keep-alive";
    const keyedInit: KeyedFetchInit = { method: init.method ?? "GET", headers: plain, body: await keyedBody(init.body), ...(init.signal ? { signal: init.signal } : {}) };
    try {
      return await fetch(url, keyedInit, carried && authName !== undefined ? { auth: authName } : { auth: false });
    } catch (err) {
      throw refusalOf(err) ?? err;
    }
  };
}

/** The keyed fetch's own refusals (its rules, never the network's), by code: none of them goes away on a retry. */
const POLICY_REFUSALS: ReadonlySet<string> = new Set(["host_not_declared", "insecure_url", "redirect_refused", "unknown_auth", "ambiguous_auth", "credential_header", "refused"]);

/**
 * 0.0.65: a request the keyed fetch refused by its rules (a host the plugin didn't declare, a plain-http URL, a
 * redirect off its hosts) is a `capability` error, not retryable, as the adapters' retry ladder reads it; before, it
 * read as a network failure and was retried for a minute. `no_credential` is `auth`. A refusal that crossed a process
 * boundary carries its code on a plain error, so the code alone decides.
 */
function refusalOf(err: unknown): ProviderRequestError | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code !== "string") return undefined;
  const message = err instanceof Error ? err.message : String(err);
  if (POLICY_REFUSALS.has(code)) return new ProviderRequestError({ code: "capability", message: `the keyed fetch refused the request (${code}): ${message}`, retryable: false });
  if (code === "no_credential") return new ProviderRequestError({ code: "auth", message: `no credential for the request: ${message}`, retryable: false });
  return undefined;
}

/** The name a socket's identity gives the `auth` entry its handshake carries (never a header name: it starts with a colon). */
export const SOCKET_AUTH_IDENTITY = ":auth";

/**
 * The socket door one call runs with (see this file's header): every socket through `open`, with `authName`'s key
 * in place of `sentinel` on the handshake. A socket the door cannot open (a sentinel out of place, a refusal of
 * the keyed socket) fails before `open`, which the mode reads as "this turn over HTTP".
 */
export function keyedSocketDoor(open: KeyedSocketOpen, sentinel: string | undefined, authName: string | undefined): ProviderSocketDoor {
  return {
    identity(headers) {
      let split: { plain: Record<string, string>; carried: boolean };
      try {
        split = withoutSentinel("", headers, sentinel);
      } catch {
        // A sentinel out of place: the open fails anyway; an identity of its own keeps it from matching another.
        return { ...headers };
      }
      return split.carried && authName !== undefined ? { ...split.plain, [SOCKET_AUTH_IDENTITY]: authName } : split.plain;
    },
    open(url, headers, options) {
      return new KeyedWebSocket(async (signal) => {
        const { plain, carried } = withoutSentinel(url, headers, sentinel);
        const bytes = options?.bytes === true;
        const socket = await open(url, { headers: plain, signal }, { auth: carried && authName !== undefined ? authName : false, ...(bytes ? { bytes } : {}) });
        if (!bytes || socket.sendBytes !== undefined) return socket;
        socket.close();
        throw capability("this host's socket carries text only");
      });
    },
  };
}

/** A `KeyedSocket` as the WebSocket-like object the mode's code drives. Its handlers fire asynchronously, as a WebSocket's do. */
class KeyedWebSocket implements ProviderWebSocketLike {
  binaryType = "arraybuffer";
  onopen: ((event?: unknown) => void) | null = null;
  onerror: ((event?: { type?: string; status?: number; code?: string }) => void) | null = null;
  onclose: ((event?: { code: number; reason: string; time?: true }) => void) | null = null;
  private handler: ((event: { data: string }) => void) | null = null;
  private bytesHandler: ((bytes: Uint8Array) => void) | null = null;
  /** Messages that arrived before the consumer set the handler for them, delivered when it does; at most 16 MiB in all. */
  private early: Array<string | Uint8Array> = [];
  private earlyBytes = 0;
  private socket: KeyedSocket | undefined;
  private closed = false;
  private readonly opening = new AbortController();

  constructor(start: (signal: AbortSignal) => Promise<KeyedSocket>) {
    void (async () => {
      let socket: KeyedSocket;
      try {
        socket = await start(this.opening.signal);
      } catch (err) {
        // A refusal, typed or not, in this process or across one: the same "did not open", with the refused
        // handshake's HTTP status and the error's code when it carries them (a lost network isn't a refusal).
        if (this.closed) return;
        this.closed = true;
        const { status, code } = (err ?? {}) as { status?: unknown; code?: unknown };
        this.onerror?.({ type: "error", ...(typeof status === "number" ? { status } : {}), ...(typeof code === "string" ? { code } : {}) });
        this.onclose?.({ code: 1006, reason: "" });
        return;
      }
      if (this.closed) {
        socket.close();
        return;
      }
      this.socket = socket;
      const take = (message: string | Uint8Array): void => {
        this.earlyBytes += typeof message === "string" ? Buffer.byteLength(message) : message.length;
        // Kept within the one-message cap: a consumer that never reads cannot make this grow without bound.
        if (this.earlyBytes > MAX_KEYED_SOCKET_MESSAGE_BYTES) {
          this.early = [];
          socket.close(1000, "");
          return;
        }
        this.early.push(message);
        this.drain();
      };
      socket.onmessage = take;
      socket.onbytes = take;
      socket.onclose = (info) => {
        this.closed = true;
        this.onclose?.({ code: info.code, reason: info.reason, ...(info.time === true ? { time: true } : {}) });
      };
      this.onopen?.({ type: "open" });
    })();
  }

  get onmessage(): ((event: { data: string }) => void) | null {
    return this.handler;
  }

  set onmessage(handler: ((event: { data: string }) => void) | null) {
    this.handler = handler;
    this.drain();
  }

  get onbytes(): ((bytes: Uint8Array) => void) | null {
    return this.bytesHandler;
  }

  set onbytes(handler: ((bytes: Uint8Array) => void) | null) {
    this.bytesHandler = handler;
    this.drain();
  }

  /** Hands over what waits, in order, as far as there is a handler for it. */
  private drain(): void {
    while (this.early.length > 0) {
      const next = this.early[0]!;
      if (typeof next === "string" ? this.handler === null : this.bytesHandler === null) return;
      this.early.shift();
      this.earlyBytes -= typeof next === "string" ? Buffer.byteLength(next) : next.length;
      if (typeof next === "string") this.handler!({ data: next });
      else this.bytesHandler!(next);
    }
  }

  send(text: string): void {
    if (this.socket === undefined || this.closed) throw new Error("the socket is not open");
    if (!this.socket.send(text)) throw new Error("the socket did not take the message (closed, or over its size limit)");
  }

  sendBytes(bytes: Uint8Array): void {
    if (this.socket === undefined || this.closed) throw new Error("the socket is not open");
    if (this.socket.sendBytes?.(bytes) !== true) throw new Error("the socket did not take the message (closed, or over its size limit)");
  }

  close(code?: number, reason?: string): void {
    if (this.socket === undefined) {
      this.closed = true;
      this.opening.abort();
      return;
    }
    this.socket.close(code, reason);
  }

  /** The keyed socket never holds a process open by itself. */
  unref(): void {}
}

/** Runs `fn` with `transport` (and `door`, when there is one) in force. */
function runWith<R>(transport: ProviderTransport, door: ProviderSocketDoor | undefined, fn: () => R): R {
  return door === undefined ? runWithProviderTransport(transport, fn) : runWithProviderTransport(transport, () => runWithProviderSocket(door, fn));
}

/** Runs an adapter's stream with `transport` (and the socket `door`, when there is one) in force for every step (the hop of each pull). */
export async function* withTransport<T>(transport: ProviderTransport, start: () => AsyncIterable<T>, door?: ProviderSocketDoor): AsyncGenerator<T, void, undefined> {
  const iterator = runWith(transport, door, () => start()[Symbol.asyncIterator]());
  let finished = false;
  try {
    for (;;) {
      const step = await runWith(transport, door, () => iterator.next());
      if (step.done === true) {
        finished = true;
        return;
      }
      yield step.value;
    }
  } finally {
    if (!finished) await runWith(transport, door, async () => void (await iterator.return?.(undefined)));
  }
}

/**
 * A `ProviderAdapter` (a family adapter of this SDK) as a keyless `ModelAdapter` on the keyed fetch. See this file's
 * header. `mapEffort` and `capabilities` need no credential and pass straight through.
 */
export function modelAdapterFromProviderAdapter(adapter: ProviderAdapter, options: KeyedBridgeOptions = {}): ModelAdapter {
  const auth = options.auth;
  const ref: CredentialRef = auth === undefined ? { kind: "none" } : { kind: "keychain", account: auth.name };
  /** One call's context, transport and sentinel. */
  const callFor = (ctx: AdapterContext): { pctx: ProviderContext; transport: ProviderTransport; door: ProviderSocketDoor | undefined } => {
    const sentinel = auth === undefined ? undefined : `clover-keyed-${randomUUID()}`;
    const material = auth === undefined || sentinel === undefined ? null : sentinelMaterial(auth.material, sentinel, ctx.connection);
    return {
      pctx: { connection: ctx.connection, credentials: sentinelStore(material), authRef: ref, stallTimeoutMs: ctx.stallTimeoutMs, log: ctx.log },
      transport: keyedTransport(ctx.fetch, sentinel, auth?.name),
      door: ctx.socket === undefined ? undefined : keyedSocketDoor(ctx.socket, sentinel, auth?.name),
    };
  };
  const model: ModelAdapter = {
    interfaceVersion: MODEL_ADAPTER_INTERFACE_VERSION,
    id: options.id ?? adapter.id,
    version: adapter.version,
    family: adapter.family,
    protocol: adapter.protocol,
    async validateCredential(ctx): Promise<CredentialStatus> {
      const { pctx, transport } = callFor(ctx);
      return runWithProviderTransport(transport, () => adapter.validateCredential(ref, pctx));
    },
    async listModels(ctx) {
      const { pctx, transport } = callFor(ctx);
      return runWithProviderTransport(transport, () => adapter.listModels({ ...pctx, limits: ctx.limits, ...(ctx.signal === undefined ? {} : { signal: ctx.signal }) }));
    },
    streamTurn(req: TurnRequest, ctx: AdapterContext): AsyncIterable<ProviderEvent> {
      const { pctx, transport, door } = callFor(ctx);
      return withTransport(transport, () => adapter.streamTurn(req, pctx), door);
    },
    mapEffort: (effort, row) => adapter.mapEffort(effort, row),
    capabilities: (row) => adapter.capabilities(row),
  };
  if (adapter.countTokens !== undefined) {
    const count = adapter.countTokens.bind(adapter);
    model.countTokens = async (req, ctx) => {
      const { pctx, transport } = callFor(ctx);
      return runWithProviderTransport(transport, () => count(req, pctx));
    };
  }
  return model;
}
