// 2026-12-10: message threads on the Anthropic Messages adapter, against a loopback fake that keeps
// threads the way https://platform.claude.com/docs/en/build-with-claude/message-threads describes:
// create, continue from a reply's id (each id once), the fixed-field fingerprint, system/tools only on
// create, at most 4 breakpoints, replies the API does not store, expiry, and the error codes.
//
// Each turn's reply goes through the runtime's own fold (`foldProviderStream` + `assembledToMessage`),
// so the next request's history is the one the runtime would build, not one written by hand here.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { serve } from "bun";
import { createHash } from "node:crypto";
import { loadCatalog, type WinterCatalog } from "@waifucave/clover-provider-catalog";
import { buildRequestBody, createAnthropicMessagesAdapter, findDescriptor } from "./messages.ts";
import { MESSAGE_THREADS_BETA, MESSAGE_THREAD_MODELS, messageThreadsEnabled } from "./threads.ts";
import { createMemoryCredentialStore } from "../../credentials/memory.ts";
import { assembledToMessage, foldProviderStream } from "../../stream-assembler.ts";
import type { ContentBlockLike, ProviderAdapter, ProviderContext, ProviderEvent, ProviderMessageLike, TurnRequest } from "../../types.ts";

// HERMETIC: nothing in this file may leave loopback.
const realFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const target = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (target.hostname !== "127.0.0.1") throw new Error(`hermetic test file: refused a request to ${target.origin}`);
    return await realFetch(input, init);
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});
const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

type Block = Record<string, unknown>;
type Msg = { role: string; content: Block[] | string };

// --- the fake --------------------------------------------------------------------------------------

/** One scripted reply. */
interface Reply {
  blocks: Block[];
  stop: string;
  /** Send `message_start` and the first delta, then hold the stream open until the client goes. */
  hang?: true;
}

interface Seen {
  body: Block;
  beta: string;
  bytes: number;
  status: number;
  /** The whole conversation the request stands for (stored + new), as the fake rebuilt it. */
  conversation?: Msg[];
  cacheRead?: number;
  cacheWrite?: number;
}

interface Stored {
  conversation: Msg[];
  system: unknown;
  tools: unknown;
  fingerprint: string;
  continued: boolean;
  paused: boolean;
  createBreakpoints: number;
}

