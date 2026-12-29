// What a Converse request carries, model by model, and how its stop reasons come back, against the Bedrock
// API reference (https://docs.aws.amazon.com/bedrock/latest/APIReference/).
import { describe, expect, test } from "bun:test";
import { loadCatalog } from "@waifucave/clover-provider-catalog";
import { buildConverseBody, createBedrockConverseAdapter, toBedrockMessages } from "./converse.ts";
import { createMemoryCredentialStore } from "../../credentials/memory.ts";
import type { ProviderContext, ProviderMessageLike, TurnRequest } from "../../types.ts";

/** A connection with signing material that is no one's. */
const context = (): ProviderContext => {
  const authRef = { kind: "keychain" as const, account: "bedrock:test" };
  return { connection: { providerId: "bedrock", region: "us-east-1" }, authRef, credentials: createMemoryCredentialStore([[authRef, { kind: "aws", accessKeyId: "test-access-key-id", secretAccessKey: "test-secret-access-key" }]]), stallTimeoutMs: 2000, log() {} };
};

const OTHERS = ["us.xai.grok-4.7", "global.xai.grok-4.6", "meta.llama4-maverick-17b-instruct-v1:0", "us.mistral.mistral-large-3-v1:0", "openai.gpt-oss-120b-1:0", "qwen.qwen3-coder-next-v1:0"];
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

// `stopReason` includes `model_context_window_exceeded` (API_runtime_ConverseStream): the window is full, which the
// engine answers by compacting, unlike an answer that reached its asked cap.
describe("the model's context window filling mid-answer", () => {
  test("is reported as that, not as the output cap", async () => {
    const adapter = createBedrockConverseAdapter({ descriptors: () => undefined, streaming: () => false });
    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({ output: { message: { role: "assistant", content: [{ text: "half" }] } }, stopReason: "model_context_window_exceeded", usage: { inputTokens: 1, outputTokens: 1 } }), { status: 200 })) as unknown as typeof fetch;
    try {
      const events = [];
      for await (const event of adapter.streamTurn({ model: "anthropic.claude-sonnet-4-6", messages: [{ role: "user", content: "go" }] }, context())) events.push(event);
      expect(events.at(-1)).toEqual({ type: "done", stopReason: "model_context_window_exceeded" });
    } finally {
      globalThis.fetch = original;
    }
  });
});

// Thinking off is Claude's own `{ type: "disabled" }`, sent as it is on Anthropic's API: leaving the field out leaves
// thinking on for the models that think unasked. A row that refuses it is left alone.
describe("thinking asked off", () => {
  const rows = loadCatalog().models;
  const fields = (id: string, extra: Partial<TurnRequest> = {}) => buildConverseBody({ model: id, messages: [{ role: "user", content: "go" }], thinking: { type: "disabled" }, ...extra }, rows.find((m) => m.providerId === "bedrock" && m.upstreamId === id), extra.effort as string | undefined).additionalModelRequestFields;
  test("says so to a Claude model that takes it", () => {
    expect(fields("us.anthropic.claude-opus-5")).toEqual({ thinking: { type: "disabled" } });
    expect(fields("us.anthropic.claude-sonnet-4-6")).toEqual({ thinking: { type: "disabled" } });
  });
  test("says nothing to a model that always thinks, or at a level it can't be off at", () => {
    expect(fields("us.anthropic.claude-opus-5-5")).toBeUndefined();
    expect(fields("us.anthropic.claude-haiku-5-5", { effort: "max" })).toEqual({ output_config: { effort: "max" } });
  });
  // Opus 5 takes "disabled" at high effort or below; at xhigh or max the field is left out and the turn thinks.
  test("leaves Opus 5 to think at the efforts it can't be off at, on every Bedrock id", () => {
    const ids = rows.filter((m) => m.providerId === "bedrock" && /anthropic\.claude-opus-5$/.test(m.upstreamId)).map((m) => m.upstreamId);
    expect(ids).toHaveLength(6);
    for (const id of ids) {
      for (const effort of ["xhigh", "max"] as const) expect([id, effort, fields(id, { effort })]).toEqual([id, effort, { output_config: { effort } }]);
      expect([id, fields(id, { effort: "high" })]).toEqual([id, { thinking: { type: "disabled" }, output_config: { effort: "high" } }]);
    }
  });
});

