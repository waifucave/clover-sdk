import { expect, test } from "bun:test";
import { createAnthropicMessagesAdapter } from "./adapters/anthropic/messages.ts";
import { createVertexAnthropicAdapter } from "./adapters/anthropic/vertex.ts";
import { createBedrockConverseAdapter } from "./adapters/bedrock/converse.ts";
import { concatFrames, converseStreamEvent, converseStreamException } from "./adapters/bedrock/testing.ts";
import { createGoogleGenerateContentAdapter } from "./adapters/google/generate-content.ts";
import { createVertexGeminiAdapter } from "./adapters/google/vertex.ts";
import { createAzureOpenAIAdapter } from "./adapters/openai/azure.ts";
import { createChatCompletionsAdapter } from "./adapters/openai/chat-completions.ts";
import { createCodexOauthAdapter } from "./adapters/openai/codex-oauth.ts";
import { createLocalOpenAIAdapter } from "./adapters/openai/local.ts";
import { createXaiOauthAdapter } from "./adapters/openai/xai-oauth.ts";
import { createLocalEngineAdapter } from "./adapters/openai/local-engine.ts";
import { createResponsesAdapter } from "./adapters/openai/responses.ts";
import { collect, testContext } from "./adapters/openai/testing.ts";
import { createMemoryCredentialStore } from "./credentials/memory.ts";
import { runWithProviderTransport } from "./http.ts";
import { assembledToMessage, foldProviderStream } from "./stream-assembler.ts";
import type { ProviderAdapter } from "./types.ts";

const options = { descriptors: () => undefined, retry: { maxRetries: 1, sleep: async () => {} }, headerTimeoutMs: 50, requestTimeoutMs: 50, timeoutMs: 50 };
const surfaces: Record<string, ProviderAdapter> = {
  anthropic: createAnthropicMessagesAdapter(options),
  "vertex-anthropic": createVertexAnthropicAdapter(options),
  bedrock: createBedrockConverseAdapter(options),
  google: createGoogleGenerateContentAdapter(options),
  vertex: createVertexGeminiAdapter(options),
  openai: createResponsesAdapter(options),
  "azure-openai": createAzureOpenAIAdapter(options),
  openrouter: createChatCompletionsAdapter(options),
  "codex-oauth": createCodexOauthAdapter(options),
  "xai-oauth": createXaiOauthAdapter(options),
  ollama: createLocalOpenAIAdapter(options),
  local: createLocalEngineAdapter(options),
};

function context(providerId: string) {
  const ctx = testContext({ providerId, baseUrl: "http://127.0.0.1:9321", local: true, apiVersion: "preview" });
  if (ctx.authRef.kind !== "keychain") throw new Error("expected an in-memory fixture reference");
  if (providerId === "codex-oauth" || providerId === "xai-oauth") {
    ctx.credentials = createMemoryCredentialStore([[ctx.authRef, { kind: "oauth", accessToken: "fixture", accountId: "fixture", expiresAt: Date.now() + 120_000 }]]);
  } else if (providerId === "bedrock") {
    ctx.connection.region = "us-east-1";
    ctx.credentials = createMemoryCredentialStore([[ctx.authRef, { kind: "aws", accessKeyId: "fixture", secretAccessKey: "fixture" }]]);
  } else if (providerId === "vertex" || providerId === "vertex-anthropic") {
    Object.assign(ctx.connection, { project: "fixture", location: "us-central1" });
    ctx.credentials = createMemoryCredentialStore([[ctx.authRef, { kind: "gcp-access-token", token: "fixture" }]]);
  }
  return ctx;
}

