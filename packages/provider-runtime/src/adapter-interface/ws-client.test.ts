// The minimal RFC 6455 client (`ws-client.ts`) against Bun's real WebSocket server, and against a raw loopback
// server for the answers Bun's server never gives (a wrong `Sec-WebSocket-Accept`, an extension, a fragmented
// message with a ping between its fragments, a binary message). Loopback only.
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { defaultWsConnect, openWebSocket, type WsCloseInfo, type WsConnection } from "./ws-client.ts";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

/** A server frame (unmasked). */
function frame(opcode: number, payload: Buffer | string, fin = true): Buffer {
  const body = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  const head = body.length < 126 ? Buffer.from([(fin ? 0x80 : 0) | opcode, body.length]) : Buffer.from([(fin ? 0x80 : 0) | opcode, 126, body.length >> 8, body.length & 0xff]);
  return Buffer.concat([head, body]);
}

/** Reads one masked client frame from `buf` (whole frames only, short lengths): opcode, payload, and whether it was masked. */
function readClientFrame(buf: Buffer): { opcode: number; payload: Buffer; masked: boolean; size: number } | undefined {
  if (buf.length < 2) return undefined;
  const masked = (buf[1]! & 0x80) !== 0;
  let len = buf[1]! & 0x7f;
  let offset = 2;
  if (len === 126) {
    len = buf.readUInt16BE(2);
    offset = 4;
  }
  const maskAt = offset;
  if (masked) offset += 4;
  if (buf.length < offset + len) return undefined;
  const payload = Buffer.from(buf.subarray(offset, offset + len));
  if (masked) for (let i = 0; i < len; i++) payload[i] = payload[i]! ^ buf[maskAt + (i & 3)]!;
  return { opcode: buf[0]! & 0x0f, payload, masked, size: offset + len };
}

