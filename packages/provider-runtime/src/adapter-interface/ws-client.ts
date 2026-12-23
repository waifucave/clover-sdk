// A MINIMAL RFC 6455 CLIENT for the keyed socket (`keyed-socket.ts`): text messages over one TCP or TLS
// connection the caller's `connect` opens. Why not the platform's `WebSocket`: Bun's does not show a refused
// handshake's status (a 401 to retry and a 3xx to refuse look like any failure), it follows no rule of ours about
// redirects, and it offers `permessage-deflate`, which would put a frame's text beyond a byte-level check. This
// client:
//   * sends the handshake with the caller's headers, offers NO extension, and checks the answer: 101, `Upgrade:
//     websocket`, `Connection: upgrade`, `Sec-WebSocket-Accept` for the key it sent, no extension, and a
//     sub-protocol only from those it offered. Any other answer is a failure carrying its status and nothing else
//     (no header, no body is read past the head);
//   * masks every frame it sends, reassembles fragmented messages, answers pings, and closes with the close
//     handshake (at most `closeWaitMs`, then the connection is dropped);
//   * carries text only, unless its caller asks for bytes too: a binary message then closes the socket with 1003; a message over `maxMessageBytes` with 1009,
//     text that is not UTF-8 with 1007, a framing error with 1002.
import { createHash, randomBytes } from "node:crypto";
import type { Socket } from "node:net";

/** Opens the connection the socket runs on: TCP for `ws:`, TLS for `wss:` (with `servername`). */
export type WsConnect = (host: string, port: number, options: { tls: boolean; servername: string; signal?: AbortSignal }) => Promise<Socket>;

/** The platform's connection: `node:net` for `ws:`, `node:tls` with ALPN `http/1.1` for `wss:`. */
export const defaultWsConnect: WsConnect = async (host, port, options) => {
  const socket: Socket = options.tls
    ? (await import("node:tls")).connect({ host, port, servername: options.servername, ALPNProtocols: ["http/1.1"] })
    : (await import("node:net")).connect({ host, port });
  return new Promise<Socket>((resolve, reject) => {
    const ready = options.tls ? "secureConnect" : "connect";
    const onAbort = (): void => {
      socket.destroy();
      reject(new Error("aborted"));
    };
    if (options.signal?.aborted === true) return onAbort();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    socket.once(ready, () => {
      options.signal?.removeEventListener("abort", onAbort);
      resolve(socket);
    });
    socket.once("error", (err) => {
      options.signal?.removeEventListener("abort", onAbort);
      reject(err);
    });
  });
};

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
/** The handshake answer's head may be this long; a longer one is a failure. */
export const MAX_HANDSHAKE_HEAD_BYTES = 16 * 1024;
export const DEFAULT_CLOSE_WAIT_MS = 2_000;

export interface WsOpenOptions {
  url: URL;
  /** Sent as given, after the handshake's own headers (the caller has refused any that collide with them). */
  headers: ReadonlyArray<readonly [string, string]>;
  protocols?: readonly string[];
  connect: WsConnect;
  /** The handshake must be answered within this long. */
  timeoutMs: number;
  signal?: AbortSignal;
  maxMessageBytes: number;
  closeWaitMs?: number;
  /** Binary messages are taken (`onbytes`) and sent (`sendBytes`) too. */
  bytes?: boolean;
}

export type WsOpenFailure =
  | { ok: false; reason: "status"; status: number }
  | { ok: false; reason: "bad_request" | "bad_handshake" | "network" | "timeout" | "aborted" };

/** A header name: an RFC 9110 token. */
const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
/** A header value may not carry CR, LF or NUL: one would end the line and start a header (or a request) of its own. */
const BAD_VALUE_RE = /[\r\n\0]/;

/** Why a socket closed, as this side saw it. `peer`: the server's close frame. */
export interface WsCloseInfo {
  code: number;
  reason: string;
  cause: "peer" | "local" | "network" | "binary" | "oversize" | "bad_utf8" | "protocol";
}

