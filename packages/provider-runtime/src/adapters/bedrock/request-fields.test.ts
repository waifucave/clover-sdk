// What a Converse request carries, model by model, and how its stop reasons come back, against the Bedrock
// API reference (https://docs.aws.amazon.com/bedrock/latest/APIReference/).
import { describe, expect, test } from "bun:test";
import { buildConverseBody, toBedrockMessages } from "./converse.ts";
import type { ProviderMessageLike, TurnRequest } from "../../types.ts";

const OTHERS = ["meta.llama4-maverick-17b-instruct-v1:0", "us.mistral.mistral-large-3-v1:0", "openai.gpt-oss-120b-1:0", "qwen.qwen3-coder-next-v1:0"];
const CLAUDE_AND_NOVA = ["anthropic.claude-sonnet-4-6", "global.anthropic.claude-opus-5-v1:0", "us.amazon.nova-2-lite-v1:0"];
const result: ProviderMessageLike[] = [{ role: "tool", content: [{ type: "tool_result", tool_use_id: "tu_1", content: "boom", is_error: true }] }];

// `status`: "This field is only supported by Amazon Nova and Anthropic Claude 3 and 4 models" (ToolResultBlock).
describe("a tool result's `status`", () => {
  const resultOf = (model: string) => (toBedrockMessages(result, model)[0]!.content[0] as { toolResult: Record<string, unknown> }).toolResult;
  test("goes to Claude and Nova", () => {
    for (const model of CLAUDE_AND_NOVA) expect([model, resultOf(model)["status"]]).toEqual([model, "error"]);
  });
  test("is left off for another maker's model", () => {
    for (const model of OTHERS) expect([model, "status" in resultOf(model)]).toEqual([model, false]);
  });
});

// `ToolSpecification.description`: "Length Constraints: Minimum length of 1", and it is not required.
describe("a tool with no description", () => {
  test("is declared without one, never with an empty one", () => {
    const tools = [{ name: "lookup", description: "", inputSchema: { type: "object" } }, { name: "Read", description: "reads", inputSchema: { type: "object" } }];
    const body = buildConverseBody({ model: "anthropic.claude-sonnet-4-6", messages: [{ role: "user", content: "go" }], tools }, undefined, undefined);
    expect(body.toolConfig!["tools"]).toEqual([
      { toolSpec: { name: "lookup", inputSchema: { json: { type: "object" } } } },
      { toolSpec: { name: "Read", description: "reads", inputSchema: { json: { type: "object" } } } },
    ]);
  });
});
