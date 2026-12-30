// The Responses WebSocket mode with `previous_response_id` continuity, against a LOOPBACK fake that
// implements the documented semantics (developers.openai.com "WebSocket Mode", docs.x.ai "WebSocket mode"):
// `response.create` frames, the same events as the HTTP stream, a connection-local cache of the last
// response (store false), `previous_response_not_found` on a miss, eviction on a failed turn, the
// connection limit, one response at a time per connection (queued), and a refused upgrade (426).
//
// Nothing here can prove the mode against a real account: the fake is written from the documents.
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { loadCatalog } from "@waifucave/clover-provider-catalog";
import { foldProviderStream } from "../../stream-assembler.ts";
import { runWithProviderTransport } from "../../http.ts";
import type { ProviderAdapter, ProviderContext, ProviderEvent, ProviderMessageLike, TurnRequest } from "../../types.ts";
import { createResponsesAdapter, type ResponsesAdapterOptions } from "./responses.ts";
import { createShippedAdapters } from "../index.ts";
import { closeResponsesWebSockets, responsesSocketStateForTest } from "./responses-websocket.ts";
import { FAST_RETRY, collect, descriptor, testContext } from "./testing.ts";

// --- the fake ---------------------------------------------------------------------------------------------

type Out = { type: "text"; text: string } | { type: "call"; name: string; args: string } | { type: "reasoning"; enc: string };
/** One generation: its outputs, or a failure the socket reports, or a drop after `response.created`. */
type Step = { out: Out[]; failOnSocket?: boolean; invalidOnSocket?: boolean; dropAfterCreated?: boolean; hold?: boolean; silentOnSocket?: boolean; failedOnSocket?: string; closeOnSocket?: boolean; httpStatus?: number };

interface Recorded {
  transport: "http" | "ws";
  conn: number;
  body: Record<string, unknown>;
  /** Bytes the client uploaded for this request: the HTTP body or the socket frame. */
  bytes: number;
  /** For a generation: the whole context the server answered from (its cache plus the input). */
  context?: unknown[];
}

interface Fake {
  base: string;
  recorded: Recorded[];
  upgrades: number;
  closes: number;
  /** Forget every connection's cache (what a server restart behind the same socket would look like). */
  forgetCaches(): void;
  /** Send the connection-limit notice on every open socket and close it. */
  limitAll(): void;
  release(): void;
  stop(): void;
}

interface ConnState {
  id: number;
  last: { id: string; context: unknown[]; output: unknown[] } | undefined;
  queue: Promise<void>;
}

function itemsFor(outs: Out[]): unknown[] {
  return outs.map((o, i) =>
    o.type === "text"
      ? { id: `msg_${i}`, type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: o.text, annotations: [] }] }
      : o.type === "call"
        ? { id: `fc_${i}`, type: "function_call", status: "completed", call_id: `call_${i}_${o.name}_${o.args.length}`, name: o.name, arguments: o.args }
        : { id: `rs_${i}`, type: "reasoning", summary: [], encrypted_content: o.enc },
  );
}

function eventsFor(id: string, outs: Out[]): Array<Record<string, unknown>> {
  const items = itemsFor(outs) as Array<Record<string, unknown>>;
  const events: Array<Record<string, unknown>> = [{ type: "response.created", response: { id, status: "in_progress", output: [] } }];
  items.forEach((item, i) => {
    const o = outs[i]!;
    if (o.type === "text") {
      events.push({ type: "response.output_item.added", output_index: i, item: { ...item, status: "in_progress", content: [] } });
      events.push({ type: "response.output_text.delta", item_id: item.id, output_index: i, content_index: 0, delta: o.text });
    } else if (o.type === "call") {
      events.push({ type: "response.output_item.added", output_index: i, item: { ...item, status: "in_progress", arguments: "" } });
      events.push({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: i, delta: o.args });
    } else {
      events.push({ type: "response.output_item.added", output_index: i, item: { id: item.id, type: "reasoning", summary: [] } });
    }
    events.push({ type: "response.output_item.done", output_index: i, item });
  });
  events.push({ type: "response.completed", response: { id, status: "completed", output: items, usage: { input_tokens: 10, output_tokens: 5 } } });
  return events;
}