const strip = (value: unknown): unknown => JSON.parse(JSON.stringify(value), (key, v) => (key === "cache_control" ? undefined : v));
const sse = (event: string, payload: unknown): string => `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
const errorBody = (status: number, code: string | undefined, message = "fixture"): Response =>
  new Response(JSON.stringify({ type: "error", error: { type: status === 404 ? "not_found_error" : "invalid_request_error", message, ...(code !== undefined ? { details: { error_code: code } } : {}) } }), {
    status,
    headers: { "content-type": "application/json" },
  });

function countMarkers(value: unknown): number {
  let n = 0;
  JSON.stringify(value, (key, v) => {
    if (key === "cache_control") n++;
    return v;
  });
  return n;
}

/** The fake's prompt cache: a prefix is a run of items (tools, system blocks, message blocks); a breakpoint writes its prefix and reads the longest cached prefix within 20 items before it. */
function cachePass(cache: Set<string>, tools: unknown, system: unknown, conversation: Msg[]): { read: number; write: number } {
  const items: Array<{ key: string; marked: boolean }> = [];
  const push = (tag: string, block: unknown): void => {
    items.push({ key: `${tag}:${JSON.stringify(strip(block))}`, marked: countMarkers(block) > 0 });
  };
  for (const tool of Array.isArray(tools) ? tools : []) push("tool", tool);
  for (const block of Array.isArray(system) ? system : typeof system === "string" ? [{ type: "text", text: system }] : []) push("system", block);
  for (const message of conversation) for (const block of typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content) push(message.role, block);
  const hashes: string[] = [];
  const h = createHash("sha256");
  for (const item of items) {
    h.update(item.key);
    hashes.push(h.copy().digest("hex"));
  }
  let read = 0;
  let lastMark = -1;
  const writes: string[] = [];
  for (let i = 0; i < items.length; i++) {
    if (!items[i]!.marked) continue;
    lastMark = i;
    for (let j = i; j >= Math.max(0, i - 19); j--) {
      if (cache.has(hashes[j]!)) {
        read = Math.max(read, j + 1);
        break;
      }
    }
    writes.push(hashes[i]!);
  }
  // A request's own writes are readable from the next request on, not within it.
  for (const w of writes) cache.add(w);
  return { read, write: Math.max(0, lastMark + 1 - read) };
}

function fingerprintOf(body: Block, beta: string): string {
  return JSON.stringify({ model: body["model"], tool_choice: body["tool_choice"], thinking: body["thinking"], output_config: body["output_config"], cache_control: body["cache_control"], betas: beta.split(",").sort() });
}

function startFake(script: (n: number, conversation: Msg[]) => Reply, options: { inject?: (n: number, body: Block) => Response | undefined } = {}) {
  const seen: Seen[] = [];
  const threads = new Map<string, Stored>();
  const cache = new Set<string>();
  let replies = 0;
  const server = serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const raw = await req.text();
      const body = JSON.parse(raw) as Block;
      const beta = req.headers.get("anthropic-beta") ?? "";
      const record: Seen = { body, beta, bytes: raw.length, status: 200 };
      seen.push(record);
      const fail = (r: Response): Response => {
        record.status = r.status;
        return r;
      };
      const injected = options.inject?.(seen.length, body);
      if (injected !== undefined) return fail(injected);
      const thread = body["thread"] as { type: string; previous_message_id?: string } | undefined;
      let conversation = body["messages"] as Msg[];
      let system = body["system"];
      let tools = body["tools"];
      if (thread !== undefined) {
        if (!beta.split(",").includes(MESSAGE_THREADS_BETA)) return fail(errorBody(400, undefined, "thread needs the beta"));
        if (thread.type === "continue") {
          if ("system" in body || "tools" in body) return fail(errorBody(400, undefined, "system/tools on continue"));
          const prev = threads.get(thread.previous_message_id ?? "");
          if (prev === undefined) return fail(errorBody(404, "thread_not_found"));
          if (prev.continued) return fail(errorBody(400, "thread_already_continued"));
          if (prev.fingerprint !== fingerprintOf(body, beta)) return fail(errorBody(400, "thread_fingerprint_mismatch"));
          if (prev.paused && conversation.length > 0) return fail(errorBody(400, undefined, "paused turn takes no new messages"));
          if (prev.createBreakpoints + countMarkers(body["messages"]) + countMarkers(body["cache_control"]) > 4) return fail(errorBody(400, "thread_unsupported_request"));
          prev.continued = true;
          conversation = [...prev.conversation, ...conversation];
          system = prev.system;
          tools = prev.tools;
        } else if (countMarkers(body) > 4) return fail(errorBody(400, "thread_unsupported_request"));
      }
      record.conversation = conversation;
      const pass = cachePass(cache, tools, system, conversation);
      record.cacheRead = pass.read;
      record.cacheWrite = pass.write;
      const reply = script(++replies, conversation);
      const id = `msg_${replies}`;
      const stored =
        thread !== undefined && reply.stop !== "refusal" && !(reply.stop === "max_tokens" && reply.blocks[reply.blocks.length - 1]?.["type"] === "tool_use") && reply.hang !== true;
      if (stored) {
        const prevBreakpoints = thread!.type === "create" ? countMarkers(body["system"]) + countMarkers(body["tools"]) : (threads.get(thread!.previous_message_id!)!.createBreakpoints);
        threads.set(id, { conversation: [...conversation, { role: "assistant", content: reply.blocks }], system, tools, fingerprint: fingerprintOf(body, beta), continued: false, paused: reply.stop === "pause_turn", createBreakpoints: prevBreakpoints });
      }
      const start = sse("message_start", { type: "message_start", message: { id, type: "message", role: "assistant", model: body["model"], content: [], usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: pass.read, cache_creation_input_tokens: pass.write } } });
      if (reply.hang === true) {
        const enc = new TextEncoder();
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(enc.encode(start + sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) + sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } })));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      let out = start;
      reply.blocks.forEach((block, index) => {
        if (block["type"] === "text") {
          out += sse("content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } });
          out += sse("content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: block["text"] } });
        } else if (block["type"] === "thinking") {
          out += sse("content_block_start", { type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } });
          out += sse("content_block_delta", { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: block["thinking"] } });
          out += sse("content_block_delta", { type: "content_block_delta", index, delta: { type: "signature_delta", signature: block["signature"] } });
        } else if (block["type"] === "tool_use") {
          out += sse("content_block_start", { type: "content_block_start", index, content_block: { type: "tool_use", id: block["id"], name: block["name"], input: {} } });
          out += sse("content_block_delta", { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block["input"]) } });
        } else {
          out += sse("content_block_start", { type: "content_block_start", index, content_block: block });
        }
        out += sse("content_block_stop", { type: "content_block_stop", index });
      });
      out += sse("message_delta", { type: "message_delta", delta: { stop_reason: reply.stop, stop_sequence: null }, usage: { output_tokens: 5 } });
      out += sse("message_stop", { type: "message_stop" });
      return new Response(out, { headers: { "content-type": "text/event-stream" } });
    },
  });
  stops.push(async () => void (await server.stop(true)));
  return { url: `http://127.0.0.1:${server.port}`, seen, threads };
}

// --- the host ----------------------------------------------------------------------------------------

const compiled = loadCatalog();
/** The compiled catalog with `continuity` taken off every row: the request exactly as without threads. */
const withoutContinuity: WinterCatalog = { ...compiled, providers: compiled.providers.map(({ continuity: _drop, ...p }) => p) };
const MODEL = "claude-opus-5-5";
/** The runtime copies a row's reviewed endpoint into the connection as `endpointOrigin: "reviewed"`; a user's own `baseUrl` is `"user"`. */
const ctx = (url: string, providerId = "anthropic", logs?: Array<{ kind: string; detail?: unknown }>, endpointOrigin: "reviewed" | "user" = "reviewed"): ProviderContext => ({
  connection: { providerId, baseUrl: url, local: true, endpointOrigin },
  credentials: createMemoryCredentialStore(),
  authRef: { kind: "inline", value: "fixture" },
  stallTimeoutMs: 2_000,
  log: (e) => void logs?.push(e),
});
/** The catalog with the fake as `anthropic`'s and `console`'s own endpoint (`defaultEndpoints.api`). */
const at = (catalog: WinterCatalog, url: string): WinterCatalog => ({ ...catalog, providers: catalog.providers.map((p) => (p.id === "anthropic" || p.id === "console" ? { ...p, defaultEndpoints: { ...p.defaultEndpoints, api: url } } : p)) });
/** Every wait the retry policy asks for; a thread fallback must ask for none. */
let sleeps = 0;
const makeAdapter = (url: string, catalog: WinterCatalog = compiled) =>
  createAnthropicMessagesAdapter({
    catalog: at(catalog, url),
    retry: {
      maxRetries: 0,
      random: () => 0,
      sleep: async () => {
        sleeps++;
      },
    },
  });

