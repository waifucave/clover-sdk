import { test, expect } from "bun:test";
import type { TurnRequest } from "../types.ts";
import { buildRequestBody } from "./anthropic/messages.ts";
import { buildConverseBody } from "./bedrock/converse.ts";
import { buildChatBody } from "./openai/chat-completions.ts";
import { descriptor, evidence } from "./openai/testing.ts";

const row = { ...descriptor({ key: "anthropic/claude-test" }), promptCaching: evidence(true) };
const req: TurnRequest = {
  model: "claude-test", messages: [{ role: "user", content: "go" }],
  tools: [{ name: "Lookup", description: "look up", inputSchema: { type: "object" } }],
  toolChoice: { type: "tool", name: "Lookup" }, maxOutputTokens: 4096,
};

test("a forced tool becomes automatic with a thinking budget, and stays forced with eligible adaptive thinking", () => {
  for (const toolChoice of [{ type: "any" }, { type: "tool", name: "Lookup" }] as const) {
    const extended: TurnRequest = { ...req, toolChoice, thinking: { type: "enabled", budgetTokens: 1024 } };
    expect(buildRequestBody(extended, row, {}).tool_choice).toEqual({ type: "auto" });
    expect(buildConverseBody(extended, row, undefined).toolConfig?.toolChoice).toEqual({ auto: {} });
    expect(buildRequestBody({ ...extended, thinking: { type: "adaptive" } }, row, {}).tool_choice).toEqual(toolChoice);
  }
  for (const budgetTokens of [100, 4096]) {
    const invalid: TurnRequest = { ...req, thinking: { type: "enabled", budgetTokens } };
    expect(() => buildRequestBody(invalid, row, {})).toThrow(/budget/);
    expect(() => buildConverseBody(invalid, row, undefined)).toThrow(/budget/);
  }
});

test("many system segments share four cache marks with the messages while all text remains", () => {
  const request = { ...req, systemBlocks: Array.from({ length: 8 }, (_, i) => ({ text: i ? "segment-" + i : "", cacheScope: "org" as const })) };
  for (const body of [
    buildRequestBody(request, row, {}),
    buildChatBody(request, { wantsEncryptedContent: false, enabled: false }, row, false, { anthropicCacheControl: true }),
  ]) {
    const json = JSON.stringify(body);
    expect(json.match(/cache_control/g)).toHaveLength(4);
    expect(json.match(/segment-/g)).toHaveLength(7);
    expect(json).not.toContain('"text":""');
  }
});
