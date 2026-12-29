import { expect, test } from "bun:test";
import type { ControlRequestFrame, ProtocolSdkMessage, RuntimeConfig } from "@waifucave/clover-agent-sdk";
import { runEngine, type ProviderRequest } from "../engine.ts";
import { createInMemoryChannel } from "../protocol/channel.ts";
import "../provider/mock.ts";

async function decide(config: Partial<RuntimeConfig>, response: { behavior: "allow" } | { behavior: "deny"; message: string }) {
  const { host, runtime } = createInMemoryChannel();
  const requests: ProviderRequest[] = [];
  const messages: ProtocolSdkMessage[] = [];
  let runs = 0, asks = 0;
  const done = runEngine({
    config: { sessionId: "outcomes", cwd: process.cwd(), model: "fixture", persistSession: false, ...config },
    input: runtime.input, output: runtime.output,
    provider: { async generate(req) {
      requests.push(req);
      return requests.length === 1
        ? { kind: "tool_use", calls: [{ id: "c", name: "LookUp", input: { item: "notes" } }] }
        : { kind: "text", text: "done" };
    } },
    tools: { async execute() { runs++; return { output: "found" }; } },
  });
  host.output.write({ type: "user", text: "look up notes" });
  host.output.write({ type: "control_request", requestId: "end", subtype: "end_input", payload: undefined });
  for await (const f of host.input) {
    if (f.type === "data") messages.push(f.message as ProtocolSdkMessage);
    if (f.type === "control_request" && f.subtype === "permission") {
      asks++;
      host.output.write({ type: "control_response", requestId: (f as ControlRequestFrame).requestId, ok: true, payload: response });
    }
  }
  await done;
  const tool = requests[1]?.messages.find(m => m.role === "tool")?.content;
  const denied = messages.filter(m => m.type === "system" && m.subtype === "permission_denied");
  return { runs, asks, tool, denied };
}

test("a refusal without a note still tells the model and the host that permission was denied", async () => {
  for (const message of ["", "  \n "]) {
    const result = await decide({}, { behavior: "deny", message });
    expect(result).toMatchObject({
      runs: 0, asks: 1,
      tool: [{ type: "tool_result", tool_use_id: "c", denied: true, content: "Permission denied" }],
      denied: [{ message: "Permission denied", decision_reason_type: "canUseTool" }],
    });
  }
});

test("a refusal with a note preserves the person's words and an approval runs once", async () => {
  const message = "このノートは後で確認してください。";
  expect(await decide({}, { behavior: "deny", message })).toMatchObject({
    runs: 0, asks: 1, tool: [{ denied: true, content: message }], denied: [{ message }],
  });
  expect(await decide({}, { behavior: "allow" })).toMatchObject({
    runs: 1, asks: 1, tool: [{ content: "found" }], denied: [],
  });
});
