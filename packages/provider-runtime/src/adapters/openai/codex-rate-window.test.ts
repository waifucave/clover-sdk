// A Codex rate limit's reset time is the `Retry-After` of the refusal that reported it, and of no earlier one.
import { afterEach, describe, expect, test } from "bun:test";
import { createMemoryCredentialStore } from "../../credentials/memory.ts";
import type { ProviderEvent } from "../../types.ts";
import { createCodexOauthAdapter } from "./codex-oauth.ts";
import { FAST_RETRY, collect, testContext } from "./testing.ts";

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});

const sse = (frames: unknown[]) => new Response(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join(""), { status: 200 });

describe("a rate limit inside a Codex stream, after a refused request of the same turn", () => {
  test("claims no reset time of its own", async () => {
    let sent = 0;
    globalThis.fetch = (async () => {
      sent++;
      if (sent === 1) return new Response("{}", { status: 429, headers: { "retry-after": "1" } });
      if (sent === 2) return sse([{ type: "response.created", response: { id: "r" } }, { type: "response.failed", response: { error: { code: "rate_limit_exceeded", message: "Busy." } } }]);
      return sse([{ type: "response.created", response: { id: "r" } }, { type: "response.completed", response: { id: "r", usage: { input_tokens: 1, output_tokens: 1 } } }]);
    }) as unknown as typeof fetch;
    const authRef = { kind: "keychain" as const, account: "codex:test" };
    const credentials = createMemoryCredentialStore([[authRef, { kind: "oauth", accessToken: "test-access", refreshToken: "test-refresh", accountId: "test-account" }]]);
    const adapter = createCodexOauthAdapter({ generatedBaseUrl: "http://127.0.0.1:1", retry: { ...FAST_RETRY, maxRetries: 3 }, descriptors: () => undefined, websocket: { enabled: false } });
    const ctx = { ...testContext({ providerId: "codex-oauth", baseUrl: "http://127.0.0.1:1", local: true }), authRef, credentials };
    const events = await collect(adapter.streamTurn({ model: "gpt-x", messages: [{ role: "user", content: "go" }] }, ctx));
    const limits = events.filter((e): e is Extract<ProviderEvent, { type: "rate_limit" }> => e.type === "rate_limit" && e.info.status === "rejected");
    expect(limits.map((e) => e.info.resetsAt !== undefined)).toEqual([true, false]);
  });
});
