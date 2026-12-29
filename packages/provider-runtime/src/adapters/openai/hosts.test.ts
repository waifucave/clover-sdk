// The hosts that serve other makers' models, driven offline through the shipped Chat Completions adapter: `fetch` is
// stubbed, and each row reads what a host would have received, shaped on its own documentation.
import { afterEach, describe, expect, test } from "bun:test";
import { loadCatalog } from "@waifucave/clover-provider-catalog";
import { collect, testContext, testDiscoveryContext } from "./testing.ts";
import { createShippedAdapters } from "../index.ts";
import type { TurnRequest } from "../../types.ts";

const catalog = loadCatalog();
const chat = createShippedAdapters(catalog).find((a) => a.id === "winter.openai-chat-completions")!;
const CLOUDFLARE = "https://api.cloudflare.com/client/v4/accounts/0000/ai/v1";

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});

/** One turn to `providerId`, answered "ok": the body that left. */
async function sent(providerId: string, model: string, over: Partial<TurnRequest> = {}): Promise<Record<string, unknown>> {
  let body: Record<string, unknown> | undefined;
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  const ctx = testContext({ providerId, ...(providerId === "cloudflare-workers-ai" ? { baseUrl: CLOUDFLARE } : {}) });
  const events = await collect(chat.streamTurn({ model, messages: [{ role: "user", content: "hello" }], ...over }, ctx));
  expect(events.at(-1)).toMatchObject({ type: "done" });
  return body!;
}

