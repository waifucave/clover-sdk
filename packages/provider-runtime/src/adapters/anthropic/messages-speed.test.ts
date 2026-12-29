// 0.0.108: a faster mode's row on the Anthropic Messages wire -- `claude-opus-5-5-fast` runs `claude-opus-5-5` with
// `speed: "fast"` (https://platform.claude.com/docs/en/build-with-claude/fast-mode), the usage says what really ran, and
// a fast-limit 429 waits out one short `retry-after` or runs the request at standard speed.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { serve } from "bun";
import { loadCatalog } from "@waifucave/clover-provider-catalog";
import { buildRequestBody, createAnthropicMessagesAdapter, findDescriptor } from "./messages.ts";
import { createMemoryCredentialStore } from "../../credentials/memory.ts";
import type { ProviderContext, ProviderEvent, TurnRequest } from "../../types.ts";

interface Seen {
  body: Record<string, unknown>;
  beta: string | undefined;
}

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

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

const frame = (event: string, payload: unknown): string => `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
const stream = (speed: string | undefined): string =>
  frame("message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], usage: { input_tokens: 1000, output_tokens: 1, ...(speed !== undefined ? { speed } : {}) } } }) +
  frame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
  frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }) +
  frame("content_block_stop", { type: "content_block_stop", index: 0 }) +
  frame("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 10 } }) +
  frame("message_stop", { type: "message_stop" });

/** A loopback Messages endpoint answering each request with the next scripted reply. */
function start(replies: Array<(body: Record<string, unknown>) => Response>): { url: string; seen: Seen[] } {
  const seen: Seen[] = [];
  const server = serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = JSON.parse(await req.text()) as Record<string, unknown>;
      seen.push({ body, beta: req.headers.get("anthropic-beta") ?? undefined });
      const reply = replies[Math.min(seen.length - 1, replies.length - 1)]!;
      return reply(body);
    },
  });
  stops.push(async () => void (await server.stop(true)));
  return { url: `http://127.0.0.1:${server.port}`, seen };
}

const ok = (body: Record<string, unknown>): Response => new Response(stream(body["speed"] === "fast" ? "fast" : "standard"), { headers: { "content-type": "text/event-stream" } });
const limited = (retryAfterSeconds?: number) => (): Response =>
  new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "fast mode rate limit" } }), {
    status: 429,
    headers: { "content-type": "application/json", ...(retryAfterSeconds !== undefined ? { "retry-after": String(retryAfterSeconds) } : {}) },
  });

const overloaded = (retryAfterSeconds?: number) => (): Response =>
  new Response(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }), {
    status: 529,
    headers: { "content-type": "application/json", ...(retryAfterSeconds !== undefined ? { "retry-after": String(retryAfterSeconds) } : {}) },
  });

const catalog = loadCatalog();
const ctx = (url: string): ProviderContext => ({
  connection: { providerId: "anthropic", baseUrl: url, local: true },
  credentials: createMemoryCredentialStore(),
  authRef: { kind: "inline", value: "fixture" },
  stallTimeoutMs: 2_000,
  log: () => {},
});
const adapter = () => createAnthropicMessagesAdapter({ catalog, retry: { maxRetries: 0, random: () => 0, sleep: async () => {} } });
const request = (model: string): TurnRequest => ({ model, messages: [{ role: "user", content: "hi" }] });

async function run(url: string, model: string): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const event of adapter().streamTurn(request(model), ctx(url))) events.push(event);
  return events;
}
const usageOf = (events: ProviderEvent[]) => events.find((e): e is Extract<ProviderEvent, { type: "usage" }> => e.type === "usage");