function startFake(opts: { refuse?: boolean; upgradeStatus?: (n: number) => number | undefined; hangUpgrade?: boolean; redirectUpgradeTo?: () => string; script: (n: number) => Step }): Fake {
  const recorded: Recorded[] = [];
  const sockets = new Set<{ ws: { send(s: string): void; close(): void }; state: ConnState }>();
  let generations = 0;
  let responses = 0;
  let conns = 0;
  let upgrades = 0;
  let closes = 0;
  let releaseHold: (() => void) | undefined;
  const nextStep = (): Step => opts.script(generations++);

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname !== "/v1/responses") return new Response("not found", { status: 404 });
      if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        upgrades++;
        if (opts.refuse === true) return new Response("upgrade required", { status: 426 });
        const refusal = opts.upgradeStatus?.(upgrades);
        if (refusal !== undefined) return new Response("no", { status: refusal });
        // A handshake that never completes: the upgrade request is never answered.
        if (opts.hangUpgrade === true) return new Promise<Response>(() => {});
        if (opts.redirectUpgradeTo !== undefined) return new Response(null, { status: 307, headers: { location: opts.redirectUpgradeTo() } });
        // The handshake carries the request's own credential header (a dummy value here).
        if (req.headers.get("authorization") !== "Bearer test-key-openai-0000") return new Response("no key", { status: 401 });
        const state: ConnState = { id: ++conns, last: undefined, queue: Promise.resolve() };
        if (srv.upgrade(req, { data: state as never })) return undefined;
        return new Response("upgrade failed", { status: 400 });
      }
      const text = await req.text();
      const body = JSON.parse(text) as Record<string, unknown>;
      const step = nextStep();
      const id = `resp_http_${++responses}`;
      recorded.push({ transport: "http", conn: 0, body, bytes: Buffer.byteLength(text), context: body["input"] as unknown[] });
      if (step.httpStatus !== undefined) return new Response("{}", { status: step.httpStatus });
      const events = step.failedOnSocket === undefined ? eventsFor(id, step.out) : [eventsFor(id, [])[0]!, { type: "response.failed", response: { id, status: "failed", error: { code: step.failedOnSocket, message: "Busy." } } }];
      const cut = step.dropAfterCreated === true ? 1 : events.length;
      const sse = events
        .slice(0, cut)
        .map((e) => `event: ${String(e["type"])}\ndata: ${JSON.stringify(e)}\n\n`)
        .join("");
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    },
    websocket: {
      open(ws) {
        sockets.add({ ws, state: ws.data as unknown as ConnState });
      },
      close(ws) {
        closes++;
        for (const s of sockets) if (s.ws === ws) sockets.delete(s);
      },
      message(ws, raw) {
        const state = ws.data as unknown as ConnState;
        // One response at a time per connection: a second `response.create` waits (xAI: "will queue, not multiplex").
        state.queue = state.queue.then(async () => {
          const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
          const frame = JSON.parse(text) as Record<string, unknown>;
          const input = frame["input"] as unknown[];
          const previous = frame["previous_response_id"];
          const rec: Recorded = { transport: "ws", conn: state.id, body: frame, bytes: Buffer.byteLength(text) };
          recorded.push(rec);
          let context: unknown[];
          if (typeof previous === "string") {
            if (state.last === undefined || state.last.id !== previous) {
              ws.send(JSON.stringify({ type: "error", status: 400, error: { type: "invalid_request_error", code: "previous_response_not_found", message: `Previous response with id '${previous}' not found.`, param: "previous_response_id" } }));
              return;
            }
            context = [...state.last.context, ...state.last.output, ...input];
          } else context = [...input];
          rec.context = context;
          const step = nextStep();
          // A socket that took the request and never answers it.
          if (step.silentOnSocket === true) return;
          if (step.closeOnSocket === true) return ws.close();
          if (step.invalidOnSocket) {
            ws.send(JSON.stringify({ type: "error", status: 400, error: { type: "invalid_request_error", message: "Invalid input" } }));
            return;
          }
          if (step.failOnSocket === true) {
            // A failed same-lane turn evicts the id it continued from.
            if (typeof previous === "string") state.last = undefined;
            ws.send(JSON.stringify({ type: "error", status: 500, error: { type: "server_error", code: "server_error", message: "The server had an error." } }));
            return;
          }
          const id = `resp_ws_${++responses}`;
          const events = eventsFor(id, step.out);
          // A response that was taken and then fails before any of it (`response.failed` after `response.created`).
          if (step.failedOnSocket !== undefined) {
            ws.send(JSON.stringify(events[0]));
            ws.send(JSON.stringify({ type: "response.failed", response: { id, status: "failed", error: { code: step.failedOnSocket, message: "Busy." } } }));
            return;
          }
          if (step.dropAfterCreated === true) {
            ws.send(JSON.stringify(events[0]));
            ws.close();
            return;
          }
          if (step.hold === true) {
            ws.send(JSON.stringify(events[0]));
            ws.send(JSON.stringify(events[2] ?? events[1]));
            await new Promise<void>((r) => (releaseHold = r));
          }
          for (const e of events) ws.send(JSON.stringify(e));
          // The connection-local cache keeps the latest response only.
          state.last = { id, context, output: itemsFor(step.out) };
        });
      },
    },
  });
  return {
    base: `http://127.0.0.1:${server.port}/v1`,
    recorded,
    get upgrades() {
      return upgrades;
    },
    get closes() {
      return closes;
    },
    forgetCaches() {
      for (const s of sockets) s.state.last = undefined;
    },
    limitAll() {
      for (const s of sockets) {
        s.ws.send(JSON.stringify({ type: "error", status: 400, error: { type: "invalid_request_error", code: "websocket_connection_limit_reached", message: "Responses websocket connection limit reached (60 minutes). Create a new websocket connection to continue." } }));
        s.ws.close();
      }
    },
    release() {
      releaseHold?.();
    },
    stop() {
      server.stop(true);
    },
  } as Fake;
}

// --- the conversation driver ----------------------------------------------------------------------------------

const TOOL = { name: "read_file", description: "Reads a file.", inputSchema: { type: "object", properties: { path: { type: "string" } } } };

function adapterFor(fake: Fake, over: Partial<ResponsesAdapterOptions> = {}): ProviderAdapter {
  return createResponsesAdapter({
    generatedBaseUrl: fake.base,
    retry: { ...FAST_RETRY, maxRetries: 0 },
    descriptors: (model) => descriptor({ key: `openai/${model}`, efforts: ["low", "medium", "high"] }),
    websocket: { rows: (id) => (id === "openai" ? { api: fake.base } : undefined) },
    ...over,
  });
}

function request(messages: ProviderMessageLike[], over: Partial<TurnRequest> = {}): TurnRequest {
  return { model: "o4-mini", system: "Be terse.", messages, tools: [TOOL], cacheKey: "conv-1", effort: "medium", ...over };
}

/** One turn as the engine runs it: stream, fold, and append the assistant message (stream order) and the tool results. */
async function turn(adapter: ProviderAdapter, history: ProviderMessageLike[], over: Partial<TurnRequest> = {}, result = "ok", ctx = testContext()): Promise<ProviderEvent[]> {
  const events = await collect(adapter.streamTurn(request(history, over), ctx));
  const folded = await foldProviderStream(
    (async function* () {
      yield* events;
    })(),
  );
  history.push({
    role: "assistant",
    content: (folded.content ?? folded.text ?? "") as ProviderMessageLike["content"],
    ...(folded.nativeState !== undefined ? { nativeState: { ...folded.nativeState, family: "openai", continuationDomain: "openai/o4-mini" } } : {}),
  });
  if (folded.kind === "tool_use") history.push({ role: "user", content: folded.calls.map((c) => ({ type: "tool_result" as const, tool_use_id: c.id, content: `${result} for ${c.id}` })) });
  return events;
}

const toolRound = (n: number): Step => ({ out: [{ type: "reasoning", enc: `enc-${n}-${"x".repeat(40)}` }, { type: "call", name: "read_file", args: `{"path": "f${n}.ts"}` }] });

/** The server's output items as this adapter replays them (what the next full request carries in their place). */
function asReplay(item: unknown): unknown {
  const i = item as Record<string, unknown>;
  if (i["type"] === "reasoning") return { type: "reasoning", summary: i["summary"], encrypted_content: i["encrypted_content"] };
  if (i["type"] === "function_call") return { type: "function_call", call_id: i["call_id"], name: i["name"], arguments: JSON.stringify(JSON.parse(i["arguments"] as string)) };
  if (i["type"] === "message" && i["role"] === "assistant") return { type: "message", role: "assistant", content: (i["content"] as Array<{ text: string }>).map((p) => ({ type: "output_text", text: p.text })) };
  return item;
}

function withoutInput(body: Record<string, unknown>): Record<string, unknown> {
  const { input: _i, stream: _s, type: _t, previous_response_id: _p, ...rest } = body;
  return rest;
}

