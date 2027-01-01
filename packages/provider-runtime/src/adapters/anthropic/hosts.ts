// What a host that speaks the Messages protocol does differently. Gated by provider id.
//
// Wafer (https://docs.wafer.ai/serverless/messages.md, read 2026-12-29): "Reasoning is off unless you set `thinking`
// to {"type": "enabled"}", `budget_tokens` is ignored, and its `input_tokens` is the whole prompt, "including
// cache_read_input_tokens", with the counts in `message_delta` (`message_start` reports zero).

//
// OpenRouter (https://openrouter.ai/docs/api/api-reference/anthropic-messages/create-a-message, read 2027-01-01): `session_id`
// is "the sticky routing key, routing all requests in the session to the same provider to maximize prompt cache hits".
import { wireConversationId } from "../../identity.ts";

/** The request body as the host reads it. `conversation` is the one this request's cache belongs to. */
export function hostMessagesBody(providerId: string, body: Record<string, unknown>, conversation?: string): Record<string, unknown> {
  if (providerId === "openrouter" && conversation) return { ...body, session_id: wireConversationId(conversation) };
  const thinking = body["thinking"] as { type?: unknown } | undefined;
  return providerId === "wafer" && thinking?.type === "adaptive" ? { ...body, thinking: { type: "enabled" } } : body;
}

/** The prompt counts of a `message_delta`, in the protocol's own terms, where the host states them there. */
export function hostDeltaUsage(providerId: string, usage: Record<string, unknown> | undefined): { inputTokens: number; cacheReadTokens: number } | undefined {
  if (providerId !== "wafer") return undefined;
  const input = usage?.["input_tokens"];
  const read = usage?.["cache_read_input_tokens"];
  if (typeof input !== "number") return undefined;
  const cached = typeof read === "number" ? Math.min(read, input) : 0;
  return { inputTokens: input - cached, cacheReadTokens: cached };
}
