// Claude on OpenRouter through its Messages API (`/api/v1/messages`) instead of Chat Completions.
//
// WHY, all read 2027-01-01: what keeps the cached beginning of a Claude conversation is on that API. Later instructions and
// an effort per turn on Opus, Sonnet and Haiku 5.5 ("These Messages API controls work on all three models",
// https://openrouter.ai/docs/cookbook/evaluate-and-optimize/model-migrations/claude-5-5), tools added and withdrawn on Opus 5
// and the 5.5 models (https://openrouter.ai/docs/cookbook/evaluate-and-optimize/model-migrations/opus-5), a tool declared but
// withheld and named by a `tool_reference` (https://openrouter.ai/docs/guides/features/server-tools/tool-search). On Chat
// Completions a tool that appears goes into `tools`, which Claude reads first of all: everything after it is read anew.
//
// NO BETA NAMES: "You do not need to send Anthropic beta headers: OpenRouter detects each feature, attaches the beta, and
// routes only to providers that support it." The request's fields are those of OpenRouter's own schema
// (https://openrouter.ai/docs/api/api-reference/anthropic-messages/create-a-message).
//
// Every other maker's models stay on Chat Completions. A withheld tool on a model without native support is refused there
// for an account that isn't admitted yet, and Chat has the effort change for the GPT-6 models already.
import { openRouterUsesMessages, type WinterCatalog, type WinterModelDescriptor } from "@waifucave/clover-provider-catalog";
import type { ProviderAdapter, ProviderContext, ProviderError, ProviderEvent, TurnRequest } from "../types.ts";
import { ProviderRequestError } from "../http.ts";
import { createAnthropicMessagesAdapter, type AnthropicAdapterOptions, type MessagesTransport } from "./anthropic/messages.ts";
import { resolveAuth, resolveEndpoint, type OpenAiAdapterOptions } from "./openai/shared.ts";
import { PlainPlaces, elsePlainWire, forPlainWire } from "./second-wire.ts";

/** The provider this is for. */
const OPENROUTER = "openrouter";

export interface OpenRouterMessagesOptions extends Pick<OpenAiAdapterOptions, "descriptors" | "generatedBaseUrls">, Pick<AnthropicAdapterOptions, "retry" | "requestTimeoutMs"> {
  catalog: WinterCatalog;
  /** The clock, for a test. */
  now?: () => number;
}

function transport(id: string, options: OpenRouterMessagesOptions): MessagesTransport {
  return {
    id,
    version: "1",
    credentialKinds: ["api-key", "bearer", "oauth"],
    endpoint(ctx) {
      const { baseUrl, policy } = resolveEndpoint(ctx, options);
      return { base: baseUrl, policy };
    },
    call: (_ctx, _kind, body) => ({ path: "/messages", body }),
    async authorization(ctx) {
      const { headers, material } = await resolveAuth(ctx, "bearer");
      // As on Chat Completions: no key is said at once, not sent to be refused.
      if (material === null && !resolveEndpoint(ctx, options).policy.local) throw new ProviderRequestError({ code: "capability", message: `no credential is configured for provider "${ctx.connection.providerId}"`, retryable: false });
      return headers;
    },
    betas: () => [],
    notServed: (error) => refusesMessages(error) !== undefined,
  };
}

/** The Chat Completions adapter, with OpenRouter's Claude models sent over the Messages API. Everything else about a connection stays its own. */
export function withOpenRouterMessages(chat: ProviderAdapter, options: OpenRouterMessagesOptions): ProviderAdapter {
  const messages = createAnthropicMessagesAdapter({
    catalog: options.catalog,
    transport: transport(chat.id, options),
    ...(options.retry !== undefined ? { retry: options.retry } : {}),
    ...(options.requestTimeoutMs !== undefined ? { requestTimeoutMs: options.requestTimeoutMs } : {}),
  });
  /** Where the Messages API turned out not to serve a model: an address without it, or an account whose providers don't take what was asked. */
  const chatOnly = new PlainPlaces(options.now);

  function streamTurn(req: TurnRequest, ctx: ProviderContext): AsyncIterable<ProviderEvent> {
    const row = ctx.connection.providerId === OPENROUTER ? options.descriptors?.(req.model, OPENROUTER) : undefined;
    if (row === undefined || !openRouterUsesMessages(row)) return chat.streamTurn(req, ctx);
    // `none` is no level of a later message on either API. The engine puts that change at the top of the request.
    if (req.messages.some((m) => m.outputConfig?.effort === "none")) throw new ProviderRequestError({ code: "capability", message: `"${row.key}" takes no "none" as the effort of a later message`, retryable: false });
    const place = `${ctx.connection.baseUrl ?? ""}|${row.key}`;
    const plain = (): AsyncIterable<ProviderEvent> => chat.streamTurn(forPlainWire(req), ctx);
    if (chatOnly.has(place)) return plain();
    return elsePlainWire({
      first: () => messages.streamTurn(asked(req, row), ctx),
      plain,
      reason: refusesMessages,
      onFallback: (error, reason) => ctx.log({ kind: "provider.request.chat", providerId: OPENROUTER, model: req.model, detail: { status: error.status ?? 0, reason } }),
      onServed: () => chatOnly.add(place),
    });
  }
  return { ...chat, streamTurn };
}

/**
 * `none` is a level of OpenRouter's Chat Completions; the Messages API says it with `thinking` (its `output_config.effort` has
 * five levels, low to max). And where no limit is asked the answer may be as long as the model's can, as on Chat Completions,
 * whose `max_tokens` is optional (https://openrouter.ai/docs/api/reference/parameters).
 */
function asked(req: TurnRequest, row: WinterModelDescriptor): TurnRequest {
  const maxOutputTokens = req.maxOutputTokens ?? row.maxOutputTokens?.value;
  const limited = { ...req, ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}) };
  if ((req.effort as string | undefined) !== "none") return limited;
  const { effort: _none, ...rest } = limited;
  return { ...rest, thinking: { type: "disabled" } };
}

/** No provider is left for what was asked. OpenRouter's pages give it three statuses: 503 (errors), 404 (provider selection), 400 (tool search). */
const NO_PROVIDER = /\bno (?:[a-z]+ ){0,3}(?:provider|endpoint)s?\b/i;

/** Why a refusal means that the Messages API doesn't serve this: no such address, no provider behind it for what was asked, or a part it doesn't take. Anything else Chat Completions would refuse just the same. */
function refusesMessages({ status, message }: ProviderError): string | undefined {
  if (status === 405 || status === 501) return "operation";
  if ((status === 400 || status === 404 || status === 503) && NO_PROVIDER.test(message)) return "no_provider";
  if (status === 404) return "not_found";
  return status === 400 && /\bdefer_loading\b|able to reveal|\bblock_binding: ?extra inputs/i.test(message) ? "part" : undefined;
}
