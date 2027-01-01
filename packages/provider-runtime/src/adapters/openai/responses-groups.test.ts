// Clover E1c: top-level tools in groups. On a row with the `namespace` capability (its `clientToolSearch` evidence) a
// tool named `group__tool` with its `wireGroup` is sent inside a `namespace` object of that group under its short name,
// its calls in the history are replayed the same way, and a call the model makes as `{namespace, name}` comes back
// under the full name. Everywhere else the flat name is sent.
import { describe, expect, test } from "bun:test";
import type { WinterModelDescriptor } from "@waifucave/clover-provider-catalog";
import type { TurnRequest } from "../../types.ts";
import { buildResponsesBody, ResponsesStreamMapper, responsesStreamTools } from "./responses.ts";
import { resolveReasoning } from "./shared.ts";
import { descriptor } from "./testing.ts";

const ev = <T,>(value: T) => ({ value, source: "official-doc" as const, confidence: "declared" as const });
const plain = (): WinterModelDescriptor => descriptor({ key: "openai/gpt-6-astra", efforts: ["low", "medium", "high"], defaultEffort: "medium" });
const grouped = (): WinterModelDescriptor => ({ ...plain(), clientToolSearch: ev(true) });
const schema = { type: "object", properties: { code: { type: "string" } } };

const tools: NonNullable<TurnRequest["tools"]> = [
  { name: "functions__exec", description: "exec tool", inputSchema: schema, wireGroup: "functions" },
  { name: "collaboration__spawn_agent", description: "spawn tool", inputSchema: schema, wireGroup: "collaboration" },
  { name: "functions__stop_task", description: "stop tool", inputSchema: schema, wireGroup: "functions" },
];
const history: TurnRequest["messages"] = [
  { role: "user", content: "go" },
  { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "functions__exec", input: { code: "1" } }] },
  { role: "tool", content: [{ type: "tool_result", tool_use_id: "c1", content: "1" }] },
];
const body = (row: WinterModelDescriptor, over: Partial<TurnRequest> = {}) => {
  const r: TurnRequest = { model: "gpt-6-astra", messages: history, tools, ...over };
  return buildResponsesBody(r, resolveReasoning(r, row), row);
};
const fn = (name: string, description: string) => ({ type: "function", name, description, parameters: schema, strict: false });

describe("top-level tool groups on the Responses API", () => {
  test("a row with the namespace capability gets one namespace object per group, the tools under their short names", () => {
    expect(body(grouped())["tools"]).toEqual([
      { type: "namespace", name: "functions", description: 'Tools in the "functions" group.', tools: [fn("exec", "exec tool"), fn("stop_task", "stop tool")] },
      { type: "namespace", name: "collaboration", description: 'Tools in the "collaboration" group.', tools: [fn("spawn_agent", "spawn tool")] },
    ]);
  });

  test("the history replays a grouped call as {namespace, name}", () => {
    const input = body(grouped())["input"] as Array<Record<string, unknown>>;
    expect(input.find((i) => i["type"] === "function_call")).toEqual({ type: "function_call", call_id: "c1", name: "exec", namespace: "functions", arguments: '{"code":"1"}' });
  });

  test("a row without it gets the flat group__tool names", () => {
    expect(body(plain())["tools"]).toEqual([fn("functions__exec", "exec tool"), fn("collaboration__spawn_agent", "spawn tool"), fn("functions__stop_task", "stop tool")]);
    const input = body(plain())["input"] as Array<Record<string, unknown>>;
    expect(input.find((i) => i["type"] === "function_call")).toEqual({ type: "function_call", call_id: "c1", name: "functions__exec", arguments: '{"code":"1"}' });
  });

  test("disabling every tool leaves the original namespaces intact", () => {
    const restricted = body(grouped(), { allowedTools: [] });
    expect(restricted["tool_choice"]).toBe("none");
    expect(JSON.stringify(restricted["tools"])).toBe(JSON.stringify(body(grouped())["tools"]));
  });

  test("a request that forces one tool sends every name flat", () => {
    expect((body(grouped(), { toolChoice: { type: "tool", name: "functions__exec" } })["tools"] as Array<{ type: string }>).every((t) => t.type === "function")).toBe(true);
  });

  test("a call the model makes as {namespace, name} comes back under the full name", () => {
    const streamTools = responsesStreamTools({ model: "gpt-6-astra", messages: [], tools }, grouped());
    const mapper = new ResponsesStreamMapper("response.completed", "summary", streamTools);
    const item = { id: "i1", type: "function_call", call_id: "fc_1", namespace: "collaboration", name: "spawn_agent", arguments: '{"code":"x"}' };
    const frames = [
      JSON.stringify({ type: "response.created", response: { id: "r", model: "gpt-6-astra" } }),
      JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } }),
      JSON.stringify({ type: "response.output_item.done", output_index: 0, item }),
      JSON.stringify({ type: "response.completed", response: { id: "r", usage: { input_tokens: 1, output_tokens: 1 }, output: [] } }),
    ];
    const events = frames.flatMap((d) => mapper.map(d));
    expect(events.find((e) => e.type === "tool_call_start")).toEqual({ type: "tool_call_start", id: "fc_1", name: "collaboration__spawn_agent" });
  });
});
