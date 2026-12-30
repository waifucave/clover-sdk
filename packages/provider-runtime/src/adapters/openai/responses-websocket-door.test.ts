// The Responses WebSocket mode for a model plugin's adapter (2026-12-11): a family adapter run keyless on the keyed
// fetch (`modelAdapterFromProviderAdapter`) opens its socket through the plugin's keyed socket (the door), and the
// Codex (ChatGPT sign-in) and Azure (preview surface) adapters take the mode. Everything runs against ONE loopback
// fake that speaks both the HTTP stream and the socket; the provider hosts (`chatgpt.com`, `<resource>.openai.azure.com`)
// are reached only through the keyed fetch's and keyed socket's seams, which send them to that fake.
//
// Nothing here proves the mode against a real ChatGPT account or Azure resource.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import os from "node:os";
import { connect as netConnect, type Socket } from "node:net";
import { loadCatalog, modelPluginForProvider } from "@waifucave/clover-provider-catalog";
import { createKeyedFetch } from "../../adapter-interface/keyed-fetch.ts";
import { createKeyedSocket } from "../../adapter-interface/keyed-socket.ts";
import { modelAdapterFromProviderAdapter } from "../../adapter-interface/keyed-bridge.ts";
import { familyModelAdapter } from "../../adapter-interface/plugin-handlers.ts";
import { KeyedFetchError, type KeyedAuthEntry, type KeyPlacement } from "../../adapter-interface/keyed-rules.ts";
import type { AdapterContext, ModelAdapter } from "../../adapter-interface/types.ts";
import type { WsConnect } from "../../adapter-interface/ws-client.ts";
import { foldProviderStream } from "../../stream-assembler.ts";
import type { ConnectionProfile, ProviderAdapter, ProviderEvent, ProviderMessageLike, TurnRequest } from "../../types.ts";
import { createAzureOpenAIAdapter } from "./azure.ts";
import { CODEX } from "./codex-config.ts";
import { createCodexOauthAdapter } from "./codex-oauth.ts";
import { QuotaManager } from "./quota.ts";
import { closeResponsesWebSockets, responsesSocketStateForTest, type ResponsesWebSocketOptions } from "./responses-websocket.ts";
import { FAST_RETRY, descriptor, testContext } from "./testing.ts";
import { createMemoryCredentialStore } from "../../credentials/memory.ts";

const TOKEN = "dummy-door-token-0001";
const CODEX_BASE = "https://chatgpt.com/backend-api/codex";
const AZURE_BASE = "https://myres.openai.azure.com";

// --- the fake ------------------------------------------------------------------------------------------------

interface Handshake {
  target: string;
  headers: Record<string, string>;
}
interface Request {
  transport: "http" | "ws";
  path: string;
  /** Exactly as sent. */
  text: string;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

interface FakeOptions {
  /** How the n-th (1-based) upgrade is answered: a status, or `undefined` to upgrade. */
  handshake?: (n: number) => number | undefined;
  requiredBeta?: string;
  notFoundAlways?: boolean;
  /** A shared log the fake writes `frame` into when it takes a socket request (an order check). */
  log?: string[];
  /** When set, a handshake or HTTP request whose authorization is not `Bearer <this>` is answered 401. */
  acceptToken?: () => string;
  /** A socket request is answered with its first three events (through the text delta) and then held, never finished. */
  hold?: boolean;
}

function events(id: string, text: string): Array<Record<string, unknown>> {
  const item = { id: "msg_0", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] };
  return [
    { type: "response.created", response: { id, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
    { type: "response.output_text.delta", item_id: "msg_0", output_index: 0, content_index: 0, delta: text },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id, status: "completed", output: [item], usage: { input_tokens: 10, output_tokens: 5 } } },
  ];
}

