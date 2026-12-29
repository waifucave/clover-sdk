// The Chat Completions mapping, as pure functions. The live half is in the conformance package.

import { afterEach, describe, expect, test } from "bun:test";
import { loadCatalog } from "@waifucave/clover-provider-catalog";
import { ChatStreamMapper, buildChatBody, createChatCompletionsAdapter, mapChatMessages, mapChatTools, OPENAI_CHAT_BASE_URL } from "./chat-completions.ts";
import { resolveReasoning } from "./shared.ts";
import { collect, descriptor, soleError, testContext, testDiscoveryContext } from "./testing.ts";
import { createShippedAdapters } from "../index.ts";
import type { ProviderEvent, ProviderMessageLike, TurnRequest } from "../../types.ts";

function req(overrides: Partial<TurnRequest> = {}): TurnRequest {
  return { model: "deepseek-reasoner", messages: [], ...overrides };
}

function drive(mapper: ChatStreamMapper, chunks: Array<Record<string, unknown> | "[DONE]">): ProviderEvent[] {
  const out: ProviderEvent[] = [];
  for (const chunk of chunks) out.push(...mapper.map(chunk === "[DONE]" ? "[DONE]" : JSON.stringify(chunk)));
  return out;
}

const DEEPSEEK = descriptor({ key: "deepseek/deepseek-reasoner", efforts: ["low", "medium", "high"], readableState: "full-exposed", continuation: "plaintext" });

describe("mapChatMessages", () => {
  test("a text-only user message goes as a plain string — some local servers accept nothing else", () => {
    expect(mapChatMessages([{ role: "user", content: "hello" }], false)).toEqual([{ role: "user", content: "hello" }]);
  });

  test("an image rides the OBJECT form `{ image_url: { url } }` — the opposite of the Responses surface", () => {
    expect(
      mapChatMessages([{ role: "user", content: [{ type: "text", text: "what is this" }, { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "QUJD" } }] }], false),
    ).toEqual([{ role: "user", content: [{ type: "text", text: "what is this" }, { type: "image_url", image_url: { url: "data:image/jpeg;base64,QUJD" } }] }]);
  });

  test("assistant tool calls ride `tool_calls`, and results come back on their own `tool` role", () => {
    expect(
      mapChatMessages(
        [
          { role: "assistant", content: [{ type: "text", text: "reading" }, { type: "tool_use", id: "call_1", name: "Read", input: { p: 1 } }] },
          { role: "tool", content: [{ type: "tool_result", tool_use_id: "call_1", content: "contents" }] },
        ],
        false,
      ),
    ).toEqual([
      { role: "assistant", content: "reading", tool_calls: [{ id: "call_1", type: "function", function: { name: "Read", arguments: '{"p":1}' } }] },
      { role: "tool", tool_call_id: "call_1", content: "contents" },
    ]);
  });

  test("DEEPSEEK REPLAY: exposed reasoning returns on the assistant message (§6.3's 400-avoidance)", () => {
    const messages: ProviderMessageLike[] = [
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "call_1", name: "T", input: {} }],
        nativeState: { family: "openai", continuationDomain: "deepseek/deepseek-reasoner", items: [{ type: "winter.exposed_reasoning", text: "step one, step two" }] },
      },
    ];
    const replayed = mapChatMessages(messages, true);
    expect(replayed[0]).toMatchObject({ reasoning_content: "step one, step two" });
    // And with replay OFF (a model whose descriptor does not record exposed reasoning) it is not
    // fabricated onto the wire.
    expect(mapChatMessages(messages, false)[0]).not.toHaveProperty("reasoning_content");
  });
});

describe("decorations (minor 11)", () => {
  test("a Winter annotation leads its message, on both doors and both roles", () => {
    for (const door of ["tag", "thinking-channel"] as const) {
      expect(mapChatMessages([{ role: "user", content: "the question", decoration: { text: "prior model summarised: X", door } }], false)).toEqual([
        { role: "user", content: "prior model summarised: X\nthe question" },
      ]);
    }
    expect(mapChatMessages([{ role: "assistant", content: "answer", decoration: { text: "note", door: "tag" } }], false)).toEqual([
      { role: "assistant", content: "note\nanswer" },
    ]);
  });

  test("a decoration on a TOOL message prefixes the result's content — adjacency is a wire invariant (round 3)", () => {
    // Rendering it as a leading `user` message (round 2's prescription) produces
    // assistant(tool_calls) -> user -> tool, which OpenAI and Azure both reject outright.
    expect(
      mapChatMessages(
        [
          { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "Read", input: {} }] },
          { role: "tool", content: [{ type: "tool_result", tool_use_id: "call_1", content: "the file body" }], decoration: { text: "note", door: "tag" } },
        ],
        false,
      ),
    ).toEqual([
      { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "Read", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call_1", content: "note\nthe file body" },
    ]);
  });

  test("a USER message carrying only tool results takes the same prefix rule (round 3)", () => {
    // A host-supplied history can put results on a `user` message; this branch dropped the
    // decoration entirely, and could not lead them for the same adjacency reason.
    expect(
      mapChatMessages(
        [{ role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "the file body" }], decoration: { text: "note", door: "tag" } }],
        false,
      ),
    ).toEqual([{ role: "tool", tool_call_id: "call_1", content: "note\nthe file body" }]);
  });

  test("an annotation on a message carrying an IMAGE rides as its own text part", () => {
    const out = mapChatMessages(
      [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } }], decoration: { text: "note", door: "tag" } }],
      false,
    );
    expect(out[0]).toEqual({ role: "user", content: [{ type: "text", text: "note" }, { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } }] });
  });
});