describe("the output limit a host is told", () => {
  test("Cloudflare is given room for an answer, not left at its 256 tokens", async () => {
    expect((await sent("cloudflare-workers-ai", "@cf/meta/llama-3.3-70b-instruct-fp8-fast"))["max_tokens"]).toBe(16_384);
    expect((await sent("cloudflare-workers-ai", "@cf/openai/gpt-oss-120b"))["max_tokens"]).toBe(16_384);
  });

  // These pages state no default, and the models think by default in windows of 262k and more.
  test("a Cloudflare model whose page states no small default is told nothing", async () => {
    for (const model of ["@cf/zai-org/glm-5.3", "@cf/zai-org/glm-4.7-flash", "@cf/qwen/qwen3.8-27b", "@cf/deepseek-ai/deepseek-v4.1-flash-1214", "@cf/google/gemma-4-26b-a4b-it", "@cf/thinkingmachines/inkling-2-small"]) {
      const body = await sent("cloudflare-workers-ai", model);
      expect([model, body["max_tokens"], body["max_completion_tokens"]]).toEqual([model, undefined, undefined]);
    }
  });

  test("never less than the model gives by itself, however long the prompt", async () => {
    // "default": 2000 (https://developers.cloudflare.com/workers-ai/models/gemma-sea-lion-v4-27b-it/).
    const body = await sent("cloudflare-workers-ai", "@cf/aisingapore/gemma-sea-lion-v4-27b-it", { messages: [{ role: "user", content: "x".repeat(400_000) }] });
    expect(body["max_tokens"]).toBe(2000);
  });

  test("the room left shrinks with the prompt in a small window", async () => {
    const long = await sent("cloudflare-workers-ai", "@cf/meta/llama-3.3-70b-instruct-fp8-fast", { messages: [{ role: "user", content: "word ".repeat(9000) }] });
    // 24000 of window less about 15000 of prompt.
    expect(long["max_tokens"]).toBeGreaterThan(8000);
    expect(long["max_tokens"]).toBeLessThan(9100);
  });

  test("a long Japanese prompt leaves a limit that still fits the window", async () => {
    // About a token a character, where English is about a token for four.
    const body = await sent("cloudflare-workers-ai", "@cf/meta/llama-3.3-70b-instruct-fp8-fast", { messages: [{ role: "user", content: "\u3042".repeat(12_000) }] });
    expect(body["max_tokens"]).toBeGreaterThan(10_000);
    expect(body["max_tokens"]).toBeLessThanOrEqual(24_000 - 12_000 - 256);
  });

  test("encoded data in a prompt leaves a limit that still fits the window", async () => {
    // Base64 and hashes split into far more tokens than prose of the same length.
    const body = await sent("cloudflare-workers-ai", "@cf/meta/llama-3.3-70b-instruct-fp8-fast", { messages: [{ role: "user", content: "QmFzZTY0IGlzIGRlbnNl".repeat(1100) }] });
    expect(body["max_tokens"]).toBeLessThanOrEqual(24_000 - 16_000 - 256);
    const hashes = await sent("cloudflare-workers-ai", "@cf/meta/llama-3.3-70b-instruct-fp8-fast", { messages: [{ role: "user", content: `${"9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08 ".repeat(300)}` }] });
    expect(hashes["max_tokens"]).toBeLessThanOrEqual(24_000 - 14_000 - 256);
  });

  test("file paths and long names are counted as the text they are", async () => {
    for (const line of ["packages/provider-runtime/src/adapters/openai/chat-completions.ts\n", "test_that_a_conversation_is_never_cut_short_without_anyone_knowing\n"]) {
      const body = await sent("cloudflare-workers-ai", "@cf/meta/llama-3.3-70b-instruct-fp8-fast", { messages: [{ role: "user", content: line.repeat(Math.floor(45_000 / line.length)) }] });
      expect(body["max_tokens"]).toBeGreaterThan(8000);
    }
  });

  test("a picture's bytes do not count as prompt text", async () => {
    const data = "A".repeat(200_000);
    const body = await sent("cloudflare-workers-ai", "@cf/meta/llama-4-scout-17b-16e-instruct", { messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data } }] }] });
    expect(body["max_tokens"]).toBe(16_384);
  });

  test("Fireworks is not left at 2048", async () => {
    const fireworks = await sent("fireworks", "deepseek-v4-pro");
    expect(fireworks["max_tokens"] ?? fireworks["max_completion_tokens"]).toBe(32_768);
  });

  test("Fireworks is asked for the same near a full window: it lowers the limit to fit by itself", async () => {
    // "max_tokens will be lowered to fit in the context window" (https://docs.fireworks.ai/api-reference/post-chatcompletions).
    const body = await sent("fireworks", "qwen4-max", { messages: [{ role: "user", content: "word ".repeat(155_000) }] });
    expect(body["max_tokens"] ?? body["max_completion_tokens"]).toBe(32_768);
  });

  test("Baseten is not left at its 4096, thinking included", async () => {
    // "Default: 4096" (https://docs.baseten.co/reference/inference-api/chat-completions).
    const body = await sent("baseten", "deepseek-ai/DeepSeek-V3");
    expect(body["max_tokens"] ?? body["max_completion_tokens"]).toBe(16_384);
  });

  test("Novita, which requires `max_tokens`, is given a maximum it publishes itself", async () => {
    // Required, and lowered to fit the window (https://docs.novita.ai/api-reference/model-apis-llm-create-chat-completion).
    expect((await sent("novita", "deepseek/deepseek-v4-flash-0731"))["max_tokens"]).toBe(393_216);
    expect((await sent("novita", "deepseek/deepseek-v4-flash-0731", { maxOutputTokens: 500 }))["max_tokens"]).toBe(500);
  });

  test("no number of another's is put to Novita", async () => {
    for (const model of ["deepseek/deepseek-v3.2", "moonshotai/kimi-k3.1-pro", "someone/a-new-model"]) {
      expect([model, (await sent("novita", model))["max_tokens"]]).toEqual([model, undefined]);
    }
  });

  // `max_tokens`' "default" and "maximum" on each model's own page, docs.api.nvidia.com/nim/reference/<model>-infer.
  test("an NVIDIA model that answers long by itself is told nothing", async () => {
    for (const model of ["moonshotai/kimi-k2.6", "moonshotai/kimi-k3", "nvidia/nemotron-3-super-120b-a12b", "nvidia/nemotron-3-ultra-550b-a55b", "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning", "z-ai/glm-5.2", "minimaxai/minimax-m2.7", "openai/gpt-oss-120b", "deepseek-ai/deepseek-v4.1-flash"]) {
      const body = await sent("nvidia", model);
      expect([model, body["max_tokens"], body["max_completion_tokens"]]).toEqual([model, undefined, undefined]);
    }
  });

  test("one whose page states a small default is asked for more, within the page's maximum", async () => {
    const rows: Array<[string, number]> = [["meta/llama-3.1-8b-instruct", 4096], ["meta/llama-3.2-90b-vision-instruct", 8192], ["mistralai/mistral-large-3-675b-instruct-2512", 8192], ["z-ai/glm-5.3-flash", 4096]];
    for (const [model, limit] of rows) expect([model, (await sent("nvidia", model))["max_tokens"]]).toEqual([model, limit]);
  });

  test("the catalog records the maximum NVIDIA's pages state", () => {
    for (const [model, maximum] of [["moonshotai/kimi-k2.6", 65_536], ["nvidia/nemotron-3-super-120b-a12b", 32_768], ["meta/llama-3.2-90b-vision-instruct", 8192], ["meta/llama-3.2-11b-vision-instruct", 8192]] as const) {
      expect([model, catalog.models.find((m) => m.providerId === "nvidia" && m.upstreamId === model)?.maxOutputTokens?.value]).toEqual([model, maximum]);
    }
  });

  test("the host's own limit is sent as it is", async () => {
    expect((await sent("cloudflare-workers-ai", "@cf/meta/llama-3.3-70b-instruct-fp8-fast", { maxOutputTokens: 100 }))["max_tokens"]).toBe(100);
  });

  test("a reasoning model's limit is `max_tokens` where that is the only name", async () => {
    const rows: Array<[string, string]> = [
      ["cloudflare-workers-ai", "@cf/openai/gpt-oss-120b"],
      ["deepinfra", "Qwen/Qwen3-32B"],
      ["huggingface", "deepseek-ai/DeepSeek-V3"],
      ["nvidia", "meta/muse-glimmer-30b"],
      ["together", "Qwen/Qwen3.5-9B"],
    ];
    for (const [providerId, model] of rows) {
      const body = await sent(providerId, model, { maxOutputTokens: 4000 });
      expect([providerId, body["max_tokens"], body["max_completion_tokens"]]).toEqual([providerId, 4000, undefined]);
    }
  });

  test("a host whose own limit is the model's is told nothing", async () => {
    for (const [providerId, model] of [["groq", "openai/gpt-oss-120b"], ["openrouter", "deepseek/deepseek-v4-pro"], ["together", "openai/gpt-oss-120b"]] as const) {
      const body = await sent(providerId, model);
      expect([providerId, body["max_tokens"], body["max_completion_tokens"]]).toEqual([providerId, undefined, undefined]);
    }
  });
});