let fakes: Fake[] = [];
function fake(opts: Parameters<typeof startFake>[0]): Fake {
  const f = startFake(opts);
  fakes.push(f);
  return f;
}
afterEach(() => {
  setSystemTime();
  closeResponsesWebSockets();
  for (const f of fakes) f.stop();
  fakes = [];
});

const wsFrames = (f: Fake): Recorded[] => f.recorded.filter((r) => r.transport === "ws");
const http = (f: Fake): Recorded[] => f.recorded.filter((r) => r.transport === "http");

// --- rows ---------------------------------------------------------------------------------------------------

describe("Responses WebSocket mode: continuity", () => {
  test("a missing result is repaired before the socket delta, and a new prefix sends no stale call", async () => {
    const ws = fake({ script: toolRound });
    const adapter = adapterFor(ws);
    const history: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    await turn(adapter, history);
    const reply = history.pop()!;
    const id = (reply.content as Array<{ tool_use_id: string }>)[0]!.tool_use_id;
    history.push({ role: "user", content: "continue" });
    await turn(adapter, history);
    await turn(adapter, [{ role: "user", content: "summary" }, reply, { role: "user", content: "next" }]);
    const frames = wsFrames(ws);
    expect(frames).toHaveLength(3);
    expect(frames[1]!.body["previous_response_id"]).toBe("resp_ws_1");
    expect(frames[1]!.body["input"]).toEqual([
      { type: "function_call_output", call_id: id, output: "[interrupted]" },
      { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] },
    ]);
    expect(frames[2]!.body["previous_response_id"]).toBeUndefined();
    expect(JSON.stringify(frames[2]!.context)).not.toContain(id);
    expect(JSON.stringify(frames[2]!.context)).toContain("summary");
    expect(http(ws)).toHaveLength(0);
  });

  test("chained turns send only the new items, with previous_response_id, and store stays false on every frame", async () => {
    const ws = fake({ script: toolRound });
    const ref = fake({ script: toolRound });
    const a = adapterFor(ws);
    const b = adapterFor(ref, { websocket: { enabled: false } });
    const h1: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    const h2: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    for (let i = 0; i < 4; i++) {
      await turn(a, h1);
      await turn(b, h2);
    }
    const frames = wsFrames(ws);
    const full = http(ref);
    expect(http(ws)).toHaveLength(0);
    expect(frames).toHaveLength(4);
    expect(new Set(frames.map((f) => f.conn)).size).toBe(1);
    for (const [n, f] of frames.entries()) {
      expect(f.body["type"]).toBe("response.create");
      expect(f.body["store"]).toBe(false);
      expect("stream" in f.body).toBe(false);
      // Every field but the input is the HTTP request's own.
      expect(withoutInput(f.body)).toEqual(withoutInput(full[n]!.body));
      if (n === 0) {
        expect("previous_response_id" in f.body).toBe(false);
        expect(f.body["input"]).toEqual(full[0]!.body["input"]);
        continue;
      }
      // The exact delta: what the full request adds after the previous full input and that turn's two replayed items.
      const prevLen = (full[n - 1]!.body["input"] as unknown[]).length;
      const expected = (full[n]!.body["input"] as unknown[]).slice(prevLen + 2);
      expect(f.body["previous_response_id"]).toBe(`resp_ws_${n}`);
      expect(f.body["input"]).toEqual(expected);
      expect((f.body["input"] as Array<{ type: string }>).map((x) => x.type)).toEqual(["function_call_output"]);
    }
    // The server answered each chained turn from the same context the full request carries.
    for (const [n, f] of frames.entries()) expect((f.context ?? []).map(asReplay)).toEqual(full[n]!.body["input"] as unknown[]);
  });

  test("encrypted reasoning items round-trip: the server's cached item is the one this adapter replays", async () => {
    const ws = fake({ script: toolRound });
    const a = adapterFor(ws);
    const history: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    await turn(a, history);
    await turn(a, history);
    const second = wsFrames(ws)[1]!;
    const replayed = (second.context ?? []).find((x) => (x as { type?: string }).type === "reasoning") as Record<string, unknown>;
    expect(replayed["encrypted_content"]).toBe(`enc-0-${"x".repeat(40)}`);
    // And the history the engine keeps replays the same encrypted content.
    expect(history[1]!.nativeState?.items[0]).toEqual({ type: "reasoning", summary: [], encrypted_content: `enc-0-${"x".repeat(40)}` });
  });

  test("a user message after a text answer chains too", async () => {
    const script = (n: number): Step => (n === 0 ? { out: [{ type: "text", text: "Hello." }] } : { out: [{ type: "text", text: "Again." }] });
    const ws = fake({ script });
    const a = adapterFor(ws);
    const history: ProviderMessageLike[] = [{ role: "user", content: "hi" }];
    await turn(a, history);
    history.push({ role: "user", content: "and again" });
    await turn(a, history);
    const second = wsFrames(ws)[1]!;
    expect(second.body["previous_response_id"]).toBe("resp_ws_1");
    expect(second.body["input"]).toEqual([{ type: "message", role: "user", content: [{ type: "input_text", text: "and again" }] }]);
  });

  const changes: Array<[string, (h: ProviderMessageLike[]) => Partial<TurnRequest>]> = [
    ["a history rewrite", (h) => (h.splice(0, 1, { role: "user", content: "a different start" }), {})],
    ["a model change", () => ({ model: "o3" })],
    ["an effort change", () => ({ effort: "high" })],
    ["a tools change", () => ({ tools: [TOOL, { name: "grep", description: "Searches.", inputSchema: { type: "object" } }] })],
    ["an instructions change", () => ({ system: "Be verbose." })],
  ];
  for (const [what, change] of changes) {
    test(`${what} sends a full request`, async () => {
      const ws = fake({ script: toolRound });
      const a = adapterFor(ws);
      const history: ProviderMessageLike[] = [{ role: "user", content: "start" }];
      await turn(a, history);
      await turn(a, history);
      const over = change(history);
      await turn(a, history, over);
      const frames = wsFrames(ws);
      expect(frames).toHaveLength(3);
      expect(frames[1]!.body["previous_response_id"]).toBe("resp_ws_1");
      expect("previous_response_id" in frames[2]!.body).toBe(false);
      // The whole conversation again: the first user message leads it.
      expect((frames[2]!.body["input"] as Array<{ role?: string }>)[0]!.role).toBe("user");
      expect((frames[2]!.body["input"] as unknown[]).length).toBeGreaterThan((frames[1]!.body["input"] as unknown[]).length + 2);
      expect(frames[2]!.conn).toBe(frames[0]!.conn);
    });
  }
});

