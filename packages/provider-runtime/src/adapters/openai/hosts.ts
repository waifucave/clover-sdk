// What the hosts that serve other makers' models do differently on the Chat Completions wire. Gated by provider id:
// a rule here says something about one host's own API and nothing about anyone else's. Pages read 2026-12-29.

import type { WinterModelDescriptor } from "@waifucave/clover-provider-catalog";
import type { ModelCatalogResult, TurnRequest } from "../../types.ts";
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
const MAX_TOKENS_ONLY_HOSTS: ReadonlySet<string> = new Set(["cloudflare-workers-ai", "deepinfra", "huggingface", "nvidia", "together"]);

export function hostTakesMaxTokensOnly(providerId: string): boolean {
  return MAX_TOKENS_ONLY_HOSTS.has(providerId);
}

/** A host that answers a request naming no output limit with a small one of its own. */
interface SmallDefault {
  /** The most this asks for. */
  ceiling: number;
  /** What it asks for where the row states neither an output limit nor a context window. */
  unknown: number;
  /** The host caps each model's limit by its own maximum, so a row that states none is asked for `unknown` whatever its window. */
  cappedPerModel?: true;
}

const SMALL_DEFAULTS: ReadonlyMap<string, SmallDefault> = new Map([
  // `max_tokens`: "default": 256, on the model pages (https://developers.cloudflare.com/workers-ai/models/).
  ["cloudflare-workers-ai", { ceiling: 16_384, unknown: 4096 }],
  // "Default value is 2048 tokens if not specified" (https://docs.fireworks.ai/guides/querying-text-models).
  ["fireworks", { ceiling: 32_768, unknown: 16_384 }],
  // Per model, 512 to 4096 (https://docs.api.nvidia.com/nim/reference/google-codegemma-7b-infer), each with its own
  // maximum, 8192 on some (.../meta-llama-3_2-90b-vision-instruct-infer).
  ["nvidia", { ceiling: 8192, unknown: 4096, cappedPerModel: true }],
]);

/** Room kept for what a chat template adds around the messages. */
const ESTIMATE_HEADROOM = 256;

/** A model that reasons spends its limit on reasoning first; below this an answer is rarely left. */
const LEAST_OUTPUT = 1024;

/**
 * The output limit to name when the host set none, on a host whose own would cut ordinary answers; `undefined`
 * everywhere else, where saying nothing already means "as much as the model can".
 *
 * The window holds the prompt and the answer together (Cloudflare counts "input and maximum output tokens"), so the
 * limit leaves room for the prompt (`token-estimate.ts`).
 */
export function hostOutputDefault(providerId: string, descriptor: WinterModelDescriptor | undefined, prompt: unknown): number | undefined {
  const host = SMALL_DEFAULTS.get(providerId);
  if (host === undefined) return undefined;
  const window = descriptor?.contextWindow?.value;
  const stated = descriptor?.maxOutputTokens?.value;
  const limit = Math.min(host.ceiling, stated ?? (window === undefined || host.cappedPerModel ? host.unknown : host.ceiling));
  if (window === undefined) return limit;
  return Math.min(limit, Math.max(LEAST_OUTPUT, window - estimatePromptTokens(prompt) - ESTIMATE_HEADROOM));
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
  // A session id as `prompt_cache_key`, so a request is routed to where its prefix is cached
  // (https://docs.fireworks.ai/guides/prompt-caching, https://docs.together.ai/docs/inference/chat/prompt-caching).
  if ((providerId === "fireworks" || providerId === "together") && req.cacheKey !== undefined) return { prompt_cache_key: req.cacheGroup ?? req.cacheKey };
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
