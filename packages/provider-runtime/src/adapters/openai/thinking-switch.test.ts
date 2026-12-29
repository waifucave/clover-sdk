// A model that is only on or off, and a level saved from another model: the turn runs, and no level is sent. Offline:
// `fetch` is stubbed and each row reads the body that left.
import { afterEach, describe, expect, test } from "bun:test";
import { loadCatalog } from "@waifucave/clover-provider-catalog";
import { collect, testContext } from "./testing.ts";
import { createShippedAdapters } from "../index.ts";
import type { TurnRequest } from "../../types.ts";

const catalog = loadCatalog();
const adapters = createShippedAdapters(catalog);

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});

const SSE = { "content-type": "text/event-stream" };
const CHAT = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
const MESSAGES = [
  { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "m", content: [], usage: { input_tokens: 1, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
  { type: "message_stop" },
].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");

/** One turn: the body that left, or the refusal. */
async function sent(providerId: string, model: string, over: Partial<TurnRequest>): Promise<Record<string, any>> {
  const messages = providerId.includes("-anthropic");
  const adapter = adapters.find((a) => a.id === (messages ? "winter.anthropic-messages" : "winter.openai-chat-completions"))!;
  let body: Record<string, any> | undefined;
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    body = JSON.parse(String(init?.body)) as Record<string, any>;
    return new Response(messages ? MESSAGES : CHAT, { headers: SSE });
  }) as unknown as typeof fetch;
  const events = await collect(adapter.streamTurn({ model, messages: [{ role: "user", content: "hello" }], ...over }, testContext({ providerId })));
  expect(events.at(-1)).toMatchObject({ type: "done" });
  return body!;
}

/** What a body says about thinking, whichever maker's field it is. */
const thinking = (body: Record<string, any>) => ({ level: body["reasoning_effort"] ?? body["output_config"]?.effort, thinking: body["thinking"]?.type });

describe("a level saved from another model, on a model that is only on or off", () => {
  // [provider, model, what "on" sends, what "off" sends]
  const rows = [
    ["hyperbolic", "kimi-k3", { level: undefined, thinking: undefined }, { level: "none", thinking: undefined }],
    ["xiaomi", "mimo-v2.6-flash", { level: undefined, thinking: "enabled" }, { level: undefined, thinking: "disabled" }],
    ["xiaomi-anthropic", "mimo-v2.6-flash", { level: undefined, thinking: undefined }, { level: undefined, thinking: "disabled" }],
    // Thinks whatever is asked: nothing is sent to turn it off.
    ["hyperbolic", "glm-5.3", { level: undefined, thinking: undefined }, { level: undefined, thinking: undefined }],
  ] as const;

  test.each(rows)("%s %s runs a saved low, a saved max and off", async (providerId, model, on, off) => {
    expect(thinking(await sent(providerId, model, { effort: "low" }))).toEqual(on);
    expect(thinking(await sent(providerId, model, { effort: "max" }))).toEqual(on);
    expect(thinking(await sent(providerId, model, { effort: "high", thinking: { type: "disabled" } }))).toEqual(off);
    expect(thinking(await sent(providerId, model, { effort: "none" as NonNullable<TurnRequest["effort"]> }))).toEqual(off);
  });

  test("a level outside the ones a model does list is refused as before", async () => {
    const adapter = adapters.find((a) => a.id === "winter.openai-chat-completions")!;
    const events = await collect(adapter.streamTurn({ model: "deepseek-flash", messages: [{ role: "user", content: "hello" }], effort: "medium" }, testContext({ providerId: "deepseek" })));
    expect(events.at(-1)).toMatchObject({ type: "error", error: { code: "capability" } });
  });
});