describe("OpenRouter's daily limit, through a turn", () => {
  test("ends it at once", async () => {
    globalThis.fetch = (async () => Response.json({ error: { code: 429, message: "Rate limit exceeded: free-models-per-day" } }, { status: 429, headers: { "x-ratelimit-reset": String(Date.now() + 5 * 3_600_000) } })) as unknown as typeof fetch;
    const events = await collect(chat.streamTurn({ model: "deepseek/deepseek-v4-pro", messages: [{ role: "user", content: "hello" }] }, testContext({ providerId: "openrouter" })));
    expect(events.filter((e) => e.type === "retry")).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: "error", error: { retryable: false, mayFallBack: true } });
  });
});

describe("the conversation's id on the wire", () => {
  test("a random id goes as it is, a subagent's too", async () => {
    for (const cacheKey of ["0f8fad5b-d9cb-469f-a165-70867728950e", "0f8fad5b-d9cb-469f-a165-70867728950e:7c9e6679-7425-40de-944b-e07fc1f90ae7"]) {
      expect((await sent("together", "openai/gpt-oss-120b", { cacheKey }))["prompt_cache_key"]).toBe(cacheKey);
    }
  });

  test("a plain word a host chose, a name for one, is not sent as it is", async () => {
    for (const cacheKey of ["karl", "acme-quarterly", "sess-1", "0f8fad5b-d9cb-469f-a165-70867728950e:karl"]) {
      const out = (await sent("together", "openai/gpt-oss-120b", { cacheKey }))["prompt_cache_key"];
      expect(out).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  test("a host's own text is sent as a fixed-length stand-in, the same each time", async () => {
    const own = "Quarterly figures for a named customer\n" + "x".repeat(400);
    const first = (await sent("fireworks", "deepseek-v4-pro", { cacheKey: own }))["prompt_cache_key"];
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect((await sent("fireworks", "deepseek-v4-pro", { cacheKey: own }))["prompt_cache_key"]).toBe(first as string);
  });

  test("the same in the conversation header", async () => {
    let header: string | null = null;
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      header = new Headers(init?.headers).get("x-session-affinity");
      return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;
    const events = await collect(chat.streamTurn({ model: "@cf/openai/gpt-oss-120b", messages: [{ role: "user", content: "hello" }], cacheKey: "my project / ünïcode" }, testContext({ providerId: "cloudflare-workers-ai", baseUrl: CLOUDFLARE })));
    expect(events.at(-1)).toMatchObject({ type: "done" });
    expect(header).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("Hyperbolic's current service", () => {
  // Base URL, ids and limits: https://hyperbolic.ai/docs/inference/overview.md and text-apis.md, read 2026-12-29.
  test("is the address its rows name, with the models it lists and the old ones retired", () => {
    expect(catalog.providers.find((p) => p.id === "hyperbolic")?.defaultEndpoints.api).toBe("https://api.hyperbolic.ai/inference/v1");
    const live = catalog.models.filter((m) => m.providerId === "hyperbolic" && m.status !== "deprecated");
    expect(live.map((m) => m.upstreamId).sort()).toEqual(["deepseek-v4-flash-0731", "deepseek-v4.1-flash", "glm-5.3", "glm-5.3-flash", "hy4-preview", "kimi-k3", "mimo-v2.6-flash", "minimax-m3", "nemotron-3-ultra-550b-a55b", "step-5-preview"]);
  });

  test("the model left at 2048 by default is asked for more, as `max_tokens`", async () => {
    // "leaving it out means a limit of 2,048".
    const body = await sent("hyperbolic", "glm-5.3-flash");
    expect([body["max_tokens"], body["max_completion_tokens"]]).toEqual([32_768, undefined]);
    expect((await sent("hyperbolic", "kimi-k3"))["max_tokens"]).toBeUndefined();
  });

  // "Prices are in USD per million tokens, as of October 21, 2026" (overview.md, Available models).
  test("each of its models has its input, cached and output price", () => {
    const live = catalog.models.filter((m) => m.providerId === "hyperbolic" && m.status !== "deprecated");
    for (const m of live) expect([m.upstreamId, Object.keys(m.pricing?.value ?? {}).sort()]).toEqual([m.upstreamId, ["cacheReadPerMTokUsd", "inputPerMTokUsd", "outputPerMTokUsd"]]);
    expect(live.find((m) => m.upstreamId === "kimi-k3")?.pricing?.value).toEqual({ inputPerMTokUsd: 3, outputPerMTokUsd: 15, cacheReadPerMTokUsd: 0.3 });
  });

  // "Reasoning models" (text-apis.md): all ten think, and seven turn it off with `"reasoning_effort": "none"`. The page
  // names no level.
  test("thinking is off or on: off is said, on is said by saying nothing", async () => {
    const live = catalog.models.filter((m) => m.providerId === "hyperbolic" && m.status !== "deprecated");
    for (const m of live) expect([m.upstreamId, m.reasoning?.supported.value, m.reasoning?.efforts]).toEqual([m.upstreamId, true, []]);
    for (const model of ["kimi-k3", "minimax-m3", "deepseek-v4.1-flash", "deepseek-v4-flash-0731", "nemotron-3-ultra-550b-a55b", "mimo-v2.6-flash", "hy4-preview"]) {
      expect([model, (await sent("hyperbolic", model, { thinking: { type: "disabled" } }))["reasoning_effort"]]).toEqual([model, "none"]);
    }
    for (const model of ["kimi-k3", "glm-5.3", "glm-5.3-flash", "step-5-preview"]) {
      expect([model, (await sent("hyperbolic", model, { thinking: { type: "adaptive" } }))["reasoning_effort"]]).toEqual([model, undefined]);
      expect((await sent("hyperbolic", model))["reasoning_effort"]).toBeUndefined();
    }
    // "No, returns `400`" or "the model still thinks": nothing is sent.
    for (const model of ["glm-5.3", "glm-5.3-flash", "step-5-preview"]) expect((await sent("hyperbolic", model, { thinking: { type: "disabled" } }))["reasoning_effort"]).toBeUndefined();
  });

  test("an effort level is refused, as for every model that is only on or off", async () => {
    const events = await collect(chat.streamTurn({ model: "kimi-k3", messages: [{ role: "user", content: "hello" }], effort: "high" }, testContext({ providerId: "hyperbolic" })));
    expect(events.at(-1)).toMatchObject({ type: "error", error: { code: "capability" } });
  });
});

describe("how a host names its models", () => {
  test("Fireworks is asked for a model by its full name", async () => {
    expect((await sent("fireworks", "deepseek-v4-pro"))["model"]).toBe("accounts/fireworks/models/deepseek-v4-pro");
    // A name that already says where it lives goes as written: a router, or the person's own account.
    expect((await sent("fireworks", "accounts/fireworks/routers/glm-latest"))["model"]).toBe("accounts/fireworks/routers/glm-latest");
    expect((await sent("fireworks", "accounts/someone/deployments/abc"))["model"]).toBe("accounts/someone/deployments/abc");
    expect((await sent("groq", "openai/gpt-oss-120b"))["model"]).toBe("openai/gpt-oss-120b");
  });

  test("Fireworks' own list reads under the catalog's names", async () => {
    globalThis.fetch = (async () => Response.json({ object: "list", data: [{ id: "accounts/fireworks/models/deepseek-v4-pro", context_length: 1_048_576 }, { id: "accounts/someone/models/mine" }] })) as unknown as typeof fetch;
    const listed = await chat.listModels(testDiscoveryContext({ providerId: "fireworks" }));
    expect(listed.models.map((m) => m.id)).toEqual(["deepseek-v4-pro", "accounts/someone/models/mine"]);
  });
});

describe("Vercel's gateway", () => {
  // "For Anthropic, you'll need to set `caching: 'auto'`" (https://vercel.com/docs/ai-gateway/models-and-providers/automatic-caching).
  test("is asked to cache what a conversation repeats", async () => {
    expect((await sent("vercel-ai-gateway", "anthropic/claude-sonnet-5"))["providerOptions"]).toEqual({ gateway: { caching: "auto" } });
    expect((await sent("openrouter", "anthropic/claude-sonnet-5"))["providerOptions"]).toBeUndefined();
  });

  test("its models that don't chat are not offered", async () => {
    // The kinds: https://vercel.com/docs/ai-gateway/models-and-providers
    globalThis.fetch = (async () => Response.json({ object: "list", data: ["language", "reranking", "embedding", "image", "video"].map((type) => ({ id: `maker/${type}`, type, context_window: 200_000 })) })) as unknown as typeof fetch;
    const listed = await chat.listModels(testDiscoveryContext({ providerId: "vercel-ai-gateway" }));
    expect(listed.models).toEqual([{ id: "maker/language", contextWindow: 200_000 }]);
  });
});

describe("a host's model list", () => {
  const answers = (body: unknown) => {
    globalThis.fetch = (async () => Response.json(body)) as unknown as typeof fetch;
  };

  test("Together answers with the list itself, and its picture and embedding models are not offered", async () => {
    answers([
      { id: "Qwen/Qwen3.5-9B", type: "chat", display_name: "Qwen 3.5 9B", context_length: 262_144 },
      { id: "black-forest-labs/FLUX.1-schnell", type: "image" },
      { id: "BAAI/bge-large-en-v1.5", type: "embedding" },
      { id: "Salesforce/Llama-Rank-V1", type: "rerank" },
      { id: "meta-llama/Meta-Llama-3-8B", type: "language" },
    ]);
    const listed = await chat.listModels(testDiscoveryContext({ providerId: "together" }));
    expect(listed.models.map((m) => m.id)).toEqual(["Qwen/Qwen3.5-9B", "meta-llama/Meta-Llama-3-8B"]);
    expect(listed.models[0]).toMatchObject({ displayName: "Qwen 3.5 9B", contextWindow: 262_144 });
    expect(listed.warnings).toEqual([]);
  });

  test("vLLM states the window as `max_model_len`", async () => {
    answers({ object: "list", data: [{ id: "meta-llama/Llama-3.3-70B-Instruct", object: "model", max_model_len: 8192 }] });
    const local = createShippedAdapters(catalog).find((a) => a.id === "winter.local-openai")!;
    const listed = await local.listModels(testDiscoveryContext({ providerId: "vllm", baseUrl: "http://127.0.0.1:8000/v1", local: true, apiKey: null }));
    expect(listed.models).toEqual([{ id: "meta-llama/Llama-3.3-70B-Instruct", contextWindow: 8192 }]);
  });

  test("Hugging Face states it per service: the smallest of those serving", async () => {
    answers({ object: "list", data: [{ id: "deepseek-ai/DeepSeek-V4.1-Flash", object: "model", providers: [{ provider: "a", status: "live", context_length: 1_048_576 }, { provider: "b", status: "live", context_length: 131_072 }, { provider: "c", status: "error", context_length: 4096 }, { provider: "d", status: "live" }] }] });
    const listed = await chat.listModels(testDiscoveryContext({ providerId: "huggingface" }));
    expect(listed.models[0]!.contextWindow).toBe(131_072);
  });
});

describe("what a host is asked besides", () => {
  test("Groq keeps a model's thinking out of the answer", async () => {
    // Raw, the default, puts it in the answer between think tags (https://console.groq.com/docs/reasoning).
    for (const model of ["qwen/qwen3.8-27b", "qwen/qwen3.6-27b"]) expect([model, (await sent("groq", model))["reasoning_format"]]).toEqual([model, "parsed"]);
    // GPT-OSS takes no `reasoning_format`, and a model that doesn't reason is asked nothing.
    expect((await sent("groq", "openai/gpt-oss-120b"))["reasoning_format"]).toBeUndefined();
    expect((await sent("groq", "llama-3.3-70b-versatile"))["reasoning_format"]).toBeUndefined();
    expect((await sent("cerebras", "gpt-oss-120b"))["reasoning_format"]).toBeUndefined();
  });

  test("a Fireworks or Together conversation names itself, so it is served where its prefix is cached", async () => {
    expect((await sent("together", "openai/gpt-oss-120b", { cacheKey: "0f8fad5b-d9cb-469f-a165-70867728950e" }))["prompt_cache_key"]).toBe("0f8fad5b-d9cb-469f-a165-70867728950e");
    expect((await sent("fireworks", "deepseek-v4-pro", { cacheKey: "0f8fad5b-d9cb-469f-a165-70867728950e" }))["prompt_cache_key"]).toBe("0f8fad5b-d9cb-469f-a165-70867728950e");
    expect((await sent("fireworks", "deepseek-v4-pro", { cacheKey: "0f8fad5b-d9cb-469f-a165-70867728950e:7c9e6679-7425-40de-944b-e07fc1f90ae7", cacheGroup: "0f8fad5b-d9cb-469f-a165-70867728950e" }))["prompt_cache_key"]).toBe("0f8fad5b-d9cb-469f-a165-70867728950e");
    expect((await sent("fireworks", "deepseek-v4-pro"))["prompt_cache_key"]).toBeUndefined();
    expect((await sent("groq", "openai/gpt-oss-120b", { cacheKey: "0f8fad5b-d9cb-469f-a165-70867728950e" }))["prompt_cache_key"]).toBeUndefined();
  });

  test("a Cloudflare conversation names itself in `x-session-affinity`", async () => {
    let header: string | null = null;
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      header = new Headers(init?.headers).get("x-session-affinity");
      return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    }) as unknown as typeof fetch;
    await collect(chat.streamTurn({ model: "@cf/openai/gpt-oss-120b", messages: [{ role: "user", content: "hello" }], cacheKey: "0f8fad5b-d9cb-469f-a165-70867728950e" }, testContext({ providerId: "cloudflare-workers-ai", baseUrl: CLOUDFLARE })));
    expect(header as string | null).toBe("0f8fad5b-d9cb-469f-a165-70867728950e");
  });
});

describe("what a host reports", () => {
  test("cached tokens at the top of `usage`, where Together puts them for some models, are counted as cached", async () => {
    globalThis.fetch = (async () => new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 3417, completion_tokens: 2, cached_tokens: 3327 } })}\n\ndata: [DONE]\n\n`)) as unknown as typeof fetch;
    const events = await collect(chat.streamTurn({ model: "openai/gpt-oss-120b", messages: [{ role: "user", content: "hello" }] }, testContext({ providerId: "together" })));
    expect(events.find((e) => e.type === "usage")).toMatchObject({ inputTokens: 90, cacheReadTokens: 3327 });
  });
});