/** An open socket. Handlers are set once by the owner, right after `openWebSocket` resolves. */
export interface WsConnection {
  readonly protocol: string;
  /** False when closed or `text` is over the message limit (nothing is sent then). */
  send(text: string): boolean;
  /** As `send`, for a binary message; false too on a socket opened without `bytes`. */
  sendBytes(bytes: Uint8Array): boolean;
  /** Bytes sent that the connection hasn't taken yet. */
  readonly waiting: number;
  /** Reads nothing more from the server until `resume`: what it sends then waits on its side. */
  pause(): void;
  resume(): void;
  close(code?: number, reason?: string): void;
  onmessage: ((text: string) => void) | undefined;
  onbytes: ((bytes: Uint8Array) => void) | undefined;
  onclose: ((info: WsCloseInfo) => void) | undefined;
  /** Every data frame received (a fragment counts; a ping or pong does not). */
  ondata: (() => void) | undefined;
  /** The connection's own handle (`unref` for a host that must not be held open by an idle socket). */
  unref(): void;
}

function acceptFor(key: string): string {
  return createHash("sha1").update(key + GUID).digest("base64");
}

function encodeFrame(opcode: number, payload: Uint8Array): Buffer {
  const len = payload.length;
  const head = len < 126 ? 2 : len < 65536 ? 4 : 10;
  const frame = Buffer.allocUnsafe(head + 4 + len);
  frame[0] = 0x80 | opcode;
  if (len < 126) frame[1] = 0x80 | len;
  else if (len < 65536) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
  }
  const mask = randomBytes(4);
  mask.copy(frame, head);
  for (let i = 0; i < len; i++) frame[head + 4 + i] = payload[i]! ^ mask[i & 3]!;
  return frame;
}

function closePayload(code: number, reason: string): Buffer {
  const text = Buffer.from(reason, "utf8").subarray(0, 123);
  const out = Buffer.allocUnsafe(2 + text.length);
  out.writeUInt16BE(code, 0);
  text.copy(out, 2);
  return out;
}

/** The head of an HTTP answer: status, and its headers lowercased (repeated ones joined with ", "). */
function parseHead(head: string): { status: number; headers: Map<string, string> } | undefined {
  const lines = head.split("\r\n");
  const m = /^HTTP\/1\.1 (\d{3})(?: .*)?$/.exec(lines[0] ?? "");
  if (m === null) return undefined;
  const headers = new Map<string, string>();
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(":");
    if (colon <= 0) return undefined;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    headers.set(name, headers.has(name) ? `${headers.get(name)!}, ${value}` : value);
  }
  return { status: Number(m[1]), headers };
}