for (const [providerId, adapter] of Object.entries(surfaces)) {
  test(`${providerId} a turn stopped before the first attempt sends nothing and never signals a retry`, async () => {
    let sends = 0;
    let notices = 0;
    // Leave the reader live so this exercises the adapter's own cancellation path.
    const stopped = runWithProviderTransport(async () => {
      sends++;
      return Response.json({}, { status: 400 });
    }, () => foldProviderStream(adapter.streamTurn({
      model: "fixture", messages: [{ role: "user", content: "go" }], signal: AbortSignal.abort(),
    }, context(providerId)), { sink: { onRetry: () => { notices++; } } }));
    await expect(stopped).rejects.toMatchObject({ error: { code: "aborted", retryable: false } });
    expect([sends, notices]).toEqual([0, 0]);
  });

  test(`${providerId} reports a refusal even if its body never finishes`, async () => {
    const caller = new AbortController();
    const guard = setTimeout(() => caller.abort(), 500);
    let cancelled = 0;
    try {
      const events = await runWithProviderTransport(async () => new Response(new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(new TextEncoder().encode('{"error":')); },
        cancel() { cancelled++; },
      }), { status: 403 }), () => collect(adapter.streamTurn({
        model: "fixture", messages: [{ role: "user", content: "go" }], signal: caller.signal,
      }, context(providerId))));
      expect(events).toMatchObject([{ type: "error", error: { code: "auth", status: 403, retryable: false } }]);
      expect(cancelled).toBe(1);
      expect(caller.signal.aborted).toBe(false);
    } finally {
      clearTimeout(guard);
    }
  });

  test(`${providerId} retries only temporary refusals and keeps a status even if its body is lost`, async () => {
    const ctx = context(providerId);
    for (const [status, code, transient] of [
      [400, "bad_request", false], [401, "auth", false], [402, "billing", false], [403, "auth", false],
      [404, "bad_request", false], [408, "timeout", true], [413, "bad_request", false], [429, "rate_limit", true],
      [500, "server", true], [502, "server", true], [529, "server", true], [0, "network", true],
    ] as const) {
      let requests = 0;
      const events = await runWithProviderTransport(async () => {
        requests++;
        if (status === 0) throw new TypeError("connection closed");
        const body = status === 400 ? new ReadableStream<Uint8Array>({ start(c) { c.error(new Error("connection closed")); } })
          : status === 502 ? "<html>gateway</html>" : "{}";
        return new Response(body, { status, headers: { "retry-after-ms": "425" } });
      }, () => collect(adapter.streamTurn({ model: "fixture", messages: [{ role: "user", content: "go" }] }, ctx)));
      expect(events.at(-1)).toMatchObject({ type: "error", error: { code, ...(status ? { status } : {}) } });
      expect(requests).toBe(transient ? 2 : 1);
      expect(events.filter((e) => e.type === "retry")).toHaveLength(transient ? 1 : 0);
      if (providerId === "codex-oauth" && status === 429) {
        expect(events[0]).toMatchObject({ type: "rate_limit", info: { status: "rejected" } });
        expect(events[1]).toMatchObject({ type: "retry", retryDelayMs: 425 });
      } else if (transient && status) expect(events[0]).toMatchObject({ type: "retry", retryDelayMs: 425 });
    }
  });

  test(`${providerId} keeps one complete call across byte cuts and never finishes a torn or failed answer`, async () => {
    const ctx = context(providerId);
    const read = async (mode: Mode) => {
      const bytes = answer(providerId, mode);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array());
          for (let i = 0; i < bytes.length; i++) controller.enqueue(bytes.subarray(i, i + 1));
          controller.close();
        },
      });
      return runWithProviderTransport(async () => new Response(stream), () => collect(adapter.streamTurn({ model: "fixture", messages: [{ role: "user", content: "go" }] }, ctx)));
    };
    const events = await read("complete");
    const turn = await foldProviderStream((async function* () { yield* events; })());
    expect(turn).toMatchObject({ kind: "tool_use", stopReason: "tool_use", calls: [{ name: "Read", input: args }] });
    expect(turn.text).toBeUndefined();
    expect(events.filter((e) => e.type === "tool_call_start")).toHaveLength(1);
    expect(events.filter((e) => e.type === "tool_call_end")).toHaveLength(1);
    expect(events.filter((e) => e.type === "done")).toHaveLength(1);
    if (turn.kind !== "tool_use") throw new Error("expected a call");
    const id = turn.calls[0]!.id;
    const assistant = assembledToMessage(turn, { providerId, modelKey: providerId + "/fixture", family: adapter.family });
    const bodies: Record<string, unknown>[] = [];
    await runWithProviderTransport(async (_url, init) => {
      bodies.push(JSON.parse(await new Response(init.body).text()));
      return new Response(null, { status: 400 });
    }, () => collect(adapter.streamTurn({ model: "fixture", messages: [
      { role: "user", content: "go" }, assistant,
      { role: "tool", content: [{ type: "tool_result", tool_use_id: id, content: "read result" }] },
    ] }, ctx)));
    expect(bodies).toHaveLength(1);
    const body = bodies[0]!;
    if (providerId === "anthropic" || providerId === "vertex-anthropic") {
      expect(body.messages).toMatchObject([{}, { content: [{ type: "tool_use", id, input: args }] }, { content: [{ type: "tool_result", tool_use_id: id }] }]);
    } else if (providerId === "bedrock") {
      expect(body.messages).toMatchObject([{}, { content: [{ toolUse: { toolUseId: id, input: args } }] }, { content: [{ toolResult: { toolUseId: id } }] }]);
    } else if (providerId === "google" || providerId === "vertex") {
      expect(body.contents).toMatchObject([{}, { parts: [{ functionCall: { name: "Read", args } }] }, { parts: [{ functionResponse: { name: "Read" } }] }]);
    } else if (providerId === "openai" || providerId === "azure-openai" || providerId === "codex-oauth") {
      expect(body.input).toMatchObject([{}, { type: "function_call", call_id: id, arguments: JSON.stringify(args) }, { type: "function_call_output", call_id: id }]);
    } else {
      expect(body.messages).toMatchObject([{}, { tool_calls: [{ id, function: { name: "Read", arguments: JSON.stringify(args) } }] }, { role: "tool", tool_call_id: id }]);
    }
    expect(JSON.stringify(body).split("read result")).toHaveLength(2);
    if (providerId !== "bedrock" && providerId !== "google" && providerId !== "vertex") {
      // A broken event can be followed by valid closing markers from the gateway.
      const wire = new TextDecoder().decode(answer(providerId, "complete"));
      const broken = wire.replace(/(data: .*?(?:tool_calls|content_block_start|output_item\.added).*?\r\n\r\n)/, '$1data: {"delta":\r\n\r\n');
      expect(broken).not.toBe(wire);
      const damaged = await runWithProviderTransport(async () => new Response(broken), () => collect(adapter.streamTurn({ model: "fixture", messages: [{ role: "user", content: "go" }] }, ctx)));
      expect(damaged.filter((e) => e.type === "done" || e.type === "error").map((e) => e.type)).toEqual(["done"]);
      const recovered = await foldProviderStream((async function* () { yield* damaged; })());
      expect(recovered).toMatchObject({ kind: "tool_use", calls: [{ name: "Read", input: args }] });
    }
    for (const mode of ["cut", "failed", "unfinished"] as const) {
      const failed = await read(mode);
      expect(failed.filter((e) => e.type === "done" || e.type === "error").map((e) => e.type)).toEqual(["error"]);
      if (mode === "failed") expect(failed.at(-1)).toMatchObject({ type: "error", error: { code: "bad_request", retryable: false } });
    }
  });
}

