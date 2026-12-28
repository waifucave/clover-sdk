import { expect, test } from "bun:test";
import { createBedrockConverseAdapter, createGoogleGenerateContentAdapter } from "./adapters/index.ts";
import { converseStreamEvent } from "./adapters/bedrock/testing.ts";
import { ChatStreamMapper } from "./adapters/openai/chat-completions.ts";
import { ResponsesStreamMapper } from "./adapters/openai/responses.ts";
import { collect, testContext } from "./adapters/openai/testing.ts";
import { createMemoryCredentialStore } from "./credentials/memory.ts";
import { runWithProviderTransport } from "./http.ts";

test("Chat Completions carries a streamed refusal through a normal stop or DONE", () => {
  for (const finish_reason of ["stop", null]) {
    const mapper = new ChatStreamMapper(false);
    const events = [
      ...mapper.map(JSON.stringify({ choices: [{ delta: { refusal: "Cannot " } }] })),
      ...mapper.map(JSON.stringify({ choices: [{ delta: { refusal: "answer." }, finish_reason }] })),
      ...mapper.map("[DONE]"),
    ];
    expect(events.at(-1)).toEqual({ type: "done", stopReason: "refusal" });
    expect(events.flatMap(e => e.type === "text_delta" ? e.text : []).join("")).toBe("Cannot answer.");
  }
});

test("Gemini distinguishes filtered, incomplete and malformed replies from success", async () => {
  const adapter = createGoogleGenerateContentAdapter();
  const ctx = testContext({ providerId: "google", baseUrl: "http://127.0.0.1:9321", local: true });
  for (const [finishReason, outcome] of [
    ["IMAGE_PROHIBITED_CONTENT", "refusal"], ["IMAGE_RECITATION", "refusal"], ["LANGUAGE", "refusal"],
    ["ESCALATION", "refusal"], ["PUP_LIMITED_DISABLED", "refusal"], ["CONTINUATION", "max_tokens"],
    ["MISSING_THOUGHT_SIGNATURE", "error"], ["TOO_MANY_TOOL_CALLS", "error"], ["MALFORMED_RESPONSE", "error"],
    ["NO_IMAGE", "error"], ["IMAGE_OTHER", "error"], ["", "error"], ["FINISH_REASON_UNSPECIFIED", "error"],
  ] as const) {
    const body = "data: " + JSON.stringify({ candidates: [{ finishReason }] }) + "\n\n";
    const events = await runWithProviderTransport(async () => new Response(body),
      () => collect(adapter.streamTurn({ model: "fixture", messages: [{ role: "user", content: "go" }] }, ctx)));
    expect(events.at(-1)).toMatchObject(outcome === "error" ? { type: "error", error: { retryable: false } } : { type: "done", stopReason: outcome });
  }
});