/** A raw loopback server: `answer` gets the request head and the socket, and writes whatever it likes. */
async function rawServer(answer: (head: string, sock: Socket, key: string) => void): Promise<{ url: URL; frames: Array<{ opcode: number; text: string; masked: boolean }> }> {
  const frames: Array<{ opcode: number; text: string; masked: boolean }> = [];
  const server: Server = createServer((sock) => {
    let buf = Buffer.alloc(0);
    let shook = false;
    sock.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (!shook) {
        const end = buf.indexOf("\r\n\r\n");
        if (end < 0) return;
        shook = true;
        const head = buf.subarray(0, end).toString("latin1");
        buf = buf.subarray(end + 4);
        const key = /sec-websocket-key: (.*)/i.exec(head)?.[1]?.trim() ?? "";
        answer(head, sock, key);
      }
      for (;;) {
        const f = readClientFrame(buf);
        if (f === undefined) break;
        buf = buf.subarray(f.size);
        frames.push({ opcode: f.opcode, text: f.payload.toString("utf8"), masked: f.masked });
        if (f.opcode === 0x8) sock.end(frame(0x8, f.payload));
      }
    });
    sock.on("error", () => {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  stops.push(() => server.close());
  const port = (server.address() as { port: number }).port;
  return { url: new URL(`ws://127.0.0.1:${port}/socket`), frames };
}

function accept(key: string): string {
  return createHash("sha1").update(key + GUID).digest("base64");
}

function upgraded(key: string, extra = ""): string {
  return `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept(key)}\r\n${extra}\r\n`;
}

const open = (url: URL, over: Partial<Parameters<typeof openWebSocket>[0]> = {}) =>
  openWebSocket({ url, headers: [], connect: defaultWsConnect, timeoutMs: 2000, maxMessageBytes: 1024 * 1024, ...over });

function messages(conn: WsConnection): { texts: string[]; closed: Promise<WsCloseInfo> } {
  const texts: string[] = [];
  conn.onmessage = (t) => texts.push(t);
  const closed = new Promise<WsCloseInfo>((r) => (conn.onclose = r));
  return { texts, closed };
}

describe("the WebSocket client against Bun's server", () => {
  function bunServer(over: { protocol?: string; onOpen?: (ws: { send(d: string | Uint8Array): void; close(code?: number): void }) => void; upgradeAnswer?: (req: Request) => Response | undefined } = {}) {
    const seen: Array<Record<string, string>> = [];
    const got: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        seen.push(Object.fromEntries(req.headers.entries()));
        const answer = over.upgradeAnswer?.(req);
        if (answer !== undefined) return answer;
        if (srv.upgrade(req, over.protocol !== undefined ? { headers: { "sec-websocket-protocol": over.protocol } } : {})) return undefined;
        return new Response("no", { status: 400 });
      },
      websocket: {
        open(ws) {
          over.onOpen?.(ws);
        },
        message(ws, msg) {
          got.push(typeof msg === "string" ? msg : "<binary>");
          if (msg === "echo-me") ws.send("echo: echo-me");
        },
      },
    });
    stops.push(() => server.stop(true));
    return { url: new URL(`ws://127.0.0.1:${server.port}/v1/responses?x=1`), seen, got };
  }

  test("a text message goes both ways; the handshake offers no extension and carries the caller's headers", async () => {
    const s = bunServer();
    const opened = await open(s.url, { headers: [["x-trace", "abc"]] });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const { texts } = messages(opened.conn);
    expect(opened.conn.send("echo-me")).toBe(true);
    for (let i = 0; i < 100 && texts.length === 0; i++) await Bun.sleep(10);
    expect(texts).toEqual(["echo: echo-me"]);
    expect(s.got).toEqual(["echo-me"]);
    expect(s.seen[0]!["x-trace"]).toBe("abc");
    expect(s.seen[0]!["sec-websocket-extensions"]).toBeUndefined();
    opened.conn.close();
  });

  test("the close handshake: our close is answered and onclose reports our code", async () => {
    const s = bunServer();
    const opened = await open(s.url);
    if (!opened.ok) throw new Error("did not open");
    const { closed } = messages(opened.conn);
    opened.conn.close(1000, "bye");
    const info = await closed;
    expect(info).toEqual({ code: 1000, reason: "bye", cause: "local" });
  });

  test("the server's close is answered and reported as the peer's", async () => {
    const s = bunServer({ onOpen: (ws) => setTimeout(() => ws.close(4001), 20) });
    const opened = await open(s.url);
    if (!opened.ok) throw new Error("did not open");
    const { closed } = messages(opened.conn);
    expect((await closed).code).toBe(4001);
  });

  test("an incoming binary message closes the socket with 1003", async () => {
    const s = bunServer({ onOpen: (ws) => setTimeout(() => ws.send(new Uint8Array([1, 2, 3])), 20) });
    const opened = await open(s.url);
    if (!opened.ok) throw new Error("did not open");
    const { closed } = messages(opened.conn);
    expect(await closed).toMatchObject({ code: 1003, cause: "binary" });
  });

  test("an incoming message over the limit closes with 1009, and a send over it returns false", async () => {
    const s = bunServer({ onOpen: (ws) => setTimeout(() => ws.send("x".repeat(2048)), 20) });
    const opened = await open(s.url, { maxMessageBytes: 1024 });
    if (!opened.ok) throw new Error("did not open");
    expect(opened.conn.send("y".repeat(1025))).toBe(false);
    const { closed } = messages(opened.conn);
    expect(await closed).toMatchObject({ code: 1009, cause: "oversize" });
    expect(s.got).toEqual([]);
  });

  test("a refused handshake reports its status (401, 403, 426) and a redirect its 3xx", async () => {
    for (const status of [401, 403, 426, 302]) {
      const s = bunServer({ upgradeAnswer: () => new Response("refused", { status, headers: status === 302 ? { location: "http://elsewhere.example/" } : {} }) });
      expect(await open(s.url)).toEqual({ ok: false, reason: "status", status });
    }
  });

  test("a handshake never answered ends as a timeout", async () => {
    const s = bunServer({ upgradeAnswer: () => new Promise<Response>(() => {}) as unknown as Response });
    expect(await open(s.url, { timeoutMs: 200 })).toEqual({ ok: false, reason: "timeout" });
  });

  test("a header value with CR or LF is refused before anything connects", async () => {
    let connects = 0;
    const counting: typeof defaultWsConnect = (...args) => (connects++, defaultWsConnect(...args));
    const s = bunServer();
    for (const value of ["a\r\nx-injected: 1", "a\nb", "a\rb"]) {
      expect(await open(s.url, { headers: [["x-trace", value]], connect: counting })).toEqual({ ok: false, reason: "bad_request" });
    }
    expect(connects).toBe(0);
    expect(s.seen).toEqual([]);
  });

  test("a message that starts with U+FEFF arrives with it", async () => {
    const s = bunServer({ onOpen: (ws) => setTimeout(() => ws.send("\uFEFFbom first"), 20) });
    const opened = await open(s.url);
    if (!opened.ok) throw new Error("did not open");
    const { texts } = messages(opened.conn);
    for (let i = 0; i < 100 && texts.length === 0; i++) await Bun.sleep(10);
    expect(texts).toEqual(["\uFEFFbom first"]);
    opened.conn.close();
  });

  test("a sub-protocol the server agreed is reported", async () => {
    const s = bunServer({ protocol: "v2" });
    const opened = await open(s.url, { protocols: ["v1", "v2"] });
    expect(opened.ok && opened.conn.protocol).toBe("v2");
    if (opened.ok) opened.conn.close();
  });
});

