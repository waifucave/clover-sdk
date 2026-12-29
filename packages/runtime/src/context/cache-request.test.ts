// WS-23 items 6, 8 and 9 at the engine: what the engine puts on each provider request for the prompt
// cache (the system-prompt lifetime, the cache-routing key, the previous response id for
// diagnostics) and what it reports back on the turn's result. Ground truth is the LIVE provider
// request and the result frame.
import { describe, expect, test } from "bun:test";
import type { RuntimeConfig, WinterFrame } from "@waifucave/clover-agent-sdk";
import { createInMemoryChannel } from "../protocol/channel.ts";
import { promptCacheKeyFor, promptCacheTtlFor, runEngine, type EngineOptions, type ProviderRequest, type ProviderTurn } from "../engine.ts";
import { stubExecutor } from "../provider/mock.ts";
import { loadCatalog } from "@waifucave/clover-provider-catalog";
import { describeCatalogModel } from "../production-wiring.ts";

async function drive(opts: { config?: Partial<RuntimeConfig>; prompts: string[]; generate?: (req: ProviderRequest, index: number) => ProviderTurn; engine?: Partial<EngineOptions> }) {
  const requests: ProviderRequest[] = [];
  const { host, runtime } = createInMemoryChannel();
  const done = runEngine({
    config: { sessionId: "ws23-cache-session", cwd: "/winter-fixture", model: "anthropic/claude-opus-5-5", ...(opts.config ?? {}) },
    input: runtime.input,
    output: runtime.output,
    provider: {
      async generate(req) {
        requests.push(req);
        return opts.generate?.(req, requests.length - 1) ?? { kind: "text", text: `reply ${requests.length}` };
      },
    },
    tools: stubExecutor,
    ...(opts.engine ?? {}),
  } as EngineOptions);
  const frames: WinterFrame[] = [];
  const reader = (async () => {
    for await (const f of host.input) frames.push(f);
  })();
  const results = (): Array<Record<string, unknown>> =>
    frames.filter((f) => f.type === "data" && (f as { message: { type: string } }).message.type === "result").map((f) => (f as unknown as { message: Record<string, unknown> }).message);
  for (let i = 0; i < opts.prompts.length; i++) {
    host.output.write({ type: "user", text: opts.prompts[i]! });
    for (let n = 0; n < 2000 && results().length < i + 1; n++) await new Promise((r) => setTimeout(r, 2));
  }
  host.output.write({ type: "control_request", requestId: "end", subtype: "end_input", payload: undefined });
  await done;
  await reader;
  return { requests, results: results() };
}

describe("the system prompt's cache lifetime (WS-23 item 6)", () => {
  test("one reader, defaulting to 5 minutes", () => {
    expect(promptCacheTtlFor({})).toBe("5m");
    expect(promptCacheTtlFor({ promptCacheTtl: "5m" })).toBe("5m");
    expect(promptCacheTtlFor({ promptCacheTtl: "1h" })).toBe("1h");
  });

  test("`promptCacheTtl: \"1h\"` reaches every request; the default sends no field at all", async () => {
    const hour = await drive({ config: { promptCacheTtl: "1h" }, prompts: ["one", "two"] });
    expect(hour.requests.map((r) => r.cacheTtl)).toEqual(["1h", "1h"]);
    const plain = await drive({ prompts: ["one"] });
    expect("cacheTtl" in plain.requests[0]!).toBe(false);
  });

  test("twelve-hour writes count once in the prompt and never as five-minute writes", async () => {
    const { results } = await drive({
      prompts: ["one"],
      generate: () => ({ kind: "text", text: "ok", usage: {
        inputTokens: 10, outputTokens: 2, cacheReadTokens: 11,
        cacheWriteTokens: 12, cacheWrite12hTokens: 12,
      } }),
    });
    expect(results[0]).toMatchObject({
      context_tokens: 33,
      usage: { cache_creation_input_tokens: 12, cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 } },
    });
  });

  test("the result's `cache_creation` splits the writes by lifetime as the provider reported them", async () => {
    const { results } = await drive({
      prompts: ["one"],
      generate: () => ({ kind: "text", text: "ok", usage: { inputTokens: 5, outputTokens: 1, cacheReadTokens: 10, cacheWriteTokens: 248, cacheWrite1hTokens: 100 } }),
    });
    const usage = results[0]!["usage"] as { cache_creation_input_tokens: number; cache_creation: { ephemeral_1h_input_tokens: number; ephemeral_5m_input_tokens: number } };
    expect(usage.cache_creation_input_tokens).toBe(248);
    expect(usage.cache_creation).toEqual({ ephemeral_1h_input_tokens: 100, ephemeral_5m_input_tokens: 148 });
  });
});

