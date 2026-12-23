// The reference keyed socket (`keyed-socket.ts`) against Bun's real WebSocket server on loopback: declared hosts,
// the key on the handshake where its entry says and nowhere else, no redirects, the 401 retry, the idle watchdog,
// the size limit, text only. A `wss:` row runs over the connect seam (the TLS layer itself is the platform's).
import { afterEach, describe, expect, test } from "bun:test";
import { connect as netConnect, type Socket } from "node:net";
import { KeyedFetchError, type KeyedAuthEntry, type KeyedToken } from "./keyed-rules.ts";
import { MAX_KEYED_SOCKET_MESSAGE_BYTES, createKeyedSocket } from "./keyed-socket.ts";
import type { KeyedSocket } from "./types.ts";
import { defaultWsConnect, type WsConnect } from "./ws-client.ts";

const KEY = "dummy-socket-key-0001";
const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

interface Knobs {
  /** Answer to the upgrade request; undefined upgrades. */
  answer?: (req: Request, n: number) => Response | Promise<Response> | undefined;
  onOpen?: (ws: { send(d: string | Uint8Array): void; close(code?: number): void }) => void;
}

function server(knobs: Knobs = {}) {
  const handshakes: Array<Record<string, string>> = [];
  const urls: string[] = [];
  const got: string[] = [];
  const s = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, srv) {
      handshakes.push(Object.fromEntries(req.headers.entries()));
      urls.push(req.url);
      const answer = await knobs.answer?.(req, handshakes.length);
      if (answer !== undefined) return answer;
      if (srv.upgrade(req)) return undefined;
      return new Response("no", { status: 400 });
    },
    websocket: {
      open(ws) {
        knobs.onOpen?.(ws);
      },
      message(ws, msg) {
        const text = typeof msg === "string" ? msg : "<binary>";
        got.push(text);
        ws.send(`echo:${text.length}`);
      },
    },
  });
  stops.push(() => s.stop(true));
  return { port: s.port as number, url: `ws://127.0.0.1:${s.port}/v1/responses`, handshakes, urls, got };
}

const fixed = (value: string, placement?: KeyedAuthEntry["placement"]): KeyedAuthEntry => ({ source: { current: async () => ({ value, generation: 1 }), newer: async () => null }, ...(placement !== undefined ? { placement } : {}) });

async function refusal(p: Promise<unknown>): Promise<KeyedFetchError> {
  try {
    const s = (await p) as KeyedSocket;
    s.close();
  } catch (err) {
    if (err instanceof KeyedFetchError) return err;
    throw err;
  }
  throw new Error("the socket opened");
}

function closed(socket: KeyedSocket): Promise<{ code: number; reason: string; error?: KeyedFetchError; time?: true }> {
  return new Promise((r) => (socket.onclose = r));
}