describe("buildChatBody", () => {
  test("DeepSeek requests the extra stream usage chunk", () => {
    const body = buildChatBody(req(), resolveReasoning(req(), DEEPSEEK), DEEPSEEK, true);
    expect(body.stream_options).toEqual({ include_usage: true });
    expect(body.stream).toBe(true);
  });

  test("the system prompt leads the message list", () => {
    const r = req({ system: "be brief", messages: [{ role: "user", content: "hi" }] });
    expect(buildChatBody(r, resolveReasoning(r, DEEPSEEK), DEEPSEEK, true).messages).toEqual([
      { role: "system", content: "be brief" },
      { role: "user", content: "hi" },
    ]);
  });

  test("`tools` and `tool_choice` are OMITTED together when there are none — a bare `tool_choice` is a 400 on several servers", () => {
    const body = buildChatBody(req(), resolveReasoning(req(), DEEPSEEK), DEEPSEEK, true);
    expect(body).not.toHaveProperty("tools");
    expect(body).not.toHaveProperty("tool_choice");
  });

  test("effort rides the top-level `reasoning_effort`, not a nested object", () => {
    const r = req({ effort: "high" });
    expect(buildChatBody(r, resolveReasoning(r, DEEPSEEK), DEEPSEEK, true).reasoning_effort).toBe("high");
  });

  test("the output budget follows the host even when the same model reasons on both surfaces", () => {
    const reasoning = req({ maxOutputTokens: 500 });
    for (const providerId of ["deepseek", "mistral", "codestral", "zai", "zai-coding", "zhipu", "zhipu-coding", "groq", "moonshot", "minimax", "fireworks", "openrouter"]) {
      const row = { ...DEEPSEEK, providerId };
      const body = buildChatBody(reasoning, resolveReasoning(reasoning, row), row, true);
      const modern = ["groq", "moonshot", "minimax", "fireworks", "openrouter"].includes(providerId);
      expect(body).toHaveProperty(modern ? "max_completion_tokens" : "max_tokens", 500);
      expect(body).not.toHaveProperty(modern ? "max_tokens" : "max_completion_tokens");
      if (providerId === "mistral" || providerId === "codestral") expect(body).not.toHaveProperty("stream_options");
    }
    const plain = descriptor({ key: "ollama-local/llama3.1:8b", noReasoning: true });
    expect(buildChatBody(reasoning, resolveReasoning(reasoning, plain), plain, false)).toHaveProperty("max_tokens", 500);
  });

  test("tools carry their schema under `function.parameters`", () => {
    expect(mapChatTools([{ name: "Read", description: "d", inputSchema: { type: "object" } }])).toEqual([{ type: "function", function: { name: "Read", description: "d", parameters: { type: "object" } } }]);
  });
});

