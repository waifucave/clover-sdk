// THE REFERENCE KEYED SOCKET: the keyed fetch's WebSocket twin (`KeyedSocketOpen`), for a provider whose API
// streams over a socket (the Responses API's WebSocket mode). It holds the keyed fetch's six rules, adapted to a
// socket, and the conformance kit's keyed-socket cases (`runKeyedSocketConformance`) hold any implementation to them:
//
//   1. ONLY DECLARED HOSTS. `wss:` to one of the plugin's `network:` hosts (host and port, 443 by default); plain
//      `ws:` only to this computer's loopback. No user info, no fragment. Checked before anything is sent.
//   2. THE KEY IS ADDED HERE, WHERE ITS ENTRY SAYS (`keyed-rules.ts`): a request names only which `auth` entry. A
//      request that sets that entry's header itself is refused (`credential_header`); so is one that sets a header
//      the handshake owns (`host`, `connection`, `upgrade`, `sec-websocket-*`, `content-length`,
//      `transfer-encoding`). NO compression is offered, so every frame is plain text.
//   3. THE KEY NEVER COMES BACK. The handshake's answer is never handed over: only the sub-protocol it agreed. A
//      refused handshake's error carries its HTTP status and nothing else. Message TEXT is handed over as it came,
//      as the keyed fetch hands over a response body: the runtime redacts no frame (a host that shows a frame
//      masks its text, as it masks a fetched body).
//   4. NO REDIRECTS. A 3xx answer is `redirect_refused`, never followed, its target never named (the server wrote
//      it, and it was sent the key).
//   5. NO TIME LIMIT WHILE DATA FLOWS. One idle watchdog, re-armed by every data frame either way (a ping does not
//      count): silence for the limit (five minutes by default, a request's own `idleTimeoutMs` held to 1 s - 30 min)
//      closes with 1001 and `idle_timeout`. The same limit bounds the handshake. A socket lives at most 65 minutes,
//      then closes with 1001 and says `time`: nothing is wrong, and another can be opened.
//   6. A 401 GETS ONE RETRY, with a token newer than the one sent; otherwise the 401 is the answer (`refused`).
//
// Text messages, and binary ones where the caller asks for them (`bytes`), at most 16 MiB each way: an incoming binary
// message nobody asked for closes with 1003, an oversize one with 1009, and a `send` over the limit returns false with nothing sent. Every failure is a `KeyedFetchError` from the
// fetch's closed list. Nothing here logs.
import { hostAllowed, isLoopbackHost, parseNetworkHosts } from "./network-hosts.ts";
import { DEFAULT_KEYED_IDLE_TIMEOUT_MS, KeyedFetchError, checkedAuthEntries, clampKeyedIdleTimeoutMs, currentToken, keyHeaderValue, newerToken, pickAuthEntry, type KeyedAuthEntry, type KeyedToken } from "./keyed-rules.ts";
import type { KeyedSocket, KeyedSocketInit, KeyedSocketOptions } from "./types.ts";
import { defaultWsConnect, openWebSocket, type WsCloseInfo, type WsConnect, type WsConnection } from "./ws-client.ts";

/** The longest message either way. */
export const MAX_KEYED_SOCKET_MESSAGE_BYTES = 16 * 1024 * 1024;
/** A socket is closed (1001) once it is this old, whatever flows: no provider keeps one longer than an hour. */
export const KEYED_SOCKET_MAX_LIFETIME_MS = 65 * 60_000;

/** Headers the handshake writes itself: a request that sets one is refused. */
const HANDSHAKE_HEADERS = new Set(["host", "connection", "upgrade", "content-length", "transfer-encoding"]);
const TOKEN_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;

export interface KeyedSocketConfig {
  /** The plugin's `network:` hosts. */
  hosts: readonly string[];
  /** The plugin's `auth` entries, by `secret` name. */
  auth?: Readonly<Record<string, KeyedAuthEntry>>;
  /** The host's idle limit (not clamped; a test sets it short). Default five minutes. */
  idleTimeoutMs?: number;
  /** Opens the TCP or TLS connection (a test seam). Default `node:net` / `node:tls`. */
  connect?: WsConnect;
  /** Test seams: the message limit and the life backstop. */
  maxMessageBytes?: number;
  maxLifetimeMs?: number;
}

/** The socket as the host that opened it has it: it can hold the server back while the plugin takes nothing. */
export interface HostKeyedSocket extends KeyedSocket {
  sendBytes(bytes: Uint8Array): boolean;
  readonly waiting: number;
  pause(): void;
  resume(): void;
}