describe("Responses WebSocket mode: fallbacks", () => {
  test("previous_response_not_found: one full request on the same socket, and the turn succeeds", async () => {
    const ws = fake({ script: toolRound });
    const a = adapterFor(ws);
    const history: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    await turn(a, history);
    ws.forgetCaches();
    const events = await turn(a, history);
    expect(events.some((e) => e.type === "error")).toBe(false);
    const frames = wsFrames(ws);
    expect(frames).toHaveLength(3);
    expect(typeof frames[1]!.body["previous_response_id"]).toBe("string");
    expect("previous_response_id" in frames[2]!.body).toBe(false);
    expect(frames[2]!.conn).toBe(frames[1]!.conn);
    expect(http(ws)).toHaveLength(0);
  });

  test("a socket dropped mid-turn fails the turn exactly as a dropped HTTP stream does; the next turn is full on a new socket", async () => {
    const script = (n: number): Step => (n === 1 ? { ...toolRound(n), dropAfterCreated: true } : toolRound(n));
    const ws = fake({ script });
    const ref = fake({ script });
    const a = adapterFor(ws);
    const b = adapterFor(ref, { websocket: { enabled: false } });
    const h1: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    const h2: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    await turn(a, h1);
    await turn(b, h2);
    const overSocket = await collect(a.streamTurn(request(h1), testContext()));
    const overHttp = await collect(b.streamTurn(request(h2), testContext()));
    const errorOf = (events: ProviderEvent[]) => events.filter((e) => e.type === "error").map((e) => (e as Extract<ProviderEvent, { type: "error" }>).error);
    expect(errorOf(overSocket)).toEqual(errorOf(overHttp));
    expect(errorOf(overSocket)).toHaveLength(1);
    // Not retried: one frame for the dropped turn, none over HTTP.
    expect(wsFrames(ws)).toHaveLength(2);
    expect(http(ws)).toHaveLength(0);
    await turn(a, h1);
    const frames = wsFrames(ws);
    expect(frames).toHaveLength(3);
    expect("previous_response_id" in frames[2]!.body).toBe(false);
    expect(frames[2]!.conn).not.toBe(frames[1]!.conn);
  });

  test("the connection limit (the server's notice and close) makes the next turn a full request on a new socket", async () => {
    const ws = fake({ script: toolRound });
    const a = adapterFor(ws);
    const history: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    await turn(a, history);
    ws.limitAll();
    await Bun.sleep(20);
    await turn(a, history);
    const frames = wsFrames(ws);
    expect(frames).toHaveLength(2);
    expect("previous_response_id" in frames[1]!.body).toBe(false);
    expect(frames[1]!.conn).not.toBe(frames[0]!.conn);
  });

  test("a socket older than the connection age is replaced before the turn, and the turn is full", async () => {
    const ws = fake({ script: toolRound });
    const a = adapterFor(ws, { websocket: { rows: () => ({ api: ws.base }), maxConnectionAgeMs: 1 } });
    const history: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    await turn(a, history);
    await Bun.sleep(5);
    await turn(a, history);
    const frames = wsFrames(ws);
    expect("previous_response_id" in frames[1]!.body).toBe(false);
    expect(frames[1]!.conn).not.toBe(frames[0]!.conn);
  });

  test("a malformed request on the socket is never resent over HTTP", async () => {
    const ws = fake({ script: (n) => ({ ...toolRound(n), invalidOnSocket: true }) });
    const events = await collect(adapterFor(ws).streamTurn(request([{ role: "user", content: "start" }]), testContext()));
    expect(events.filter((e) => e.type === "error")).toMatchObject([{ error: { code: "bad_request", status: 400, retryable: false } }]);
    expect(wsFrames(ws)).toHaveLength(1);
    expect(http(ws)).toHaveLength(0);
  });

  test("a turn the socket fails before its first event runs over HTTP; the next turn is full on the same socket", async () => {
    const script = (n: number): Step => (n === 1 ? { ...toolRound(n), failOnSocket: true } : toolRound(n));
    const ws = fake({ script });
    const a = adapterFor(ws);
    const history: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    await turn(a, history);
    const events = await turn(a, history);
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(http(ws)).toHaveLength(1);
    expect(typeof wsFrames(ws)[1]!.body["previous_response_id"]).toBe("string");
    await turn(a, history);
    const frames = wsFrames(ws);
    expect(frames).toHaveLength(3);
    expect("previous_response_id" in frames[2]!.body).toBe(false);
    expect(frames[2]!.conn).toBe(frames[0]!.conn);
  });

  test("a refused handshake (426): HTTP for the rest of the conversation, requests byte-identical to the HTTP-only adapter's", async () => {
    const ws = fake({ refuse: true, script: toolRound });
    const ref = fake({ script: toolRound });
    const a = adapterFor(ws);
    const b = adapterFor(ref, { websocket: { enabled: false } });
    const h1: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    const h2: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    for (let i = 0; i < 3; i++) {
      await turn(a, h1);
      await turn(b, h2);
    }
    expect(ws.upgrades).toBe(1);
    expect(wsFrames(ws)).toHaveLength(0);
    expect(http(ws).map((r) => JSON.stringify(r.body))).toEqual(http(ref).map((r) => JSON.stringify(r.body)));
    expect(http(ws).map((r) => r.bytes)).toEqual(http(ref).map((r) => r.bytes));
  });

  test("a model that does not take the mode (an error before the first event, turn after turn): HTTP for the conversation after two", async () => {
    const ws = fake({ script: (n) => ({ ...toolRound(n), failOnSocket: true }) });
    const a = adapterFor(ws);
    const history: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    for (let i = 0; i < 4; i++) {
      const events = await turn(a, history);
      expect(events.some((e) => e.type === "error")).toBe(false);
    }
    expect(wsFrames(ws)).toHaveLength(2);
    expect(http(ws)).toHaveLength(4);
    expect(responsesSocketStateForTest().every((s) => s.httpOnly && !s.open)).toBe(true);
  });

  test("a handshake that never completes: the turn goes over HTTP within the connect timeout, and the turns right after it do not try the socket", async () => {
    const ws = fake({ hangUpgrade: true, script: toolRound });
    const a = adapterFor(ws, { websocket: { rows: () => ({ api: ws.base }), connectTimeoutMs: 200 } });
    const history: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    const started = performance.now();
    const events = await turn(a, history);
    const took = performance.now() - started;
    expect(events.some((e) => e.type === "done")).toBe(true);
    expect(took).toBeLessThan(2_000);
    await turn(a, history);
    await turn(a, history);
    expect(ws.upgrades).toBe(1);
    expect(http(ws)).toHaveLength(3);
    expect(responsesSocketStateForTest().every((s) => s.paused && !s.httpOnly)).toBe(true);
  });

  test("the connect timeout defaults to 5 seconds", async () => {
    const { DEFAULT_CONNECT_TIMEOUT_MS } = await import("./responses-websocket.ts");
    expect(DEFAULT_CONNECT_TIMEOUT_MS).toBe(5_000);
  });

  test("a socket that opens but never sends an event: that turn goes over HTTP after the first-event timeout, and later turns do not try the socket", async () => {
    const ws = fake({ script: (n) => (n === 0 ? { ...toolRound(n), silentOnSocket: true } : toolRound(n)) });
    const a = adapterFor(ws, { headerTimeoutMs: 300 });
    const history: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    const logs: Parameters<ProviderContext["log"]>[0][] = [];
    const started = performance.now();
    const events = await turn(a, history, {}, "ok", testContext({ logs }));
    const took = performance.now() - started;
    expect(logs.filter(e => e.kind === "provider.request.connection")).toEqual([{
      kind: "provider.request.connection", providerId: "openai",
      detail: { reason: "no_first_event", elapsedMs: expect.any(Number), attempt: 1, next: "http" },
    }]);
    expect(events.some((e) => e.type === "done")).toBe(true);
    expect(took).toBeGreaterThanOrEqual(250);
    expect(took).toBeLessThan(3_000);
    await turn(a, history);
    await turn(a, history);
    expect(wsFrames(ws)).toHaveLength(1);
    expect(http(ws)).toHaveLength(3);
    expect(ws.upgrades).toBe(1);
    expect(responsesSocketStateForTest().every((s) => s.httpOnly && !s.open)).toBe(true);
  });

  test("a handshake answered with a redirect is not followed: the other server receives nothing, and the conversation goes over HTTP", async () => {
    const other = fake({ script: toolRound });
    const ws = fake({ redirectUpgradeTo: () => `${other.base.replace("/v1", "")}/v1/responses`, script: toolRound });
    const a = adapterFor(ws);
    const events = await turn(a, [{ role: "user", content: "start" }]);
    expect(events.some((e) => e.type === "done")).toBe(true);
    expect(other.upgrades).toBe(0);
    expect(other.recorded).toHaveLength(0);
    expect(ws.upgrades).toBe(1);
    expect(http(ws)).toHaveLength(1);
  });

  test("abort mid-stream closes the socket, and the next turn is full on a new one", async () => {
    const script = (n: number): Step => (n === 1 ? { ...toolRound(n), out: [{ type: "text", text: "partial answer" }], hold: true } : toolRound(n));
    const ws = fake({ script });
    const a = adapterFor(ws);
    const history: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    await turn(a, history);
    const controller = new AbortController();
    const seen: ProviderEvent[] = [];
    for await (const event of a.streamTurn(request(history, { signal: controller.signal }), testContext())) {
      seen.push(event);
      if (event.type === "text_delta") controller.abort();
    }
    ws.release();
    const last = seen[seen.length - 1]!;
    expect(last.type).toBe("error");
    expect((last as Extract<ProviderEvent, { type: "error" }>).error.code).toBe("aborted");
    await Bun.sleep(20);
    expect(ws.closes).toBe(1);
    history.push({ role: "user", content: "go on" });
    await turn(a, history);
    const frames = wsFrames(ws);
    expect("previous_response_id" in frames[2]!.body).toBe(false);
    expect(frames[2]!.conn).not.toBe(frames[0]!.conn);
  });
});

