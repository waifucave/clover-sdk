// `request_sent`: a provider that took the request and thinks before it writes has the request from the moment its answer
// begins, for every family; one that can't be reached, or refused the request, never says it.
import { expect, test } from "bun:test";
import { createAnthropicMessagesAdapter, createBedrockConverseAdapter, createChatCompletionsAdapter, createGoogleGenerateContentAdapter, createResponsesAdapter } from "./index.ts";
import { createMemoryCredentialStore } from "../credentials/memory.ts";
import { runWithProviderTransport } from "../http.ts";
import type { ProviderEvent } from "../types.ts";
import { testContext } from "./openai/testing.ts";

const options = { descriptors: () => undefined, retry: { maxRetries: 1, sleep: async () => {} } };
const request = { model: "fixture", messages: [{ role: "user" as const, content: "go" }] };
function context(providerId: string) {
  const ctx = testContext({ providerId, baseUrl: "http://127.0.0.1:9321", local: true, stallTimeoutMs: 5_000 });
  if (providerId === "bedrock" && ctx.authRef.kind === "keychain") {
    ctx.connection.region = "us-east-1";
    ctx.credentials = createMemoryCredentialStore([[ctx.authRef, { kind: "aws", accessKeyId: "fixture", secretAccessKey: "fixture" }]]);
  }
  return ctx;
}

const adapters = {
  anthropic: createAnthropicMessagesAdapter(options),
  google: createGoogleGenerateContentAdapter(options),
  "chat completions": createChatCompletionsAdapter(options),
  responses: createResponsesAdapter(options),
  bedrock: createBedrockConverseAdapter(options),
};

for (const [name, adapter] of Object.entries(adapters)) {
  const ctx = () => context(name === "anthropic" || name === "google" || name === "bedrock" ? name : "openai");
  /** The turn's events, each read while the transport is the one given. */
  const all = (transport: () => Promise<Response>, until?: (e: ProviderEvent) => boolean) => runWithProviderTransport(transport, async () => {
    const seen: ProviderEvent[] = [];
    for await (const e of adapter.streamTurn(request, ctx())) {
      seen.push(e);
      if (until?.(e) === true) break;
    }
    return seen;
  });

  test(`${name}: said as the answer begins, before anything of it came`, async () => {
    // The headers of a good answer, and a body that stays silent.
    const seen = await all(async () => new Response(new ReadableStream<Uint8Array>({}), { status: 200, headers: { "content-type": "text/event-stream" } }), (e) => e.type === "request_sent");
    expect(seen).toEqual([{ type: "request_sent" }]);
  });

  test(`${name}: a provider that can't be reached never has it`, async () => {
    const seen = await all(async () => { throw new TypeError("fetch failed"); });
    expect(seen.map((e) => e.type)).toEqual(["retry", "error"]);
    expect(seen[0]).not.toHaveProperty("errorStatus");
  });

  test(`${name}: a refusal says its status, and nothing else`, async () => {
    const seen = await all(async () => new Response("{}", { status: 401 }));
    expect(seen).toMatchObject([{ type: "error", error: { status: 401 } }]);
  });
}