describe("the WebSocket client against a raw server", () => {
  test("a wrong Sec-WebSocket-Accept is refused", async () => {
    const s = await rawServer((_head, sock) => sock.write(upgraded("not-the-key")));
    expect(await open(s.url)).toEqual({ ok: false, reason: "bad_handshake" });
  });

  test("an extension the client did not offer is refused", async () => {
    const s = await rawServer((_head, sock, key) => sock.write(upgraded(key, "Sec-WebSocket-Extensions: permessage-deflate\r\n")));
    expect(await open(s.url)).toEqual({ ok: false, reason: "bad_handshake" });
  });

  test("a sub-protocol the client did not offer is refused", async () => {
    const s = await rawServer((_head, sock, key) => sock.write(upgraded(key, "Sec-WebSocket-Protocol: other\r\n")));
    expect(await open(s.url, { protocols: ["mine"] })).toEqual({ ok: false, reason: "bad_handshake" });
  });

  test("a fragmented message with a ping between its fragments arrives whole; the ping is answered; bytes in the handshake's own chunk are read", async () => {
    const s = await rawServer((_head, sock, key) =>
      // The 101 and the first frames in ONE write: the client must read frames that follow the head in its chunk.
      sock.write(Buffer.concat([Buffer.from(upgraded(key), "latin1"), frame(0x1, "hel", false), frame(0x9, "p1"), frame(0x0, "lo ", false), frame(0x0, "wörld", true)])),
    );
    const opened = await open(s.url);
    if (!opened.ok) throw new Error("did not open");
    const { texts } = messages(opened.conn);
    for (let i = 0; i < 100 && (texts.length === 0 || s.frames.length === 0); i++) await Bun.sleep(10);
    expect(texts).toEqual(["hello wörld"]);
    expect(s.frames[0]).toEqual({ opcode: 0xa, text: "p1", masked: true });
    opened.conn.close();
  });

  test("every frame the client sends is masked", async () => {
    const s = await rawServer((_head, sock, key) => sock.write(upgraded(key)));
    const opened = await open(s.url);
    if (!opened.ok) throw new Error("did not open");
    opened.conn.send("one");
    opened.conn.send("two");
    for (let i = 0; i < 100 && s.frames.length < 2; i++) await Bun.sleep(10);
    expect(s.frames.slice(0, 2)).toEqual([
      { opcode: 0x1, text: "one", masked: true },
      { opcode: 0x1, text: "two", masked: true },
    ]);
    opened.conn.close();
  });

  test("text that is not UTF-8 closes with 1007; a masked server frame with 1002", async () => {
    const bad = await rawServer((_head, sock, key) => sock.write(Buffer.concat([Buffer.from(upgraded(key), "latin1"), frame(0x1, Buffer.from([0xff, 0xfe]))])));
    const a = await open(bad.url);
    if (!a.ok) throw new Error("did not open");
    expect(await messages(a.conn).closed).toMatchObject({ code: 1007, cause: "bad_utf8" });
    const masked = await rawServer((_head, sock, key) => sock.write(Buffer.concat([Buffer.from(upgraded(key), "latin1"), Buffer.from([0x81, 0x81, 1, 2, 3, 4, 0x41])])));
    const b = await open(masked.url);
    if (!b.ok) throw new Error("did not open");
    expect(await messages(b.conn).closed).toMatchObject({ code: 1002, cause: "protocol" });
  });

  test("a close the server never answers ends within the close wait", async () => {
    const s = await rawServer((_head, sock, key) => {
      sock.write(upgraded(key));
      sock.removeAllListeners("data");
      sock.on("data", () => {});
    });
    const opened = await open(s.url, { closeWaitMs: 150 });
    if (!opened.ok) throw new Error("did not open");
    const { closed } = messages(opened.conn);
    const started = Date.now();
    opened.conn.close(1000);
    expect((await closed).code).toBe(1000);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test("after an oversize frame the socket ends within the close wait though the server keeps sending", async () => {
    const s = await rawServer((_head, sock, key) => {
      sock.write(upgraded(key));
      // A text frame claiming 4096 bytes (over the client's 1024), then a stream of bytes that never stops.
      sock.write(Buffer.from([0x81, 126, 0x10, 0x00]));
      const t = setInterval(() => (sock.destroyed ? clearInterval(t) : sock.write(Buffer.alloc(8192, 0x61))), 5);
    });
    const opened = await open(s.url, { maxMessageBytes: 1024, closeWaitMs: 200 });
    if (!opened.ok) throw new Error("did not open");
    const started = Date.now();
    const info = await messages(opened.conn).closed;
    expect(info).toMatchObject({ code: 1009, cause: "oversize" });
    expect(Date.now() - started).toBeLessThan(1500);
  });

  test("a dropped connection is reported as a network close (1006)", async () => {
    const s = await rawServer((_head, sock, key) => {
      sock.write(upgraded(key));
      setTimeout(() => sock.destroy(), 20);
    });
    const opened = await open(s.url);
    if (!opened.ok) throw new Error("did not open");
    expect(await messages(opened.conn).closed).toMatchObject({ code: 1006, cause: "network" });
  });
});