function startFake(opts: FakeOptions = {}) {
  const handshakes: Handshake[] = [];
  const requests: Request[] = [];
  let responses = 0;
  let closes = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, srv) {
      const url = new URL(req.url);
      const headers = Object.fromEntries(req.headers.entries());
      if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        handshakes.push({ target: `${url.pathname}${url.search}`, headers });
        const status = opts.acceptToken !== undefined && req.headers.get("authorization") !== `Bearer ${opts.acceptToken()}` ? 401 : opts.handshake?.(handshakes.length);
        if (status !== undefined) return new Response("refused", { status });
        if (opts.requiredBeta !== undefined && req.headers.get("openai-beta") !== opts.requiredBeta) return new Response("beta header", { status: 400 });
        if (srv.upgrade(req, { data: { last: undefined, path: url.pathname, headers } as never })) return undefined;
        return new Response("upgrade failed", { status: 400 });
      }
      const text = await req.text();
      if (opts.acceptToken !== undefined && req.headers.get("authorization") !== `Bearer ${opts.acceptToken()}`) return new Response("expired", { status: 401 });
      requests.push({ transport: "http", path: `${url.pathname}${url.search}`, text, body: JSON.parse(text) as Record<string, unknown>, headers });
      const sse = events(`resp_http_${++responses}`, "Hello.")
        .map((e) => `event: ${String(e["type"])}\ndata: ${JSON.stringify(e)}\n\n`)
        .join("");
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    },
    websocket: {
      close() {
        closes++;
      },
      message(ws, raw) {
        const conn = ws.data as unknown as { last: string | undefined; path: string; headers: Record<string, string> };
        const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
        const body = JSON.parse(text) as Record<string, unknown>;
        requests.push({ transport: "ws", path: conn.path, text, body, headers: conn.headers });
        opts.log?.push("frame");
        const previous = body["previous_response_id"];
        if (typeof previous === "string" && (opts.notFoundAlways === true || previous !== conn.last)) {
          ws.send(JSON.stringify({ type: "error", status: 400, error: { type: "invalid_request_error", code: "previous_response_not_found", message: "not found", param: "previous_response_id" } }));
          return;
        }
        const id = `resp_ws_${++responses}`;
        if (opts.hold === true) {
          for (const e of events(id, "Hello.").slice(0, 3)) ws.send(JSON.stringify(e));
          return;
        }
        for (const e of events(id, "Hello.")) ws.send(JSON.stringify(e));
        conn.last = id;
      },
    },
  });
  stops.push(() => server.stop(true));
  return { port: server.port as number, handshakes, requests, closes: () => closes, ws: () => requests.filter((r) => r.transport === "ws"), http: () => requests.filter((r) => r.transport === "http") };
}
type Fake = ReturnType<typeof startFake>;

const stops: Array<() => void> = [];
afterEach(() => {
  closeResponsesWebSockets();
  for (const stop of stops.splice(0)) stop();
});

// --- the plugin's keyed doors, pointed at the fake -----------------------------------------------------------

function entry(placement?: KeyPlacement): KeyedAuthEntry {
  return { source: { current: async () => ({ value: TOKEN, generation: 1 }), newer: async () => null }, ...(placement !== undefined ? { placement } : {}) };
}

/** The plugin's context: its keyed fetch and (unless `socket: false`) keyed socket, both delivering to the fake. */
function pluginContext(fake: Fake, connection: ConnectionProfile, o: { host: string; auth: string; placement?: KeyPlacement; socket?: boolean }): AdapterContext {
  const auth = { [o.auth]: entry(o.placement) };
  const toFake: WsConnect = () =>
    new Promise<Socket>((resolve, reject) => {
      const sock = netConnect({ host: "127.0.0.1", port: fake.port }, () => resolve(sock));
      sock.once("error", reject);
    });
  return {
    connection,
    stallTimeoutMs: 5000,
    log: () => {},
    fetch: createKeyedFetch({
      hosts: [o.host],
      auth,
      fetch: (url, init) => {
        const u = new URL(url);
        return fetch(`http://127.0.0.1:${fake.port}${u.pathname}${u.search}`, init);
      },
    }),
    ...(o.socket === false ? {} : { socket: createKeyedSocket({ hosts: [o.host], auth, connect: toFake }) }),
  };
}

const CODEX_CONNECTION: ConnectionProfile = { providerId: "codex-oauth", account: "acct-dummy" };

function codexPlugin(over: { websocket?: ResponsesWebSocketOptions; quota?: QuotaManager } = {}): ModelAdapter {
  const family = createCodexOauthAdapter({
    generatedBaseUrl: CODEX_BASE,
    retry: { ...FAST_RETRY, maxRetries: 0 },
    descriptors: (model) => descriptor({ key: `codex-oauth/${model}` }),
    websocket: over.websocket ?? { rows: (id) => (id === "codex-oauth" ? { api: CODEX_BASE } : undefined) },
    ...(over.quota !== undefined ? { quota: over.quota } : {}),
  });
  return modelAdapterFromProviderAdapter(family, { auth: { name: "codex", material: "oauth" } });
}

