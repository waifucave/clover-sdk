import { expect, test } from "bun:test";
import {
  createAnthropicMessagesAdapter, createBedrockConverseAdapter, createChatCompletionsAdapter,
  createGoogleGenerateContentAdapter, createLocalOpenAIAdapter, createResponsesAdapter,
} from "./adapters/index.ts";
import { concatFrames, converseStreamEvent as aws } from "./adapters/bedrock/testing.ts";
import { collect, descriptor, testContext } from "./adapters/openai/testing.ts";
import { createMemoryCredentialStore } from "./credentials/memory.ts";
import { runWithProviderTransport } from "./http.ts";
import { foldProviderStream } from "./stream-assembler.ts";
import type { ProviderAdapter } from "./types.ts";

const options = { descriptors: () => undefined };
const adapters = {
  anthropic: createAnthropicMessagesAdapter(),
  openai: createResponsesAdapter(options),
  deepseek: createChatCompletionsAdapter({ descriptors: () => descriptor({ key: "deepseek/fixture", readableState: "full-exposed", continuation: "plaintext" }) }),
  google: createGoogleGenerateContentAdapter(),
  bedrock: createBedrockConverseAdapter({ ...options, streaming: () => true }),
};
type Wire = keyof typeof adapters;
const request = { model: "fixture", messages: [{ role: "user" as const, content: "go" }] };
const ids = ["one", "two"];
const names = ["Read", "Find"];
const args = (i: number) => ({ n: i });
const sse = (...items: unknown[]) => items.map((item) => "data: " + JSON.stringify(item) + "\n\n").join("");
const done = "data: [DONE]\n\n";

function answer(w: Wire, split: boolean) {
  const starts = [0, 1];
  const parts: [number, string][] = split ? [[0, '{"n":'], [1, '{"n":'], [1, "1}"], [0, "0}"]] : [[0, '{"n":0}'], [1, '{"n":1}']];
  switch (w) {
    case "anthropic":
      return sse(
        { type: "message_start", message: { id: "reply", usage: { input_tokens: 7 } } },
        { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "plan", signature: "signed" } },
        { type: "content_block_stop", index: 0 },
        ...starts.map(i => ({ type: "content_block_start", index: i + 1, content_block: { type: "tool_use", id: ids[i], name: names[i], input: split ? {} : args(i) } })),
        ...(split ? parts.map(([i, partial_json]) => ({ type: "content_block_delta", index: i + 1, delta: { type: "input_json_delta", partial_json } })) : []),
        ...[2, 1].map(index => ({ type: "content_block_stop", index })),
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } }, { type: "message_stop" });
    case "openai": {
      const item = (i: number) => ({ type: "function_call", id: "fc" + i, call_id: ids[i], name: names[i] });
      const output = starts.map(i => ({ ...item(i), arguments: JSON.stringify(args(i)) }));
      return sse(
        { type: "response.created", response: { id: "reply" } },
        ...(split ? starts.map(i => ({ type: "response.output_item.added", output_index: i, item: item(i) })) : []),
        ...(split ? parts.map(([i, delta]) => ({ type: "response.function_call_arguments.delta", item_id: "fc" + i, output_index: i, delta })) : []),
        { type: "response.completed", response: { output: [...output, { type: "reasoning", id: "r", encrypted_content: "signed", summary: [] }], usage: { input_tokens: 7, output_tokens: 3 } } });
    }
    case "deepseek": {
      const chunk = (tool_calls: unknown[]) => ({ choices: [{ index: 0, delta: { tool_calls } }] });
      const calls = starts.map(index => ({ index, id: ids[index], type: "function", function: { name: names[index], arguments: split ? "" : JSON.stringify(args(index)) } }));
      return sse(
        { id: "reply", choices: [{ index: 0, delta: { reasoning_content: "plan" } }] }, chunk(calls),
        ...(split ? parts.map(([index, value]) => chunk([{ index, function: { arguments: value } }])) : []),
        { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
        { choices: [], usage: { prompt_tokens: 7, completion_tokens: 3 } }) + done;
    }
    case "google": {
      // GenerateContent sends complete functionCall parts, together or in successive chunks.
      const calls = starts.map(i => ({ functionCall: { name: names[i], args: args(i) }, thoughtSignature: "signed" + i }));
      return sse(...(split ? calls.map(p => [p]) : [calls]).map(parts => ({ candidates: [{ content: { parts } }] })),
        { candidates: [{ finishReason: "STOP" }], usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3 } });
    }
    case "bedrock":
      return concatFrames([
        aws("messageStart", { role: "assistant" }),
        aws("contentBlockDelta", { contentBlockIndex: 0, delta: { reasoningContent: { text: "plan", signature: "signed" } } }),
        aws("contentBlockStop", { contentBlockIndex: 0 }),
        ...starts.map(i => aws("contentBlockStart", { contentBlockIndex: i + 1, start: { toolUse: { toolUseId: ids[i], name: names[i] } } })),
        ...parts.map(([i, input]) => aws("contentBlockDelta", { contentBlockIndex: i + 1, delta: { toolUse: { input } } })),
        ...[2, 1].map(contentBlockIndex => aws("contentBlockStop", { contentBlockIndex })),
        aws("messageStop", { stopReason: "tool_use" }), aws("metadata", { usage: { inputTokens: 7, outputTokens: 3 } }),
      ]);
  }
}

