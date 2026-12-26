// WS-23 item 9: OpenAI's `prompt_cache_key` from the Responses body builder (OpenAI Responses and the
// Codex backend share it), only where the row's `promptCacheKey` evidence says the endpoint takes one.
// Kept in its own file so the xAI lane's edits to `responses.test.ts` never collide with it.
import { describe, expect, test } from "bun:test";
import { buildResponsesBody, ResponsesStreamMapper } from "./responses.ts";
import { resolveReasoning } from "./shared.ts";
import { descriptor } from "./testing.ts";
import type { TurnRequest } from "../../types.ts";

const req = (over: Partial<TurnRequest> = {}): TurnRequest => ({ model: "gpt-5.4", messages: [{ role: "user", content: "hi" }], ...over });
const keyed = () => ({ ...descriptor(), promptCacheKey: { value: true, source: "official-doc" as const, confidence: "declared" as const } });

describe("a longer cache life and the written tokens (0.0.154)", () => {
  test("the life asked for goes out as `prompt_cache_options`; without one there is no such field", () => {
    const r = req({ promptCacheOption: "12h" });
    expect(buildResponsesBody(r, resolveReasoning(r, keyed()), keyed())["prompt_cache_options"]).toEqual({ mode: "implicit", ttl: "12h" });
    expect(buildResponsesBody(req(), resolveReasoning(req(), keyed()), keyed())).not.toHaveProperty("prompt_cache_options");
  });

  // The usage object of the maker's own guide (https://developers.openai.com/api/docs/guides/prompt-caching, read 2026-12-26).
  const usageOf = (details: Record<string, unknown>) =>
    new ResponsesStreamMapper().map(JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 12_000, output_tokens: 7, input_tokens_details: details } } })).find((e) => e.type === "usage");

  test("read, written and plain tokens are counted apart, the twelve-hour ones by name", () => {
    expect(usageOf({ cached_tokens: 4_000, cache_write_tokens: 7_000, cache_write_tokens_details: { ttl_30m_tokens: 3_000, ttl_12h_tokens: 4_000 } })).toEqual({
      type: "usage", inputTokens: 1_000, outputTokens: 7, cacheReadTokens: 4_000, cacheWriteTokens: 7_000, cacheWrite12hTokens: 4_000,
    });
    expect(usageOf({ cached_tokens: 4_000 })).toEqual({ type: "usage", inputTokens: 8_000, outputTokens: 7, cacheReadTokens: 4_000 });
  });
});

describe("prompt_cache_key (WS-23 item 9)", () => {
  test("a row with the evidence sends the conversation's key", () => {
    const r = req({ cacheKey: "session-1" });
    expect(buildResponsesBody(r, resolveReasoning(r, keyed()), keyed())["prompt_cache_key"]).toBe("session-1");
  });

  test("a fork's request sends the key of the conversation it is a copy of", () => {
    const r = req({ cacheKey: "session-1:agent-1", cacheGroup: "session-1" });
    expect(buildResponsesBody(r, resolveReasoning(r, keyed()), keyed())["prompt_cache_key"]).toBe("session-1");
  });

  test("no evidence, or no key, sends no field (byte-identical to before)", () => {
    const r = req({ cacheKey: "session-1" });
    expect(buildResponsesBody(r, resolveReasoning(r, descriptor()), descriptor())).not.toHaveProperty("prompt_cache_key");
    expect(buildResponsesBody(req(), resolveReasoning(req(), keyed()), keyed())).not.toHaveProperty("prompt_cache_key");
  });

  test("`store: false` is untouched: a routing key keeps nothing server-side", () => {
    const r = req({ cacheKey: "session-1" });
    expect(buildResponsesBody(r, resolveReasoning(r, keyed()), keyed())["store"]).toBe(false);
  });
});