function codexContext(fake: Fake, socket = true): AdapterContext {
  return pluginContext(fake, CODEX_CONNECTION, { host: "chatgpt.com", auth: "codex", socket });
}

/** One turn as the engine runs it: stream, fold, append the assistant message, then the next user message. */
async function turn(adapter: ModelAdapter, ctx: AdapterContext, history: ProviderMessageLike[], model = "gpt-5-codex", cacheKey = "conv-door"): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const e of adapter.streamTurn({ model, messages: history, cacheKey } as TurnRequest, ctx)) out.push(e);
  const folded = await foldProviderStream(
    (async function* () {
      yield* out;
    })(),
  );
  history.push({ role: "assistant", content: (folded.content ?? folded.text ?? "") as ProviderMessageLike["content"] });
  history.push({ role: "user", content: `next ${history.length}` });
  return out;
}

const errorsOf = (events: ProviderEvent[]): ProviderEvent[] => events.filter((e) => e.type === "error");

// --- rows ----------------------------------------------------------------------------------------------------

describe("a plugin's Responses turns through the socket door", () => {
  test("a partial address change keeps the delta; losing all original addresses starts a new socket with full history", async () => {
    const fake = startFake();
    const adapter = codexPlugin();
    const history: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    let addresses = ["192.0.2.1", "192.0.2.3"];
    const interfaces = spyOn(os, "networkInterfaces").mockImplementation(() => ({
      wifi: addresses.map(address => ({ address, family: "IPv4" as const, internal: false, netmask: "255.255.255.0", cidr: null, mac: "00:00:00:00:00:00" })),
    }));
    try {
      expect(errorsOf(await turn(adapter, codexContext(fake), history))).toEqual([]);
      addresses = ["192.0.2.1", "192.0.2.2"];
      expect(errorsOf(await turn(adapter, codexContext(fake), history))).toEqual([]);
      expect(fake.handshakes).toHaveLength(1);
      expect(fake.ws()[1]!.body["previous_response_id"]).toBe("resp_ws_1");
      addresses = ["192.0.2.2"];
      expect(errorsOf(await turn(adapter, codexContext(fake), history))).toEqual([]);
      expect(fake.handshakes).toHaveLength(2);
      expect(fake.ws()[2]!.body["previous_response_id"]).toBeUndefined();
      expect(fake.ws()[2]!.body["input"]).toHaveLength(5);
    } finally {
      interfaces.mockRestore();
    }
  });

  test("two plugin turns of one conversation share ONE socket, and the second chains (the per-call placeholder is not the socket's identity)", async () => {
    const fake = startFake();
    const adapter = codexPlugin();
    const history: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    expect(errorsOf(await turn(adapter, codexContext(fake), history))).toEqual([]);
    expect(errorsOf(await turn(adapter, codexContext(fake), history))).toEqual([]);
    expect(fake.handshakes.length).toBe(1);
    expect(fake.http()).toHaveLength(0);
    const [first, second] = fake.ws();
    expect(first!.body["previous_response_id"]).toBeUndefined();
    expect(second!.body["previous_response_id"]).toBe("resp_ws_1");
    expect(second!.body["input"]).toEqual([{ type: "message", role: "user", content: [{ type: "input_text", text: "next 2" }] }]);
  });

  test("0.0.154: over the socket too, a Codex subagent goes under its main conversation and asks for no cache life", async () => {
    const fake = startFake();
    const adapter = modelAdapterFromProviderAdapter(
      createCodexOauthAdapter({
        generatedBaseUrl: CODEX_BASE,
        descriptors: (model) => ({ ...descriptor({ key: `codex-oauth/${model}` }), promptCacheKey: { value: true, source: "official-doc", confidence: "declared" } }),
        websocket: { rows: (id) => (id === "codex-oauth" ? { api: CODEX_BASE } : undefined) },
      }),
      { auth: { name: "codex", material: "oauth" } },
    );
    const req: TurnRequest = { model: "gpt-5-codex", messages: [{ role: "user", content: "start" }], cacheKey: "conv-door:agent-1", cacheSession: "conv-door", promptCacheOption: "12h" };
    for await (const _event of adapter.streamTurn(req, codexContext(fake))) void _event;
    const { headers, body } = fake.ws()[0]!;
    expect([headers["session-id"], headers["thread-id"], body["prompt_cache_key"]]).toEqual(["conv-door", "conv-door:agent-1", "conv-door"]);
    expect(body).not.toHaveProperty("prompt_cache_options");
  });

  test("a Codex turn sends responses_websockets=2026-02-06 on the handshake, and its HTTP request keeps responses=experimental", async () => {
    const fake = startFake({ requiredBeta: "responses_websockets=2026-02-06" });
    const adapter = codexPlugin();
    const history: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    expect(errorsOf(await turn(adapter, codexContext(fake), history))).toEqual([]);
    expect(fake.handshakes[0]!.headers["openai-beta"]).toBe(CODEX.socketHeaders["OpenAI-Beta"]!);
    expect(fake.handshakes[0]!.target).toBe("/backend-api/codex/responses");
    expect(fake.ws()).toHaveLength(1);
    // The same conversation with the socket turned off: its HTTP request carries the HTTP value.
    closeResponsesWebSockets();
    await turn(codexPlugin({ websocket: { enabled: false } }), codexContext(fake), [{ role: "user", content: "start" }], "gpt-5-codex", "conv-http");
    expect(fake.http()[0]!.headers["openai-beta"]).toBe("responses=experimental");
  });

  test("the handshake carries the key in the entry's header only, and no credential placeholder anywhere", async () => {
    const fake = startFake();
    await turn(codexPlugin(), codexContext(fake), [{ role: "user", content: "start" }]);
    const h = fake.handshakes[0]!;
    expect(h.headers["authorization"]).toBe(`Bearer ${TOKEN}`);
    expect(Object.entries(h.headers).filter(([name, value]) => name !== "authorization" && value.includes(TOKEN))).toEqual([]);
    expect(JSON.stringify(h)).not.toContain("clover-keyed-");
    expect(fake.ws()[0]!.text).not.toContain(TOKEN);
    expect(fake.ws()[0]!.text).not.toContain("clover-keyed-");
    // The frame carries no `stream` (the socket's request is the HTTP body without it).
    expect(fake.ws()[0]!.body["type"]).toBe("response.create");
  });

  test("a Codex conversation whose handshake is refused sends byte-identical HTTP to an HTTP-only run", async () => {
    const refusing = startFake({ handshake: () => 426 });
    const history: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    await turn(codexPlugin(), codexContext(refusing), history, "gpt-5-codex", "conv-same");
    await turn(codexPlugin(), codexContext(refusing), history, "gpt-5-codex", "conv-same");
    expect(refusing.handshakes.length).toBe(1);
    closeResponsesWebSockets();
    const plain = startFake();
    const again: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    await turn(codexPlugin({ websocket: { enabled: false } }), codexContext(plain), again, "gpt-5-codex", "conv-same");
    await turn(codexPlugin({ websocket: { enabled: false } }), codexContext(plain), again, "gpt-5-codex", "conv-same");
    expect(plain.handshakes.length).toBe(0);
    const strip = (r: Request) => {
      const { host: _h, ...headers } = r.headers;
      return { path: r.path, text: r.text, headers };
    };
    expect(refusing.http().map(strip)).toEqual(plain.http().map(strip));
    expect(refusing.http()).toHaveLength(2);
  });

  test("Codex's quota wait runs before a socket turn", async () => {
    const log: string[] = [];
    let clock = 1_000_000;
    const quota = new QuotaManager({
      now: () => clock,
      sleep: async (ms) => {
        log.push("wait");
        clock += ms;
      },
    });
    quota.noteRateLimit(5_000);
    const fake = startFake({ log });
    expect(errorsOf(await turn(codexPlugin({ quota }), codexContext(fake), [{ role: "user", content: "start" }]))).toEqual([]);
    expect(fake.ws()).toHaveLength(1);
    expect(log).toEqual(["wait", "frame"]);
  });

  test("an interrupt mid-stream over the socket door closes the socket, and the server sees the close", async () => {
    const fake = startFake({ hold: true });
    const controller = new AbortController();
    const seen: ProviderEvent[] = [];
    const stream = codexPlugin().streamTurn({ model: "gpt-5-codex", messages: [{ role: "user", content: "start" }], cacheKey: "conv-interrupt", signal: controller.signal } as TurnRequest, codexContext(fake));
    let abortedAt = 0;
    for await (const event of stream) {
      seen.push(event);
      if (event.type === "text_delta" && abortedAt === 0) {
        abortedAt = Date.now();
        controller.abort();
      }
    }
    expect(abortedAt).toBeGreaterThan(0);
    expect(Date.now() - abortedAt).toBeLessThan(2000);
    expect(fake.handshakes.length).toBe(1);
    expect(fake.ws()).toHaveLength(1);
    const last = seen[seen.length - 1]!;
    expect(last.type).toBe("error");
    expect((last as Extract<ProviderEvent, { type: "error" }>).error.code).toBe("aborted");
    for (let i = 0; i < 200 && fake.closes() === 0; i++) await Bun.sleep(10);
    expect(fake.closes()).toBe(1);
  });

  test("a session without the door sends every turn over HTTP", async () => {
    const fake = startFake();
    const adapter = codexPlugin();
    const history: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    await turn(adapter, codexContext(fake, false), history);
    await turn(adapter, codexContext(fake, false), history);
    expect(fake.handshakes.length).toBe(0);
    expect(fake.http()).toHaveLength(2);
  });

  test("websocket.enabled false keeps a plugin's turns on HTTP although the door is there", async () => {
    const fake = startFake();
    const adapter = codexPlugin({ websocket: { enabled: false, rows: (id) => (id === "codex-oauth" ? { api: CODEX_BASE } : undefined) } });
    await turn(adapter, codexContext(fake), [{ role: "user", content: "start" }]);
    expect(fake.handshakes.length).toBe(0);
    expect(fake.http()).toHaveLength(1);
  });

  test("a request over the socket's 16 MiB limit runs over HTTP", async () => {
    const fake = startFake();
    const events = await turn(codexPlugin(), codexContext(fake), [{ role: "user", content: "x".repeat(16 * 1024 * 1024 + 16) }]);
    expect(errorsOf(events)).toEqual([]);
    expect(fake.handshakes.length).toBe(1);
    expect(fake.ws()).toHaveLength(0);
    expect(fake.http()).toHaveLength(1);
  });

  test("two previous_response_not_found in a row stop chaining the conversation; it stays on the socket with whole inputs", async () => {
    const fake = startFake({ notFoundAlways: true });
    const adapter = codexPlugin();
    const history: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    for (let i = 0; i < 4; i++) expect(errorsOf(await turn(adapter, codexContext(fake), history))).toEqual([]);
    // Turn 1 full; turns 2 and 3 chained, refused, resent whole; turn 4 whole at once.
    expect(fake.ws().map((r) => typeof r.body["previous_response_id"] === "string")).toEqual([false, true, false, true, false, false]);
    expect(fake.http()).toHaveLength(0);
    expect(fake.handshakes.length).toBe(1);
    expect(responsesSocketStateForTest().find((s) => s.key.includes("conv-door"))?.noChain).toBe(true);
  });

  test("a 401 handshake sends that turn over HTTP and the next turn opens the socket again with the refreshed token", async () => {
    // The stored token is stale: the socket's own retry finds no newer one yet; the HTTP 401 that follows renews it.
    let generation = 1;
    let asks = 0;
    const source = {
      current: async () => ({ value: `tok-${generation}`, generation }),
      newer: async (after: number) => (++asks === 1 ? null : ((generation = after + 1), { value: `tok-${generation}`, generation })),
    };
    const fake = startFake({ acceptToken: () => "tok-2" });
    const toFake: WsConnect = () =>
      new Promise<Socket>((resolve, reject) => {
        const sock = netConnect({ host: "127.0.0.1", port: fake.port }, () => resolve(sock));
        sock.once("error", reject);
      });
    const auth = { codex: { source } };
    const ctx = (): AdapterContext => ({
      connection: CODEX_CONNECTION,
      stallTimeoutMs: 5000,
      log: () => {},
      fetch: createKeyedFetch({ hosts: ["chatgpt.com"], auth, fetch: (url, init) => fetch(`http://127.0.0.1:${fake.port}${new URL(url).pathname}`, init) }),
      socket: createKeyedSocket({ hosts: ["chatgpt.com"], auth, connect: toFake }),
    });
    const adapter = codexPlugin();
    const history: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    expect(errorsOf(await turn(adapter, ctx(), history))).toEqual([]);
    expect(fake.handshakes.map((h) => h.headers["authorization"])).toEqual(["Bearer tok-1"]);
    expect(fake.http()).toHaveLength(1);
    expect(fake.ws()).toHaveLength(0);
    expect(errorsOf(await turn(adapter, ctx(), history))).toEqual([]);
    expect(fake.handshakes.map((h) => h.headers["authorization"])).toEqual(["Bearer tok-1", "Bearer tok-2"]);
    expect(fake.ws()).toHaveLength(1);
    expect(fake.http()).toHaveLength(1);
    expect(responsesSocketStateForTest().find((s) => s.key.includes("conv-door"))?.httpOnly).toBe(false);
  });

  test("two refused handshakes for one provider and URL skip the socket there for other conversations", async () => {
    const fake = startFake({ handshake: () => 426 });
    const adapter = codexPlugin();
    for (const conv of ["c1", "c2", "c3"]) await turn(adapter, codexContext(fake), [{ role: "user", content: "start" }], "gpt-5-codex", conv);
    expect(fake.handshakes.length).toBe(2);
    expect(fake.http()).toHaveLength(3);
  });

  test("through a plugin's socket too, a lost network keeps no other conversation off it", async () => {
    const fake = startFake();
    const ctx = codexContext(fake);
    let tries = 0;
    const flaky: AdapterContext = { ...ctx, socket: (url, init, options) => (++tries <= 2 ? Promise.reject(new KeyedFetchError("network", "the socket failed in transport")) : ctx.socket!(url, init, options)) };
    const adapter = codexPlugin();
    for (const conv of ["c1", "c2", "c3"]) await turn(adapter, flaky, [{ role: "user", content: "start" }], "gpt-5-codex", conv);
    expect([tries, fake.handshakes.length, fake.http().length, fake.ws().length]).toEqual([3, 1, 2, 1]);
  });

  test("a plugin built with websocket enabled false (familyModelAdapter) runs every turn over HTTP although the door is there", async () => {
    const fake = startFake();
    const { entry: e, file } = modelPluginForProvider(loadCatalog(), "codex-oauth");
    const adapter = familyModelAdapter({ pluginId: "test/model-codex", entry: { ...e, auth: [{ method: "oauth-pkce" }] }, catalogFile: file, credential: { keyed: { name: "codex", material: "oauth" } }, codexOriginator: "clover", websocket: { enabled: false } });
    const model = loadCatalog().models.find((m) => m.providerId === "codex-oauth" && (m as { variant?: unknown }).variant === undefined)!;
    await turn(adapter, codexContext(fake), [{ role: "user", content: "start" }], model.upstreamId);
    expect(fake.handshakes.length).toBe(0);
    expect(fake.http()).toHaveLength(1);
  });

  test("a plugin built from the codex-oauth row (familyModelAdapter) takes the socket: the row's mode crosses the plugin catalog", async () => {
    const fake = startFake();
    const { entry: e, file } = modelPluginForProvider(loadCatalog(), "codex-oauth");
    const adapter = familyModelAdapter({ pluginId: "test/model-codex", entry: { ...e, auth: [{ method: "oauth-pkce" }] }, catalogFile: file, credential: { keyed: { name: "codex", material: "oauth" } }, codexOriginator: "clover" });
    const model = loadCatalog().models.find((m) => m.providerId === "codex-oauth" && (m as { variant?: unknown }).variant === undefined)!;
    const history: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    expect(errorsOf(await turn(adapter, codexContext(fake), history, model.upstreamId))).toEqual([]);
    expect(errorsOf(await turn(adapter, codexContext(fake), history, model.upstreamId))).toEqual([]);
    expect(fake.handshakes.length).toBe(1);
    expect(fake.ws()[1]!.body["previous_response_id"]).toBe("resp_ws_1");
  });
});

