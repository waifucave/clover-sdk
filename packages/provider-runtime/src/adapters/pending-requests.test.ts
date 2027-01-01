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
  expect(events).toMatchObject([{ type: "request_sent" }, { type: "error", error: { code: "stall", retryable: false } }]);
});

test("a device login does not sleep past its deadline and then poll", async () => {
  const { runDeviceCodeFlow } = await import("./oauth/device-code.ts");
  for (const expired of [false, true]) {
    const states: boolean[] = [];
    let sends = 0;
    const err = await runWithProviderTransport(async () => {
      sends++;
      if (sends === 1) return Response.json({
        device_code: "fixture", user_code: "fixture", verification_uri: "https://example.invalid", interval: 0,
        expires_in: expired ? 0 : 60,
      });
      return Response.json({ error: "expired_token" }, { status: 400 });
    }, () => runDeviceCodeFlow({
      clientId: "fixture", scope: "fixture", identity: { field: "referrer", value: "fixture" },
      deviceCodeUrl: "https://example.invalid/device", tokenUrl: "https://example.invalid/token",
      timeoutMs: 30, pollIntervalMs: 80, onAuthStatus: s => states.push(s.isAuthenticating),
    }).catch(e => e));
    expect(sends).toBe(1);
    expect(err).toMatchObject({ code: "auth", retryable: false });
    expect(err.message).toMatch(/timed out|expired/i);
    expect(states.at(-1)).toBe(false);
  }
});

test("a long Codex limit gives a reset time instead of a silent extra wait", async () => {
  const { QuotaManager } = await import("./openai/quota.ts");
  const { createCodexOauthAdapter } = await import("./openai/codex-oauth.ts");
  const waits: number[] = [];
  const quota = new QuotaManager({ now: () => 1_000, sleep: async ms => { waits.push(ms); } });
  quota.noteRateLimit(3_600_000);
  const ctx = context("codex-oauth");
  if (ctx.authRef.kind !== "keychain") throw new Error("expected a fixture reference");
  ctx.credentials = createMemoryCredentialStore([[ctx.authRef, { kind: "oauth", accessToken: "fixture", accountId: "fixture" }]]);
  const adapter = createCodexOauthAdapter({ ...options, quota });
  let requests = 0;
  const events = await runWithProviderTransport(async () => { requests++; return new Response(null, { status: 400 }); },
    () => collect(adapter.streamTurn(request, ctx)));
  expect(waits).toEqual([]);
  expect(requests).toBe(0);
  expect(events.at(-1)).toMatchObject({ type: "error", error: { code: "rate_limit", retryable: false, retryAfterMs: 3_600_000, message: expect.stringMatching(/60 min/) } });
});

test("Stop releases a queued Codex turn without waiting for another turn to finish", async () => {
  const { QuotaManager } = await import("./openai/quota.ts");
  const { createCodexOauthAdapter } = await import("./openai/codex-oauth.ts");
  const quota = new QuotaManager({ maxConcurrent: 1 });
  const ctx = context("codex-oauth");
  if (ctx.authRef.kind !== "keychain") throw new Error("expected a fixture reference");
  ctx.credentials = createMemoryCredentialStore([[ctx.authRef, { kind: "oauth", accessToken: "fixture", accountId: "fixture" }]]);
  const adapter = createCodexOauthAdapter({ ...options, quota });
  await quota.acquire();
  const caller = new AbortController();
  let requests = 0;
  const waiting = runWithProviderTransport(async () => { requests++; return new Response(null, { status: 400 }); },
    () => collect(adapter.streamTurn({ ...request, signal: caller.signal }, ctx)));
  await Bun.sleep(5);
  caller.abort();
  const result = await Promise.race([waiting, Bun.sleep(300).then(() => "still waiting")]);
  quota.release();
  expect(result).toMatchObject([{ type: "error", error: { code: "aborted", retryable: false } }]);
  await quota.acquire();
  quota.release();
  expect(requests).toBe(0);
});