const SYSTEM = [
  { text: `You are a coding agent. ${"Static guidance. ".repeat(800)}`, cacheScope: "global" as const },
  { text: `Environment: ${"dynamic facts ".repeat(200)}`, cacheScope: "org" as const },
];
const TOOLS = Array.from({ length: 8 }, (_, i) => ({ name: `Tool${i}`, description: `Tool number ${i}. ${"Describes its use. ".repeat(40)}`, inputSchema: { type: "object", properties: { path: { type: "string" } } } }));

/** One conversation driven the way the runtime drives it: history in, the folded reply appended. */
class Conversation {
  history: ProviderMessageLike[] = [];
  lastEvents: ProviderEvent[] = [];
  constructor(
    readonly adapter: ProviderAdapter,
    readonly context: ProviderContext,
    readonly key: string | undefined = "session-1",
    readonly model = MODEL,
  ) {}
  request(extra: Partial<TurnRequest> = {}): TurnRequest {
    return { model: this.model, messages: this.history.slice(), systemBlocks: SYSTEM, system: SYSTEM.map((b) => b.text).join("\n\n"), tools: TOOLS, ...(this.key !== undefined ? { cacheKey: this.key } : {}), ...extra };
  }
  async turn(extra: Partial<TurnRequest> = {}): Promise<ProviderEvent[]> {
    const events: ProviderEvent[] = [];
    const adapter = this.adapter;
    const context = this.context;
    const req = this.request(extra);
    async function* tee(): AsyncGenerator<ProviderEvent> {
      for await (const e of adapter.streamTurn(req, context)) {
        events.push(e);
        yield e;
      }
    }
    this.lastEvents = events;
    try {
      const turn = await foldProviderStream(tee());
      this.history.push(assembledToMessage(turn, { providerId: context.connection.providerId, modelKey: `${context.connection.providerId}/${this.model}`, family: "anthropic" }));
    } catch {
      // a failed turn appends nothing, as the runtime's does not
    }
    return events;
  }
  user(text: string): void {
    this.history.push({ role: "user", content: text });
  }
  results(): void {
    const last = this.history[this.history.length - 1]!;
    const calls = (Array.isArray(last.content) ? last.content : []).filter((b) => b.type === "tool_use") as Array<{ id: string }>;
    this.history.push({ role: "tool", content: calls.map((c) => ({ type: "tool_result", tool_use_id: c.id, content: `result for ${c.id}: ${"file contents line\n".repeat(60)}` }) as ContentBlockLike) });
  }
}

const toolReply = (n: number): Reply => ({ blocks: [{ type: "thinking", thinking: `plan ${n}`, signature: `sig-${n}` }, { type: "text", text: `Reading file ${n}.` }, { type: "tool_use", id: `toolu_${n}`, name: "Tool1", input: { path: `src/f${n}.ts` } }], stop: "tool_use" });
const endReply = (n: number): Reply => ({ blocks: [{ type: "text", text: `Done ${n}.` }], stop: "end_turn" });

/** The messages a plain request for this history would carry, without markers. */
function plainMessages(c: Conversation): unknown {
  const req = c.request();
  return strip(buildRequestBody(req, findDescriptor(compiled, c.context.connection.providerId, req.model), {})["messages"]);
}

const threadOf = (s: Seen) => s.body["thread"] as { type: string; previous_message_id?: string } | undefined;

// --- rows --------------------------------------------------------------------------------------------