/** Opens a socket: the connection, the handshake, its checks. Never throws; a failure says which kind. */
export async function openWebSocket(options: WsOpenOptions): Promise<{ ok: true; conn: WsConnection } | WsOpenFailure> {
  const { url } = options;
  const tls = url.protocol === "wss:";
  const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
  const port = url.port === "" ? (tls ? 443 : 80) : Number(url.port);
  if (options.signal?.aborted === true) return { ok: false, reason: "aborted" };
  // Every header line is checked before anything connects: a name that is not a token, or a value with CR, LF or
  // NUL, refuses the socket (`bad_request`), whoever wrote it (the caller's headers, the key, a sub-protocol).
  for (const [name, value] of options.headers) if (!HEADER_NAME_RE.test(name) || BAD_VALUE_RE.test(value)) return { ok: false, reason: "bad_request" };
  for (const p of options.protocols ?? []) if (!HEADER_NAME_RE.test(p)) return { ok: false, reason: "bad_request" };

  const attempt = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    attempt.abort();
  }, options.timeoutMs);
  const onCallerAbort = (): void => attempt.abort();
  options.signal?.addEventListener("abort", onCallerAbort, { once: true });
  const done = (): void => {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onCallerAbort);
  };
  const interrupted = (): WsOpenFailure => ({ ok: false, reason: timedOut ? "timeout" : "aborted" });

  let socket: Socket;
  try {
    socket = await options.connect(host, port, { tls, servername: host, signal: attempt.signal });
  } catch {
    done();
    return attempt.signal.aborted ? interrupted() : { ok: false, reason: "network" };
  }
  if (attempt.signal.aborted) {
    socket.destroy();
    done();
    return interrupted();
  }

  const key = randomBytes(16).toString("base64");
  const hostHeader = url.port === "" ? url.host : `${url.hostname}:${url.port}`;
  const lines = [`GET ${url.pathname}${url.search} HTTP/1.1`, `Host: ${hostHeader}`, "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Key: ${key}`, "Sec-WebSocket-Version: 13"];
  if (options.protocols !== undefined && options.protocols.length > 0) lines.push(`Sec-WebSocket-Protocol: ${options.protocols.join(", ")}`);
  for (const [name, value] of options.headers) lines.push(`${name}: ${value}`);

  const answer = await new Promise<{ ok: true; head: string; rest: Buffer } | WsOpenFailure>((resolve) => {
    let buffered = Buffer.alloc(0);
    const finish = (value: { ok: true; head: string; rest: Buffer } | WsOpenFailure): void => {
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onError);
      attempt.signal.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onData = (chunk: Buffer): void => {
      buffered = Buffer.concat([buffered, chunk]);
      const end = buffered.indexOf("\r\n\r\n");
      if (end < 0) {
        if (buffered.length > MAX_HANDSHAKE_HEAD_BYTES) finish({ ok: false, reason: "bad_handshake" });
        return;
      }
      if (end > MAX_HANDSHAKE_HEAD_BYTES) return finish({ ok: false, reason: "bad_handshake" });
      // Paused before the next data event: bytes after the head belong to the frame reader, which takes over.
      socket.pause();
      finish({ ok: true, head: buffered.subarray(0, end).toString("latin1"), rest: buffered.subarray(end + 4) });
    };
    const onError = (): void => finish({ ok: false, reason: "network" });
    const onAbort = (): void => finish(interrupted());
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onError);
    attempt.signal.addEventListener("abort", onAbort, { once: true });
    socket.write(`${lines.join("\r\n")}\r\n\r\n`);
  });
  done();
  if (!answer.ok) {
    socket.destroy();
    return answer;
  }
  const parsed = parseHead(answer.head);
  if (parsed === undefined) {
    socket.destroy();
    return { ok: false, reason: "bad_handshake" };
  }
  if (parsed.status !== 101) {
    socket.destroy();
    return { ok: false, reason: "status", status: parsed.status };
  }
  const h = parsed.headers;
  const offered = options.protocols ?? [];
  const protocol = h.get("sec-websocket-protocol") ?? "";
  const valid =
    h.get("upgrade")?.toLowerCase() === "websocket" &&
    (h.get("connection") ?? "").toLowerCase().split(",").some((t) => t.trim() === "upgrade") &&
    h.get("sec-websocket-accept") === acceptFor(key) &&
    !h.has("sec-websocket-extensions") &&
    (protocol === "" || offered.includes(protocol));
  if (!valid) {
    socket.destroy();
    return { ok: false, reason: "bad_handshake" };
  }
  const conn = new Connection(socket, protocol, options.maxMessageBytes, options.closeWaitMs ?? DEFAULT_CLOSE_WAIT_MS, options.bytes === true);
  // The reader starts on the next turn of the event loop (the connection stays paused until then), so the owner
  // has set its handlers before the first message -- the bytes that came with the handshake's head included.
  setImmediate(() => conn.start(answer.rest));
  return { ok: true, conn };
}

