// A Responses answer that fails before anything of it arrived: overloaded, slowed down or rate limited. Nothing was
// shown or run, so the request is sent again, as OpenAI's own Codex client does
// (https://developers.openai.com/api/docs/guides/error-codes: `server_is_overloaded`, `slow_down`).
import { afterEach, describe, expect, test } from "bun:test";
import { createResponsesAdapter } from "./responses.ts";
import { collect, testContext } from "./testing.ts";
import type { ProviderEvent } from "../../types.ts";

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});

const sse = (frames: unknown[]) => new Response(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
const created = { type: "response.created", response: { id: "resp_1", model: "gpt-x" } };
const failed = (code: string, message = "Busy.") => ({ type: "response.failed", response: { id: "resp_1", status: "failed", error: { code, message } } });
const answered = [created, { type: "response.output_text.delta", item_id: "m", output_index: 0, content_index: 0, delta: "hi" }, { type: "response.completed", response: { id: "resp_1", status: "completed", usage: { input_tokens: 1, output_tokens: 1 } } }];

async function turn(streams: unknown[][]): Promise<{ events: ProviderEvent[]; sent: number; waited: number[] }> {
  let sent = 0;
  const waited: number[] = [];
  globalThis.fetch = (async () => sse(streams[Math.min(sent++, streams.length - 1)]!)) as unknown as typeof fetch;
  const adapter = createResponsesAdapter({ descriptors: () => undefined, retry: { maxRetries: 2, random: () => 0.5, sleep: async (ms) => void waited.push(ms) } });
  const events = await collect(adapter.streamTurn({ model: "gpt-x", messages: [{ role: "user", content: "go" }] }, testContext({ providerId: "openai" })));
  return { events, sent, waited };
}

describe("an answer that fails before any of it arrives", () => {
  for (const code of ["server_is_overloaded", "slow_down", "rate_limit_exceeded", "server_error"]) {
    test(`\`${code}\` is sent again, and the retry is told`, async () => {
      const { events, sent } = await turn([[created, failed(code)], answered]);
      expect(sent).toBe(2);
      expect(events.map((e) => e.type).filter((t) => t !== "usage")).toEqual(["request_sent", "retry", "request_sent", "message_start", "text_delta", "done"]);
    });
  }

  test("shares one budget with the refusals before the stream opens", async () => {
    let sent = 0;
    globalThis.fetch = (async () => (sent++ % 2 === 0 ? new Response("{}", { status: 503 }) : sse([created, failed("server_is_overloaded")]))) as unknown as typeof fetch;
    const adapter = createResponsesAdapter({ descriptors: () => undefined, retry: { maxRetries: 2, sleep: async () => {} } });
    const events = await collect(adapter.streamTurn({ model: "gpt-x", messages: [{ role: "user", content: "go" }] }, testContext({ providerId: "openai" })));
    expect(sent).toBe(3);
    expect(events.filter((e) => e.type === "retry").map((e) => e.type === "retry" && e.attempt)).toEqual([1, 2]);
  });

  test("a rate limit in the stream is a 429 to whoever watches the retries", async () => {
    const { events } = await turn([[created, failed("rate_limit_exceeded")], answered]);
    expect(events.filter((e) => e.type === "retry").map((e) => e.type === "retry" && e.errorStatus)).toEqual([429]);
  });

  test("waits the time the message names", async () => {
    const { waited } = await turn([[created, failed("rate_limit_exceeded", "Rate limit reached. Please try again in 11.054s.")], answered]);
    expect(waited).toEqual([11_054]);
  });

  test("ends with the provider's failure once the tries are used up", async () => {
    const { events, sent } = await turn([[created, failed("server_is_overloaded")]]);
    expect(sent).toBe(3);
    expect(events.filter((e) => e.type === "error")).toHaveLength(1);
    expect(events.filter((e) => e.type === "retry").map((e) => e.type === "retry" && e.error)).toEqual(["overloaded", "overloaded"]);
  });

  test("is not sent again after some of it arrived, nor for a failure no wait mends", async () => {
    const half = await turn([[created, { type: "response.output_text.delta", item_id: "m", output_index: 0, content_index: 0, delta: "hi" }, failed("server_error")], answered]);
    expect(half.sent).toBe(1);
    const refused = await turn([[created, failed("insufficient_quota")], answered]);
    expect(refused.sent).toBe(1);
  });
});