describe("ChatStreamMapper", () => {
  test("content and exposed reasoning separate, and the reasoning is captured as replayable state", () => {
    const events = drive(new ChatStreamMapper(true), [
      { id: "chatcmpl-1", model: "deepseek-reasoner", choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "thinking..." } }] },
      { choices: [{ index: 0, delta: { content: "answer" } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 11, completion_tokens: 4, prompt_cache_hit_tokens: 8 } },
      "[DONE]",
    ]);
    expect(events).toEqual([
      { type: "message_start", id: "chatcmpl-1", model: "deepseek-reasoner" },
      { type: "thinking_exposed_delta", text: "thinking..." },
      // 0.0.47: the same reasoning, live, in one block the answer's first text closes.
      { type: "reasoning_progress", block: "exposed:0", phase: "start", kind: "exposed" },
      { type: "reasoning_progress", block: "exposed:0", phase: "delta", kind: "exposed", text: "thinking..." },
      { type: "reasoning_progress", block: "exposed:0", phase: "end", kind: "exposed" },
      { type: "text_delta", text: "answer" },
      // Review r1 finding 5: DeepSeek's `prompt_tokens` includes its cache hits -- normalized.
      { type: "usage", inputTokens: 3, outputTokens: 4, cacheReadTokens: 8 },
      { type: "native_state", items: [{ type: "winter.exposed_reasoning", text: "thinking..." }] },
      { type: "done", stopReason: "end_turn" },
    ]);
  });

  test("exposed reasoning is NOT captured as state for a model whose descriptor does not record it", () => {
    const events = drive(new ChatStreamMapper(false), [{ choices: [{ index: 0, delta: { reasoning_content: "hmm" }, finish_reason: "stop" }] }, "[DONE]"]);
    expect(events.some((e) => e.type === "native_state")).toBe(false);
    // It is still surfaced as exposed reasoning: what the model said is observable either way.
    expect(events.some((e) => e.type === "thinking_exposed_delta")).toBe(true);
  });

  test("tool arguments assemble BY INDEX — only the first fragment carries the id and name", () => {
    const events = drive(new ChatStreamMapper(false), [
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "A", arguments: "" } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: "call_b", type: "function", function: { name: "B", arguments: "" } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"x' } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, function: { arguments: '{"y":2}' } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '":1}' } }] } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
      "[DONE]",
    ]);
    expect(events.filter((e) => e.type === "tool_call_start")).toEqual([
      { type: "tool_call_start", id: "call_a", name: "A" },
      { type: "tool_call_start", id: "call_b", name: "B" },
    ]);
    expect(events.filter((e) => e.type === "tool_call_delta")).toEqual([
      { type: "tool_call_delta", id: "call_a", argumentsJsonDelta: '{"x' },
      { type: "tool_call_delta", id: "call_b", argumentsJsonDelta: '{"y":2}' },
      { type: "tool_call_delta", id: "call_a", argumentsJsonDelta: '":1}' },
    ]);
    expect(events.at(-1)).toEqual({ type: "done", stopReason: "tool_use" });
  });

  test("a late name keeps the opening JSON, and missing indices on separate calls do not splice them together", () => {
    const events = drive(new ChatStreamMapper(false), [
      { choices: [{ delta: { tool_calls: [{ id: "a", function: { arguments: '{"x":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ function: { name: "Read", arguments: "2}" } }] } }] },
      { choices: [{ delta: { tool_calls: [{ id: "b", function: { name: "List", arguments: "{}" } }] }, finish_reason: "stop" }] },
      { choices: [{ delta: { content: "extra" }, finish_reason: "stop" }] }, "[DONE]", "[DONE]",
    ]);
    expect(events.slice(1)).toEqual([
      { type: "tool_call_start", id: "a", name: "Read" },
      { type: "tool_call_delta", id: "a", argumentsJsonDelta: '{"x":' },
      { type: "tool_call_delta", id: "a", argumentsJsonDelta: "2}" },
      { type: "tool_call_start", id: "b", name: "List" },
      { type: "tool_call_delta", id: "b", argumentsJsonDelta: "{}" },
      { type: "tool_call_end", id: "a" }, { type: "tool_call_end", id: "b" }, { type: "done", stopReason: "tool_use" },
    ]);
  });

  test("one choice, even when the second arrives first. No repeated final text", () => {
    const events = drive(new ChatStreamMapper(false), [
      { choices: [{ index: 1, delta: { content: "other" } }, { index: 0, delta: { content: "one" } }] },
      { choices: [{ message: { content: "one" }, finish_reason: "stop" }] }, "[DONE]",
    ]);
    expect(events.filter((e) => e.type === "text_delta")).toEqual([{ type: "text_delta", text: "one" }]);
  });

  test("an ambiguous or unfinished call fails once even when followed by a terminator", () => {
    const a = { index: 0, id: "a", function: { name: "Read", arguments: '{"x":' } };
    const b = { ...a, id: "b" };
    for (const fragments of [[[a]], [[a], [b]], [[a, { ...b, index: 1 }], [{ function: { arguments: "2}" } }]]]) {
      const mapper = new ChatStreamMapper(false);
      const events = drive(mapper, [...fragments.map((tool_calls) => ({ choices: [{ delta: { tool_calls } }] })), "[DONE]"]);
      expect(events.filter((e) => e.type === "error" || e.type === "done").map((e) => e.type)).toEqual(["error"]);
      expect(mapper.finish()).toEqual([]);
    }
  });

  test("a rotating fragment id does not replace the first id, and complete calls can share slot zero", () => {
    const calls = [
      { id: "a", function: { name: "Read", arguments: '{"path":' } },
      { id: "a2", function: { name: "Read", arguments: '"a"' } },
      { id: "a3", function: { arguments: "}" } },
      { id: "b", function: { name: "Read", arguments: '{"path":"b"}' } },
      { id: "c", function: { name: "List", arguments: "{}" } },
    ];
    const events = drive(new ChatStreamMapper(false), [
      ...calls.map((f) => ({ choices: [{ delta: { tool_calls: [{ ...f, index: 0 }] } }] })),
      "[DONE]",
    ]);
    expect(events.filter((e) => e.type === "tool_call_start").map((e) => [e.id, e.name])).toEqual([["a", "Read"], ["b", "Read"], ["c", "List"]]);
    expect(events.filter((e) => e.type === "tool_call_end").map((e) => e.id)).toEqual(["a", "b", "c"]);
    expect(events.filter((e) => e.type === "tool_call_delta" && e.id === "a").map((e) => "argumentsJsonDelta" in e && e.argumentsJsonDelta).join("")).toBe('{"path":"a"}');
    expect(events.at(-1)).toEqual({ type: "done", stopReason: "tool_use" });
  });

  test("indexless openings keep their own later fragments and anonymous complete calls keep distinct reply ids", () => {
    const piece = (id: string, name: string, args: string) => ({ choices: [{ delta: { tool_calls: [{ id, function: { name, arguments: args } }] } }] });
    const events = drive(new ChatStreamMapper(false), [
      piece("a", "Read", ""), piece("b", "List", ""), piece("b", "", '{"path":"b"}'), piece("a", "", '{"path":"a"}'),
      piece("", "Read", '{"path":"c"}'), piece("", "Read", '{"path":"d"}'), "[DONE]",
    ]);
    const ids = events.filter((e) => e.type === "tool_call_start").map((e) => e.id);
    expect(new Set(ids).size).toBe(4);
    expect(ids.slice(0, 2)).toEqual(["a", "b"]);
    expect(events.filter((e) => e.type === "tool_call_delta").map((e) => [e.id, JSON.parse(e.argumentsJsonDelta).path])).toEqual([["b", "b"], ["a", "a"], [ids[2], "c"], [ids[3], "d"]]);
    expect(events.at(-1)).toEqual({ type: "done", stopReason: "tool_use" });
    const ambiguous = drive(new ChatStreamMapper(false), [piece("a", "Read", ""), piece("b", "List", ""), piece("", "", "{}"), "[DONE]"]);
    expect(ambiguous.at(-1)?.type).toBe("error");
  });

  test("a named call without an id gets a portable id, with split or growing names sent once", () => {
    for (const names of [["Re", "ad"], ["R", "Re", "Read"]]) {
      const events = drive(new ChatStreamMapper(false), [
        ...names.map((name, i) => ({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name, arguments: i === 0 ? "{" : i === names.length - 1 ? "}" : "" } }] } }] })),
        "[DONE]",
      ]);
      const starts = events.filter((e) => e.type === "tool_call_start");
      expect(starts).toHaveLength(1);
      expect(starts[0]!.id).toMatch(/^[a-zA-Z0-9]{9}$/);
      expect(starts[0]!.name).toBe("Read");
      expect(events.filter((e) => e.type === "tool_call_delta" || e.type === "tool_call_end").map((e) => e.id)).toEqual(Array(3).fill(starts[0]!.id));
    }
  });

  test("a late empty or broken frame is harmless only with complete input, and text wins over a stray tool finish", () => {
    const mapper = new ChatStreamMapper(false);
    const text = drive(mapper, [{ choices: [{ delta: { content: "ok" }, finish_reason: "tool_calls" }] }, "[DONE]"]);
    expect(text.slice(1)).toEqual([{ type: "text_delta", text: "ok" }, { type: "done", stopReason: "end_turn" }]);
    for (const complete of [true, false]) {
      const m = new ChatStreamMapper(false);
      const chunk = (f: object) => JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, ...f }] } }] });
      const events = [chunk({ id: "a", function: { name: "Read", arguments: '{"x":' } }), "", "{bad", chunk({ function: { arguments: complete ? "1}" : "1" } }), "[DONE]"].flatMap((data) => m.map(data));
      expect(events.at(-1)?.type).toBe(complete ? "done" : "error");
    }
  });

  test("a NEW call slot with neither id nor name is an error (WS-13 §9)", () => {
    const events = drive(new ChatStreamMapper(false), [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "{}" } }] } }] }]);
    expect(events.filter((e) => e.type === "error")).toHaveLength(1);
    expect(events.find((e) => e.type === "error")?.type === "error" ? (events.find((e) => e.type === "error") as { error: { code: string } }).error.code : "").toBe("capability");
  });

  test("finish_reason maps the three interesting arms", () => {
    for (const [finish, expected] of [["length", "max_tokens"], ["content_filter", "refusal"], ["stop", "end_turn"]] as const) {
      const events = drive(new ChatStreamMapper(false), [{ choices: [{ index: 0, delta: {}, finish_reason: finish }] }, "[DONE]"]);
      expect(events.at(-1)).toEqual({ type: "done", stopReason: expected });
    }
  });

  test("a stream that ends after a finish_reason but WITHOUT `[DONE]` still completes", () => {
    // Many OpenAI-compatible servers never send the terminator; treating that as truncation would
    // break every one of them.
    const mapper = new ChatStreamMapper(false);
    drive(mapper, [{ choices: [{ index: 0, delta: { content: "x" }, finish_reason: "stop" }] }]);
    expect(mapper.finish()).toEqual([{ type: "done", stopReason: "end_turn" }]);
  });

  test("a stream that ends with NO finish_reason is a typed, non-retryable truncation", () => {
    const mapper = new ChatStreamMapper(false);
    drive(mapper, [{ choices: [{ index: 0, delta: { content: "half" } }] }]);
    expect(mapper.finish()[0]).toMatchObject({ type: "error", error: { code: "network", retryable: false } });
  });

  test("an error reported INSIDE a 200 stream keeps the provider's own code", () => {
    const events = drive(new ChatStreamMapper(false), [{ error: { message: "upstream is down", code: "provider_unavailable" } }]);
    expect(events[0]).toMatchObject({ type: "error", error: { code: "server", providerCode: "provider_unavailable" } });
  });

  test("OpenRouter's `reasoning` spelling is the same exposed channel", () => {
    const events = drive(new ChatStreamMapper(true), [{ choices: [{ index: 0, delta: { reasoning: "via openrouter" }, finish_reason: "stop" }] }, "[DONE]"]);
    expect(events.some((e) => e.type === "thinking_exposed_delta" && e.text === "via openrouter")).toBe(true);
  });
});