describe("a conversation's cache life (0.0.154)", () => {
  const catalog = loadCatalog();
  const engine = { describeModel: (model: string, providerId?: string) => describeCatalogModel(catalog, model, providerId) } as Partial<EngineOptions>;
  const lifeFields = (r: ProviderRequest) => ({ cacheTtl: r.cacheTtl, messageCacheTtl: r.messageCacheTtl, promptCacheOption: r.promptCacheOption });
  const nothing = { cacheTtl: undefined, messageCacheTtl: undefined, promptCacheOption: undefined };
  const asks = async (model: string, promptCacheLife?: RuntimeConfig["promptCacheLife"]) =>
    (await drive({ config: { model, ...(promptCacheLife !== undefined ? { promptCacheLife } : {}) }, prompts: ["one", "two"], engine })).requests.map(lifeFields);

  test("a model with a thirty-minute default does not report its remaining writes as five-minute ones", async () => {
    const { results } = await drive({
      engine, config: { model: "openai/gpt-6.2-sol" }, prompts: ["one"],
      generate: () => ({ kind: "text", text: "ok", usage: { inputTokens: 10, outputTokens: 2, cacheWriteTokens: 12, cacheWrite12hTokens: 4 } }),
    });
    expect(results[0]).toMatchObject({
      usage: { cache_creation_input_tokens: 12, cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 } },
    });
  });

  test("up to an hour: Claude is asked for it, instructions and messages, on every request", async () => {
    const hour = { cacheTtl: "1h", messageCacheTtl: { rolling: "1h" }, promptCacheOption: undefined };
    for (const model of ["anthropic/claude-opus-5-5", "bedrock/global.anthropic.claude-opus-5-6"]) expect(await asks(model, { upToSeconds: 3600 })).toEqual([hour, hour] as never);
  });

  test("up to an hour asks GPT, Gemini, a ChatGPT plan and a maker that states no life for nothing", async () => {
    for (const model of ["openai/gpt-6.2-sol", "google/gemini-4-carbon", "codex-oauth/gpt-6.3-astra", "xai/grok-4.7"]) expect(await asks(model, { upToSeconds: 3600 })).toEqual([nothing, nothing]);
  });

  test("up to twelve hours asks GPT for them, never a ChatGPT plan", async () => {
    const half = { ...nothing, promptCacheOption: "12h" };
    expect(await asks("openai/gpt-6.2-sol", { upToSeconds: 43_200 })).toEqual([half, half] as never);
    expect(await asks("codex-oauth/gpt-6.3-astra", { upToSeconds: 43_200 })).toEqual([nothing, nothing]);
  });

  test("absent and `default` add no field at all", async () => {
    for (const life of [undefined, "default"] as const) {
      const { requests } = await drive({ config: life === undefined ? {} : { promptCacheLife: life }, prompts: ["one"], engine });
      for (const field of ["cacheTtl", "messageCacheTtl", "promptCacheOption", "cacheSession"]) expect([life, field, field in requests[0]!]).toEqual([life, field, false]);
    }
  });

  test("a subagent asks for the default and names its main conversation", async () => {
    const { requests } = await drive({ config: { agentId: "agent-1", promptCacheLife: { upToSeconds: 3600 } }, prompts: ["one"], engine });
    expect(lifeFields(requests[0]!)).toEqual(nothing);
    expect([requests[0]!.cacheKey, requests[0]!.cacheSession]).toEqual(["ws23-cache-session:agent-1", "ws23-cache-session"]);
  });

  test("`prompt_cache_life` answers with the running model's life", async () => {
    const ask = async (model: string, upToSeconds?: number) => {
      const { host, runtime } = createInMemoryChannel();
      const done = runEngine({ config: { sessionId: "cache-life-control", cwd: "/winter-fixture", model, ...(upToSeconds !== undefined ? { promptCacheLife: { upToSeconds } } : {}) }, input: runtime.input, output: runtime.output, provider: { async generate() { return { kind: "text", text: "ok" }; } }, tools: stubExecutor, ...engine } as EngineOptions);
      const frames: WinterFrame[] = [];
      const reader = (async () => { for await (const f of host.input) frames.push(f); })();
      host.output.write({ type: "user", text: "hello" });
      host.output.write({ type: "control_request", requestId: "life", subtype: "prompt_cache_life", payload: undefined });
      host.output.write({ type: "control_request", requestId: "end", subtype: "end_input", payload: undefined });
      await done;
      await reader;
      return (frames.find((f) => f.type === "control_response" && f.requestId === "life") as unknown as { payload: { life: unknown } }).payload.life;
    };
    expect(await ask("anthropic/claude-opus-5-5", 3600)).toMatchObject({ model: "anthropic/claude-opus-5-5", lifeSeconds: 3600, stated: true, asked: { id: "1h", by: "cache_control.ttl" } });
    expect(await ask("openai/gpt-6.2-sol", 3600)).toMatchObject({ lifeSeconds: 1800, stated: true });
    expect(await ask("codex-oauth/gpt-6.3-astra")).toEqual({ model: "codex-oauth/gpt-6.3-astra", lifeSeconds: 1800, stated: false });
  });
});