function context(providerId: string) {
  const ctx = testContext({ providerId, baseUrl: "http://127.0.0.1:9321", local: true });
  if (providerId === "bedrock") {
    if (ctx.authRef.kind !== "keychain") throw new Error("expected an in-memory fixture reference");
    ctx.connection.region = "us-east-1";
    ctx.credentials = createMemoryCredentialStore([[ctx.authRef, { kind: "aws", accessKeyId: "fixture", secretAccessKey: "fixture" }]]);
  }
  return ctx;
}

// Drain one stream completely to catch events after done. Drive another through
// the production reader, which returns the iterator at the first done.
async function read(providerId: string, adapter: ProviderAdapter, body: string | Uint8Array) {
  const ctx = context(providerId);
  return runWithProviderTransport(async () => new Response(typeof body === "string" ? body : new Uint8Array(body)), async () => {
    const events = await collect(adapter.streamTurn(request, ctx));
    expect(events.filter(e => e.type === "done")).toHaveLength(1);
    expect(events.at(-1)?.type).toBe("done");
    const turn = await foldProviderStream(adapter.streamTurn(request, ctx));
    return { events, turn };
  });
}

for (const w of Object.keys(adapters) as Wire[]) {
  test(w + " keeps its cancellation result when stopped during a retry wait", async () => {
    const controller = new AbortController();
    let sends = 0;
    const events = await runWithProviderTransport(async () => {
      sends++;
      return Response.json({ error: { message: "busy" } }, { status: 503, headers: { "retry-after": "10" } });
    }, async () => {
      const seen = [];
      for await (const event of adapters[w].streamTurn({ ...request, signal: controller.signal }, context(w))) {
        seen.push(event);
        if (event.type === "retry") controller.abort();
      }
      return seen;
    });
    expect(sends).toBe(1);
    expect(events.filter(e => e.type === "retry")).toHaveLength(1);
    expect(events.at(-1)).toMatchObject(w === "bedrock"
      ? { type: "done", stopReason: "aborted" }
      : { type: "error", error: { code: "aborted", retryable: false } });
  });

  for (const split of [false, true]) test(w + (split ? " split parallel calls" : " whole parallel calls") + " finish before done", async () => {
    const { events, turn } = await read(w, adapters[w], answer(w, split));
    expect(turn).toMatchObject({ kind: "tool_use", stopReason: "tool_use", usage: { inputTokens: 7, outputTokens: 3 } });
    if (turn.kind !== "tool_use") throw new Error("expected calls");
    expect(turn.calls.map(c => [c.name, c.input])).toEqual([["Read", args(0)], ["Find", args(1)]]);
    if (w !== "google") expect(turn.calls.map(c => c.id)).toEqual(ids);
    if (w !== "google" && w !== "bedrock") expect(turn.responseId).toBe("reply");
    if (w === "anthropic") expect(turn.thinking?.blocks).toEqual([{ type: "thinking", thinking: "plan", signature: "signed" }]);
    else expect(turn.nativeState?.items.length).toBeGreaterThan(0);
    const open = new Set<string>();
    const started: string[] = [];
    for (const e of events) {
      if (e.type === "tool_call_start") {
        expect(started).not.toContain(e.id);
        started.push(e.id);
        open.add(e.id);
      }
      if (e.type === "tool_call_delta") expect(open.has(e.id)).toBe(true);
      if (e.type === "tool_call_end") expect(open.delete(e.id)).toBe(true);
    }
    expect(started).toHaveLength(2);
    expect(open.size).toBe(0);
  });
}

test("Messages carries the refusal details on the terminal event", async () => {
  const details = { category: "fixture", explanation: "declined" };
  const { turn } = await read("anthropic", adapters.anthropic, sse(
    { type: "message_start", message: { id: "reply" } },
    { type: "message_delta", delta: { stop_reason: "refusal", stop_details: { type: "refusal", ...details } } },
    { type: "message_stop" }));
  expect(turn).toMatchObject({ responseId: "reply", stopReason: "refusal", stopDetails: details });
});

test("Bedrock Converse replays complete calls, reasoning and usage before done", async () => {
  const adapter = createBedrockConverseAdapter({ ...options, streaming: () => false });
  const content = [
    { reasoningContent: { reasoningText: { text: "plan", signature: "signed" } } },
    ...ids.map((toolUseId, i) => ({ toolUse: { toolUseId, name: names[i], input: args(i) } })),
  ];
  const { turn } = await read("bedrock", adapter, JSON.stringify({
    output: { message: { role: "assistant", content } }, stopReason: "tool_use", usage: { inputTokens: 7, outputTokens: 3 },
  }));
  expect(turn).toMatchObject({
    kind: "tool_use", calls: ids.map((id, i) => ({ id, name: names[i], input: args(i) })),
    nativeState: { items: [content[0]] }, usage: { inputTokens: 7, outputTokens: 3 },
  });
});

for (const providerId of ["llama-cpp", "ollama", "lm-studio"]) {
  test(providerId + " local chat accepts either completion marker and refuses a torn stream", async () => {
    const adapter = createLocalOpenAIAdapter(options);
    const text = sse({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] });
    const finish = sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
    let body = "";
    let sent = 0;
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
      sent++;
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    } });
    try {
      const ctx = testContext({ providerId, baseUrl: `http://127.0.0.1:${server.port}`, local: true, apiKey: null });
      const run = () => foldProviderStream(adapter.streamTurn(request, ctx));
      for (const tail of [done, finish, finish + done]) {
        body = text + tail;
        expect(await run()).toMatchObject({ kind: "text", text: "ok", stopReason: "end_turn" });
      }
      body = text;
      await expect(run()).rejects.toMatchObject({ committed: true, error: { code: "network", retryable: false } });
      expect(sent).toBe(4);
    } finally {
      await server.stop(true);
    }
  });
}
