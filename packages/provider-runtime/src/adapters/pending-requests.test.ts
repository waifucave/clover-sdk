import { expect, test } from "bun:test";
import { createAnthropicMessagesAdapter, createBedrockConverseAdapter, createChatCompletionsAdapter, createGoogleGenerateContentAdapter } from "./index.ts";
import { createMemoryCredentialStore } from "../credentials/memory.ts";
import { runWithProviderTransport } from "../http.ts";
import { collect, testContext } from "./openai/testing.ts";

const options = { descriptors: () => undefined, requestTimeoutMs: 25, headerTimeoutMs: 25, timeoutMs: 25 };
const request = { model: "fixture", messages: [{ role: "user" as const, content: "go" }] };
function context(providerId: string) {
  const ctx = testContext({ providerId, baseUrl: "http://127.0.0.1:9321", local: true, stallTimeoutMs: 25 });
  if (providerId === "bedrock" && ctx.authRef.kind === "keychain") {
    ctx.connection.region = "us-east-1";
    ctx.credentials = createMemoryCredentialStore([[ctx.authRef, { kind: "aws", accessKeyId: "fixture", secretAccessKey: "fixture" }]]);
  }
  return ctx;
}

// The server sends headers and starts a JSON document, then falls silent.
// A guard releases a broken reader so a regression cannot leave CI hanging.
async function stalled<T>(run: () => Promise<T>, status = 200) {
  let released = false;
  let guard: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await runWithProviderTransport(async () => new Response(new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("{"));
        guard = setTimeout(() => c.error(new Error("guard fired")), 400);
      },
      cancel() { released = true; },
    }), { status }), run);
    expect(released).toBe(true);
    return result;
  } finally {
    clearTimeout(guard);
  }
}

for (const [providerId, adapter] of Object.entries({
  anthropic: createAnthropicMessagesAdapter(options),
  google: createGoogleGenerateContentAdapter(options),
  openai: createChatCompletionsAdapter(options),
  bedrock: createBedrockConverseAdapter(options),
})) {
  test(providerId + " bounds key checks after headers and preserves a rejected key's status", async () => {
    const ctx = context(providerId);
    const validate = () => adapter.validateCredential(ctx.authRef, ctx);
    expect(await stalled(validate)).toMatchObject({ ok: false, code: "network" });
    expect(await stalled(validate, 401)).toMatchObject({ ok: false, code: "invalid" });
  });
  test(providerId + " bounds a stalled page of model discovery", async () => {
    const ctx = { ...context(providerId), limits: { timeoutMs: 25, maxBytes: 1024, maxItems: 10 } };
    expect(await stalled(() => adapter.listModels(ctx).catch(e => e))).toMatchObject({ code: "timeout" });
  });
  if (adapter.countTokens) {
    test(providerId + " bounds a stalled token count before compaction", async () => {
      expect(await stalled(() => adapter.countTokens!(request, context(providerId)).catch(e => e))).toMatchObject({ code: "timeout" });
    });
  }
}

test("Bedrock applies the generation stall budget to non-streaming Converse too", async () => {
  const adapter = createBedrockConverseAdapter({ ...options, streaming: () => false });
  const events = await stalled(() => collect(adapter.streamTurn(request, context("bedrock"))));
  expect(events).toMatchObject([{ type: "error", error: { code: "stall", retryable: false } }]);
});
