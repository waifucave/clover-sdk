// Ollama's own chat wire, held to the shapes of its source (api/types.go): no server is called.
import { describe, expect, test } from "bun:test";
import { collect } from "./testing.ts";
import { ollamaRequest, readOllamaStream } from "./ollama-native.ts";

const stream = (...parts: string[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(new TextEncoder().encode(part));
      controller.close();
    },
  });
const line = (chunk: Record<string, unknown>) => `${JSON.stringify(chunk)}\n`;
const read = (...parts: string[]) => collect(readOllamaStream(stream(...parts), { stallTimeoutMs: 2000 }));

describe("what Ollama is asked", () => {
  const chat = {
    model: "qwen3:8b",
    max_tokens: 500,
    tools: [{ type: "function", function: { name: "Read", description: "d", parameters: { type: "object" } } }],
    messages: [
      { role: "system", content: "be brief" },
      { role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url: "data:image/png;base64,AQID" } }] },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "Read", arguments: "{\"path\":\"a\"}" } }] },
      { role: "tool", tool_call_id: "c1", content: "contents" },
    ],
  };

  test("never to cut the conversation, and at a window only when one is named", () => {
    expect(ollamaRequest(chat, {})).toMatchObject({ truncate: false, shift: false, stream: true, options: { num_predict: 500 } });
    expect((ollamaRequest(chat, {})["options"] as Record<string, unknown>)["num_ctx"]).toBeUndefined();
    expect(ollamaRequest(chat, { numCtx: 32_768 })["options"]).toEqual({ num_ctx: 32_768, num_predict: 500 });
  });

  test("its own shapes for pictures, calls and results", () => {
    expect(ollamaRequest(chat, {})["messages"]).toEqual([
      { role: "system", content: "be brief" },
      { role: "user", content: "look", images: ["AQID"] },
      { role: "assistant", content: "", tool_calls: [{ id: "c1", function: { name: "Read", arguments: { path: "a" } } }] },
      { role: "tool", content: "contents", tool_call_id: "c1", tool_name: "Read" },
    ]);
  });
});

describe("what Ollama answers", () => {
  const done = line({ model: "m", message: { role: "assistant", content: "" }, done: true, done_reason: "stop", prompt_eval_count: 12, eval_count: 3 });

  test("text and thinking, then usage, then the end; a line cut between two reads is one line", async () => {
    const first = line({ model: "m", message: { thinking: "hm" }, done: false });
    const second = line({ model: "m", message: { content: "héllo" }, done: false });
    const events = await read(first + second.slice(0, 20), second.slice(20) + done);
    expect(events).toEqual([
      { type: "message_start", model: "m" },
      { type: "thinking_exposed_delta", text: "hm" },
      { type: "text_delta", text: "héllo" },
      { type: "usage", inputTokens: 12, outputTokens: 3 },
      { type: "done", stopReason: "end_turn" },
    ]);
  });

  test("two calls at once, each whole, each with its own id", async () => {
    const events = await read(line({ model: "m", message: { tool_calls: [{ id: "a", function: { name: "Read", arguments: { path: "x" } } }, { function: { name: "Grep", arguments: {} } }] }, done: false }), done);
    const starts = events.filter((e) => e.type === "tool_call_start");
    expect(starts.map((e) => e.name)).toEqual(["Read", "Grep"]);
    expect(new Set(starts.map((e) => e.id)).size).toBe(2);
    expect(events.filter((e) => e.type === "tool_call_delta").map((e) => e.argumentsJsonDelta)).toEqual(["{\"path\":\"x\"}", "{}"]);
    expect(events.at(-1)).toEqual({ type: "done", stopReason: "tool_use" });
  });

  test("an answer stopped at its limit says so", async () => {
    const events = await read(line({ message: { content: "a" }, done: true, done_reason: "length", eval_count: 1 }));
    expect(events.at(-1)).toEqual({ type: "done", stopReason: "max_tokens" });
  });

  test("an error line, and a stream that ends without its last line, are errors", async () => {
    expect((await read(line({ error: "model runner has unexpectedly stopped" }))).at(-1)).toMatchObject({ type: "error", error: { message: "model runner has unexpectedly stopped" } });
    expect((await read(line({ message: { content: "half" }, done: false }))).at(-1)).toMatchObject({ type: "error", error: { retryable: false } });
  });

  test("stopped in the middle, it ends as stopped", async () => {
    const stop = new AbortController();
    const open = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new TextEncoder().encode(line({ message: { content: "a" }, done: false }))) });
    const events = [];
    for await (const event of readOllamaStream(open, { stallTimeoutMs: 2000, signal: stop.signal })) {
      events.push(event);
      if (event.type === "text_delta") stop.abort();
    }
    expect(events.at(-1)).toMatchObject({ type: "error", error: { code: "aborted" } });
  });
});