describe("Codex without a plugin (the platform WebSocket)", () => {
  test("a direct Codex turn opens its socket with the socket beta value and chains its second turn", async () => {
    const fake = startFake({ requiredBeta: "responses_websockets=2026-02-06" });
    const base = `http://127.0.0.1:${fake.port}/backend-api/codex`;
    const adapter = createCodexOauthAdapter({
      generatedBaseUrl: base,
      retry: { ...FAST_RETRY, maxRetries: 0 },
      descriptors: (model) => descriptor({ key: `codex-oauth/${model}` }),
      websocket: { rows: (id) => (id === "codex-oauth" ? { api: base } : undefined) },
    });
    const ref = { kind: "keychain" as const, account: "codex-oauth:acct-dummy" };
    const ctx = { ...testContext({ providerId: "codex-oauth" }), credentials: createMemoryCredentialStore([[ref, { kind: "oauth", accessToken: TOKEN, accountId: "acct-dummy", expiresAt: Date.now() + 3_600_000 }]]), authRef: ref };
    const history: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    for (let i = 0; i < 2; i++) {
      const out: ProviderEvent[] = [];
      for await (const e of adapter.streamTurn({ model: "gpt-5-codex", messages: history, cacheKey: "conv-direct" }, ctx)) out.push(e);
      expect(errorsOf(out)).toEqual([]);
      history.push({ role: "assistant", content: "Hello." }, { role: "user", content: `next ${i}` });
    }
    expect(fake.handshakes.length).toBe(1);
    expect(fake.handshakes[0]!.headers["openai-beta"]).toBe("responses_websockets=2026-02-06");
    expect(fake.handshakes[0]!.headers["authorization"]).toBe(`Bearer ${TOKEN}`);
    expect(fake.ws()[1]!.body["previous_response_id"]).toBe("resp_ws_1");
    expect(fake.http()).toHaveLength(0);
  });
});

