// A window only the server knows (Ollama's), from the adapter through the bridge to the engine: the real engine, bridge
// and local adapter, with the Ollama server alone stood in. No account, no network.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContextUsage, RuntimeConfig, WinterFrame } from "@waifucave/clover-agent-sdk";
import { createLocalOpenAIAdapter, createMemoryCredentialStore, type ProviderContext, type ResolvedModel } from "@waifucave/clover-provider-runtime";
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
});

/** An Ollama holding `llama3.2` at `window()` tokens; each answer reports `usage()` prompt tokens. */
function ollama(window: () => number, usage: (turn: number) => number = () => 100): Array<Record<string, unknown>> {
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path === "/api/generate") return Response.json({ done: true });
    if (path === "/api/ps") return Response.json({ models: [{ name: "llama3.2:latest", context_length: window() }] });
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `answer ${bodies.length}` }, finish_reason: "stop" }], usage: { prompt_tokens: usage(bodies.length), completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`);
  }) as unknown as typeof fetch;
  return bodies;
}

const adapter = createLocalOpenAIAdapter({ descriptors: () => undefined });
const context: ProviderContext = { connection: { providerId: "ollama-local", baseUrl: "http://127.0.0.1:11434/v1", local: true }, credentials: createMemoryCredentialStore([]), authRef: { kind: "none" }, stallTimeoutMs: 5000, log: () => {} };

/** A session on it, with a compaction that fires by the engine's own rule and keeps the last message. */
function session() {
  const frames: WinterFrame[] = [];
  const { host, runtime } = createInMemoryChannel();
  const compaction = { calls: 0 };
  const done = runEngine({
    config: { sessionId: `window-${randomUUID()}`, cwd, winterHome: home, model: "ollama-local/llama3.2", permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true, tools: [] } as unknown as RuntimeConfig,
    input: runtime.input,
    output: runtime.output,
    provider: adapterAsProvider({ adapter, providerId: "ollama-local", providerModelId: "llama3.2", modelKey: "ollama-local/llama3.2" } as ResolvedModel, context),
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

  test("when nothing can be taken out, the turn says what to raise, and nothing is sent cut short", async () => {
    const bodies = ollama(() => 4096);
    const s = session();
    const result = await s.turn(words(12_000));
    expect(result).toMatchObject({ is_error: true, terminal_reason: "prompt_too_long" });
    expect(String(result["result"])).toContain("4096");
    expect(String(result["result"])).toContain("OLLAMA_CONTEXT_LENGTH");
    expect(bodies).toEqual([]);
    await s.end();
  });
});
