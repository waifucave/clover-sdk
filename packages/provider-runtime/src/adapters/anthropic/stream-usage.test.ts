// "The token counts shown in the `usage` field of the `message_delta` event are *cumulative*", and that event carries
// the cache counters too when the answer grew them, as a server tool's loop does
// (https://platform.claude.com/docs/en/build-with-claude/streaming).
import { afterEach, describe, expect, test } from "bun:test";
import { loadCatalog } from "@waifucave/clover-provider-catalog";
import { createAnthropicMessagesAdapter } from "./messages.ts";
import { createMemoryCredentialStore } from "../../credentials/memory.ts";
import type { ProviderContext, ProviderEvent } from "../../types.ts";

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});

async function usageOf(atStart: Record<string, unknown>, atEnd: Record<string, unknown>): Promise<Record<string, unknown>> {
  const frames = [
    { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], usage: atStart } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: atEnd },
    { type: "message_stop" },
  ];
  globalThis.fetch = (async () => new Response(frames.map((f) => `event: ${f.type}\ndata: ${JSON.stringify(f)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch;
  const ctx: ProviderContext = { connection: { providerId: "anthropic", baseUrl: "http://127.0.0.1:1", local: true }, credentials: createMemoryCredentialStore(), authRef: { kind: "inline", value: "fixture" }, stallTimeoutMs: 2000, log() {} };
  const events: ProviderEvent[] = [];
  for await (const event of createAnthropicMessagesAdapter({ catalog: loadCatalog() }).streamTurn({ model: "claude-opus-5-5", messages: [{ role: "user", content: "hi" }] }, ctx)) events.push(event);
  const { type: _type, ...usage } = events.find((e) => e.type === "usage") as Extract<ProviderEvent, { type: "usage" }>;
  return usage;
}

describe("a Claude answer's usage", () => {
  test("takes the cache counts the last delta reports", async () => {
    const usage = await usageOf(
      { input_tokens: 2679, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 3 },
      { input_tokens: 10682, cache_read_input_tokens: 5000, cache_creation_input_tokens: 800, cache_creation: { ephemeral_1h_input_tokens: 300 }, output_tokens: 510 },
    );
    expect(usage).toMatchObject({ inputTokens: 10682, outputTokens: 510, cacheReadTokens: 5000, cacheWriteTokens: 800, cacheWrite1hTokens: 300 });
  });

  test("keeps the start's cache counts where the delta names none, or less", async () => {
    const start = { input_tokens: 10, cache_read_input_tokens: 900, cache_creation_input_tokens: 40, output_tokens: 1 };
    for (const end of [{ output_tokens: 5 }, { output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }]) {
      expect(await usageOf(start, end)).toMatchObject({ cacheReadTokens: 900, cacheWriteTokens: 40 });
    }
  });
});