describe("a session its host copied from another (0.0.155, `promptCacheSharedWith`)", () => {
  const keys = (r: ProviderRequest) => ({ cacheKey: r.cacheKey, cacheGroup: r.cacheGroup, cacheSession: r.cacheSession });

  test("every request names the copied conversation's cache and keeps the session's own id", async () => {
    const { requests } = await drive({ config: { promptCacheSharedWith: "the-chat" }, prompts: ["one", "two"] });
    expect(requests.map(keys)).toEqual(Array(2).fill({ cacheKey: "ws23-cache-session", cacheGroup: "the-chat", cacheSession: undefined }));
  });

  test("without it, or with an empty one, a request has no such field", async () => {
    for (const config of [{}, { promptCacheSharedWith: "" }]) {
      const { requests } = await drive({ config, prompts: ["one"] });
      expect("cacheGroup" in requests[0]!).toBe(false);
    }
  });

  test("its subagent goes under the copied conversation too, with a cache key of its own", async () => {
    const { requests } = await drive({ config: { agentId: "agent-1", promptCacheSharedWith: "the-chat" }, prompts: ["one"] });
    expect(keys(requests[0]!)).toEqual({ cacheKey: "ws23-cache-session:agent-1", cacheGroup: undefined, cacheSession: "the-chat" });
  });
});

describe("cache diagnostics through the engine (WS-23 item 8)", () => {
  test("a response without an id clears the previous comparison until another id arrives", async () => {
    const { requests } = await drive({
      prompts: ["one", "two", "three", "four"],
      generate: (_req, i) => ({ kind: "text", text: "ok", ...(i === 1 ? {} : { responseId: `msg_${i}` }) }),
    });
    expect(requests.map((r) => r.cacheDiagnostics?.previousMessageId)).toEqual([null, "msg_0", null, "msg_2"]);
  });

  test("the first request opts in with `null`; each later main-loop request names the previous response", async () => {
    const { requests } = await drive({ prompts: ["one", "two"], generate: (_req, i) => ({ kind: "text", text: "ok", responseId: `msg_${i}` }) });
    expect(requests.map((r) => r.cacheDiagnostics)).toEqual([{ previousMessageId: null }, { previousMessageId: "msg_0" }]);
  });

  test("a turn's cache verdicts reach its result usage as `cache_misses`; a clean turn carries no such key", async () => {
    const { results } = await drive({
      prompts: ["one", "two"],
      generate: (_req, i) =>
        i === 1
          ? { kind: "text", text: "ok", usage: { inputTokens: 42, outputTokens: 1, cacheMiss: { type: "system_changed", missedInputTokens: 41850 }, thinkingBlocksDropped: 2 } }
          : { kind: "text", text: "ok", usage: { inputTokens: 42, outputTokens: 1 } },
    });
    expect(results[0]!["usage"]).not.toHaveProperty("cache_misses");
    expect((results[1]!["usage"] as Record<string, unknown>)["cache_misses"]).toEqual([{ type: "system_changed", missed_input_tokens: 41850, thinking_blocks_dropped: 2 }]);
  });

  test("dropped thinking with no cache miss gets its own field, never a `type` outside Anthropic's cache_miss_reason vocabulary (fix round 1, M4)", async () => {
    const { results } = await drive({ prompts: ["one"], generate: () => ({ kind: "text", text: "ok", usage: { inputTokens: 1, outputTokens: 1, thinkingBlocksDropped: 3 } }) });
    expect((results[0]!["usage"] as Record<string, unknown>)["cache_misses"]).toEqual([{ thinking_blocks_dropped: 3 }]);
  });
});

describe("the cache-routing key (WS-23 item 9)", () => {
  test("the session id, plus the agent id for a subagent", () => {
    expect(promptCacheKeyFor({ sessionId: "s-1" })).toBe("s-1");
    expect(promptCacheKeyFor({ sessionId: "s-1", agentId: "a-7" })).toBe("s-1:a-7");
  });

  test("every main-loop request carries it", async () => {
    const { requests } = await drive({ prompts: ["one", "two"] });
    expect(requests.map((r) => r.cacheKey)).toEqual(["ws23-cache-session", "ws23-cache-session"]);
  });
});
