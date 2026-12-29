// Wafer speaks the Messages protocol with two differences of its own (https://docs.wafer.ai/serverless/messages.md,
// read 2026-12-29). Driven offline through the shipped adapter: `fetch` is stubbed.
import { afterEach, describe, expect, test } from "bun:test";
import { loadCatalog } from "@waifucave/clover-provider-catalog";
import { collect, testContext } from "../openai/testing.ts";
import { createShippedAdapters } from "../index.ts";
import type { TurnRequest } from "../../types.ts";

const adapter = createShippedAdapters(loadCatalog()).find((a) => a.id === "winter.anthropic-messages")!;

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});

const frame = (data: Record<string, unknown>) => `event: ${String(data.type)}\ndata: ${JSON.stringify(data)}\n\n`;

/** One turn answered "ok" with usage where Wafer puts it: zeros at the start, the counts in `message_delta`. */
async function turn(over: Partial<TurnRequest> = {}) {
  let body: Record<string, unknown> | undefined;
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response([
      { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], model: "GLM-5.3", usage: { input_tokens: 0, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
      { type: "content_block_stop", index: 0 },
      // "input_tokens: total prompt tokens, including cache_read_input_tokens".
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 1000, output_tokens: 5, cache_read_input_tokens: 800, cache_creation_input_tokens: 0 } },
      { type: "message_stop" },
    ].map(frame).join(""), { headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  const events = await collect(adapter.streamTurn({ model: "GLM-5.3", messages: [{ role: "user", content: "hello" }], ...over }, testContext({ providerId: "wafer" })));
  expect(events.at(-1)).toMatchObject({ type: "done" });
  return { body: body!, events };
}

describe("Wafer", () => {
  test("the cached part of a prompt is counted as cached, once", async () => {
    const { events } = await turn();
    expect(events.find((e) => e.type === "usage")).toMatchObject({ inputTokens: 200, outputTokens: 5, cacheReadTokens: 800 });
  });

  // "`signature` is an empty string" and "You can pass earlier `thinking` blocks back in assistant turns".
  test("an answer with thinking ends as a turn, and the thinking may go back", async () => {
    globalThis.fetch = (async () =>
      new Response([
        { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], model: "GLM-5.3", usage: { input_tokens: 0, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hm" } },
        { type: "content_block_stop", index: 0 },
        { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "ok" } },
        { type: "content_block_stop", index: 1 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 10, output_tokens: 5 } },
        { type: "message_stop" },
      ].map(frame).join(""), { headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch;
    const events = await collect(adapter.streamTurn({ model: "GLM-5.3", messages: [{ role: "user", content: "hello" }], thinking: { type: "adaptive" } }, testContext({ providerId: "wafer" })));
    expect(events.at(-1)).toMatchObject({ type: "done" });
    expect(events.find((e) => e.type === "native_thinking_block")).toMatchObject({ block: { type: "thinking", thinking: "hm", signature: "" } });
    const next = await turn({ messages: [{ role: "user", content: "hello" }, { role: "assistant", content: [{ type: "thinking", thinking: "hm", signature: "" }, { type: "text", text: "ok" }] }, { role: "user", content: "again" }] });
    expect(JSON.stringify(next.body["messages"])).toContain("hm");
  });

  test("its refusal of a prompt that no longer fits is read as that", async () => {
    // The code and the sentence of https://docs.wafer.ai/serverless/errors.md.
    globalThis.fetch = (async () => Response.json({ error: { type: "invalid_request_error", code: "context_length_exceeded", message: "The request exceeded Qwen3.8-27B's context window (max_model_len=262144)." } }, { status: 400 })) as unknown as typeof fetch;
    const events = await collect(adapter.streamTurn({ model: "Qwen3.8-27B", messages: [{ role: "user", content: "hello" }] }, testContext({ providerId: "wafer" })));
    expect(events.at(-1)).toMatchObject({ type: "error", error: { contextOverflow: true, retryable: false } });
  });

  test("thinking that was asked for is turned on in the only form it reads", async () => {
    // "Reasoning is off unless you set `thinking` to {\"type\": \"enabled\"}".
    expect((await turn({ thinking: { type: "adaptive" } })).body["thinking"]).toMatchObject({ type: "enabled" });
    expect((await turn()).body["thinking"]).toBeUndefined();
  });
});