type Mode = "complete" | "cut" | "failed" | "unfinished";
const args = { path: "雪🌿" };
function answer(provider: string, mode: Mode): Uint8Array {
  const complete = mode === "complete";
  const failed = mode === "failed";
  const cut = mode === "cut";
  const frame = (value: unknown) => `data: ${JSON.stringify(value)}\r\n\r\n`;
  const sse = (...items: unknown[]) => new TextEncoder().encode(": keep-alive\r\n\r\ndata: \r\n\r\n" + items.map(frame).join(""));
  const error = { error: { code: 400, type: "invalid_request_error", message: "Invalid input" } };
  if (provider === "bedrock") {
    const at = { contentBlockIndex: 0 };
    const frames = [
      converseStreamEvent("messageStart", { role: "assistant" }),
      converseStreamEvent("contentBlockStart", { ...at, start: { toolUse: { toolUseId: "c", name: "Read" } } }),
      converseStreamEvent("contentBlockDelta", { ...at, delta: { toolUse: { input: mode === "unfinished" ? '{"path":' : JSON.stringify(args) } } }),
    ];
    if (complete) frames.push(converseStreamEvent("contentBlockStop", at));
    if (failed) frames.push(converseStreamException("validationException", { message: "Invalid input" }));
    if (!cut) frames.push(converseStreamEvent("messageStop", { stopReason: "end_turn" }));
    return concatFrames(frames);
  }
  if (provider === "anthropic" || provider === "vertex-anthropic") {
    return sse({ type: "message_start", message: {} }, { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "c", name: "Read", input: mode === "unfinished" ? {} : args } },
      ...(mode === "unfinished" ? [{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":' } }] : []),
      ...(complete ? [{ type: "content_block_stop", index: 0 }] : []), ...(failed ? [{ type: "error", ...error }] : []),
      ...(cut ? [] : [{ type: "message_delta", delta: { stop_reason: "end_turn" } }, { type: "message_stop" }]));
  }
  if (provider === "google" || provider === "vertex") {
    const chunk = { candidates: [{ index: 1, content: { parts: [{ text: "other" }] } }, { index: 0, content: { parts: [{ functionCall: { name: "Read", args } }] } }] };
    return sse(chunk, ...(failed ? [error] : []), ...(cut ? [] : [{ candidates: [{ index: 0, finishReason: complete ? "STOP" : "MALFORMED_FUNCTION_CALL" }] }]));
  }
  if (provider === "openai" || provider === "azure-openai" || provider === "codex-oauth") {
    const item = { type: "function_call", id: "fc", call_id: "c", name: "Read" };
    return sse({ type: "response.output_item.added", item }, { type: "response.function_call_arguments.delta", item_id: "fc", delta: mode === "unfinished" ? '{"path":' : JSON.stringify(args) },
      ...(complete ? [{ type: "response.output_item.done", item: { ...item, arguments: JSON.stringify(args) } }] : []),
      ...(failed ? [{ type: "response.failed", response: error }] : []), ...(cut ? [] : [{ type: "response.completed", response: {} }]));
  }
  return sse({ choices: [{ delta: { tool_calls: [{ id: "c", function: { ...(complete || failed || cut ? { name: "Read" } : {}), arguments: JSON.stringify(args) } }] } }] },
    ...(failed ? [error] : []), ...(cut ? [] : [{ choices: [{ delta: {}, finish_reason: "tool_calls" }] }]));
}

for (const provider of ["anthropic", "bedrock"] as const) {
  test(`${provider} closes an intact call once at message end, even with late or missing block stop and a damaged delta`, async () => {
    for (const close of ["missing", "late", "normal"]) {
      for (const input of ["complete", "partial", "empty"]) {
        const fragments = input === "empty" ? [] : input === "partial" ? ['{"path":'] : ['{"path":', '"雪🌿"}'];
        const at = { contentBlockIndex: 0 };
        const aws = (event: string, value: unknown) => converseStreamEvent(event, value);
        const sse = (value: object) => `data: ${JSON.stringify(value)}\n\n`;
        const stop = sse({ type: "content_block_stop", index: 0 });
        const bytes = provider === "bedrock" ? concatFrames([
          aws("messageStart", { role: "assistant" }),
          aws("contentBlockStart", { ...at, start: { toolUse: { toolUseId: "c", name: "Read" } } }),
          ...fragments.slice(0, 1).map((part) => aws("contentBlockDelta", { ...at, delta: { toolUse: { input: part } } })),
          aws("contentBlockDelta", null),
          ...fragments.slice(1).map((part) => aws("contentBlockDelta", { ...at, delta: { toolUse: { input: part } } })),
          ...(close === "normal" ? [aws("contentBlockStop", at)] : []),
          aws("messageStop", { stopReason: "tool_use" }),
          ...(close === "late" ? [aws("contentBlockStop", at)] : []),
        ]) : new TextEncoder().encode([
          sse({ type: "message_start", message: {} }),
          sse({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "c", name: "Read", input: {} } }),
          ...fragments.slice(0, 1).map((partial_json) => sse({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json } })),
          'data: \n\ndata: null\n\nevent: content_block_delta\ndata: {broken\n\n',
          ...fragments.slice(1).map((partial_json) => sse({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json } })),
          close === "normal" ? stop : "", sse({ type: "message_stop" }), close === "late" ? stop : "",
        ].join(""));
        const events = await runWithProviderTransport(async () => new Response(bytes.slice()),
          () => collect(surfaces[provider]!.streamTurn({ model: "fixture", messages: [{ role: "user", content: "go" }] }, context(provider))));
        const turn = foldProviderStream((async function* () { yield* events; })());
        if (input === "complete") {
          expect(await turn).toMatchObject({ kind: "tool_use", calls: [{ id: "c", name: "Read", input: args }] });
          expect(events.filter((e) => e.type === "tool_call_end")).toHaveLength(1);
        } else {
          await expect(turn).rejects.toThrow();
          expect(events.some((e) => e.type === "done")).toBe(false);
        }
      }
    }
  });
}
