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