describe("message threads: the gate", () => {
  test("the catalog asks for threads on anthropic and console only, and every supported model id is one the page lists", () => {
    expect(messageThreadsEnabled(compiled, "anthropic")).toBe(true);
    expect(messageThreadsEnabled(compiled, "console")).toBe(true);
    expect(compiled.providers.filter((p) => messageThreadsEnabled(compiled, p.id)).map((p) => p.id).sort()).toEqual(["anthropic", "console"]);
    expect(MESSAGE_THREAD_MODELS.has(MODEL)).toBe(true);
  });

  test("a third-party Anthropic-compatible provider sends the request byte for byte as without threads", async () => {
    // One fake per conversation, so both see the same scripted replies.
    const fake = startFake((n) => toolReply(n));
    const twin = startFake((n) => toolReply(n));
    const thirdParty = compiled.providers.find((p) => p.id === "agentrouter")!;
    expect(thirdParty.protocols).toContain("anthropic-messages");
    const model = compiled.models.find((m) => m.providerId === "agentrouter" && MESSAGE_THREAD_MODELS.has(m.upstreamId))!.upstreamId;
    const keyed = new Conversation(makeAdapter(fake.url), ctx(fake.url, "agentrouter"), "s-3p", model);
    const unkeyed = new Conversation(makeAdapter(twin.url), ctx(twin.url, "agentrouter"), undefined, model);
    for (const c of [keyed, unkeyed]) {
      c.user("hi");
      await c.turn();
      c.results();
      await c.turn();
    }
    expect(fake.seen).toHaveLength(2);
    expect(twin.seen).toHaveLength(2);
    for (const s of [...fake.seen, ...twin.seen]) {
      expect("thread" in s.body).toBe(false);
      expect(s.beta.includes(MESSAGE_THREADS_BETA)).toBe(false);
    }
    // With a conversation key and without one: the same bytes.
    for (let i = 0; i < 2; i++) {
      expect(JSON.stringify(fake.seen[i]!.body)).toBe(JSON.stringify(twin.seen[i]!.body));
      expect(fake.seen[i]!.beta).toBe(twin.seen[i]!.beta);
    }
  });

  test("the anthropic row without the catalog field sends exactly what buildRequestBody builds, every request", async () => {
    const fake = startFake((n) => toolReply(n));
    const c = new Conversation(makeAdapter(fake.url, withoutContinuity), ctx(fake.url));
    c.user("hi");
    for (let i = 0; i < 3; i++) {
      const req = c.request();
      const expected = JSON.stringify(buildRequestBody(req, findDescriptor(withoutContinuity, "anthropic", MODEL), {}));
      await c.turn();
      expect(JSON.stringify(fake.seen[i]!.body)).toBe(expected);
      expect(fake.seen[i]!.beta.includes(MESSAGE_THREADS_BETA)).toBe(false);
      c.results();
    }
  });

  test("a user endpoint (a host's own baseUrl) sends exactly what buildRequestBody builds, every request", async () => {
    const fake = startFake((n) => toolReply(n));
    const c = new Conversation(makeAdapter(fake.url), ctx(fake.url, "anthropic", undefined, "user"));
    c.user("hi");
    for (let i = 0; i < 3; i++) {
      const expected = JSON.stringify(buildRequestBody(c.request(), findDescriptor(compiled, "anthropic", MODEL), {}));
      await c.turn();
      expect(JSON.stringify(fake.seen[i]!.body)).toBe(expected);
      expect(fake.seen[i]!.beta.includes(MESSAGE_THREADS_BETA)).toBe(false);
      c.results();
    }
  });

  test("an endpoint that is not the row's own api is sent without a thread, even marked reviewed", async () => {
    const fake = startFake((n) => toolReply(n));
    const c = new Conversation(createAnthropicMessagesAdapter({ catalog: compiled, retry: { maxRetries: 0 } }), ctx(fake.url));
    c.user("hi");
    await c.turn();
    c.results();
    await c.turn();
    expect(fake.seen.map((s) => "thread" in s.body)).toEqual([false, false]);
  });

  test("the row's own endpoint threads", async () => {
    const fake = startFake((n) => toolReply(n));
    const c = new Conversation(makeAdapter(fake.url), ctx(fake.url));
    c.user("hi");
    await c.turn();
    c.results();
    await c.turn();
    expect(fake.seen.map((s) => threadOf(s)?.type)).toEqual(["create", "continue"]);
  });

  test("a model the page does not list is sent without a thread", async () => {
    const fake = startFake((n) => endReply(n));
    // Sent as `claude-opus-4-5`; the page lists only the dated `claude-opus-4-5-20251101`.
    const model = "claude-opus-4.5";
    expect(MESSAGE_THREAD_MODELS.has("claude-opus-4-5")).toBe(false);
    const c = new Conversation(makeAdapter(fake.url), ctx(fake.url), "s", model);
    c.user("hi");
    await c.turn();
    c.user("again");
    await c.turn();
    expect(fake.seen.map((s) => "thread" in s.body)).toEqual([false, false]);
  });
});

describe("message threads: a tool loop", () => {
  test("a 20-round tool loop sends the whole conversation once, then only the new messages, each continuing the last reply", async () => {
    const fake = startFake((n) => (n < 20 ? toolReply(n) : endReply(n)));
    const c = new Conversation(makeAdapter(fake.url), ctx(fake.url));
    c.user("fix the bug");
    for (let round = 1; round <= 20; round++) {
      const plain = plainMessages(c);
      const plainBody = buildRequestBody(c.request(), findDescriptor(compiled, "anthropic", MODEL), {});
      const before = c.history.length;
      await c.turn();
      const s = fake.seen[round - 1]!;
      expect(s.status).toBe(200);
      expect(s.beta.split(",")).toContain(MESSAGE_THREADS_BETA);
      // The conversation the fake rebuilt is exactly what the plain request would have carried.
      expect(strip(s.conversation)).toEqual(plain as never);
      if (round === 1) {
        expect(threadOf(s)).toEqual({ type: "create" });
        expect(s.body["system"]).toBeDefined();
        expect(s.body["tools"]).toBeDefined();
      } else {
        expect(threadOf(s)).toEqual({ type: "continue", previous_message_id: `msg_${round - 1}` });
        expect("system" in s.body).toBe(false);
        expect("tools" in s.body).toBe(false);
        // Exactly the new message: the tool results that answer the previous reply.
        const sent = s.body["messages"] as Msg[];
        expect(sent).toHaveLength(1);
        expect(sent[0]!.role).toBe("user");
        expect((sent[0]!.content as Block[]).map((b) => b["type"])).toEqual(["tool_result"]);
        expect((sent[0]!.content as Block[])[0]!["tool_use_id"]).toBe(`toolu_${round - 1}`);
        // Every other field is the plain request's own, and nothing else rides.
        expect(Object.keys(s.body).sort()).toEqual([...Object.keys(plainBody).filter((k) => k !== "system" && k !== "tools"), "thread"].sort());
        for (const k of Object.keys(plainBody)) if (k !== "system" && k !== "tools" && k !== "messages") expect(s.body[k]).toEqual(plainBody[k]);
        // The fixed fields ride every request unchanged.
        expect(s.body["model"]).toBe(fake.seen[0]!.body["model"]);
        expect(JSON.stringify(s.body["thinking"])).toBe(JSON.stringify(fake.seen[0]!.body["thinking"]));
        expect(s.beta).toBe(fake.seen[0]!.beta);
      }
      expect(c.history.length).toBe(before + 1);
      if (round < 20) c.results();
    }
    expect(fake.seen).toHaveLength(20);
  });

  test("the prompt cache keeps hitting: one breakpoint per continue on its newest block, and every request reads the previous one's write", async () => {
    const fake = startFake((n) => (n < 6 ? toolReply(n) : endReply(n)));
    const c = new Conversation(makeAdapter(fake.url), ctx(fake.url));
    c.user("fix the bug");
    for (let round = 1; round <= 6; round++) {
      await c.turn();
      if (round < 6) c.results();
    }
    const markers = fake.seen.map((s) => ({ system: countMarkers(s.body["system"]), messages: countMarkers(s.body["messages"]), top: "cache_control" in s.body }));
    for (const [i, m] of markers.entries()) console.log(`L4-THREADS cache_control per request: #${i + 1} ${threadOf(fake.seen[i]!)?.type} system=${m.system} messages=${m.messages} top-level=${m.top} read=${fake.seen[i]!.cacheRead} write=${fake.seen[i]!.cacheWrite}`);
    expect(markers[0]).toEqual({ system: 2, messages: 1, top: false });
    expect(fake.seen[0]!.cacheRead).toBe(0);
    for (const m of markers.slice(1)) expect(m).toEqual({ system: 0, messages: 1, top: false });
    // The marker sits on the last block of the new messages.
    for (const s of fake.seen.slice(1)) {
      const sent = s.body["messages"] as Msg[];
      const last = (sent[sent.length - 1]!.content as Block[]).at(-1)!;
      expect(last["cache_control"]).toEqual({ type: "ephemeral" });
    }
    // Every request after the first reads everything up to the previous request's breakpoint.
    let previousEnd = 0;
    for (const [i, s] of fake.seen.entries()) {
      if (i > 0) expect(s.cacheRead!).toBe(previousEnd);
      previousEnd = s.cacheRead! + s.cacheWrite!;
    }
  });

  test("new messages that end in a system message put the breakpoint on the block before it", async () => {
    const fake = startFake((n) => toolReply(n));
    const c = new Conversation(makeAdapter(fake.url), ctx(fake.url));
    c.user("go");
    await c.turn();
    c.results();
    c.history.push({ role: "system", content: [{ type: "text", text: "a reminder" }] });
    await c.turn();
    const sent = fake.seen[1]!.body["messages"] as Msg[];
    expect(threadOf(fake.seen[1]!)?.type).toBe("continue");
    expect(sent.map((m) => m.role)).toEqual(["user", "system"]);
    expect(countMarkers(sent[1])).toBe(0);
    expect((sent[0]!.content as Block[]).at(-1)!["cache_control"]).toBeDefined();
  });
});