describe("Azure's preview surface through the socket door", () => {
  const connection: ConnectionProfile = { providerId: "azure-openai", baseUrl: AZURE_BASE, apiVersion: "preview" };
  function azurePlugin(websocket: ResponsesWebSocketOptions = { rows: (id) => (id === "azure-openai" ? { userEndpoint: true } : undefined) }): ModelAdapter {
    const family: ProviderAdapter = createAzureOpenAIAdapter({ retry: { ...FAST_RETRY, maxRetries: 0 }, descriptors: (model) => descriptor({ key: `azure-openai/${model}` }), websocket });
    return modelAdapterFromProviderAdapter(family, { auth: { name: "azure", material: "api-key" } });
  }
  const azureContext = (fake: Fake): AdapterContext => pluginContext(fake, connection, { host: "myres.openai.azure.com", auth: "azure", placement: { header: "api-key" } });

  test("an Azure preview turn goes to wss://<resource>/openai/v1/responses?api-version=preview with api-key, and chains", async () => {
    const fake = startFake();
    const adapter = azurePlugin();
    const history: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    expect(errorsOf(await turn(adapter, azureContext(fake), history, "gpt-5"))).toEqual([]);
    expect(errorsOf(await turn(adapter, azureContext(fake), history, "gpt-5"))).toEqual([]);
    expect(fake.handshakes.length).toBe(1);
    const h = fake.handshakes[0]!;
    expect(h.target).toBe("/openai/v1/responses?api-version=preview");
    expect(h.headers["host"]).toBe("myres.openai.azure.com");
    expect(h.headers["api-key"]).toBe(TOKEN);
    expect(h.headers["authorization"]).toBeUndefined();
    expect(fake.ws()[1]!.body["previous_response_id"]).toBe("resp_ws_1");
    expect(fake.http()).toHaveLength(0);
  });

  test("an Azure preview turn at a local endpoint never opens a socket (only a remote https endpoint takes one)", async () => {
    const fake = startFake();
    const local: ConnectionProfile = { providerId: "azure-openai", baseUrl: `http://127.0.0.1:${fake.port}`, apiVersion: "preview", local: true };
    const ctx = pluginContext(fake, local, { host: `127.0.0.1:${fake.port}`, auth: "azure", placement: { header: "api-key" } });
    const out: ProviderEvent[] = [];
    for await (const e of azurePlugin().streamTurn({ model: "gpt-5", messages: [{ role: "user", content: "hi" }], cacheKey: "c" } as TurnRequest, ctx)) out.push(e);
    expect(errorsOf(out)).toEqual([]);
    expect(fake.handshakes.length).toBe(0);
    expect(fake.http()).toHaveLength(1);
  });

  test("an Azure turn on the classic deployment path never opens a socket", async () => {
    const fake = startFake();
    const classic: ConnectionProfile = { ...connection, apiVersion: "2024-10-21", deployment: "dep" };
    const ctx = pluginContext(fake, classic, { host: "myres.openai.azure.com", auth: "azure", placement: { header: "api-key" } });
    const out: ProviderEvent[] = [];
    for await (const e of azurePlugin().streamTurn({ model: "gpt-5", messages: [{ role: "user", content: "hi" }], cacheKey: "c" } as TurnRequest, ctx)) out.push(e);
    expect(fake.handshakes.length).toBe(0);
  });
});
