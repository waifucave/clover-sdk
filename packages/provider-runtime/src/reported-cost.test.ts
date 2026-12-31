import { describe, expect, test } from "bun:test";
import { createAnthropicMessagesAdapter } from "./adapters/anthropic/messages.ts";
import { ChatStreamMapper } from "./adapters/openai/chat-completions.ts";
import { ResponsesStreamMapper } from "./adapters/openai/responses.ts";
import { testContext } from "./adapters/openai/testing.ts";
import { runWithProviderTransport } from "./http.ts";
import { gatewayCostUsd, reportedCostUsd } from "./reported-cost.ts";
import { foldProviderStream } from "./stream-assembler.ts";
import type { ProviderEvent } from "./types.ts";

const usageOf = (events: ProviderEvent[]) => events.filter((e) => e.type === "usage").at(-1) as Extract<ProviderEvent, { type: "usage" }> | undefined;

describe("what a provider says a request cost", () => {
  test("dollars on the connections that document it, in their own shapes; 0 is 0", () => {
    for (const id of ["openrouter", "opencode-go", "opencode-go-anthropic"]) {
      expect([reportedCostUsd(id, { cost: 0.00412 }), reportedCostUsd(id, { cost: 0 })]).toEqual([0.00412, 0]);
    }
    expect([reportedCostUsd("xai", { cost_in_usd_ticks: 37_756_000 }), reportedCostUsd("xai", { cost_in_usd_ticks: 0 })]).toEqual([0.0037756, 0]);
  });

  test("nothing where it didn't say, said something else, or isn't a connection it is read on", () => {
    for (const usage of [{}, { cost: "0.1" }, { cost: -1 }, { cost: null }, undefined]) expect(reportedCostUsd("openrouter", usage)).toBeUndefined();
    for (const id of ["openai", "requesty", "llmgateway", "cline", "deepinfra", "perplexity", "venice", "xai-oauth", "clinepass", "opencode", "toString"]) expect(reportedCostUsd(id, { cost: 1, cost_in_usd_ticks: 1 })).toBeUndefined();
  });

  test("a gateway's fee on a key of one's own, or an estimate, isn't what the request cost", () => {
    expect(reportedCostUsd("openrouter", { cost: 0.0001, is_byok: true, cost_details: { upstream_inference_cost: 0.002 } })).toBeUndefined();
    expect(reportedCostUsd("opencode-go", { cost: 0.01, opencode: { estimated: true } })).toBeUndefined();
    expect(gatewayCostUsd({ cost: "0", marketCost: "0.002", gatewayCost: "0" })).toBeUndefined();
    expect(gatewayCostUsd({ cost: "0.001", routing: { modelAttempts: [{ providerAttempts: [{ success: false, credentialType: "system" }, { success: true, credentialType: "byok" }] }] } })).toBeUndefined();
  });

  test("Vercel's total charge, surcharges in it, else its cost", () => {
    expect(gatewayCostUsd({ cost: "0.0045", gatewayCost: "0.005", marketCost: "0.0045" })).toBe(0.005);
    expect([gatewayCostUsd({ cost: "0.0045" }), gatewayCostUsd({ cost: "0", marketCost: "0" }), gatewayCostUsd({}), gatewayCostUsd({ cost: 1 })]).toEqual([0.0045, 0, undefined, undefined]);
  });
});

describe("as each wire brings it", () => {
  const chat = (provider: string, ...chunks: unknown[]) => {
    const mapper = new ChatStreamMapper(false, { costFrom: provider });
    return usageOf(chunks.flatMap((c) => mapper.map(JSON.stringify(c))));
  };
  const usage = { prompt_tokens: 10, completion_tokens: 2 };
  const last = { choices: [{ index: 0, delta: { provider_metadata: { gateway: { cost: "0.002", gatewayCost: "0.003", marketCost: "0.002" } } }, finish_reason: "stop" }] };

  test("Chat Completions: in `usage`, and Vercel's beside the last piece, before the counts or after them", () => {
    expect(chat("openrouter", { choices: [], usage: { ...usage, cost: 0.00123 } })!.reportedCostUsd).toBe(0.00123);
    expect(chat("vercel-ai-gateway", last, { choices: [], usage })!.reportedCostUsd).toBe(0.003);
    expect(chat("vercel-ai-gateway", { choices: [], usage }, last)).toMatchObject({ inputTokens: 10, outputTokens: 2, reportedCostUsd: 0.003 });
    expect("reportedCostUsd" in chat("openai", last, { choices: [], usage: { ...usage, cost: 5 } })!).toBe(false);
  });

  test("Responses: in the completed response's `usage`", () => {
    const done = (provider: string) => usageOf(new ResponsesStreamMapper("response.completed", "none", {}, provider)
      .map(JSON.stringify({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 10, output_tokens: 2, cost_in_usd_ticks: 400_000_000 } } })));
    expect(done("xai")!.reportedCostUsd).toBe(0.04);
    expect("reportedCostUsd" in done("openai")!).toBe(false);
  });

  test("Messages: in `message_delta`'s `usage`, and it stays on the folded turn", async () => {
    const events = [
      { type: "message_start", message: { id: "m", model: "x", usage: { input_tokens: 10, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2, cost: 0.0007 } },
      { type: "message_stop" },
    ];
    const body = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
    const adapter = createAnthropicMessagesAdapter();
    const ctx = testContext({ providerId: "opencode-go-anthropic", baseUrl: "http://127.0.0.1:9321", local: true });
    const turn = await runWithProviderTransport(async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }), () =>
      foldProviderStream(adapter.streamTurn({ model: "fixture", messages: [{ role: "user", content: "go" }] }, ctx)));
    expect(turn.usage).toMatchObject({ inputTokens: 10, outputTokens: 2, reportedCostUsd: 0.0007 });
  });
});