class Connection implements WsConnection {
  onmessage: ((text: string) => void) | undefined;
  onbytes: ((bytes: Uint8Array) => void) | undefined;
  onclose: ((info: WsCloseInfo) => void) | undefined;
  ondata: (() => void) | undefined;
  private buffer = Buffer.alloc(0);
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  /** Bytes the buffer must hold before the next frame can be read. */
  private need = 2;
  /** Incoming bytes are dropped (a failure's close is under way). */
  private discard = false;
  /** The message being reassembled (its fragments), or undefined between messages. */
  private parts: Buffer[] | undefined;
  private partBytes = 0;
  /** The message being reassembled is a binary one. */
  private binary = false;
  private started = false;
  private paused = false;
  private closeSent = false;
  private ended = false;
  private closeTimer: ReturnType<typeof setTimeout> | undefined;
  /** What `onclose` reports: set by whoever started the close. */
  private closing: WsCloseInfo | undefined;
  // `ignoreBOM`: a message that starts with U+FEFF is handed over with it, as sent.
  private readonly utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

  constructor(
    private readonly socket: Socket,
    readonly protocol: string,
    private readonly maxMessageBytes: number,
    private readonly closeWaitMs: number,
    private readonly bytes: boolean,
  ) {}

  start(rest: Buffer): void {
    this.started = true;
    this.socket.on("data", (chunk: Buffer) => this.receive(chunk));
    this.socket.on("error", () => this.end({ code: 1006, reason: "", cause: "network" }));
    this.socket.on("close", () => this.end({ code: 1006, reason: "", cause: "network" }));
    if (rest.length > 0) this.receive(rest);
    if (this.socket.destroyed) return this.end({ code: 1006, reason: "", cause: "network" });
    if (!this.paused) this.socket.resume();
  }

  get waiting(): number {
    return this.ended ? 0 : this.socket.writableLength;
  }

  pause(): void {
    this.paused = true;
    if (this.started && !this.closeSent) this.socket.pause();
  }

  resume(): void {
    this.paused = false;
    if (this.started && !this.ended) this.socket.resume();
  }

  unref(): void {
    this.socket.unref();
  }

  send(text: string): boolean {
    return this.write(0x1, Buffer.from(text, "utf8"));
  }

  sendBytes(bytes: Uint8Array): boolean {
    return this.bytes && this.write(0x2, bytes);
  }

  private write(opcode: number, payload: Uint8Array): boolean {
    if (this.closeSent || this.ended) return false;
    if (payload.length > this.maxMessageBytes) return false;
    try {
      this.socket.write(encodeFrame(opcode, payload));
      return true;
    } catch {
      return false;
    }
  }

  close(code = 1000, reason = ""): void {
    this.fail({ code, reason, cause: "local" });
  }

  /** Starts the close handshake with `info` (unless one is already under way); the socket ends within `closeWaitMs`. */
  private fail(info: WsCloseInfo): void {
    if (this.ended) return;
    if (info.cause !== "local") {
      // The peer broke a rule (a frame too big, binary, not UTF-8, bad framing): nothing more it sends is read or
      // kept while the close runs out.
      this.discard = true;
      this.buffer = Buffer.alloc(0);
      this.pending = [];
      this.pendingBytes = 0;
      this.parts = undefined;
    }
    this.closing ??= info;
    // The close's answer has to be read, however long the owner takes over what came before it.
    this.paused = false;
    if (this.started) this.socket.resume();
    if (!this.closeSent) {
      this.closeSent = true;
      try {
        this.socket.write(encodeFrame(0x8, closePayload(info.code, info.reason)));
      } catch {
        // the connection is already gone; `end` follows from its close event
      }
    }
    if (this.closeTimer === undefined) {
      this.closeTimer = setTimeout(() => {
        this.socket.destroy();
        this.end(this.closing ?? info);
      }, this.closeWaitMs);
      this.closeTimer.unref?.();
    }
  }

  /** Ends the socket once. `flush`: the connection was already `end()`ed with a reply to send, so it closes after it. */
  private end(info: WsCloseInfo, flush = false): void {
    if (this.ended) return;
    this.ended = true;
    if (this.closeTimer !== undefined) clearTimeout(this.closeTimer);
    if (flush) {
      // The echoed close goes out first; a peer that never closes its side is dropped after the close wait.
      setTimeout(() => this.socket.destroy(), this.closeWaitMs).unref?.();
    } else this.socket.destroy();
    const reported = this.closing ?? info;
    this.onclose?.(reported);
  }