describe("Responses WebSocket mode: when the socket is not used", () => {
  test("a provider whose row does not take the mode never opens a socket (byte-identical HTTP)", async () => {
    const ws = fake({ script: toolRound });
    const ref = fake({ script: toolRound });
    const a = adapterFor(ws, { websocket: { rows: () => undefined } });
    const b = adapterFor(ref, { websocket: { enabled: false } });
    const h1: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    const h2: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    await turn(a, h1);
    await turn(b, h2);
    await turn(a, h1);
    await turn(b, h2);
    expect(ws.upgrades).toBe(0);
    expect(http(ws).map((r) => JSON.stringify(r.body))).toEqual(http(ref).map((r) => JSON.stringify(r.body)));
  });

  test("the bundled adapter's default rows are the catalog's: openai, xai, codex-oauth and azure-openai, and a loopback endpoint is not their own", async () => {
    const rows = loadCatalog().providers.filter((p) => p.websocket === "responses" && p.continuity === "previous-response").map((p) => p.id);
    expect(rows.sort()).toEqual(["azure-openai", "codex-oauth", "openai", "xai"]);
    const ws = fake({ script: toolRound });
    const a = createResponsesAdapter({ generatedBaseUrl: ws.base, retry: { ...FAST_RETRY, maxRetries: 0 }, descriptors: (model) => descriptor({ key: `openai/${model}` }) });
    await turn(a, [{ role: "user", content: "start" }]);
    expect(ws.upgrades).toBe(0);
  });

  test("createShippedAdapters takes the rows of the catalog it is given", async () => {
    const ws = fake({ script: () => ({ out: [{ type: "text", text: "Hello." }] }) });
    const catalog = loadCatalog();
    const given = { ...catalog, providers: catalog.providers.map((p) => (p.id === "openai" ? { ...p, defaultEndpoints: { ...p.defaultEndpoints, api: ws.base } } : p)) };
    const adapter = createShippedAdapters(given).find((x) => x.id === "winter.openai-responses")!;
    const model = catalog.models.find((m) => m.providerId === "openai" && m.endpoints.includes("responses") && (m as { variant?: unknown }).variant === undefined)!;
    const history: ProviderMessageLike[] = [{ role: "user", content: "hi" }];
    for (let i = 0; i < 2; i++) {
      const events = await collect(adapter.streamTurn({ model: model.upstreamId, messages: history, cacheKey: "conv-shipped" }, testContext()));
      expect(events.some((e) => e.type === "done")).toBe(true);
      history.push({ role: "assistant", content: "Hello." }, { role: "user", content: `more ${i}` });
    }
    expect(ws.upgrades).toBe(1);
    expect(http(ws)).toHaveLength(0);
    expect(wsFrames(ws)).toHaveLength(2);
    expect(typeof wsFrames(ws)[1]!.body["previous_response_id"]).toBe("string");
  });

  test("no conversation key: HTTP", async () => {
    const ws = fake({ script: toolRound });
    const a = adapterFor(ws);
    const { cacheKey: _key, ...withoutKey } = request([{ role: "user", content: "start" }]);
    await collect(a.streamTurn(withoutKey, testContext()));
    expect(ws.upgrades).toBe(0);
    expect(http(ws)).toHaveLength(1);
  });

  test("a session's reviewed endpoint (the row's api the runtime copies into the connection) takes the socket", async () => {
    const ws = fake({ script: toolRound });
    const a = createResponsesAdapter({ retry: { ...FAST_RETRY, maxRetries: 0 }, descriptors: (model) => descriptor({ key: `openai/${model}` }), websocket: { rows: () => ({ api: ws.base }) } });
    const base = testContext();
    const ctx = { ...base, connection: { ...base.connection, baseUrl: ws.base, endpointOrigin: "reviewed" as const, local: true } };
    const history: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    for (let i = 0; i < 2; i++) {
      const events = await collect(a.streamTurn(request(history), ctx));
      const folded = await foldProviderStream((async function* () { yield* events; })());
      history.push({ role: "assistant", content: (folded.content ?? folded.text ?? "") as ProviderMessageLike["content"], ...(folded.nativeState !== undefined ? { nativeState: folded.nativeState } : {}) });
      if (folded.kind === "tool_use") history.push({ role: "user", content: folded.calls.map((c) => ({ type: "tool_result" as const, tool_use_id: c.id, content: "ok" })) });
    }
    expect(http(ws)).toHaveLength(0);
    expect(wsFrames(ws)).toHaveLength(2);
    expect(typeof wsFrames(ws)[1]!.body["previous_response_id"]).toBe("string");
  });

  test("a user-entered endpoint (connection baseUrl) is not the row's own: HTTP", async () => {
    const ws = fake({ script: toolRound });
    const a = adapterFor(ws);
    await collect(a.streamTurn(request([{ role: "user", content: "start" }]), testContext({ baseUrl: ws.base, local: true })));
    expect(ws.upgrades).toBe(0);
  });

  test("a second request of a conversation while one is in flight goes over HTTP, and does not wait for it", async () => {
    const script = (n: number): Step => (n === 0 ? { ...toolRound(n), hold: true } : toolRound(n));
    const ws = fake({ script });
    const a = adapterFor(ws);
    const first = collect(a.streamTurn(request([{ role: "user", content: "start" }]), testContext()));
    await Bun.sleep(50);
    const second = await collect(a.streamTurn(request([{ role: "user", content: "other" }]), testContext()));
    expect(second.some((e) => e.type === "done")).toBe(true);
    expect(http(ws)).toHaveLength(1);
    ws.release();
    await first;
    expect(wsFrames(ws)).toHaveLength(1);
  });

  test("inside a provider transport hook the socket is never opened", async () => {
    const ws = fake({ script: toolRound });
    const a = adapterFor(ws);
    await runWithProviderTransport(
      (url, init) => fetch(url, init),
      () => collect(a.streamTurn(request([{ role: "user", content: "start" }]), testContext())),
    );
    expect(ws.upgrades).toBe(0);
    expect(http(ws)).toHaveLength(1);
  });

  test("the conversation state is released when closed", async () => {
    const ws = fake({ script: toolRound });
    const a = adapterFor(ws);
    await turn(a, [{ role: "user", content: "start" }]);
    expect(responsesSocketStateForTest().some((s) => s.open && s.chained)).toBe(true);
    closeResponsesWebSockets();
    expect(responsesSocketStateForTest()).toEqual([]);
  });
});