describe("the keyed socket", () => {
  test("a socket to a host the plugin did not declare is refused before anything connects", async () => {
    let connects = 0;
    const counting: WsConnect = (...args) => {
      connects++;
      return defaultWsConnect(...args);
    };
    const s = server();
    const err = await refusal(createKeyedSocket({ hosts: ["api.example.com"], connect: counting })(s.url));
    expect(err.code).toBe("host_not_declared");
    expect(connects).toBe(0);
    expect(s.handshakes.length).toBe(0);
  });

  test("plain ws: reaches only loopback; anything but ws:/wss: is refused", async () => {
    expect((await refusal(createKeyedSocket({ hosts: ["api.example.com"] })("ws://api.example.com/v1"))).code).toBe("insecure_url");
    expect((await refusal(createKeyedSocket({ hosts: ["api.example.com"] })("https://api.example.com/v1"))).code).toBe("insecure_url");
    expect((await refusal(createKeyedSocket({ hosts: ["api.example.com"] })("wss://user:pw@api.example.com/v1"))).code).toBe("insecure_url");
    const s = server();
    const socket = await createKeyedSocket({ hosts: [`127.0.0.1:${s.port}`] })(s.url);
    expect(socket.protocol).toBe("");
    socket.close();
  });

  test("wss: to a declared host opens over TLS with the host as its server name, port 443 by default", async () => {
    const s = server();
    const asked: Array<{ host: string; port: number; tls: boolean; servername: string }> = [];
    // The connect seam: records what the socket asked for, and hands it a plain loopback connection to the fake.
    const seam: WsConnect = (host, port, options) => {
      asked.push({ host, port, tls: options.tls, servername: options.servername });
      return new Promise<Socket>((resolve, reject) => {
        const sock = netConnect({ host: "127.0.0.1", port: s.port }, () => resolve(sock));
        sock.once("error", reject);
      });
    };
    const socket = await createKeyedSocket({ hosts: ["api.example.com"], connect: seam })("wss://api.example.com/v1/responses");
    expect(asked).toEqual([{ host: "api.example.com", port: 443, tls: true, servername: "api.example.com" }]);
    expect(s.handshakes[0]!["host"]).toBe("api.example.com");
    socket.close();
    // A port the plugin did not declare is refused.
    expect((await refusal(createKeyedSocket({ hosts: ["api.example.com"], connect: seam })("wss://api.example.com:8443/v1"))).code).toBe("host_not_declared");
  });

  test("the key goes in the entry's header on the handshake, and nowhere else (not the URL, not a frame)", async () => {
    const s = server();
    const socket = await createKeyedSocket({ hosts: [`127.0.0.1:${s.port}`], auth: { azure: fixed(KEY, { header: "api-key" }) } })(`${s.url}?api-version=preview`, { headers: { "x-trace": "t" } });
    const echoed = new Promise<string>((r) => (socket.onmessage = r));
    expect(socket.send("hello")).toBe(true);
    expect(await echoed).toBe("echo:5");
    const sent = s.handshakes[0]!;
    expect(sent["api-key"]).toBe(KEY);
    expect(sent["authorization"]).toBeUndefined();
    expect(sent["x-trace"]).toBe("t");
    expect(Object.entries(sent).filter(([name, value]) => name !== "api-key" && value.includes(KEY))).toEqual([]);
    expect(s.urls[0]!.includes(KEY)).toBe(false);
    expect(s.got).toEqual(["hello"]);
    // No compression offered: every frame stays plain text.
    expect(sent["sec-websocket-extensions"]).toBeUndefined();
    socket.close();
  });

  test("the handshake's answer is never handed over: the socket shows only the agreed sub-protocol", async () => {
    const s = server();
    const socket = await createKeyedSocket({ hosts: [`127.0.0.1:${s.port}`], auth: { a: fixed(KEY) } })(s.url);
    expect(Object.keys(socket).sort()).toEqual(["close", "onbytes", "onclose", "onmessage", "pause", "protocol", "resume", "send", "sendBytes", "waiting"]);
    socket.close();
  });

  test("a request that sets the entry's header itself is refused; so is one that sets a header the handshake owns", async () => {
    const s = server();
    const open = createKeyedSocket({ hosts: [`127.0.0.1:${s.port}`], auth: { a: fixed(KEY) } });
    expect((await refusal(open(s.url, { headers: { Authorization: "Bearer mine" } }))).code).toBe("credential_header");
    for (const name of ["host", "connection", "upgrade", "sec-websocket-key", "sec-websocket-extensions", "content-length", "transfer-encoding"]) {
      expect((await refusal(open(s.url, { headers: { [name]: "x" } }))).code).toBe("refused");
    }
    expect(s.handshakes.length).toBe(0);
  });

  test("a key or token with CR or LF is refused, its value never named, and no handshake is sent", async () => {
    const s = server();
    const err = await refusal(createKeyedSocket({ hosts: [`127.0.0.1:${s.port}`], auth: { a: fixed("tok\r\nx-injected: 1") } })(s.url));
    expect(err.code).toBe("no_credential");
    expect(err.message.includes("x-injected")).toBe(false);
    expect(s.handshakes.length).toBe(0);
  });

  test("a 302 handshake is not followed, and the refusal never names its target", async () => {
    let elsewhere = 0;
    const other = server({ answer: () => (elsewhere++, undefined) });
    const s = server({ answer: () => new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${other.port}/spelled-target` } }) });
    const err = await refusal(createKeyedSocket({ hosts: [`127.0.0.1:${s.port}`, `127.0.0.1:${other.port}`], auth: { a: fixed(KEY) } })(s.url));
    expect(err.code).toBe("redirect_refused");
    expect(err.message.includes("spelled-target")).toBe(false);
    expect(err.message.includes(String(other.port))).toBe(false);
    expect(elsewhere).toBe(0);
    expect(s.handshakes.length).toBe(1);
  });

  test("a 401 handshake is retried once with a newer token; a second 401 is the answer, with its status only", async () => {
    let generation = 1;
    const source = { current: async (): Promise<KeyedToken> => ({ value: `tok-${generation}`, generation }), newer: async (after: number): Promise<KeyedToken | null> => (generation = after + 1, { value: `tok-${generation}`, generation }) };
    const s = server({ answer: (req) => (req.headers.get("authorization") === "Bearer tok-2" ? undefined : new Response("expired", { status: 401 })) });
    const socket = await createKeyedSocket({ hosts: [`127.0.0.1:${s.port}`], auth: { a: { source } } })(s.url);
    expect(s.handshakes.map((h) => h["authorization"])).toEqual(["Bearer tok-1", "Bearer tok-2"]);
    socket.close();

    const never = server({ answer: () => new Response("expired body", { status: 401, headers: { "x-detail": "secret-ish" } }) });
    const err = await refusal(createKeyedSocket({ hosts: [`127.0.0.1:${never.port}`], auth: { a: fixed(KEY) } })(never.url));
    expect(err.code).toBe("refused");
    expect(err.status).toBe(401);
    expect(err.message.includes("expired body") || err.message.includes("secret-ish")).toBe(false);
    expect(never.handshakes.length).toBe(1);
  });

  test("a silent socket past its idle limit ends with 1001 and idle_timeout; a request's own limit is held to 1 s at least", async () => {
    const s = server();
    const socket = await createKeyedSocket({ hosts: [`127.0.0.1:${s.port}`], idleTimeoutMs: 150 })(s.url);
    const started = Date.now();
    const info = await closed(socket);
    expect(info.code).toBe(1001);
    expect(info.error?.code).toBe("idle_timeout");
    expect(Date.now() - started).toBeLessThan(3000);
    expect(socket.send("late")).toBe(false);

    const clamped = await createKeyedSocket({ hosts: [`127.0.0.1:${s.port}`] })(s.url, {}, { idleTimeoutMs: 1 });
    const t0 = Date.now();
    const info2 = await closed(clamped);
    expect(info2.error?.code).toBe("idle_timeout");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
  });

  test("data keeps a socket alive past its idle limit", async () => {
    const s = server({
      onOpen: (ws) => {
        let n = 0;
        const t = setInterval(() => (n++ < 6 ? ws.send(`tick${n}`) : clearInterval(t)), 60);
      },
    });
    const socket = await createKeyedSocket({ hosts: [`127.0.0.1:${s.port}`], idleTimeoutMs: 150 })(s.url);
    const ticks: string[] = [];
    socket.onmessage = (t) => ticks.push(t);
    const info = await closed(socket);
    expect(ticks.length).toBe(6);
    expect(info.error?.code).toBe("idle_timeout");
  });

  test("a message over 16 MiB is refused by send (nothing sent); an incoming one over the limit closes 1009", async () => {
    const s = server({ onOpen: (ws) => setTimeout(() => ws.send("z".repeat(4096)), 50) });
    const socket = await createKeyedSocket({ hosts: [`127.0.0.1:${s.port}`] })(s.url);
    expect(socket.send("x".repeat(MAX_KEYED_SOCKET_MESSAGE_BYTES + 1))).toBe(false);
    socket.close();
    const small = await createKeyedSocket({ hosts: [`127.0.0.1:${s.port}`], maxMessageBytes: 1024 })(s.url);
    const info = await closed(small);
    expect(info.code).toBe(1009);
    expect(info.error?.code).toBe("refused");
    expect(s.got).toEqual([]);
  });

  test("an incoming binary message closes the socket with 1003", async () => {
    const s = server({ onOpen: (ws) => setTimeout(() => ws.send(new Uint8Array([0, 1])), 20) });
    const socket = await createKeyedSocket({ hosts: [`127.0.0.1:${s.port}`] })(s.url);
    const info = await closed(socket);
    expect(info.code).toBe(1003);
    expect(info.error?.code).toBe("refused");
  });

  test("opened for bytes: binary messages and texts go both ways, in their order", async () => {
    const s = server({ onOpen: (ws) => (ws.send(new Uint8Array([0, 255])), ws.send("then text"), ws.send(new Uint8Array(70_000).fill(7))) });
    const socket = await createKeyedSocket({ hosts: [`127.0.0.1:${s.port}`] })(s.url, {}, { bytes: true });
    const got: string[] = [];
    let all!: () => void;
    const three = new Promise<void>((r) => (all = r));
    // The texts' handler comes first: the bytes that came before the text still come before it.
    socket.onmessage = (t) => got.push(t);
    await Bun.sleep(30);
    expect(got).toEqual([]);
    socket.onbytes = (b) => { got.push(`${b.length}:${b[0]}`); if (got.length === 3) all(); };
    await three;
    expect(got).toEqual(["2:0", "then text", "70000:7"]);
    expect([socket.sendBytes(new Uint8Array(3)), socket.sendBytes(new Uint8Array(MAX_KEYED_SOCKET_MESSAGE_BYTES + 1))]).toEqual([true, false]);
    const plain = await createKeyedSocket({ hosts: [`127.0.0.1:${s.port}`] })(server().url.replace(/:\d+\//, `:${s.port}/`));
    expect(plain.sendBytes(new Uint8Array(3))).toBe(false);
    socket.close();
    plain.close();
  });

  test("held back, nothing arrives until it goes on; its close comes through all the same", async () => {
    const s = server();
    const socket = await createKeyedSocket({ hosts: [`127.0.0.1:${s.port}`] })(s.url);
    const got: string[] = [];
    socket.onmessage = (t) => got.push(t);
    socket.pause();
    socket.send("one");
    await Bun.sleep(50);
    expect(got).toEqual([]);
    socket.resume();
    await Bun.sleep(50);
    expect([got, socket.waiting]).toEqual([["echo:3"], 0]);
    socket.pause();
    const end = closed(socket);
    socket.close();
    expect((await end).code).toBe(1000);
  });

  test("a socket that was open as long as one may be closes saying so, and that isn't an error", async () => {
    const s = server();
    const socket = await createKeyedSocket({ hosts: [`127.0.0.1:${s.port}`], maxLifetimeMs: 60 })(s.url);
    expect(await closed(socket)).toEqual({ code: 1001, reason: "time", time: true });
  });

  test("a message and a close that arrive before the handlers are set are delivered when they are", async () => {
    const s = server({ onOpen: (ws) => (ws.send("first"), ws.close(4000)) });
    const socket = await createKeyedSocket({ hosts: [`127.0.0.1:${s.port}`] })(s.url);
    await Bun.sleep(100);
    const got: string[] = [];
    socket.onmessage = (t) => got.push(t);
    const info = await closed(socket);
    expect(got).toEqual(["first"]);
    expect(info.code).toBe(4000);
  });

  test("a handshake never answered ends as idle_timeout; an abort ends the open as aborted", async () => {
    const s = server({ answer: () => new Promise<Response>(() => {}) });
    expect((await refusal(createKeyedSocket({ hosts: [`127.0.0.1:${s.port}`], idleTimeoutMs: 200 })(s.url))).code).toBe("idle_timeout");
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    expect((await refusal(createKeyedSocket({ hosts: [`127.0.0.1:${s.port}`] })(s.url, { signal: controller.signal }))).code).toBe("aborted");
  });

  test("auth entries: the only one by default, a named one, none with false; several without a name are refused", async () => {
    const s = server();
    const two = createKeyedSocket({ hosts: [`127.0.0.1:${s.port}`], auth: { a: fixed("ka"), b: fixed("kb", { header: "x-api-key" }) } });
    expect((await refusal(two(s.url))).code).toBe("ambiguous_auth");
    expect((await refusal(two(s.url, {}, { auth: "c" }))).code).toBe("unknown_auth");
    (await two(s.url, {}, { auth: "b" })).close();
    (await two(s.url, {}, { auth: false })).close();
    expect(s.handshakes.map((h) => [h["authorization"], h["x-api-key"]])).toEqual([
      [undefined, "kb"],
      [undefined, undefined],
    ]);
  });
});