describe("Lane A r3 residuals: the two mappers answer the same input the same way", () => {
  test("a tool-role message with STRING content renders a USER message, not `[]`", () => {
    // It used to render NOTHING: `asBlocks("just text")` yields a text block, the tool branch emits
    // only `tool_result` blocks, and the message — decoration included — vanished. Responses turned
    // the identical input into a user message, so a host-supplied history lost content on one
    // surface and not the other, silently.
    expect(mapChatMessages([{ role: "tool", content: "just text", decoration: { text: "note", door: "tag" } }], false)).toEqual([{ role: "user", content: "note\njust text" }]);
    // Without a decoration, likewise: it cannot be a `tool` message here (no `tool_call_id` to give
    // it), so it becomes what the other surface already makes it.
    expect(mapChatMessages([{ role: "tool", content: "just text" }], false)).toEqual([{ role: "user", content: "just text" }]);
    // A tool message that DOES carry a result is untouched by this arm.
    expect(mapChatMessages([{ role: "tool", content: [{ type: "tool_result", tool_use_id: "c1", content: "ok" }] }], false)).toEqual([{ role: "tool", tool_call_id: "c1", content: "ok" }]);
  });
});

describe("ChatStreamMapper usage: reasoning counted beside the completion", () => {
  // xAI's own example (https://docs.grok.com/developers/rest-api-reference/inference/chat-completions):
  // 32 + 9 + 94 = 135, so `completion_tokens` does not hold the reasoning there.
  test("reasoning the total counts apart is added to the output", () => {
    const events = drive(new ChatStreamMapper(false), [{ choices: [], usage: { prompt_tokens: 32, completion_tokens: 9, total_tokens: 135, completion_tokens_details: { reasoning_tokens: 94 } } }]);
    expect(events.find((e) => e.type === "usage")).toEqual({ type: "usage", inputTokens: 32, outputTokens: 103, reasoningTokens: 94 });
  });

  test("reasoning already inside the completion is counted once", () => {
    const events = drive(new ChatStreamMapper(false), [{ choices: [], usage: { prompt_tokens: 32, completion_tokens: 103, total_tokens: 135, completion_tokens_details: { reasoning_tokens: 94 } } }]);
    expect(events.find((e) => e.type === "usage")).toEqual({ type: "usage", inputTokens: 32, outputTokens: 103, reasoningTokens: 94 });
  });
});

describe("Mistral's own chat surface", () => {
  // `finish_reason` is one of `stop`, `length`, `model_length`, `error`, `tool_calls`
  // (https://docs.mistral.ai/api/endpoint/chat).
  test("`model_length` is a full context window, not a finished answer", () => {
    const events = drive(new ChatStreamMapper(false), [{ choices: [{ index: 0, delta: { content: "half an ans" }, finish_reason: "model_length" }] }, "[DONE]"]);
    expect(events.find((e) => e.type === "done")).toEqual({ type: "done", stopReason: "model_context_window_exceeded" });
  });

  // "Set the same `prompt_cache_key` on requests that are likely to share a prefix"
  // (https://docs.mistral.ai/inference/conversations/advanced/prompt-caching).
  test("a conversation's requests carry its `prompt_cache_key`, and another's cache is named where it is shared", () => {
    const body = (overrides: Partial<TurnRequest>, providerId: string) => buildChatBody(req({ model: "mistral-large-4", ...overrides }), { wantsEncryptedContent: false, enabled: true }, undefined, false, { providerId });
    expect(body({ cacheKey: "session-1" }, "mistral").prompt_cache_key).toBe("session-1");
    expect(body({ cacheKey: "fork-1", cacheGroup: "session-1" }, "mistral").prompt_cache_key).toBe("session-1");
    expect(body({}, "mistral")).not.toHaveProperty("prompt_cache_key");
    expect(body({ cacheKey: "session-1" }, "some-other-server")).not.toHaveProperty("prompt_cache_key");
  });
});

