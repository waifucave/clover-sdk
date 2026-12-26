import { expect, test } from "bun:test";
import { createAnthropicMessagesAdapter } from "./adapters/anthropic/messages.ts";
import { createBedrockConverseAdapter } from "./adapters/bedrock/converse.ts";
import { createGoogleGenerateContentAdapter } from "./adapters/google/generate-content.ts";
import { createVertexGeminiAdapter } from "./adapters/google/vertex.ts";
import { createAzureOpenAIAdapter } from "./adapters/openai/azure.ts";
import { createChatCompletionsAdapter } from "./adapters/openai/chat-completions.ts";
import { createLocalEngineAdapter } from "./adapters/openai/local-engine.ts";
import { createResponsesAdapter } from "./adapters/openai/responses.ts";
import { collect, testContext } from "./adapters/openai/testing.ts";
import { createMemoryCredentialStore } from "./credentials/memory.ts";
import { runWithProviderTransport } from "./http.ts";
import type { ProviderAdapter } from "./types.ts";

const options = { descriptors: () => undefined, retry: { maxRetries: 1, sleep: async () => {} } };
const surfaces: Record<string, ProviderAdapter> = {
  anthropic: createAnthropicMessagesAdapter(options),
  bedrock: createBedrockConverseAdapter(options),
  google: createGoogleGenerateContentAdapter(options),
  vertex: createVertexGeminiAdapter(options),
  openai: createResponsesAdapter(options),
  "azure-openai": createAzureOpenAIAdapter(options),
  openrouter: createChatCompletionsAdapter(options),
  local: createLocalEngineAdapter(options),
};

for (const [providerId, adapter] of Object.entries(surfaces)) {
  test(`${providerId} retries only temporary refusals and keeps a status even if its body is lost`, async () => {
    const ctx = testContext({ providerId, baseUrl: "http://127.0.0.1:9321", local: true, apiVersion: "preview" });
    if (ctx.authRef.kind !== "keychain") throw new Error("expected an in-memory fixture reference");
    if (providerId === "bedrock") {
      ctx.connection.region = "us-east-1";
      ctx.credentials = createMemoryCredentialStore([[ctx.authRef, { kind: "aws", accessKeyId: "fixture", secretAccessKey: "fixture" }]]);
    } else if (providerId === "vertex") {
      Object.assign(ctx.connection, { project: "fixture", location: "us-central1" });
      ctx.credentials = createMemoryCredentialStore([[ctx.authRef, { kind: "gcp-access-token", token: "fixture" }]]);
    }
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
      if (transient && status) expect(events[0]).toMatchObject({ type: "retry", retryDelayMs: 425 });
    }
  });
}