describe("message threads: falling back to the whole conversation", () => {
  test("a change of a fixed field starts a new chain with a full create", async () => {
    const fake = startFake((n) => toolReply(n));
    const c = new Conversation(makeAdapter(fake.url), ctx(fake.url));
    c.user("go");
    await c.turn();
    c.results();
    await c.turn({ toolChoice: { type: "auto" } as never });
    c.results();
    await c.turn({ toolChoice: { type: "auto" } as never });
    expect(fake.seen.map((s) => threadOf(s)?.type)).toEqual(["create", "create", "continue"]);
    expect(fake.seen[1]!.body["system"]).toBeDefined();
    expect(fake.seen.every((s) => s.status === 200)).toBe(true);
  });

  test("a change of system or tools starts a new chain", async () => {
    const fake = startFake((n) => toolReply(n));
    const c = new Conversation(makeAdapter(fake.url), ctx(fake.url));
    c.user("go");
    await c.turn();
    c.results();
    await c.turn({ tools: TOOLS.slice(0, 7) });
    expect(fake.seen.map((s) => threadOf(s)?.type)).toEqual(["create", "create"]);
  });

  test("a rewrite of earlier history (here: the first user message, as compaction or a fold would) starts a new chain", async () => {
    const fake = startFake((n) => toolReply(n));
    const c = new Conversation(makeAdapter(fake.url), ctx(fake.url));
    c.user("go");
    await c.turn();
    c.results();
    await c.turn();
    c.results();
    c.history[0] = { role: "user", content: "summary of the earlier conversation" };
    await c.turn();
    expect(fake.seen.map((s) => threadOf(s)?.type)).toEqual(["create", "continue", "create"]);
    expect(strip(fake.seen[2]!.conversation)).toEqual(strip(fake.seen[2]!.body["messages"]) as never);
  });

  test("after an empty reply behind a note the whole conversation goes again, the note as user text, and the chain goes on from there", async () => {
    const fake = startFake((n) => (n === 1 ? { blocks: [{ type: "text", text: "" }], stop: "end_turn" } : endReply(n)));
    const c = new Conversation(makeAdapter(fake.url), ctx(fake.url));
    c.user("go");
    c.history.push({ role: "system", content: "a note" });
    await c.turn();
    c.user("next");
    await c.turn();
    c.user("last");
    await c.turn();
    expect(fake.seen.map((s) => [threadOf(s)?.type, s.status])).toEqual([["create", 200], ["create", 200], ["continue", 200]]);
    const again = fake.seen[1]!.body["messages"] as Msg[];
    expect(again.map((m) => m.role)).toEqual(["user"]);
    expect((again[0]!.content as Block[]).map((b) => b["text"])).toEqual(["go", "a note", "next"]);
  });

  test("a rewrite of the last reply itself (dropped thinking) starts a new chain", async () => {
    const fake = startFake((n) => toolReply(n));
    const c = new Conversation(makeAdapter(fake.url), ctx(fake.url));
    c.user("go");
    await c.turn();
    const reply = c.history[1]!;
    const { nativeState: _state, ...rest } = reply;
    c.history[1] = { ...rest, content: (reply.content as ContentBlockLike[]).filter((b) => b.type !== "thinking") };
    c.results();
    await c.turn();
    expect(fake.seen.map((s) => threadOf(s)?.type)).toEqual(["create", "create"]);
  });

  test("thread_not_found sends one full create and the turn succeeds", async () => {
    const fake = startFake((n) => toolReply(n));
    const logs: Array<{ kind: string; detail?: unknown }> = [];
    const c = new Conversation(makeAdapter(fake.url), ctx(fake.url, "anthropic", logs));
    c.user("go");
    await c.turn();
    fake.threads.clear(); // expired
    c.results();
    const events = await c.turn();
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(fake.seen.map((s) => [threadOf(s)?.type, s.status])).toEqual([["create", 200], ["continue", 404], ["create", 200]]);
    expect(strip(fake.seen[2]!.body["messages"])).toEqual(plainMessagesFor(c, 1) as never);
    expect(logs.filter((l) => l.kind === "provider.thread_fallback").map((l) => l.detail)).toEqual([{ from: "continue", to: "create", status: 404, code: "thread_not_found" }]);
    // And the chain goes on from the replay's reply.
    c.results();
    await c.turn();
    expect(threadOf(fake.seen[3]!)).toEqual({ type: "continue", previous_message_id: "msg_2" });
  });

  for (const code of ["thread_fingerprint_mismatch", "thread_already_continued", "thread_continue_in_flight"]) {
    test(`${code} sends one full create and the turn succeeds`, async () => {
      const fake = startFake((n) => toolReply(n), { inject: (n) => (n === 2 ? errorBody(400, code) : undefined) });
      const c = new Conversation(makeAdapter(fake.url), ctx(fake.url));
      c.user("go");
      await c.turn();
      c.results();
      const events = await c.turn();
      expect(events.some((e) => e.type === "error")).toBe(false);
      expect(fake.seen.map((s) => [threadOf(s)?.type, s.status])).toEqual([["create", 200], ["continue", 400], ["create", 200]]);
    });
  }

  for (const [status, code] of [[400, undefined], [404, undefined], [422, undefined], [400, "some_new_code"]] as const) {
    test(`a continue refused with ${status} ${code ?? "and no code"} is sent once as a plain request, and the conversation stays plain`, async () => {
      const fake = startFake((n) => toolReply(n), { inject: (n) => (n === 2 ? errorBody(status, code) : undefined) });
      const c = new Conversation(makeAdapter(fake.url), ctx(fake.url));
      c.user("go");
      await c.turn();
      c.results();
      sleeps = 0;
      expect((await c.turn()).some((e) => e.type === "error")).toBe(false);
      c.results();
      await c.turn();
      expect(fake.seen.map((s) => [threadOf(s)?.type ?? "plain", s.status])).toEqual([["create", 200], ["continue", status], ["plain", 200], ["plain", 200]]);
      expect(fake.seen[2]!.beta.includes(MESSAGE_THREADS_BETA)).toBe(false);
      expect(sleeps).toBe(0);
    });
  }

  test("thread_not_found, then the full create refused: one plain request, and the conversation stays plain", async () => {
    const fake = startFake((n) => toolReply(n), {
      inject: (n, body) => {
        const type = (body["thread"] as { type?: string } | undefined)?.type;
        if (type === "continue") return errorBody(404, "thread_not_found");
        if (type === "create" && n > 1) return errorBody(400, undefined, "unknown field");
        return undefined;
      },
    });
    const c = new Conversation(makeAdapter(fake.url), ctx(fake.url));
    c.user("go");
    await c.turn();
    c.results();
    sleeps = 0;
    expect((await c.turn()).some((e) => e.type === "error")).toBe(false);
    c.results();
    await c.turn();
    expect(fake.seen.map((s) => [threadOf(s)?.type ?? "plain", s.status])).toEqual([["create", 200], ["continue", 404], ["create", 400], ["plain", 200], ["plain", 200]]);
    expect(sleeps).toBe(0);
  });

  test("a create refused with a 404 and no code (an unknown beta, a model without the feature) is sent once as plain, and the conversation stays plain", async () => {
    const fake = startFake((n) => toolReply(n), { inject: (_n, body) => ("thread" in body ? errorBody(404, undefined, "not found") : undefined) });
    const c = new Conversation(makeAdapter(fake.url), ctx(fake.url));
    c.user("go");
    expect((await c.turn()).some((e) => e.type === "error")).toBe(false);
    c.results();
    await c.turn();
    expect(fake.seen.map((s) => [threadOf(s)?.type ?? "plain", s.status])).toEqual([["create", 404], ["plain", 200], ["plain", 200]]);
  });

  test("a 401 or 429 on a threaded request is not the thread's doing: reported as before, with no resend", async () => {
    const fake = startFake((n) => toolReply(n), { inject: () => new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "bad key" } }), { status: 401, headers: { "content-type": "application/json" } }) });
    const c = new Conversation(makeAdapter(fake.url), ctx(fake.url));
    c.user("go");
    const events = await c.turn();
    expect(fake.seen).toHaveLength(1);
    expect(events.find((e) => e.type === "error")).toBeDefined();
  });

  test("thread_unsupported_request sends the request without a thread, and the adapter stops using threads", async () => {
    const fake = startFake((n) => toolReply(n), { inject: (_n, body) => ("thread" in body ? errorBody(400, "thread_unsupported_request") : undefined) });
    const c = new Conversation(makeAdapter(fake.url), ctx(fake.url));
    c.user("go");
    expect((await c.turn()).some((e) => e.type === "error")).toBe(false);
    c.results();
    await c.turn();
    expect(fake.seen.map((s) => [threadOf(s)?.type ?? "plain", s.status])).toEqual([["create", 400], ["plain", 200], ["plain", 200]]);
    expect(fake.seen[1]!.beta.includes(MESSAGE_THREADS_BETA)).toBe(false);
  });

  test("a create the API refuses is sent once more exactly as without threads; a genuine error is then reported", async () => {
    const fake = startFake((n) => toolReply(n), { inject: () => errorBody(400, undefined, "bad image") });
    const c = new Conversation(makeAdapter(fake.url), ctx(fake.url));
    c.user("go");
    const events = await c.turn();
    expect(fake.seen.map((s) => threadOf(s)?.type ?? "plain")).toEqual(["create", "plain"]);
    expect(events.find((e) => e.type === "error")).toBeDefined();
  });

  test("a create the API refuses is sent once as plain, and the conversation stays plain (one strike)", async () => {
    const fake = startFake((n) => toolReply(n), { inject: (_n, body) => ((body["thread"] as { type?: string } | undefined)?.type === "create" ? errorBody(400, undefined, "fixture refuses the create") : undefined) });
    const c = new Conversation(makeAdapter(fake.url), ctx(fake.url));
    c.user("go");
    for (let i = 0; i < 3; i++) {
      expect((await c.turn()).some((e) => e.type === "error")).toBe(false);
      c.results();
    }
    expect(fake.seen.map((s) => [threadOf(s)?.type ?? "plain", s.status])).toEqual([["create", 400], ["plain", 200], ["plain", 200], ["plain", 200]]);
  });

  test("a threaded request refused over a message goes as plain with the conversation as it is; only a plain one refused is simplified", async () => {
    const fault = "messages.0.content.0: tool_use ids must have a matching tool_result";
    const fake = startFake((n) => toolReply(n), { inject: (_n, body) => ("thread" in body ? errorBody(400, undefined, fault) : undefined) });
    const c = new Conversation(makeAdapter(fake.url), ctx(fake.url));
    c.user("go");
    expect((await c.turn()).some((e) => e.type === "error")).toBe(false);
    expect(fake.seen.map((s) => [threadOf(s)?.type ?? "plain", s.status])).toEqual([["create", 400], ["plain", 200]]);
    expect(strip(fake.seen[1]!.body["messages"])).toEqual(strip(fake.seen[0]!.body["messages"]) as never);
  });

  test("two continues that fail straight after a create turn threads off for that conversation (as the SDK helper's continue_unthreaded does)", async () => {
    const fake = startFake((n) => toolReply(n), { inject: (_n, body) => ((body["thread"] as { type?: string } | undefined)?.type === "continue" ? errorBody(404, "thread_not_found") : undefined) });
    const c = new Conversation(makeAdapter(fake.url), ctx(fake.url));
    c.user("go");
    for (let i = 0; i < 4; i++) {
      expect((await c.turn()).some((e) => e.type === "error")).toBe(false);
      c.results();
    }
    expect(fake.seen.map((s) => threadOf(s)?.type ?? "plain")).toEqual(["create", "continue", "create", "continue", "create", "plain"]);
  });

  test("when the system blocks already hold four breakpoints a continue carries none, and stays within four", async () => {
    const fake = startFake((n) => toolReply(n));
    const four = [0, 1, 2, 3].map((i) => ({ text: `block ${i} ${"words ".repeat(50)}`, cacheScope: "org" as const }));
    const c = new Conversation(makeAdapter(fake.url), ctx(fake.url));
    c.user("go");
    await c.turn({ systemBlocks: four, system: four.map((b) => b.text).join("\n\n") });
    c.results();
    await c.turn({ systemBlocks: four, system: four.map((b) => b.text).join("\n\n") });
    expect(fake.seen.map((s) => [threadOf(s)?.type, s.status, countMarkers(s.body)])).toEqual([["create", 200, 4], ["continue", 200, 0]]);
  });

  test("a prompt-too-long error is reported at once, never sent again", async () => {
    const fake = startFake((n) => toolReply(n), { inject: () => errorBody(400, undefined, "prompt is too long: 300000 tokens > 200000 maximum") });
    const c = new Conversation(makeAdapter(fake.url), ctx(fake.url));
    c.user("go");
    const events = await c.turn();
    expect(fake.seen).toHaveLength(1);
    expect(events.find((e) => e.type === "error")).toBeDefined();
  });

  test("a tool call cut off by max_tokens is not stored: the next request is a full create", async () => {
    const fake = startFake((n) => (n === 1 ? { blocks: [{ type: "text", text: "Writing" }, { type: "tool_use", id: "toolu_1", name: "Tool1", input: { path: "x" } }], stop: "max_tokens" } : toolReply(n)));
    const c = new Conversation(makeAdapter(fake.url), ctx(fake.url));
    c.user("go");
    await c.turn();
    c.results();
    await c.turn();
    expect(fake.seen.map((s) => [threadOf(s)?.type, s.status])).toEqual([["create", 200], ["create", 200]]);
  });

  test("after a refusal the next request is a full create", async () => {
    const fake = startFake((n) => (n === 1 ? { blocks: [{ type: "text", text: "no" }], stop: "refusal" } : endReply(n)));
    const c = new Conversation(makeAdapter(fake.url), ctx(fake.url));
    c.user("go");
    await c.turn();
    c.user("something else");
    await c.turn();
    expect(fake.seen.map((s) => threadOf(s)?.type)).toEqual(["create", "create"]);
  });

  test("pause_turn resumes with an empty messages list", async () => {
    const fake = startFake((n) => (n === 1 ? { blocks: [{ type: "text", text: "searching" }], stop: "pause_turn" } : endReply(n)));
    const c = new Conversation(makeAdapter(fake.url), ctx(fake.url));
    c.user("go");
    await c.turn();
    await c.turn({ resumesPausedTurn: true });
    expect(threadOf(fake.seen[1]!)).toEqual({ type: "continue", previous_message_id: "msg_1" });
    expect(fake.seen[1]!.body["messages"]).toEqual([]);
    expect(fake.seen[1]!.status).toBe(200);
    // The resumed reply merges with the paused one, and the chain goes on.
    c.user("next");
    await c.turn();
    expect(threadOf(fake.seen[2]!)).toEqual({ type: "continue", previous_message_id: "msg_2" });
    expect(strip(mergeTurns(fake.seen[2]!.conversation!))).toEqual(plainMessagesFor(c, 1) as never);
  });

  test("an abort mid-stream leaves no chain: the next request is a full create", async () => {
    const fake = startFake((n) => (n === 2 ? { blocks: [], stop: "end_turn", hang: true } : toolReply(n)));
    const c = new Conversation(makeAdapter(fake.url), ctx(fake.url));
    c.user("go");
    await c.turn();
    c.results();
    const abort = new AbortController();
    const pending = c.turn({ signal: abort.signal });
    for (let i = 0; i < 200 && !c.lastEvents.some((e) => e.type === "text_delta"); i++) await new Promise((r) => setTimeout(r, 5));
    abort.abort();
    await pending;
    await c.turn();
    expect(fake.seen.map((s) => threadOf(s)?.type)).toEqual(["create", "continue", "create"]);
  });

  test("a second request for the same conversation while one streams goes without a thread", async () => {
    const fake = startFake((n) => (n === 2 ? { blocks: [], stop: "end_turn", hang: true } : toolReply(n)));
    const adapter = makeAdapter(fake.url);
    const c = new Conversation(adapter, ctx(fake.url));
    c.user("go");
    await c.turn();
    c.results();
    const abort = new AbortController();
    const pending = c.turn({ signal: abort.signal });
    for (let i = 0; i < 200 && !c.lastEvents.some((e) => e.type === "text_delta"); i++) await new Promise((r) => setTimeout(r, 5));
    const side = new Conversation(adapter, ctx(fake.url));
    side.history = c.history.slice();
    await side.turn();
    abort.abort();
    await pending;
    expect(fake.seen.map((s) => threadOf(s)?.type ?? "plain")).toEqual(["create", "continue", "plain"]);
  });

  test("several conversations on one adapter keep their own chains", async () => {
    const fake = startFake((n) => toolReply(n));
    const adapter = makeAdapter(fake.url);
    const a = new Conversation(adapter, ctx(fake.url), "session-a");
    const b = new Conversation(adapter, ctx(fake.url), "session-b");
    a.user("a");
    b.user("b");
    await a.turn();
    await b.turn();
    a.results();
    b.results();
    await a.turn();
    await b.turn();
    expect(fake.seen.map((s) => threadOf(s))).toEqual([{ type: "create" }, { type: "create" }, { type: "continue", previous_message_id: "msg_1" }, { type: "continue", previous_message_id: "msg_2" }]);
  });
});