// Cohere's Compatibility API names the parameters it takes: `max_tokens`, never `max_completion_tokens`,
// and no `tool_choice` (https://docs.cohere.com/docs/compatibility-api).
describe("a Cohere turn's request", () => {
  const catalog = loadCatalog();
  const row = catalog.models.find((m) => m.key === "cohere/command-a-plus-05-2026")!;
  const tools = [{ name: "Read", description: "Reads a file.", inputSchema: { type: "object", properties: {} } }];
  const body = (overrides: Partial<TurnRequest>) => buildChatBody(req({ model: row.upstreamId, tools, ...overrides }), { wantsEncryptedContent: false, enabled: true }, row, false, { providerId: "cohere" });

  test("caps a reasoning model's answer with `max_tokens`", () => {
    const sent = body({ maxOutputTokens: 900 });
    expect([sent.max_tokens, sent.max_completion_tokens]).toEqual([900, undefined]);
  });

  test("leaves the model's own choice of tools unsaid, and still asks for one when a turn must use one", () => {
    expect(body({})).not.toHaveProperty("tool_choice");
    expect(body({ toolChoice: { type: "auto" } })).not.toHaveProperty("tool_choice");
    expect(body({ toolChoice: { type: "any" } }).tool_choice).toBe("required");
  });
});

// Review r1 finding 5 (task-frames parity): one usage convention across families.
describe("ChatStreamMapper usage: normalized to the seam's convention", () => {
  test("OpenAI's prompt_tokens_details.cached_tokens is a subset of prompt_tokens -> inputTokens is the non-cached part", () => {
    const events = drive(new ChatStreamMapper(false), [{ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 900 } } }]);
    expect(events.find((e) => e.type === "usage")).toEqual({ type: "usage", inputTokens: 100, outputTokens: 50, cacheReadTokens: 900 });
  });

  test("no cached count -> the whole prompt is inputTokens and no cache field appears", () => {
    const events = drive(new ChatStreamMapper(false), [{ choices: [], usage: { prompt_tokens: 40, completion_tokens: 2 } }]);
    expect(events.find((e) => e.type === "usage")).toEqual({ type: "usage", inputTokens: 40, outputTokens: 2 });
  });

  // WS-24 (I-2): this dialect's own name for the same fact responses.ts's
  // `output_tokens_details.reasoning_tokens` reports (DeepSeek's `deepseek-reasoner` and any other
  // row that documents it over this wire) -- a subset of `completion_tokens`, never invented as 0.
  test("completion_tokens_details.reasoning_tokens becomes reasoningTokens", () => {
    const events = drive(new ChatStreamMapper(false), [{ choices: [], usage: { prompt_tokens: 100, completion_tokens: 50, completion_tokens_details: { reasoning_tokens: 30 } } }]);
    expect(events.find((e) => e.type === "usage")).toEqual({ type: "usage", inputTokens: 100, outputTokens: 50, reasoningTokens: 30 });
  });

  test("no completion_tokens_details -> reasoningTokens is absent, never invented as 0", () => {
    const events = drive(new ChatStreamMapper(false), [{ choices: [], usage: { prompt_tokens: 100, completion_tokens: 50 } }]);
    expect(events.find((e) => e.type === "usage")).toEqual({ type: "usage", inputTokens: 100, outputTokens: 50 });
  });
});

// R-S4: the OpenAI family has no error field on a tool reply -- the error TEXT is what carries it.
// WS-21 fix round 24: claude writes a PARALLEL batch as one assistant transcript entry per call, and
// Winter's rebuild (runtime `store/resume.ts`, fix round 23) hands it over as consecutive one-call
// assistant messages followed by the results. On this wire every assistant `tool_calls` message must
// be followed directly by its `tool` replies, so an unmerged batch is refused on the first Winter
// turn after a claude -> Winter switch. This is that rebuilt history, as the rebuild produces it.
function rebuiltClaudeParallelBatch(): ProviderMessageLike[] {
  return [
    { role: "user", content: "run the F2 batch" },
    { role: "assistant", content: [{ type: "tool_use", id: "toolu_f2_skill", name: "Skill", input: { skill: "gate-user" } }], uuid: "69c00c59" },
    { role: "assistant", content: [{ type: "tool_use", id: "toolu_f2_search", name: "ToolSearch", input: { query: "select:mcp__sv-user-mcp__echo" } }], uuid: "8552ed72" },
    { role: "assistant", content: [{ type: "tool_use", id: "toolu_f2_mcp", name: "mcp__sv-user-mcp__echo", input: { text: "f2" } }], uuid: "54487711" },
    { role: "tool", content: [{ type: "tool_result", tool_use_id: "toolu_f2_skill", content: "Launching skill: gate-user" }] },
    { role: "tool", content: [{ type: "tool_result", tool_use_id: "toolu_f2_search", content: "mcp__sv-user-mcp__echo" }] },
    { role: "tool", content: [{ type: "tool_result", tool_use_id: "toolu_f2_mcp", content: "echo: f2" }] },
    { role: "assistant", content: "F2-DONE", uuid: "ba33ce5b" },
    { role: "user", content: "and the next question" },
  ];
}

/** Every assistant `tool_calls` message is followed DIRECTLY by one `tool` reply per call -- the rule this wire enforces. */
function toolRepliesFollowTheirCalls(wire: unknown[]): boolean {
  for (let i = 0; i < wire.length; i++) {
    const m = wire[i] as { role: string; tool_calls?: Array<{ id: string }> };
    if (m.role !== "assistant" || m.tool_calls === undefined) continue;
    const replies = wire.slice(i + 1, i + 1 + m.tool_calls.length) as Array<{ role: string; tool_call_id?: string }>;
    if (replies.length !== m.tool_calls.length || replies.some((r) => r.role !== "tool")) return false;
    if (new Set(replies.map((r) => r.tool_call_id)).size !== m.tool_calls.length || !m.tool_calls.every((c) => replies.some((r) => r.tool_call_id === c.id))) return false;
  }
  return true;
}