/** The https (or http) twin of a socket URL: what the plugin's `network:` hosts are written against. */
function httpTwin(url: URL): URL {
  const twin = new URL(url.toString());
  twin.protocol = url.protocol === "wss:" ? "https:" : "http:";
  return twin;
}

function checkSocketUrl(raw: string, hosts: ReturnType<typeof parseNetworkHosts>): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new KeyedFetchError("insecure_url", "the socket URL is not an absolute URL");
  }
  if (url.username !== "" || url.password !== "") throw new KeyedFetchError("insecure_url", "the socket URL carries user info");
  if (url.hash !== "") throw new KeyedFetchError("insecure_url", "the socket URL carries a fragment");
  const twin = url.protocol === "wss:" || url.protocol === "ws:" ? httpTwin(url) : undefined;
  if (twin === undefined || (url.protocol === "ws:" && !isLoopbackHost(twin))) {
    throw new KeyedFetchError("insecure_url", `${url.protocol}//${url.host} is not wss (plain ws reaches only this computer's loopback)`);
  }
  if (!hostAllowed(twin, hosts)) throw new KeyedFetchError("host_not_declared", `${url.host} is not one of this plugin's network hosts`);
  return url;
}

/** A key or token that can go on a header line: one with CR, LF or NUL is refused (its value is never named). */
function checkedToken(token: KeyedToken): KeyedToken {
  if (/[\r\n\0]/.test(token.value)) throw new KeyedFetchError("no_credential", "the key or token for this plugin's auth entry cannot be sent in a header");
  return token;
}

export function createKeyedSocket(config: KeyedSocketConfig): (url: string, init?: KeyedSocketInit, options?: KeyedSocketOptions) => Promise<HostKeyedSocket> {
  const hosts = parseNetworkHosts(config.hosts);
  const entries = checkedAuthEntries(config.auth);
  const defaultIdleMs = config.idleTimeoutMs ?? DEFAULT_KEYED_IDLE_TIMEOUT_MS;
  const connect = config.connect ?? defaultWsConnect;
  const maxMessageBytes = config.maxMessageBytes ?? MAX_KEYED_SOCKET_MESSAGE_BYTES;
  const maxLifetimeMs = config.maxLifetimeMs ?? KEYED_SOCKET_MAX_LIFETIME_MS;

  return async (rawUrl: string, init: KeyedSocketInit = {}, options: KeyedSocketOptions = {}): Promise<HostKeyedSocket> => {
    const signal = init.signal;
    if (signal?.aborted === true) throw new KeyedFetchError("aborted", "the socket was aborted before it was opened");
    const idleMs = options.idleTimeoutMs === undefined ? defaultIdleMs : clampKeyedIdleTimeoutMs(options.idleTimeoutMs);
    const url = checkSocketUrl(rawUrl, hosts);
    const entry = pickAuthEntry(entries, options.auth);

    let headers: Headers;
    try {
      headers = new Headers(init.headers ?? {});
    } catch {
      throw new KeyedFetchError("refused", "the socket's headers are not valid HTTP headers");
    }
    if (entry !== undefined && headers.has(entry.header)) {
      throw new KeyedFetchError("credential_header", `the socket sets ${entry.header} itself; the keyed socket adds the key there`);
    }
    headers.forEach((_value, name) => {
      if (HANDSHAKE_HEADERS.has(name) || name.startsWith("sec-websocket-")) throw new KeyedFetchError("refused", `the socket sets ${name} itself; the handshake owns that header`);
    });
    const protocols = init.protocols ?? [];
    if (!protocols.every((p) => typeof p === "string" && TOKEN_RE.test(p)) || new Set(protocols).size !== protocols.length) {
      throw new KeyedFetchError("refused", "a sub-protocol is not a token, or is offered twice");
    }

    let token: KeyedToken | null = entry === undefined ? null : checkedToken(await currentToken(entry, signal));
    let retried = false;
    for (;;) {
      const sent: Array<[string, string]> = [];
      headers.forEach((value, name) => sent.push([name, value]));
      if (entry !== undefined && token !== null) sent.push([entry.header, keyHeaderValue(entry, token)]);
      const opened = await openWebSocket({ url, headers: sent, protocols, connect, timeoutMs: idleMs, maxMessageBytes, bytes: options.bytes === true, ...(signal !== undefined ? { signal } : {}) });
      if (opened.ok) return keyedSocketOver(opened.conn, idleMs, maxLifetimeMs);
      switch (opened.reason) {
        case "aborted":
          throw new KeyedFetchError("aborted", "the socket was aborted by the caller");
        case "timeout":
          throw new KeyedFetchError("idle_timeout", `the handshake was not answered in ${idleMs} ms`);
        case "network":
          throw new KeyedFetchError("network", "the socket failed in transport");
        case "bad_request":
          throw new KeyedFetchError("refused", "a header of the handshake is not a valid header line");
        case "bad_handshake":
          throw new KeyedFetchError("refused", "the server's answer is not a WebSocket handshake this socket accepts");
        case "status":
          break;
      }
      const status = opened.status;
      if (status >= 300 && status < 400) throw new KeyedFetchError("redirect_refused", `the server answered the handshake with a redirect (HTTP ${status}); a keyed socket follows none`, status);
      if (status === 401 && entry !== undefined && token !== null && !retried) {
        retried = true;
        const next = await newerToken(entry, token, signal);
        if (next !== null) {
          token = checkedToken(next);
          continue;
        }
      }
      throw new KeyedFetchError("refused", `the server refused the handshake (HTTP ${status})`, status);
    }
  };
}

