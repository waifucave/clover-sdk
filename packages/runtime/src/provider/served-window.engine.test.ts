// A window only the server knows (Ollama's), from the adapter through the bridge to the engine: the real engine, bridge
// and local adapter, with the Ollama server alone stood in. No account, no network.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContextUsage, RuntimeConfig, WinterFrame } from "@waifucave/clover-agent-sdk";
import { createLocalOpenAIAdapter, createMemoryCredentialStore, estimatePromptTokens, type ProviderContext, type ResolvedModel } from "@waifucave/clover-provider-runtime";
import { forgetOllama } from "../../../provider-runtime/src/adapters/openai/ollama-turn.ts";
import { runEngine, type EngineOptions } from "../engine.ts";
import { createInMemoryChannel } from "../protocol/channel.ts";
import "../tools/impl/index.ts";
import { adapterAsProvider } from "./bridge.ts";

let home: string, cwd: string;
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "served-window-home-"));
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "served-window-cwd-")));
});
afterAll(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});
const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
  forgetOllama();
});

/** An Ollama holding `llama3.2` at `window()` tokens of its own, which refuses what doesn't fit; each answer reports `usage()` prompt tokens. */
function ollama(window: () => number, usage: (turn: number, prompt: number) => number = () => 100, most = Number.MAX_SAFE_INTEGER, loads: (numCtx: number | undefined) => string | undefined = () => undefined, states = true): Array<Record<string, any>> {
  const answered: Array<Record<string, any>> = [];
  let held = window();
  forgetOllama();
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path === "/api/version") return Response.json({ version: "0.40.26" });
    if (path === "/api/ps") return states ? Response.json({ models: [{ name: "llama3.2:latest", context_length: held }] }) : new Response("404 page not found", { status: 404 });
    const body = JSON.parse(String(init?.body)) as Record<string, any>;
    const numCtx = body.options?.num_ctx as number | undefined;
    const failure = loads(numCtx);
    if (failure !== undefined) return Response.json({ error: failure }, { status: 500 });
    held = Math.min(numCtx ?? window(), most);
    if (estimatePromptTokens(body.messages) >= held) return Response.json({ error: "the prompt is longer than the context length currently available to the model" }, { status: 400 });
    answered.push(body);
    return new Response(`${JSON.stringify({ message: { content: `answer ${answered.length}` }, done: true, done_reason: "stop", prompt_eval_count: usage(answered.length, estimatePromptTokens(body.messages)), eval_count: 2 })}\n`);
  }) as unknown as typeof fetch;
  return answered;
}

const adapter = createLocalOpenAIAdapter({ descriptors: () => undefined });
const context: ProviderContext = { connection: { providerId: "ollama-local", baseUrl: "http://127.0.0.1:11434/v1", local: true }, credentials: createMemoryCredentialStore([]), authRef: { kind: "none" }, stallTimeoutMs: 5000, log: () => {} };

/** A session on it, with a compaction that fires by the engine's own rule and keeps the last message. */
function session(systemPrompt?: string) {
  const frames: WinterFrame[] = [];
  const { host, runtime } = createInMemoryChannel();
  const compaction = { calls: 0 };
  const done = runEngine({
    config: { sessionId: `window-${randomUUID()}`, cwd, winterHome: home, model: "ollama-local/llama3.2", permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true, tools: [] } as unknown as RuntimeConfig,
    input: runtime.input,
    output: runtime.output,
    provider: adapterAsProvider({ adapter, providerId: "ollama-local", providerModelId: "llama3.2", modelKey: "ollama-local/llama3.2" } as ResolvedModel, context),
    ...(systemPrompt !== undefined ? { agentSystemPrompt: systemPrompt } : {}),
    compactionController: {
      shouldCompact: (a: { contextTokens(): number; limit(): number }) => a.contextTokens() >= 0.92 * a.limit(),
      async compact(input: { messages: unknown[] }) {
        compaction.calls++;
        return { summary: "SUMMARY-OF-EARLIER-TURNS", retained: input.messages.slice(-1), preTokens: 1, evidencedToolNames: [] };
      },
    },
  } as unknown as EngineOptions);
  const reading = (async () => {
    for await (const f of host.input) frames.push(f);
  })();
  const until = async (what: () => boolean): Promise<void> => {
    for (let i = 0; i < 2000 && !what(); i++) await Bun.sleep(2);
    if (!what()) throw new Error(`never: ${what}`);
  };
  const results = () => frames.flatMap((f) => (f.type === "data" && (f as { message: { type: string } }).message.type === "result" ? [(f as unknown as { message: Record<string, unknown> }).message] : []));
  return {
    compaction,
    turn: async (text: string) => {
      const before = results().length;
      host.output.write({ type: "user", text });
      await until(() => results().length > before);
      return results().at(-1)!;
    },
    window: async () => {
      host.output.write({ type: "control_request", requestId: "usage", subtype: "context_usage", payload: undefined });
      const mine = () => frames.find((f) => f.type === "control_response" && f.requestId === "usage");
      await until(() => mine() !== undefined);
      return (mine() as unknown as { payload: { usage: ContextUsage } }).payload.usage.window;
    },
    end: async () => {
      host.output.write({ type: "control_request", requestId: "end", subtype: "end_input", payload: undefined });
      await done;
      await reading;
    },
  };
}