describe("mapChatMessages: consecutive assistant messages merge into one (fix round 24, a claude parallel batch)", () => {
  test("a rebuilt claude batch goes out as ONE assistant message carrying every call, then its tool replies", () => {
    const wire = mapChatMessages(rebuiltClaudeParallelBatch(), false);
    expect(wire).toEqual([
      { role: "user", content: "run the F2 batch" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "toolu_f2_skill", type: "function", function: { name: "Skill", arguments: '{"skill":"gate-user"}' } },
          { id: "toolu_f2_search", type: "function", function: { name: "ToolSearch", arguments: '{"query":"select:mcp__sv-user-mcp__echo"}' } },
          { id: "toolu_f2_mcp", type: "function", function: { name: "mcp__sv-user-mcp__echo", arguments: '{"text":"f2"}' } },
        ],
      },
      { role: "tool", tool_call_id: "toolu_f2_skill", content: "Launching skill: gate-user" },
      { role: "tool", tool_call_id: "toolu_f2_search", content: "mcp__sv-user-mcp__echo" },
      { role: "tool", tool_call_id: "toolu_f2_mcp", content: "echo: f2" },
      { role: "assistant", content: "F2-DONE" },
      { role: "user", content: "and the next question" },
    ]);
    expect(toolRepliesFollowTheirCalls(wire)).toBe(true);
  });

  test("a batch already written as one assistant message maps exactly as it did", () => {
    const merged: ProviderMessageLike[] = [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "three at once" },
          { type: "tool_use", id: "c1", name: "A", input: {} },
          { type: "tool_use", id: "c2", name: "B", input: {} },
          { type: "tool_use", id: "c3", name: "C", input: {} },
        ],
      },
      { role: "tool", content: [{ type: "tool_result", tool_use_id: "c1", content: "1" }, { type: "tool_result", tool_use_id: "c2", content: "2" }, { type: "tool_result", tool_use_id: "c3", content: "3" }] },
      { role: "assistant", content: "done" },
    ];
    expect(mapChatMessages(merged, false)).toEqual([
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: "three at once",
        tool_calls: [
          { id: "c1", type: "function", function: { name: "A", arguments: "{}" } },
          { id: "c2", type: "function", function: { name: "B", arguments: "{}" } },
          { id: "c3", type: "function", function: { name: "C", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "c1", content: "1" },
      { role: "tool", tool_call_id: "c2", content: "2" },
      { role: "tool", tool_call_id: "c3", content: "3" },
      { role: "assistant", content: "done" },
    ]);
  });

  test("text and exposed reasoning from every merged message survive, in order", () => {
    const deepseekState = (text: string) => ({ family: "openai", continuationDomain: "deepseek/deepseek-reasoner", items: [{ type: "winter.exposed_reasoning", text }] });
    const wire = mapChatMessages(
      [
        { role: "user", content: "go" },
        { role: "assistant", content: [{ type: "text", text: "first" }, { type: "tool_use", id: "c1", name: "A", input: {} }], nativeState: deepseekState("reason one") },
        { role: "assistant", content: [{ type: "tool_use", id: "c2", name: "B", input: {} }] },
        { role: "assistant", content: [{ type: "text", text: "third" }, { type: "tool_use", id: "c3", name: "C", input: {} }], nativeState: deepseekState("reason three") },
        { role: "tool", content: [{ type: "tool_result", tool_use_id: "c1", content: "1" }] },
        { role: "tool", content: [{ type: "tool_result", tool_use_id: "c2", content: "2" }] },
        { role: "tool", content: [{ type: "tool_result", tool_use_id: "c3", content: "3" }] },
      ],
      true,
    );
    expect(wire[1]).toEqual({
      role: "assistant",
      content: "first\nthird",
      tool_calls: [
        { id: "c1", type: "function", function: { name: "A", arguments: "{}" } },
        { id: "c2", type: "function", function: { name: "B", arguments: "{}" } },
        { id: "c3", type: "function", function: { name: "C", arguments: "{}" } },
      ],
      reasoning_content: "reason one\nreason three",
    });
    expect(wire).toHaveLength(5);
    expect(toolRepliesFollowTheirCalls(wire)).toBe(true);
  });

  test("assistant messages with a tool reply or a user message between them stay separate", () => {
    const wire = mapChatMessages(
      [
        { role: "user", content: "go" },
        { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "A", input: {} }] },
        { role: "tool", content: [{ type: "tool_result", tool_use_id: "c1", content: "1" }] },
        { role: "assistant", content: [{ type: "tool_use", id: "c2", name: "B", input: {} }] },
        { role: "tool", content: [{ type: "tool_result", tool_use_id: "c2", content: "2" }] },
        { role: "assistant", content: "answer" },
        { role: "user", content: "again" },
        { role: "assistant", content: "second answer" },
      ],
      false,
    );
    expect((wire as Array<{ role: string }>).map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant", "tool", "assistant", "user", "assistant"]);
    expect(toolRepliesFollowTheirCalls(wire)).toBe(true);
  });
});

