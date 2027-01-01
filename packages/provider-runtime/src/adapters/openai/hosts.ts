// What the hosts that serve other makers' models do differently on the Chat Completions wire. Gated by provider id:
// a rule here says something about one host's own API and nothing about anyone else's. Pages read 2026-12-29.

import type { WinterModelDescriptor } from "@waifucave/clover-provider-catalog";
import type { ModelCatalogResult, TurnRequest } from "../../types.ts";
import { wireConversationId } from "../../identity.ts";
import { estimatePromptTokens } from "./token-estimate.ts";

/**
 * Hosts to send `max_tokens`, reasoning model or not, because the newer name is not documented there and may be
 * dropped. Cloudflare's newest model pages deprecate `max_tokens` for `max_completion_tokens`, but its others list
 * `max_tokens` alone, so that is the one every model there takes:
 *   - https://developers.cloudflare.com/workers-ai/models/gpt-oss-120b/ (input schema)
 *   - https://docs.deepinfra.com/api-reference/chat-completions/openai-chat-completions
 *   - https://huggingface.co/docs/inference-providers/tasks/chat-completion
 *   - https://docs.api.nvidia.com/nim/reference/mistralai-mistral-large-4-1t-a52b-infer (per-model schema)
 *   - https://docs.together.ai/reference/chat-completions
 */
const MAX_TOKENS_ONLY_HOSTS: ReadonlySet<string> = new Set(["cloudflare-workers-ai", "deepinfra", "huggingface", "hyperbolic", "novita", "nvidia", "together"]);

export function hostTakesMaxTokensOnly(providerId: string): boolean {
  return MAX_TOKENS_ONLY_HOSTS.has(providerId);
}

/** A model its host answers, asked for no output limit, with a small one of its own. */
interface SmallDefault {
  /** The host's own default. Nothing less is ever asked. */
  gives: number;
  /** What is asked instead, never over the maximum the host states. */
  ask: number;
  /** The host lowers a limit that doesn't fit the window, so it is never shrunk here. */
  hostFits?: true;
}

/**
 * NVIDIA states a default and a maximum for each model (`max_tokens` on
 * https://docs.api.nvidia.com/nim/reference/<model>-infer). These default to less than 4096; every other model's
 * default is larger or unstated, so it is told nothing.
 */
const NVIDIA_SMALL: ReadonlyMap<string, SmallDefault> = new Map([
  ["meta/llama-3.1-8b-instruct", { gives: 1024, ask: 4096 }],
  ["meta/llama-3.1-70b-instruct", { gives: 1024, ask: 4096 }],
  ["meta/llama-3.2-1b-instruct", { gives: 1024, ask: 4096 }],
  ["meta/llama-3.2-3b-instruct", { gives: 1024, ask: 4096 }],
  ["meta/llama-3.2-11b-vision-instruct", { gives: 512, ask: 8192 }],
  ["meta/llama-3.2-90b-vision-instruct", { gives: 512, ask: 8192 }],
  ["mistralai/ministral-14b-instruct-2512", { gives: 2048, ask: 8192 }],
  ["mistralai/mistral-large-3-675b-instruct-2512", { gives: 2048, ask: 8192 }],
  ["stockmark/stockmark-2-100b-instruct", { gives: 1024, ask: 4096 }],
  ["upstage/solar-10.7b-instruct", { gives: 1024, ask: 4096 }],
  ["z-ai/glm-5.3", { gives: 1024, ask: 4096 }],
  ["z-ai/glm-5.3-flash", { gives: 1024, ask: 4096 }],
]);

/** The Cloudflare models whose page states a small default for `max_tokens` (https://developers.cloudflare.com/workers-ai/models/<model>/); the others state none. */
const CLOUDFLARE_SMALL: ReadonlyMap<string, SmallDefault> = new Map([
  ...[
    "@cf/ibm-granite/granite-4.0-h-micro",
    // The 1b and 3b pages are gone; the rest of the family states 256.
    "@cf/meta/llama-3.2-1b-instruct",
    "@cf/meta/llama-3.2-3b-instruct",
    "@cf/meta/llama-3.2-11b-vision-instruct",
    "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    "@cf/meta/llama-4-scout-17b-16e-instruct",
    "@cf/mistralai/mistral-small-3.1-24b-instruct",
    "@cf/openai/gpt-oss-120b",
    "@cf/openai/gpt-oss-20b",
    "@cf/qwen/qwen2.5-coder-32b-instruct",
  ].map((model): [string, SmallDefault] => [model, { gives: 256, ask: 16_384 }]),
  ["@cf/aisingapore/gemma-sea-lion-v4-27b-it", { gives: 2000, ask: 16_384 }],
]);