/** Adjacent assistant messages as one turn (a paused reply and its continuation are one wire message). */
function mergeTurns(conversation: Msg[]): Msg[] {
  const out: Msg[] = [];
  for (const m of conversation) {
    const last = out[out.length - 1];
    const blocks = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
    if (last !== undefined && last.role === "assistant" && m.role === "assistant") last.content = [...(last.content as Block[]), ...blocks];
    else out.push({ role: m.role, content: blocks });
  }
  return out;
}

/** The plain messages for the history minus its last `drop` messages (the request that was just sent). */
function plainMessagesFor(c: Conversation, drop: number): unknown {
  const req = c.request();
  req.messages = req.messages.slice(0, req.messages.length - drop);
  return strip(buildRequestBody(req, findDescriptor(compiled, "anthropic", MODEL), {})["messages"]);
}

describe("message threads: measured on the fake", () => {
  test("request bytes per round over 50 tool rounds, with and without threads", async () => {
    const run = async (catalog: WinterCatalog): Promise<number[]> => {
      const fake = startFake((n) => (n < 50 ? toolReply(n) : endReply(n)));
      const c = new Conversation(makeAdapter(fake.url, catalog), ctx(fake.url));
      c.user("refactor the module");
      for (let round = 1; round <= 50; round++) {
        await c.turn();
        if (round < 50) c.results();
      }
      expect(fake.seen.every((s) => s.status === 200)).toBe(true);
      return fake.seen.map((s) => s.bytes);
    };
    const withThreads = await run(compiled);
    const without = await run(withoutContinuity);
    for (let i = 0; i < 50; i++) console.log(`L4-THREADS round ${i + 1}: with=${withThreads[i]} without=${without[i]}`);
    const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
    console.log(`L4-THREADS total over 50 rounds: with=${sum(withThreads)} without=${sum(without)} (${((100 * sum(withThreads)) / sum(without)).toFixed(1)}%)`);
    expect(withThreads[0]).toBe(without[0]! + JSON.stringify({ thread: { type: "create" } }).length - 1);
    for (let i = 1; i < 50; i++) expect(withThreads[i]!).toBeLessThan(without[i]!);
  });
});