  private receive(chunk: Buffer): void {
    if (this.ended || this.discard) return;
    // Chunks wait in a list until the frame being read is whole, so a large message is copied once, not per chunk.
    this.pending.push(chunk);
    this.pendingBytes += chunk.length;
    if (this.buffer.length + this.pendingBytes < this.need) return;
    this.buffer = Buffer.concat([this.buffer, ...this.pending]);
    this.pending = [];
    this.pendingBytes = 0;
    this.need = 2;
    for (;;) {
      if (this.ended || this.buffer.length < 2) return;
      const b0 = this.buffer[0]!;
      const b1 = this.buffer[1]!;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      if ((b0 & 0x70) !== 0 || (b1 & 0x80) !== 0) return this.fail({ code: 1002, reason: "protocol error", cause: "protocol" });
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.buffer.length < 4) return;
        len = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        if (big > BigInt(this.maxMessageBytes)) return this.fail({ code: 1009, reason: "message too big", cause: "oversize" });
        len = Number(big);
        offset = 10;
      }
      const control = opcode >= 0x8;
      if (control && (!fin || len > 125)) return this.fail({ code: 1002, reason: "protocol error", cause: "protocol" });
      if (!control && this.partBytes + len > this.maxMessageBytes) return this.fail({ code: 1009, reason: "message too big", cause: "oversize" });
      if (this.buffer.length < offset + len) {
        this.need = offset + len;
        return;
      }
      const payload = this.buffer.subarray(offset, offset + len);
      this.buffer = this.buffer.subarray(offset + len);
      this.frame(fin, opcode, payload);
    }
  }

  private frame(fin: boolean, opcode: number, payload: Buffer): void {
    switch (opcode) {
      case 0x8: {
        // The peer's close: answer it (when we have not sent ours) and end.
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        let reason = "";
        try {
          reason = payload.length > 2 ? this.utf8.decode(payload.subarray(2)) : "";
        } catch {
          reason = "";
        }
        if (!this.closeSent) {
          this.closeSent = true;
          try {
            this.socket.write(encodeFrame(0x8, payload.length >= 2 ? closePayload(code, "") : Buffer.alloc(0)));
          } catch {
            // gone already
          }
        }
        this.socket.end();
        this.end({ code, reason, cause: "peer" }, true);
        return;
      }
      case 0x9:
        if (!this.closeSent) {
          try {
            this.socket.write(encodeFrame(0xa, payload));
          } catch {
            // gone already
          }
        }
        return;
      case 0xa:
        return;
      case 0x2:
        if (!this.bytes) return this.fail({ code: 1003, reason: "text only", cause: "binary" });
      // falls through
      case 0x1:
        if (this.parts !== undefined) return this.fail({ code: 1002, reason: "protocol error", cause: "protocol" });
        this.parts = [];
        this.partBytes = 0;
        this.binary = opcode === 0x2;
        break;
      case 0x0:
        if (this.parts === undefined) return this.fail({ code: 1002, reason: "protocol error", cause: "protocol" });
        break;
      default:
        return this.fail({ code: 1002, reason: "protocol error", cause: "protocol" });
    }
    this.parts!.push(Buffer.from(payload));
    this.partBytes += payload.length;
    this.ondata?.();
    if (!fin) return;
    const whole = Buffer.concat(this.parts!);
    this.parts = undefined;
    this.partBytes = 0;
    if (this.closeSent) return;
    if (this.binary) return this.onbytes?.(new Uint8Array(whole.buffer, whole.byteOffset, whole.byteLength));
    let text: string;
    try {
      text = this.utf8.decode(whole);
    } catch {
      return this.fail({ code: 1007, reason: "not utf-8", cause: "bad_utf8" });
    }
    this.onmessage?.(text);
  }
}