describe("Responses WebSocket mode: measured on loopback", () => {
  test("bytes uploaded per turn over 50 tool rounds, and time to the first event (HTTP vs WebSocket)", async () => {
    const ROUNDS = 50;
    const big = "y".repeat(2_000);
    const ws = fake({ script: toolRound });
    const ref = fake({ script: toolRound });
    const a = adapterFor(ws);
    const b = adapterFor(ref, { websocket: { enabled: false } });
    const h1: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    const h2: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    const firstEvent = async (adapter: ProviderAdapter, history: ProviderMessageLike[]): Promise<number> => {
      const started = performance.now();
      let at = 0;
      const events: ProviderEvent[] = [];
      for await (const e of adapter.streamTurn(request(history), testContext())) {
        if (at === 0) at = performance.now() - started;
        events.push(e);
      }
      const folded = await foldProviderStream((async function* () { yield* events; })());
      history.push({ role: "assistant", content: (folded.content ?? folded.text ?? "") as ProviderMessageLike["content"], ...(folded.nativeState !== undefined ? { nativeState: folded.nativeState } : {}) });
      if (folded.kind === "tool_use") history.push({ role: "user", content: folded.calls.map((c) => ({ type: "tool_result" as const, tool_use_id: c.id, content: big })) });
      return at;
    };
    const tWs: number[] = [];
    const tHttp: number[] = [];
    for (let i = 0; i < ROUNDS; i++) {
      tWs.push(await firstEvent(a, h1));
      tHttp.push(await firstEvent(b, h2));
    }
    const httpBytes = http(ref).map((r) => r.bytes);
    const wsBytes = wsFrames(ws).map((r) => r.bytes);
    expect(wsBytes).toHaveLength(ROUNDS);
    expect(wsFrames(ws).slice(1).every((f) => typeof f.body["previous_response_id"] === "string")).toBe(true);
    const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0);
    const median = (xs: number[]) => [...xs].sort((p, q) => p - q)[Math.floor(xs.length / 2)]!;
    console.log(`L4-WS bytes uploaded over ${ROUNDS} tool rounds (2,000-char tool results): HTTP ${sum(httpBytes)} total, last turn ${httpBytes[ROUNDS - 1]}; WebSocket ${sum(wsBytes)} total, last turn ${wsBytes[ROUNDS - 1]}`);
    console.log(`L4-WS time from send to first event, loopback, median of turns 2-${ROUNDS} (TLS and network not included): HTTP ${median(tHttp.slice(1)).toFixed(2)} ms, WebSocket ${median(tWs.slice(1)).toFixed(2)} ms; first turn incl. handshake: HTTP ${tHttp[0]!.toFixed(2)} ms, WebSocket ${tWs[0]!.toFixed(2)} ms`);
    expect(sum(wsBytes)).toBeLessThan(sum(httpBytes));
  }, 60_000);
});