// WS-24 (follow-up 3): follow_up.md lists this as still open ("goes out as one assistant message per
// call"), but fix round 24 (133ff79, 2026-09-24 -- above) already merges ANY run of consecutive
// assistant messages by adjacency alone, with no gate on how the batch arrived (a claude-rebuilt
// history, a fresh Winter-native switch-time render, or anything else). That is exactly what this
// item asks for, so these two tests are the brief's own acceptance scenarios rather than a new fix:
// a 3-call batch renders as one assistant message plus 3 tool messages, and an ordinary (non-batch)
// history's rendered request is unaffected -- byte-identical to what `buildChatBody` always produced.
describe("buildChatBody: a parallel tool batch renders as one assistant message (WS-24 item 3, verified against the existing general merge)", () => {
  test("a 3-call batch (one transcript entry per call, Winter's own history -- not a claude rebuild) renders as ONE assistant message plus 3 tool messages, ids kept", () => {
    const batch: ProviderMessageLike[] = [
      { role: "user", content: "do three things" },
      { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "Read", input: { path: "a" } }] },
      { role: "assistant", content: [{ type: "tool_use", id: "call_2", name: "Read", input: { path: "b" } }] },
      { role: "assistant", content: [{ type: "tool_use", id: "call_3", name: "Read", input: { path: "c" } }] },
      { role: "tool", content: [{ type: "tool_result", tool_use_id: "call_1", content: "A" }] },
      { role: "tool", content: [{ type: "tool_result", tool_use_id: "call_2", content: "B" }] },
      { role: "tool", content: [{ type: "tool_result", tool_use_id: "call_3", content: "C" }] },
    ];
    const r = req({ messages: batch });
    const body = buildChatBody(r, resolveReasoning(r, DEEPSEEK), DEEPSEEK, false);
    expect(body.messages).toEqual([
      { role: "user", content: "do three things" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "Read", arguments: '{"path":"a"}' } },
          { id: "call_2", type: "function", function: { name: "Read", arguments: '{"path":"b"}' } },
          { id: "call_3", type: "function", function: { name: "Read", arguments: '{"path":"c"}' } },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "A" },
      { role: "tool", tool_call_id: "call_2", content: "B" },
      { role: "tool", tool_call_id: "call_3", content: "C" },
    ]);
    expect(toolRepliesFollowTheirCalls(body.messages as unknown[])).toBe(true);
  });

  test("a non-batch history (no two consecutive assistant entries) renders byte-identical to the pre-merge shape", () => {
    const ordinary: ProviderMessageLike[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
      { role: "user", content: "run one thing" },
      { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "Read", input: { path: "a" } }] },
      { role: "tool", content: [{ type: "tool_result", tool_use_id: "call_1", content: "A" }] },
      { role: "assistant", content: "done" },
    ];
    const r = req({ messages: ordinary });
    const body = buildChatBody(r, resolveReasoning(r, DEEPSEEK), DEEPSEEK, false);
    expect(body.messages).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
      { role: "user", content: "run one thing" },
      { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "Read", arguments: '{"path":"a"}' } }] },
      { role: "tool", tool_call_id: "call_1", content: "A" },
      { role: "assistant", content: "done" },
    ]);
  });
});

describe("mapChatMessages: an is_error tool result keeps its text (no wire field to map it to)", () => {
  test("the content is sent verbatim", () => {
    const out = mapChatMessages([{ role: "tool", content: [{ type: "tool_result", tool_use_id: "c1", content: "Agent type 'x' not found.", is_error: true }] }], false);
    expect(out).toEqual([{ role: "tool", tool_call_id: "c1", content: "Agent type 'x' not found." }]);
  });
});

// WS-24 (follow-up 2): mirrors responses.ts's `vendorFallbackFor` fix (WS-23) on THIS adapter, which
// serves every OpenAI-compatible dialect (DeepSeek, OpenRouter, Azure, the local servers, and any
// other row wired against it). A connection with no `baseUrl` and no catalog `defaultEndpoints` entry
// used to fall back to `OPENAI_CHAT_BASE_URL` regardless of `providerId` -- sending that provider's
// own credential to OpenAI's host, silently. It is refused typed now, except for `openai` itself.
let restoreFetch: (() => void) | undefined;
afterEach(() => {
  restoreFetch?.();
  restoreFetch = undefined;
});

/** Replaces `fetch` for one test; every request is recorded (method + url) and answered from a script. */
function stubFetch(respond: () => Response): Array<{ method: string; url: string }> {
  const original = globalThis.fetch;
  const requests: Array<{ method: string; url: string }> = [];
  const fake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    requests.push({ method: init?.method ?? "GET", url: typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url });
    return respond();
  };
  globalThis.fetch = fake as unknown as typeof fetch;
  restoreFetch = () => {
    globalThis.fetch = original;
  };
  return requests;
}

