import { expect, test } from "bun:test";
import type { ProviderEvent } from "@waifucave/clover-provider-runtime";
import { runEngine, type ProviderRequest } from "../engine.ts";
import { createInMemoryChannel } from "../protocol/channel.ts";
import { foldProviderStream } from "./bridge.ts";
import { checked, wireNames } from "./history-check.test-support.ts";
import "./mock.ts";

test("a complete batch with one malformed call runs only the valid calls and answers every id", async () => {
  async function* events(): AsyncGenerator<ProviderEvent> {
    for (const [id, json] of [["a", '{"pattern":"a"}'], ["b", '{"pattern":'], ["c", '{"pattern":"c"}']] as const) {
      yield { type: "tool_call_start", name: "Glob", id };
      yield { type: "tool_call_delta", id, argumentsJsonDelta: json };
      yield { type: "tool_call_end", id };
    }
    yield { type: "done", stopReason: "tool_use" };
  }
  const { host, runtime } = createInMemoryChannel();
  const inputs: unknown[] = [];
  const requests: ProviderRequest[] = [];
  const done = runEngine({
    config: { sessionId: "malformed-call", model: "fixture", cwd: process.cwd(), persistSession: false, permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true },
    input: runtime.input, output: runtime.output,
    tools: { execute: async ({ input }) => { inputs.push(input); return { output: "ok" }; } },
    provider: { async generate(req) {
      requests.push(req);
      return requests.length === 1 ? foldProviderStream(events()) : { kind: "text", text: "done" };
    } },
  });
  host.output.write({ type: "user", text: "read" });
  host.output.write({ type: "control_request", requestId: "end", subtype: "end_input", payload: undefined });
  for await (const _ of host.input) { /* drain */ }
  await done;
  expect(inputs).toEqual([{ pattern: "a" }, { pattern: "c" }]);
  expect(requests).toHaveLength(2);
  const messages = requests[1]!.messages;
  for (const w of wireNames) await checked(w, { model: "fixture", messages });
  expect(messages.at(-1)?.content).toMatchObject([
    { tool_use_id: "a", content: "ok" }, { tool_use_id: "b", is_error: true, content: expect.stringContaining("JSON") }, { tool_use_id: "c", content: "ok" },
  ]);
});