describe("Responses WebSocket mode: an answer that fails before any of it arrives", () => {
  const script = (code: string) => (n: number): Step => (n === 0 ? { out: [], failedOnSocket: code } : { out: [{ type: "text", text: "Hello." }] });
  const retrying = { retry: { ...FAST_RETRY, maxRetries: 2 } };

  const retriesOf = (events: ProviderEvent[]) => events.flatMap((e) => (e.type === "retry" ? [[e.attempt, e.maxRetries, e.errorStatus]] : []));
  const run = (f: Fake) => collect(adapterFor(f, retrying).streamTurn(request([{ role: "user", content: "go" }]), testContext()));

  for (const [code, status] of [["server_is_overloaded", undefined], ["rate_limit_exceeded", 429], ["slow_down", 429]] as const) {
    test(`${code}: sent again over HTTP, and the retry is told`, async () => {
      const ws = fake({ script: script(code) });
      const events = await run(ws);
      expect(events.filter((e) => e.type === "error")).toEqual([]);
      expect(events.filter((e) => e.type === "text_delta")).toHaveLength(1);
      expect(retriesOf(events)).toEqual([[1, 2, status]]);
      expect([wsFrames(ws).length, http(ws).length]).toEqual([1, 1]);
    });
  }

  test("the socket's try counts in the one budget", async () => {
    const ws = fake({ script: () => ({ out: [], failedOnSocket: "server_is_overloaded" }) });
    const events = await run(ws);
    expect(retriesOf(events).map((r) => r[0])).toEqual([1, 2]);
    expect([wsFrames(ws).length, http(ws).length]).toEqual([1, 2]);
    expect(events.filter((e) => e.type === "error")).toHaveLength(1);
  });

  test("a subscription limit, which no wait mends, is told once", async () => {
    const ws = fake({ script: script("usage_limit_reached") });
    const events = await run(ws);
    expect(events.filter((e) => e.type === "error").map((e) => e.type === "error" && e.error.code)).toEqual(["rate_limit"]);
    expect([wsFrames(ws).length, http(ws).length]).toEqual([1, 0]);
  });
});

describe("Responses WebSocket mode: an answer read the way the engine reads it", () => {
  /** One turn, folded straight from the adapter's stream: reading stops at `done`. */
  async function folded(adapter: ProviderAdapter, history: ProviderMessageLike[], over: Partial<TurnRequest> = {}): Promise<void> {
    const f = await foldProviderStream(adapter.streamTurn(request(history, over), testContext()), over.signal !== undefined ? { signal: over.signal } : {});
    history.push({ role: "assistant", content: (f.content ?? "") as ProviderMessageLike["content"], ...(f.nativeState !== undefined ? { nativeState: { ...f.nativeState, family: "openai", continuationDomain: "openai/o4-mini" } } : {}) });
    if (f.kind === "tool_use") history.push({ role: "user", content: f.calls.map((c) => ({ type: "tool_result" as const, tool_use_id: c.id, content: "ok" })) });
  }

  test("a finished answer keeps the connection, and the next step sends only what is new", async () => {
    const ws = fake({ script: toolRound });
    const a = adapterFor(ws);
    const history: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    for (let i = 0; i < 4; i++) await folded(a, history);
    const frames = wsFrames(ws);
    expect([ws.upgrades, ws.closes, http(ws).length]).toEqual([1, 0, 0]);
    expect(frames.map((f) => f.body["previous_response_id"])).toEqual([undefined, "resp_ws_1", "resp_ws_2", "resp_ws_3"]);
    expect(frames.slice(1).map((f) => (f.body["input"] as Array<{ type: string }>).map((x) => x.type))).toEqual([["function_call_output"], ["function_call_output"], ["function_call_output"]]);
  });

  test("an answer that is stopped still closes it, and the next step sends everything on a new one", async () => {
    const ws = fake({ script: (n) => (n === 1 ? { out: [{ type: "text", text: "partial" }], hold: true } : toolRound(n)) });
    const a = adapterFor(ws);
    const history: ProviderMessageLike[] = [{ role: "user", content: "start" }];
    await folded(a, history);
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 50);
    await expect(folded(a, history, { signal: stop.signal })).rejects.toMatchObject({ error: { code: "aborted" } });
    ws.release();
    await Bun.sleep(20);
    expect(ws.closes).toBe(1);
    await folded(a, history);
    expect(ws.upgrades).toBe(2);
    expect("previous_response_id" in wsFrames(ws).at(-1)!.body).toBe(false);
  });
});

describe("Responses WebSocket mode: a lost network and a provider's refusal", () => {
  const go = (a: ProviderAdapter, conv: string, logs?: Parameters<ProviderContext["log"]>[0][]) => turn(a, [{ role: "user", content: "start" }], { cacheKey: conv }, "ok", testContext(logs !== undefined ? { logs } : {}));
  const MINUTE = 60_000;

  test("a handshake lost on the way keeps only its own conversation off the socket, and only for a while", async () => {
    // Two conversations lose their connection (a server that is busy says as little of the mode as a lost line); the third finds the line back.
    const ws = fake({ script: toolRound, upgradeStatus: (n) => (n <= 2 ? 503 : undefined) });
    const a = adapterFor(ws);
    const at = Date.now();
    await go(a, "c1");
    await go(a, "c2");
    await go(a, "c3");
    expect([ws.upgrades, http(ws).length, wsFrames(ws).length]).toEqual([3, 2, 1]);
    // Not at once: the first conversation's next turn doesn't wait for a line that has just failed it.
    await go(a, "c1");
    expect([ws.upgrades, http(ws).length]).toEqual([3, 3]);
    setSystemTime(new Date(at + 2 * MINUTE));
    await go(a, "c1");
    expect([ws.upgrades, wsFrames(ws).length]).toEqual([4, 2]);
  });

  test("a connection that can't be made at all is a lost network too", async () => {
    const http = fake({ script: toolRound });
    const real = globalThis.WebSocket;
    const dead = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data(s) { s.terminate(); } } });
    let tries = 0;
    globalThis.WebSocket = class extends real { constructor(url: string, init: never) { super(++tries <= 2 ? `ws://127.0.0.1:${dead.port}/` : url, init); } } as never;
    try {
      const a = adapterFor(http);
      for (const conv of ["c1", "c2", "c3"]) await go(a, conv);
      expect([tries, http.upgrades, wsFrames(http).length]).toEqual([3, 1, 1]);
    } finally {
      globalThis.WebSocket = real;
      dead.stop(true);
    }
  });

  test("the longer it stays lost, the longer it is left alone, up to a quarter of an hour", async () => {
    const ws = fake({ script: toolRound, upgradeStatus: () => 503 });
    const a = adapterFor(ws);
    let at = Date.now();
    const waits: number[] = [];
    for (let i = 0; i < 7; i++) {
      setSystemTime(new Date(at));
      await go(a, "c1");
      expect(ws.upgrades).toBe(i + 1);
      let minutes = 0;
      while (ws.upgrades === i + 1 && minutes < 30) {
        setSystemTime(new Date(at + ++minutes * MINUTE + 1));
        const state = responsesSocketStateForTest().find((s) => s.key.endsWith("c1"))!;
        if (!state.paused) break;
      }
      waits.push(minutes);
      at += minutes * MINUTE + 1;
    }
    expect(waits).toEqual([1, 2, 4, 8, 15, 15, 15]);
  });

  test("a provider that refuses the mode twice is left alone for an hour, in every conversation", async () => {
    const ws = fake({ script: toolRound, refuse: true });
    const a = adapterFor(ws);
    const at = Date.now();
    for (const conv of ["c1", "c2", "c3"]) await go(a, conv);
    expect([ws.upgrades, http(ws).length]).toEqual([2, 3]);
    setSystemTime(new Date(at + 61 * MINUTE));
    await go(a, "c4");
    expect(ws.upgrades).toBe(3);
  });

  test("a key that is refused on the handshake says nothing of the mode", async () => {
    const ws = fake({ script: toolRound, upgradeStatus: (n) => (n <= 2 ? 401 : undefined) });
    const a = adapterFor(ws);
    for (const conv of ["c1", "c2", "c3"]) await go(a, conv);
    expect([ws.upgrades, http(ws).length, wsFrames(ws).length]).toEqual([3, 2, 1]);
  });

  test("a connection that closes under turn after turn is left alone for a while, not for good", async () => {
    const ws = fake({ script: (n) => (n < 6 && n % 3 !== 2 ? { ...toolRound(n), closeOnSocket: true } : toolRound(n)) });
    const a = adapterFor(ws);
    const at = Date.now();
    await go(a, "c1");
    setSystemTime(new Date(at + 2 * MINUTE));
    await go(a, "c1");
    expect(http(ws)).toHaveLength(2);
    setSystemTime(new Date(at + 10 * MINUTE));
    await go(a, "c1");
    expect([http(ws).length, wsFrames(ws).length]).toEqual([2, 5]);
  });
});

