// What the hosts that serve other makers' models do differently on the Chat Completions wire. Gated by provider id:
// a rule here says something about one host's own API and nothing about anyone else's. Pages read 2026-12-29.

import type { WinterModelDescriptor } from "@waifucave/clover-provider-catalog";

/**
 * Hosts whose chat request documents `max_tokens` and no `max_completion_tokens`, so the newer name is dropped or
 * refused there, reasoning model or not:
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
}

const SMALL_DEFAULTS: ReadonlyMap<string, SmallDefault> = new Map([
  // `max_tokens`: "default": 256, on the model pages (https://developers.cloudflare.com/workers-ai/models/).
  ["cloudflare-workers-ai", { ceiling: 16_384, unknown: 4096 }],
  // "Default value is 2048 tokens if not specified" (https://docs.fireworks.ai/guides/querying-text-models).
  ["fireworks", { ceiling: 32_768, unknown: 16_384 }],
  // Per model, 1024 on some pages and 4096 on others (https://docs.api.nvidia.com/nim/reference/google-codegemma-7b-infer).
  ["nvidia", { ceiling: 16_384, unknown: 4096 }],
]);

/** A model that reasons spends its limit on reasoning first; below this an answer is rarely left. */
const LEAST_OUTPUT = 1024;

/**
 * The output limit to name when the host set none, on a host whose own would cut ordinary answers; `undefined`
 * everywhere else, where saying nothing already means "as much as the model can".
 *
 * The window holds the prompt and the answer together (Cloudflare counts "input and maximum output tokens"), so the
 * limit leaves room for the prompt, estimated at three characters a token without its picture bytes.
 */
export function hostOutputDefault(providerId: string, descriptor: WinterModelDescriptor | undefined, prompt: unknown): number | undefined {
  const host = SMALL_DEFAULTS.get(providerId);
  if (host === undefined) return undefined;
  const window = descriptor?.contextWindow?.value;
  const stated = descriptor?.maxOutputTokens?.value;
  const limit = Math.min(host.ceiling, stated ?? (window === undefined ? host.unknown : host.ceiling));
  if (window === undefined) return limit;
  const estimate = Math.ceil(JSON.stringify(prompt).replace(/data:[^"]*;base64,[^"]*/g, "").length / 3);
  return Math.min(limit, Math.max(LEAST_OUTPUT, window - estimate));
}