/** About `tokens` tokens of English, as the adapter estimates. */
const words = (tokens: number, word = "word ") => word.repeat(Math.round((tokens * 3) / word.length));

describe("the engine works at the window the server states", () => {
  test("the context is counted against it", async () => {
    ollama(() => 65_536);
    const s = session();
    await s.turn("hello");
    expect(await s.window()).toBe(65_536);
    await s.end();
  });

  test("a conversation that no longer fits is compacted and then answered", async () => {
    const bodies = ollama(() => 65_536);
    const s = session();
    await s.turn(words(36_000, "alfa "));
    expect(await s.turn(words(36_000, "beta "))).toMatchObject({ is_error: false, result: "answer 2" });
    expect(s.compaction.calls).toBe(1);
    // The request that would not have fitted never left.
    expect(bodies).toHaveLength(2);
    expect(JSON.stringify(bodies[1])).toContain("SUMMARY-OF-EARLIER-TURNS");
    expect(JSON.stringify(bodies[1])).not.toContain("alfa ");
    await s.end();
  });

  test("it compacts before the window is full, as with any model", async () => {
    ollama(() => 65_536, (turn) => (turn === 1 ? 62_000 : 100));
    const s = session();
    await s.turn("one");
    await s.turn("two");
    expect(s.compaction.calls).toBe(1);
    await s.end();
  });

  test("a long Japanese conversation is summarized inside the window, and goes on", async () => {
    const bodies = ollama(() => 65_536);
    const s = session();
    await s.turn("\u3042".repeat(36_000));
    expect(await s.turn("\u3044".repeat(36_000))).toMatchObject({ is_error: false, result: "answer 2" });
    expect(s.compaction.calls).toBe(1);
    expect(estimatePromptTokens(bodies.at(-1)!.messages)).toBeLessThan(65_536);
    await s.end();
  });

  test("a model too small for the instructions: the sentence as it is, with its code, and no compaction", async () => {
    ollama(() => 4096, () => 100, 4096);
    const s = session("word ".repeat(9000));
    const result = await s.turn("hello");
    expect(result).toMatchObject({ is_error: true, provider_error_code: "local_model_window_too_small" });
    expect(String(result["result"])).toMatch(/^llama3\.2 holds at most 4096 tokens/);
    expect(s.compaction.calls).toBe(0);
    await s.end();
  });

  test("a computer that can't load it: the sentence as it is, with its code", async () => {
    ollama(() => 4096, () => 100, Number.MAX_SAFE_INTEGER, (numCtx) => (numCtx === undefined ? undefined : "model requires more system memory than is available"));
    const s = session();
    const result = await s.turn(words(12_000));
    expect(result).toMatchObject({ is_error: true, provider_error_code: "local_model_load_failed", result: "This computer couldn't load llama3.2 with room for 32,768 tokens. Choose a smaller model for this bot." });
    await s.end();
  });

  test("a small window of the server's own is not what the conversation is compacted to: it grows past it, at 32k", async () => {
    // Each answer counts the prompt it was given, as the server does.
    const bodies = ollama(() => 4096, (_, prompt) => prompt);
    const s = session();
    await s.turn("hello");
    // The second leaves about 3900 tokens: inside 4096, and past the point where a window of 4096 is compacted to.
    for (const word of ["alfa ", "beta ", "gama "]) expect(await s.turn(words(1950, word))).toMatchObject({ is_error: false });
    expect(s.compaction.calls).toBe(0);
    expect(bodies.at(-1)!.options?.num_ctx).toBe(32_768);
    expect(await s.window()).toBe(32_768);
    await s.end();
  });

  test("a window the server won't state: an overflow is compacted and answered, not sent round again", async () => {
    const bodies = ollama(() => 65_536, () => 100, Number.MAX_SAFE_INTEGER, () => undefined, false);
    const s = session();
    await s.turn(words(36_000, "alfa "));
    expect(await s.turn(words(36_000, "beta "))).toMatchObject({ is_error: false, result: "answer 2" });
    expect(s.compaction.calls).toBe(1);
    expect(bodies.map((b) => b.options?.num_ctx)).toEqual([undefined, undefined]);
    await s.end();
  });
});