describe("Responses WebSocket mode: the ordinary request after a socket that came to nothing", () => {
  const retries = { retry: { ...FAST_RETRY, maxRetries: 2 } };
  const told = (events: ProviderEvent[]) => events.flatMap((e) => (e.type === "retry" ? [[e.attempt, e.maxRetries]] : []));
  const ask = (f: Fake) => collect(adapterFor(f, retries).streamTurn(request([{ role: "user", content: "go" }]), testContext()));
  const hello: Step = { out: [{ type: "text", text: "Hello." }] };

  for (const status of [426, 401, 503]) {
    test(`a handshake answered ${status} uses up none of its retries`, async () => {
      const ws = fake({ upgradeStatus: () => status, script: (n) => (n < 2 ? { out: [], httpStatus: 503 } : hello) });
      const events = await ask(ws);
      expect([ws.upgrades, http(ws).length, told(events)]).toEqual([1, 3, [[1, 2], [2, 2]]]);
      expect(events.at(-1)).toMatchObject({ type: "done" });
    });
  }

  test("nor does an error in place of the first event", async () => {
    const ws = fake({ script: (n) => (n === 0 ? { out: [], failOnSocket: true } : n < 3 ? { out: [], httpStatus: 503 } : hello) });
    const events = await ask(ws);
    expect([wsFrames(ws).length, http(ws).length, told(events)]).toEqual([1, 3, [[1, 2], [2, 2]]]);
    expect(events.at(-1)).toMatchObject({ type: "done" });
  });
});

describe("Responses WebSocket mode: a fall back to ordinary requests is logged once", () => {
  type Log = Parameters<ProviderContext["log"]>[0];
  const said = (logs: Log[]) => logs.filter((e) => e.kind === "provider.request.connection").map((e) => { const d = e.detail as { reason: string; next: string }; return [e.providerId, d.reason, d.next]; });
  const go = async (a: ProviderAdapter, conv: string, logs: Log[]) => turn(a, [{ role: "user", content: "start" }], { cacheKey: conv }, "ok", testContext({ logs }));

  test("an error in place of the first event", async () => {
    const logs: Log[] = [];
    await go(adapterFor(fake({ script: (n) => ({ ...toolRound(n), ...(n === 0 ? { failOnSocket: true } : {}) }) })), "c1", logs);
    expect(said(logs)).toEqual([["openai", "socket_error", "http"]]);
  });

  test("an answer that fails before any of it came, and is asked for again", async () => {
    const logs: Log[] = [];
    const ws = fake({ script: (n) => (n === 0 ? { out: [], failedOnSocket: "server_is_overloaded" } : toolRound(n)) });
    await go(adapterFor(ws, { retry: { ...FAST_RETRY, maxRetries: 1 } }), "c1", logs);
    expect(said(logs)).toEqual([["openai", "socket_error", "http"]]);
  });

  test("a refused handshake, a refused key and a lost line have reasons of their own", async () => {
    for (const [status, reason] of [[426, "socket_refused"], [401, "socket_auth_refused"], [503, "socket_open_failed"]] as const) {
      const logs: Log[] = [];
      await go(adapterFor(fake({ script: toolRound, upgradeStatus: () => status })), `c-${status}`, logs);
      expect(said(logs)).toEqual([["openai", reason, "http"]]);
    }
  });

  test("a socket that is skipped: once for a conversation that had none of it, not at every step", async () => {
    const logs: Log[] = [], ws = fake({ script: toolRound, refuse: true }), a = adapterFor(ws);
    await go(a, "c1", []);
    await go(a, "c2", []);
    for (let i = 0; i < 3; i++) await go(a, "c3", logs);
    expect(said(logs)).toEqual([["openai", "socket_skipped", "http"]]);
    // The conversation whose own handshake was refused has said so.
    const own: Log[] = [];
    await go(a, "c1", own);
    expect(said(own)).toEqual([]);
  });

  test("a second request while the first is on the socket", async () => {
    const logs: Log[] = [], ws = fake({ script: (n) => (n === 0 ? { ...toolRound(n), hold: true } : toolRound(n)) }), a = adapterFor(ws);
    const first = go(a, "c1", []);
    await Bun.sleep(50);
    await go(a, "c1", logs);
    ws.release();
    await first;
    expect(said(logs)).toEqual([["openai", "socket_busy", "http"]]);
  });

  test("a provider without the mode, and a turn that stays on the socket, say nothing", async () => {
    const logs: Log[] = [], ws = fake({ script: toolRound });
    await go(adapterFor(ws, { websocket: { rows: () => undefined } }), "c1", logs);
    await go(adapterFor(ws), "c2", logs);
    expect(said(logs)).toEqual([]);
  });
});