function smallDefault(providerId: string, model: string, descriptor: WinterModelDescriptor | undefined): SmallDefault | undefined {
  const window = descriptor?.contextWindow?.value;
  const stated = descriptor?.maxOutputTokens?.value;
  switch (providerId) {
    case "nvidia":
      return NVIDIA_SMALL.get(model);
    case "cloudflare-workers-ai":
      return CLOUDFLARE_SMALL.get(model);
    // "Default value is 2048 tokens if not specified" (https://docs.fireworks.ai/guides/querying-text-models), and
    // "max_tokens will be lowered to fit in the context window" (.../api-reference/post-chatcompletions).
    case "fireworks":
      return { gives: 2048, ask: Math.min(32_768, stated ?? (window === undefined ? 16_384 : 32_768)), hostFits: true };
    // "Default: 4096", thinking included; "the model's output limit and remaining context can reduce" what is asked
    // (https://docs.baseten.co/reference/inference-api/chat-completions).
    case "baseten":
      return { gives: 4096, ask: Math.min(32_768, stated ?? 16_384), hostFits: true };
    // `max_tokens` is required, has no other name there, and is lowered to fit the window by default
    // (https://docs.novita.ai/api-reference/model-apis-llm-create-chat-completion). The page states no bound, so only a
    // maximum Novita publishes for the model itself is named.
    case "novita":
      return descriptor?.maxOutputTokens?.source === "official-doc" ? { gives: 0, ask: descriptor.maxOutputTokens.value, hostFits: true } : undefined;
    // "leaving it out means a limit of 2,048", thinking included (https://hyperbolic.ai/docs/inference/text-apis.md).
    case "hyperbolic":
      return model === "glm-5.3-flash" ? { gives: 2048, ask: 32_768 } : undefined;
    default:
      return undefined;
  }
}

/** Room kept for what a chat template adds around the messages. */
const ESTIMATE_HEADROOM = 256;

/** A model that reasons spends its limit on reasoning first; below this an answer is rarely left. */
const LEAST_OUTPUT = 1024;

/**
 * The output limit to name when the host set none, for a model its host would otherwise cut short; `undefined`
 * everywhere else, where saying nothing already gives what the model can.
 *
 * The window holds the prompt and the answer together (Cloudflare counts "input and maximum output tokens"), so the
 * limit leaves room for the prompt, estimated without its picture bytes at three bytes of UTF-8 a token: generous for
 * English, and about a token a character for Japanese.
 */
export function hostOutputDefault(providerId: string, model: string, descriptor: WinterModelDescriptor | undefined, prompt: unknown): number | undefined {
  const small = smallDefault(providerId, model, descriptor);
  if (small === undefined) return undefined;
  const window = descriptor?.contextWindow?.value;
  if (window === undefined || small.hostFits === true) return small.ask;
  return Math.min(small.ask, Math.max(small.gives, LEAST_OUTPUT, window - estimatePromptTokens(prompt) - ESTIMATE_HEADROOM));
}

/**
 * Groq hands a reasoning model's thinking back inside the answer, between think tags, unless asked otherwise:
 * `reasoning_format` "Controls how model reasoning is presented in the response", default `raw`
 * (https://console.groq.com/docs/reasoning). GPT-OSS takes no such field and keeps its reasoning apart.
 */
const GROQ_THINKS_IN_THE_ANSWER = /^(qwen|minimaxai|meta-models)\//;

/** The request fields only one host reads. */
export function hostRequestFields(providerId: string, req: Pick<TurnRequest, "model" | "cacheKey" | "cacheGroup">): Record<string, unknown> {
  if (providerId === "groq" && GROQ_THINKS_IN_THE_ANSWER.test(req.model)) return { reasoning_format: "parsed" };
  // Claude behind Vercel's gateway caches nothing unless asked; its models that cache on their own are left to it
  // (https://vercel.com/docs/ai-gateway/models-and-providers/automatic-caching).
  if (providerId === "vercel-ai-gateway") return { providerOptions: { gateway: { caching: "auto" } } };
  // OpenRouter otherwise hashes the first messages, which can change after compaction.
  // https://openrouter.ai/docs/guides/best-practices/prompt-caching
  if (providerId === "openrouter" && req.cacheKey) return { session_id: wireConversationId(req.cacheGroup ?? req.cacheKey) };
  // A session id as `prompt_cache_key`, so a request is routed to where its prefix is cached
  // (https://docs.fireworks.ai/guides/prompt-caching, https://docs.together.ai/docs/inference/chat/prompt-caching).
  if ((providerId === "fireworks" || providerId === "together") && req.cacheKey !== undefined) return { prompt_cache_key: wireConversationId(req.cacheGroup ?? req.cacheKey) };
  return {};
}

/** The catalog's model servers on a person's own computer or network. */
const LOCAL_SERVERS: ReadonlySet<string> = new Set(["docker-model-runner", "lemonade", "llama-cpp", "llamafile", "lm-studio", "mlx-gemma", "mlx-qwen", "ollama-local", "oobabooga", "triton", "vllm", "xinference"]);

export function isLocalModelServer(providerId: string): boolean {
  return LOCAL_SERVERS.has(providerId);
}

/** "Each model has a globally unique name of the form `accounts/<ACCOUNT_ID>/models/<MODEL_ID>`" (https://docs.fireworks.ai/getting-started/concepts). The catalog keeps the model id. */
const FIREWORKS_MODELS = "accounts/fireworks/models/";

/** The name a request calls the model by. */
export function hostWireModel(providerId: string, model: string): string {
  return providerId === "fireworks" && !model.startsWith("accounts/") ? `${FIREWORKS_MODELS}${model}` : model;
}

/** A host's model list, under the names the catalog knows its models by. */
export function hostListing(providerId: string, listed: ModelCatalogResult): ModelCatalogResult {
  if (providerId !== "fireworks") return listed;
  return { ...listed, models: listed.models.map((m) => (m.id.startsWith(FIREWORKS_MODELS) ? { ...m, id: m.id.slice(FIREWORKS_MODELS.length) } : m)) };
}