function chatSse(): Response {
  const events = [{ choices: [{ delta: { content: "ok" }, finish_reason: null }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }];
  const text = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
}

describe("the base URL is the PROVIDER's own, never the adapter's vendor's (WS-24 item 2)", () => {
  test("a `deepseek` turn with NO connection baseUrl and no generated endpoint is refused typed -- never sent to OpenAI", async () => {
    const requests = stubFetch(chatSse);
    const adapter = createChatCompletionsAdapter({ descriptors: () => undefined });
    const events = await collect(adapter.streamTurn({ model: "deepseek-chat", messages: [{ role: "user", content: "hi" }] }, testContext({ providerId: "deepseek" })));
    const error = soleError(events).error;
    expect([error.code, error.retryable]).toEqual(["capability", false]);
    expect(error.message).toContain('provider "deepseek" has no endpoint');
    expect(requests).toEqual([]);
  });

  test("`openai` on the same hand-wired adapter still reaches api.openai.com", async () => {
    const requests = stubFetch(chatSse);
    const adapter = createChatCompletionsAdapter({ descriptors: () => undefined });
    const events = await collect(adapter.streamTurn({ model: "gpt-4.1", messages: [{ role: "user", content: "hi" }] }, testContext({ providerId: "openai" })));
    expect(events.filter((e) => e.type === "error")).toEqual([]);
    expect(requests).toEqual([{ method: "POST", url: `${OPENAI_CHAT_BASE_URL}/chat/completions` }]);
  });

  test("a connection profile's own `baseUrl` is unaffected either way (DeepSeek's ordinary wiring)", async () => {
    const requests = stubFetch(chatSse);
    const adapter = createChatCompletionsAdapter({ descriptors: () => undefined });
    const events = await collect(adapter.streamTurn({ model: "deepseek-chat", messages: [{ role: "user", content: "hi" }] }, testContext({ providerId: "deepseek", baseUrl: "https://api.deepseek.com" })));
    expect(events.filter((e) => e.type === "error")).toEqual([]);
    expect(requests).toEqual([{ method: "POST", url: "https://api.deepseek.com/chat/completions" }]);
  });

  test("credential validation and discovery follow the same rule", async () => {
    const adapter = createChatCompletionsAdapter({ descriptors: () => undefined });
    await expect(adapter.validateCredential({ kind: "keychain", account: "openai:test" }, testContext({ providerId: "glm" }))).rejects.toThrow(/provider "glm" has no endpoint/);
    await expect(adapter.listModels(testDiscoveryContext({ providerId: "glm" }))).rejects.toThrow(/provider "glm" has no endpoint/);
  });

  // The SHIPPED wiring (`createShippedAdapters`): this is what a real session actually runs, and the
  // discriminating check for whether the fix reaches production. Before this batch,
  // `createChatCompletionsAdapter` had NO `generatedBaseUrls` at all (only the Responses adapter did),
  // so a `deepseek`/`openrouter` connection with no `baseUrl` fell all the way to `vendorFallbackFor`
  // and was refused -- or, pre-WS-24, silently sent to `api.openai.com`. The catalog's own rows are
  // now wired the same way as Responses.
  test("shipped wiring: `deepseek` with NO connection baseUrl reaches api.deepseek.com from the catalog row -- never api.openai.com", async () => {
    const catalog = loadCatalog();
    const adapter = createShippedAdapters(catalog).find((a) => a.id === "winter.openai-chat-completions")!;
    const requests = stubFetch(chatSse);
    const events = await collect(adapter.streamTurn({ model: "deepseek-chat", messages: [{ role: "user", content: "hi" }] }, testContext({ providerId: "deepseek" })));
    expect(events.filter((e) => e.type === "error")).toEqual([]);
    expect(requests).toEqual([{ method: "POST", url: "https://api.deepseek.com/chat/completions" }]);
  });

  test("shipped wiring: `openrouter` with NO connection baseUrl reaches its own catalog row -- never api.openai.com", async () => {
    const catalog = loadCatalog();
    const adapter = createShippedAdapters(catalog).find((a) => a.id === "winter.openai-chat-completions")!;
    const requests = stubFetch(chatSse);
    const events = await collect(adapter.streamTurn({ model: "openai/gpt-4.1", messages: [{ role: "user", content: "hi" }] }, testContext({ providerId: "openrouter" })));
    expect(events.filter((e) => e.type === "error")).toEqual([]);
    expect(requests).toEqual([{ method: "POST", url: "https://openrouter.ai/api/v1/chat/completions" }]);
  });

  // `openai` itself has no row on THIS adapter at all (its models run on `winter.openai-responses`),
  // so the shipped `generatedBaseUrls` lookup answers `undefined` for it here and this adapter's
  // `vendorFallbackFor` is unreachable in the shipped wiring (`resolveEndpoint`'s per-provider lookup
  // REPLACES the fallback once it is wired, rather than preceding it -- a documented rule, not a gap):
  // the outcome is still a typed refusal, never api.openai.com, which is what the no-silent-fallback
  // rule actually requires. `vendorFallbackFor` remains live for a HAND-WIRED adapter with no
  // `generatedBaseUrls` at all (the tests above), which is the only shape it was ever needed for.
  test("shipped wiring: a provider the catalog does not put on this adapter (including `openai` itself) is refused typed, not routed to OpenAI", async () => {
    const catalog = loadCatalog();
    const adapter = createShippedAdapters(catalog).find((a) => a.id === "winter.openai-chat-completions")!;
    const requests = stubFetch(chatSse);
    const events = await collect(adapter.streamTurn({ model: "some-model", messages: [{ role: "user", content: "hi" }] }, testContext({ providerId: "not-on-this-adapter" })));
    const error = soleError(events).error;
    expect([error.code, error.retryable]).toEqual(["capability", false]);
    expect(error.message).toContain('provider "not-on-this-adapter" has no endpoint');
    expect(requests).toEqual([]);

    const openaiEvents = await collect(adapter.streamTurn({ model: "gpt-4.1", messages: [{ role: "user", content: "hi" }] }, testContext({ providerId: "openai" })));
    const openaiError = soleError(openaiEvents).error;
    expect([openaiError.code, openaiError.retryable]).toEqual(["capability", false]);
    expect(openaiError.message).toContain('provider "openai" has no endpoint');
    expect(requests).toEqual([]);
  });
});

describe("ChatStreamMapper: the live reasoning stream (0.0.47)", () => {
  test("a reasoning run is one exposed block, closed by the first tool call; a later run is a new block", () => {
    const events = drive(new ChatStreamMapper(false), [
      { choices: [{ index: 0, delta: { reasoning_content: "look first" } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "Read", arguments: "{}" } }] } }] },
      { choices: [{ index: 0, delta: { reasoning: "then again" } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
      "[DONE]",
    ]);
    expect(events.filter((e) => e.type === "reasoning_progress" || e.type === "tool_call_start").map((e) => (e.type === "reasoning_progress" ? `${e.block}:${e.phase}` : e.type))).toEqual([
      "exposed:0:start",
      "exposed:0:delta",
      "exposed:0:end",
      "tool_call_start",
      "exposed:1:start",
      "exposed:1:delta",
      // Closed at completion, before `done`.
      "exposed:1:end",
    ]);
    expect(events.at(-1)).toEqual({ type: "done", stopReason: "tool_use" });
  });
});

describe("ChatStreamMapper: one chunk carrying reasoning AND answer text (0.0.47 review)", () => {
  test("the block closes once, before the answer -- no second block opened after it", () => {
    const events = drive(new ChatStreamMapper(true), [
      { choices: [{ index: 0, delta: { reasoning_content: "almost done" } }] },
      { choices: [{ index: 0, delta: { reasoning_content: " -- yes.", content: "The answer" } }] },
      { choices: [{ index: 0, delta: { content: " is 4." }, finish_reason: "stop" }] },
      "[DONE]",
    ]);
    const shape = events.filter((e) => e.type === "reasoning_progress" || e.type === "text_delta").map((e) => (e.type === "reasoning_progress" ? `${e.block}:${e.phase}${e.text !== undefined ? `:${e.text}` : ""}` : `text:${e.text}`));
    expect(shape).toEqual(["exposed:0:start", "exposed:0:delta:almost done", "exposed:0:delta: -- yes.", "exposed:0:end", "text:The answer", "text: is 4."]);
    // The fold's own exposed text is unchanged by the order.
    expect(events.filter((e) => e.type === "thinking_exposed_delta").map((e) => (e as { text: string }).text).join("")).toBe("almost done -- yes.");
  });
});