// A named `toolChoice` is "Only supported by Anthropic Claude 3 and Amazon Nova models" (API_runtime_ToolChoice);
// `any` still makes another maker's model call a tool.
describe("a named tool choice", () => {
  const choice = (model: string) => buildConverseBody({ model, messages: [{ role: "user", content: "go" }], tools: [{ name: "Read", description: "reads", inputSchema: {} }], toolChoice: { type: "tool", name: "Read" } }, undefined, undefined).toolConfig!["toolChoice"];
  test("stays named for Claude and Nova", () => {
    for (const model of CLAUDE_AND_NOVA) expect([model, choice(model)]).toEqual([model, { tool: { name: "Read" } }]);
  });
  test("becomes `any` for another maker's model", () => {
    for (const model of OTHERS) expect([model, choice(model)]).toEqual([model, { any: {} }]);
  });
});

// Nova 2's extended thinking is its own field, `reasoningConfig: { type, maxReasoningEffort: low|medium|high }`,
// off unless asked, and at `high` "maxTokens must be unset"
// (https://docs.aws.amazon.com/nova/latest/nova2-userguide/extended-thinking.html).
describe("thinking on Nova 2", () => {
  const id = "us.amazon.nova-2-lite-v1:0";
  const row = loadCatalog().models.find((m) => m.providerId === "bedrock" && m.upstreamId === id)!;
  const body = (extra: Partial<TurnRequest>, effort?: string) => buildConverseBody({ model: id, messages: [{ role: "user", content: "go" }], maxOutputTokens: 9000, ...extra }, row, effort);

  test("is asked for in `reasoningConfig`, at the named effort or at medium", () => {
    expect(body({ thinking: { type: "adaptive" } }).additionalModelRequestFields).toEqual({ reasoningConfig: { type: "enabled", maxReasoningEffort: "medium" } });
    expect(body({ effort: "low" }, "low").additionalModelRequestFields).toEqual({ reasoningConfig: { type: "enabled", maxReasoningEffort: "low" } });
    expect(body({}).additionalModelRequestFields).toBeUndefined();
    expect(body({ thinking: { type: "disabled" } }).additionalModelRequestFields).toBeUndefined();
  });

  test("sends no output cap at `high`, and keeps it below", () => {
    expect(body({ effort: "high" }, "high").inferenceConfig).toBeUndefined();
    expect(body({ effort: "low" }, "low").inferenceConfig).toEqual({ maxTokens: 9000 });
  });

  test("offers its three efforts", () => {
    expect(row.reasoning?.efforts).toEqual(["low", "medium", "high"]);
  });
});

// "Older models (Claude Sonnet 4.5, Claude Opus 4.5, and earlier) don't support adaptive thinking and require
// `thinking.type: "enabled"` with `budget_tokens`" (claude-messages-adaptive-thinking.html).
describe("adaptive thinking on Claude 4.5 and earlier", () => {
  const rows = loadCatalog().models.filter((m) => m.providerId === "bedrock" && /claude-(opus-4-5|sonnet-4-5|haiku-4-5|opus-4-1)/.test(m.upstreamId));
  const build = (row: (typeof rows)[number], thinking: TurnRequest["thinking"]) => buildConverseBody({ model: row.upstreamId, messages: [{ role: "user", content: "go" }], ...(thinking !== undefined ? { thinking } : {}) }, row, undefined).additionalModelRequestFields;
  test("is refused before the request, on every Bedrock id, and a budget goes as it is", () => {
    expect(rows).toHaveLength(17);
    for (const row of rows) {
      expect(() => build(row, { type: "adaptive" })).toThrow(/adaptive/);
      expect(build(row, { type: "enabled", budgetTokens: 2048 })).toEqual({ thinking: { type: "enabled", budget_tokens: 2048 } });
    }
  });
});
