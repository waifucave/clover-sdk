// Ollama drops the start of a conversation that no longer fits the window it loaded the model with, and says nothing.
// The window is read from the server before each turn, as its documentation describes: an empty `/api/generate` loads
// the model (https://docs.ollama.com/faq), and `/api/ps` states its `context_length` (https://docs.ollama.com/api/ps).
// This is the way for a release before 0.12.6, which can't be asked to refuse (`ollama-turn.ts`).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createLocalOpenAIAdapter } from "./local.ts";
import { forgetOllama } from "./ollama-turn.ts";
import { collect, soleError, testContext } from "./testing.ts";
import type { TurnRequest } from "../../types.ts";

const ORIGIN = "http://127.0.0.1:11434";
const adapter = createLocalOpenAIAdapter({ descriptors: () => undefined });
const context = () => testContext({ providerId: "ollama-local", baseUrl: `${ORIGIN}/v1`, local: true, apiKey: null });

const original = globalThis.fetch;
// What was learned of a server is kept for the process, and the whole suite is one process.
beforeEach(() => forgetOllama());
afterEach(() => {
  globalThis.fetch = original;
  forgetOllama();
});

/** An Ollama that holds `llama3.2:latest` at `window` tokens (`undefined`: it doesn't say), and records what it is sent. */
async function ollama(window: number | undefined, preload = 200): Promise<{ paths: string[]; bodies: Array<Record<string, unknown>> }> {
  const seen = { paths: [] as string[], bodies: [] as Array<Record<string, unknown>> };
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    seen.paths.push(path);
    if (path === "/api/version") return Response.json({ version: "0.12.5" });
    if (path === "/api/chat") return new Response(`${JSON.stringify({ message: { content: "cut" }, done: true })}\n`);
    if (path === "/api/generate") return Response.json({ done: true }, { status: preload });
    if (path === "/api/ps") return Response.json({ models: [{ name: "llama3.2:latest", model: "llama3.2:latest", ...(window !== undefined ? { context_length: window } : {}) }] });
    seen.bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`);
  }) as unknown as typeof fetch;
  // The first turn to a server is how its age is learned; the rows are the turns after it.
  await collect(adapter.streamTurn(turn("hi"), context()));
  seen.paths.length = 0;
  seen.bodies.length = 0;
  return seen;
}

const turn = (content: string, over: Partial<TurnRequest> = {}): TurnRequest => ({ model: "llama3.2", messages: [{ role: "user", content }], ...over });
const LONG = "word ".repeat(6000); // about 10,000 tokens

describe("an Ollama too old to refuse: a conversation is still never cut short without anyone knowing", () => {
  test("a small window: the request is not sent, and compaction is asked for at that size", async () => {
    const server = await ollama(4096);
    const error = soleError(await collect(adapter.streamTurn(turn(LONG), context()))).error;
    expect(error).toMatchObject({ code: "bad_request", retryable: false, contextOverflow: true, contextWindow: 4096 });
    expect(error.message).toContain("4096");
    expect(error.message).toContain("OLLAMA_CONTEXT_LENGTH");
    expect(server.paths).toEqual(["/api/generate", "/api/ps"]);
  });

  test("a window the person raised: it goes out, the answer held inside it, and the window is reported", async () => {
    const server = await ollama(32_768);
    const events = await collect(adapter.streamTurn(turn(LONG), context()));
    expect(events.find((e) => e.type === "usage")).toMatchObject({ contextWindow: 32_768 });
    const limit = server.bodies[0]!["max_tokens"] as number;
    expect(limit).toBeGreaterThan(20_000);
    expect(limit).toBeLessThan(32_768 - 9000);
  });

  test("a smaller limit of the host's own stays", async () => {
    const server = await ollama(32_768);
    await collect(adapter.streamTurn(turn("hello", { maxOutputTokens: 50 }), context()));
    expect(server.bodies[0]!["max_tokens"]).toBe(50);
  });

  for (const [how, window, preload] of [["`/api/ps` states no window", undefined, 200], ["the model can't be loaded first", 4096, 404]] as const) {
    test(`a server that does not say (${how}): the request goes as it is`, async () => {
      const server = await ollama(window, preload);
      const events = await collect(adapter.streamTurn(turn(LONG), context()));
      expect(events.at(-1)).toMatchObject({ type: "done" });
      expect(server.bodies[0]!["max_tokens"]).toBeUndefined();
      expect(events.find((e) => e.type === "usage")).not.toHaveProperty("contextWindow");
    });
  }

  test("digits count as the tokens they are, one each at the worst", async () => {
    await ollama(8192);
    const error = soleError(await collect(adapter.streamTurn(turn("7".repeat(9000)), context()))).error;
    expect(error).toMatchObject({ contextOverflow: true });
  });

  test("the other local servers are asked nothing first", async () => {
    const server = await ollama(4096);
    await collect(adapter.streamTurn(turn(LONG), testContext({ providerId: "vllm", baseUrl: `${ORIGIN}/v1`, local: true, apiKey: null })));
    expect(server.paths).toEqual(["/v1/chat/completions"]);
  });
});