describe("a faster mode's row on the Messages wire (0.0.108)", () => {
  test("a billing refusal ends the request even on a fast row", async () => {
    const s = start([() => Response.json({ error: { type: "billing_error" } }, { status: 429 }), ok]);
    const events = await run(s.url, "claude-opus-5-5-fast");
    expect(s.seen).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: "error", error: { code: "billing", retryable: false } });
  });

  test("the fast row sends its BASE model id with speed: \"fast\"; the base row sends neither", () => {
    const fast = buildRequestBody(request("claude-opus-5-5-fast"), findDescriptor(catalog, "anthropic", "claude-opus-5-5-fast"), {});
    expect(fast["model"]).toBe("claude-opus-5-5");
    expect(fast["speed"]).toBe("fast");
    const base = buildRequestBody(request("claude-opus-5-5"), findDescriptor(catalog, "anthropic", "claude-opus-5-5"), {});
    expect(base["model"]).toBe("claude-opus-5-5");
    expect("speed" in base).toBe(false);
  });

  test("a model whose name merely ends in -fast but carries no variant field is sent as named, with no speed", () => {
    const base = catalog.models.find((m) => m.key === "anthropic/claude-opus-5-5")!;
    const ordinary = { ...base, key: "anthropic/acme-fast", upstreamId: "acme-fast", aliases: [] };
    const body = buildRequestBody(request("acme-fast"), ordinary, {});
    expect(body["model"]).toBe("acme-fast");
    expect("speed" in body).toBe(false);
  });

  test("it ran fast: the usage says so and carries no note", async () => {
    const s = start([ok]);
    const usage = usageOf(await run(s.url, "claude-opus-5-5-fast"));
    expect(s.seen.map((r) => r.body["speed"])).toEqual(["fast"]);
    expect(usage?.speed).toBe("fast");
    expect(usage?.speedNote).toBeUndefined();
  });

  test("the base row's usage carries no speed at all", async () => {
    const s = start([ok]);
    const usage = usageOf(await run(s.url, "claude-opus-5-5"));
    expect(usage?.speed).toBeUndefined();
  });

  test("a fast-limit 429 with a short retry-after is waited out once, and the retry runs fast", async () => {
    const s = start([limited(1), ok]);
    const events = await run(s.url, "claude-opus-5-5-fast");
    expect(s.seen.map((r) => r.body["speed"])).toEqual(["fast", "fast"]);
    expect(usageOf(events)?.speed).toBe("fast");
    expect(events.some((e) => e.type === "error")).toBe(false);
  });

  test("`x-should-retry: false` is about that request: standard speed is still tried, without the wait", async () => {
    const s = start([() => new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "fast mode rate limit" } }), { status: 429, headers: { "x-should-retry": "false", "retry-after": "1" } }), ok]);
    const events = await run(s.url, "claude-opus-5-5-fast");
    expect(s.seen.map((r) => r.body["speed"])).toEqual(["fast", undefined]);
    expect(events.some((e) => e.type === "error")).toBe(false);
  });

  test("a fast-limit 429 with no short retry-after runs the request at standard speed at once, and says why", async () => {
    const s = start([limited(), ok]);
    const events = await run(s.url, "claude-opus-5-5-fast");
    expect(s.seen.map((r) => r.body["speed"])).toEqual(["fast", undefined]);
    expect(s.seen[1]!.body["model"]).toBe("claude-opus-5-5");
    const usage = usageOf(events);
    expect(usage?.speed).toBe("standard");
    expect(usage?.speedNote).toBe("ran at standard speed: the fast limit was reached");
    expect(events.some((e) => e.type === "error")).toBe(false);
  });

  test("a second 429 after the one wait falls back to standard rather than failing the turn", async () => {
    const s = start([limited(1), limited(1), ok]);
    const events = await run(s.url, "claude-opus-5-5-fast");
    expect(s.seen.map((r) => r.body["speed"])).toEqual(["fast", "fast", undefined]);
    expect(usageOf(events)?.speed).toBe("standard");
  });

  test("a 529 (overloaded) on a fast request takes the 429 path: one short retry-after is waited out, and the retry runs fast", async () => {
    const s = start([overloaded(1), ok]);
    const events = await run(s.url, "claude-opus-5-5-fast");
    expect(s.seen.map((r) => r.body["speed"])).toEqual(["fast", "fast"]);
    expect(usageOf(events)?.speed).toBe("fast");
    expect(events.some((e) => e.type === "error")).toBe(false);
  });

  test("a 529 on a fast request with no retry-after, or one over 5 s, resends at standard speed with the speed note", async () => {
    for (const reply of [overloaded(), overloaded(6)]) {
      const s = start([reply, ok]);
      const events = await run(s.url, "claude-opus-5-5-fast");
      expect(s.seen.map((r) => r.body["speed"])).toEqual(["fast", undefined]);
      expect(s.seen[1]!.body["model"]).toBe("claude-opus-5-5");
      const usage = usageOf(events);
      expect(usage?.speed).toBe("standard");
      expect(usage?.speedNote).toBe("ran at standard speed: the fast limit was reached");
      expect(events.some((e) => e.type === "error")).toBe(false);
    }
  });

  test("a second 529 after the one wait falls back to standard rather than failing the turn", async () => {
    const s = start([overloaded(1), overloaded(1), ok]);
    const events = await run(s.url, "claude-opus-5-5-fast");
    expect(s.seen.map((r) => r.body["speed"])).toEqual(["fast", "fast", undefined]);
    expect(usageOf(events)?.speed).toBe("standard");
    expect(usageOf(events)?.speedNote).toBe("ran at standard speed: the fast limit was reached");
  });

  test("a provider that served the fast request at standard is reported as standard, with a note", async () => {
    const s = start([() => new Response(stream("standard"), { headers: { "content-type": "text/event-stream" } })]);
    const usage = usageOf(await run(s.url, "claude-opus-5-5-fast"));
    expect(usage?.speed).toBe("standard");
    expect(usage?.speedNote).toContain("ran at standard speed");
  });

  test("a 429 on an ordinary row is not touched by the fast fallback", async () => {
    const s = start([limited()]);
    const events = await run(s.url, "claude-opus-5-5");
    expect(s.seen).toHaveLength(1);
    expect(events.find((e) => e.type === "error")?.type).toBe("error");
  });
});