/** The `KeyedSocket` over an open connection: the idle watchdog, the life backstop, and late-set handlers. */
function keyedSocketOver(conn: WsConnection, idleMs: number, maxLifetimeMs: number): HostKeyedSocket {
  type Closed = Parameters<NonNullable<KeyedSocket["onclose"]>>[0];
  let onmessage: ((text: string) => void) | undefined;
  let onbytes: ((bytes: Uint8Array) => void) | undefined;
  let onclose: ((info: Closed) => void) | undefined;
  // Messages and a close that arrive before the owner set its handlers (the bytes after the handshake's head are
  // read at once) wait here, and go out when it does.
  const early: Array<string | Uint8Array> = [];
  let closed: Closed | undefined;
  let timeUp = false;
  let closeReported = false;
  let why: KeyedFetchError | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  const arm = (): void => {
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      why ??= new KeyedFetchError("idle_timeout", `no data moved for ${idleMs} ms`);
      conn.close(1001, "idle timeout");
    }, idleMs);
    idleTimer.unref?.();
  };
  const lifeTimer = setTimeout(() => {
    timeUp = true;
    conn.close(1001, "time");
  }, maxLifetimeMs);
  lifeTimer.unref?.();
  arm();

  const reportClose = (): void => {
    if (closed === undefined || closeReported || onclose === undefined) return;
    closeReported = true;
    onclose(closed);
  };
  conn.ondata = arm;
  /** Hands over what waits, in order, as far as there is a handler for it. */
  const drain = (): void => {
    while (early.length > 0) {
      const next = early[0]!;
      if (typeof next === "string" ? onmessage === undefined : onbytes === undefined) return;
      early.shift();
      if (typeof next === "string") onmessage!(next);
      else onbytes!(next);
    }
  };
  conn.onmessage = conn.onbytes = (message: string | Uint8Array) => {
    early.push(message);
    drain();
  };
  conn.onclose = (info: WsCloseInfo) => {
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    clearTimeout(lifeTimer);
    const error =
      why ??
      (info.cause === "network"
        ? new KeyedFetchError("network", "the socket failed in transport")
        : info.cause === "binary"
          ? new KeyedFetchError("refused", "the server sent a binary message; this socket was opened for text only")
          : info.cause === "oversize"
            ? new KeyedFetchError("refused", "the server sent a message over the size limit")
            : info.cause === "bad_utf8" || info.cause === "protocol"
              ? new KeyedFetchError("refused", "the server broke the WebSocket protocol")
              : undefined);
    closed = { code: info.code, reason: info.reason, ...(error !== undefined ? { error } : timeUp && info.cause === "local" ? { time: true as const } : {}) };
    reportClose();
  };

  const socket: HostKeyedSocket = {
    protocol: conn.protocol,
    send(text: string): boolean {
      if (closed !== undefined) return false;
      const ok = conn.send(text);
      if (ok) arm();
      return ok;
    },
    sendBytes(bytes: Uint8Array): boolean {
      if (closed !== undefined) return false;
      const ok = conn.sendBytes(bytes);
      if (ok) arm();
      return ok;
    },
    get waiting() {
      return conn.waiting;
    },
    pause: () => conn.pause(),
    resume: () => conn.resume(),
    close(code = 1000, reason = ""): void {
      // A caller may close with 1000 or an application code (3000-4999); anything else closes as 1000.
      conn.close(code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000, reason);
    },
    get onmessage() {
      return onmessage;
    },
    set onmessage(handler) {
      onmessage = handler;
      drain();
    },
    get onbytes() {
      return onbytes;
    },
    set onbytes(handler) {
      onbytes = handler;
      drain();
    },
    get onclose() {
      return onclose;
    },
    set onclose(handler) {
      onclose = handler;
      reportClose();
    },
  };
  // A host process is never held open by an idle socket alone (the owner keeps it while a turn runs).
  conn.unref();
  return socket;
}
