import { expect, test } from "bun:test";
import type { ProviderMessage } from "../engine.ts";
import { selectRetention } from "../compaction/retention.ts";
import { buildRequestMessages } from "../context/request-layout.ts";
import { capture, checkBody, checked, wireNames } from "./history-check.test-support.ts";

const user = (content: string): ProviderMessage => ({ role: "user", content });
const call = (id: string): ProviderMessage => ({ role: "assistant", content: [{ type: "tool_use", id, name: "Read", input: {} }] });
const result = (tool_use_id: string) => ({ type: "tool_result" as const, tool_use_id, content: "output" });
const mixed: ProviderMessage = { role: "user", content: [result("b"), { type: "text", text: "also this" }] };
const batch: ProviderMessage[] = [call("a"), call("b"), { role: "tool", content: [result("a")] }, mixed];

for (const wire of wireNames) {
  test(wire + " checks the serialized batch and detects a missing result and a missing call", async () => {
    const body = await capture(wire, { model: "fixture", messages: buildRequestMessages([user("hello"), ...batch]) });
    checkBody(wire, body);
    const rows = (body.input ?? body.contents ?? body.messages) as Record<string, unknown>[];
    const without = (i: number) => ({ ...body, [body.input ? "input" : body.contents ? "contents" : "messages"]: rows.filter((_, n) => n !== i) });
    expect(() => checkBody(wire, without(1))).toThrow();
    expect(() => checkBody(wire, without(body.input ? 3 : 2))).toThrow();
  });
}

test("a turn cut keeps a mixed result with its calls and its prompt", async () => {
  const turn = [user("read"), ...batch];
  const plan = selectRetention([user("earlier"), { role: "assistant", content: "done" }, ...turn], { pairs: 1 });
  expect(plan.retained).toEqual(turn);
  for (const w of wireNames) await checked(w, { model: "fixture", messages: buildRequestMessages([user("summary"), ...plan.retained]) });
});

test("inside a long turn a split parallel batch is one round", async () => {
  const end: ProviderMessage[] = [...batch.slice(0, -1), { role: "tool", content: [result("b")] }];
  const plan = selectRetention([user("read"), call("old"), { role: "tool", content: [result("old")] }, ...end], { pairs: 1 });
  expect(plan.retained).toEqual(end);
  for (const w of wireNames) await checked(w, { model: "fixture", messages: buildRequestMessages([user("summary"), ...plan.retained]) });
});

test("an effort change never lands in the middle of a batch", () => {
  const messages = buildRequestMessages([user("one"), { ...call("b"), effort: "low" }, mixed, { role: "assistant", content: "done", effort: "high" }], undefined,
    { effort: { initial: "low", live: "high", accepts: () => true } });
  expect(messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "user", "assistant"]);
});
