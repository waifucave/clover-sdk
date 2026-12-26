import { expect, test } from "bun:test";
import type { ProviderMessageLike } from "@waifucave/clover-provider-runtime";
import { rebuildProviderHistory, type DialectEntry } from "../store/resume.ts";
import { buildRequestMessages } from "../context/request-layout.ts";
import { capture, checkBody, checked, wireContext, wireNames } from "./history-check.test-support.ts";

const call = (id: string, name = "Read") => ({ type: "tool_use" as const, id, name, input: {} });
const result = (tool_use_id: string, content: string) => ({ type: "tool_result" as const, tool_use_id, content });
const damaged: ProviderMessageLike[] = [
  { role: "user", content: "begin" },
  { role: "assistant", content: [call("private_a"), call("private_b", "Write")] },
  { role: "tool", content: [result("private_b", "real output"), result("private_b", "duplicate")] },
  { role: "user", content: [result("stray", "orphan"), { type: "text", text: "keep me" }] },
  { role: "assistant", content: [call("private_a")] },
  { role: "user", content: "next" },
];

test("a note on the first reply of a split batch does not replace the second reply with an interruption", async () => {
  const entries: DialectEntry[] = [
    { type: "user", uuid: "u", parentUuid: null, message: { role: "user", content: "begin" } },
    { type: "assistant", uuid: "a", parentUuid: "u", message: { role: "assistant", content: [call("a"), call("b", "Write")] } },
    { type: "user", uuid: "r1", parentUuid: "a", message: { role: "user", content: [result("a", "first"), { type: "text", text: "note" }] } },
    { type: "user", uuid: "r2", parentUuid: "r1", message: { role: "user", content: [result("b", "already saved")] } },
  ];
  const restored = rebuildProviderHistory(entries);
  expect(restored.uuids).toEqual(["u", "a", "r1", "r2"]);
  const messages = buildRequestMessages(restored.messages);
  for (const w of wireNames) {
    const body = await checked(w, { model: "fixture", messages });
    expect(JSON.stringify(body)).toContain("already saved");
    expect(JSON.stringify(body)).toContain("note");
    expect(JSON.stringify(body)).not.toContain("[interrupted]");
  }
});
for (const wire of wireNames) {
  test(wire + " repairs incomplete rounds on the request copy and logs only repair kinds", async () => {
    const before = structuredClone(damaged);
    const logs: { kind: string; providerId: string }[] = [];
    const body = await capture(wire, { model: "fixture", messages: damaged }, wireContext(wire, logs));
    checkBody(wire, body);
    expect(damaged).toEqual(before);
    const text = JSON.stringify(body);
    expect(text).toContain("real output");
    expect(text).toContain("keep me");
    expect(text).not.toMatch(/duplicate|orphan/);
    expect(text.match(/\[interrupted\]/g)).toHaveLength(2);
    expect(logs.map((l) => l.kind)).toContain("provider.request.unanswered-call");
    expect(logs.map((l) => l.kind)).toContain("provider.request.unmatched-result");
    expect(JSON.stringify(logs)).not.toMatch(/private_|output|duplicate|orphan|stray|keep me/);
  });
}

test("reopening removes only the extra results, even outside a compaction", () => {
  const entries = damaged.map((m, i): DialectEntry => {
    const role = m.role === "assistant" ? "assistant" : "user";
    return { type: role, uuid: String(i), parentUuid: i ? String(i - 1) : null, message: { role, content: m.content } };
  });
  const rebuilt = rebuildProviderHistory(entries);
  expect(JSON.stringify(rebuilt.messages)).not.toMatch(/duplicate|orphan/);
  expect(JSON.stringify(rebuilt.messages)).toContain("real output");
  expect(JSON.stringify(rebuilt.messages)).toContain("keep me");
  expect(rebuilt.uuids).toEqual(["0", "1", "2", "3", "4", "5"]);
});

test("foreign call IDs remain distinct and paired on a switch to Messages or Converse and back", async () => {
  const ids = ["functions.Read:0", "functions/Read:0", "a".repeat(90), "b".repeat(64), "native_1"];
  const messages: ProviderMessageLike[] = [
    { role: "user", content: "begin" },
    { role: "assistant", content: ids.map((id) => call(id)) },
    { role: "tool", content: ids.map((id, i) => result(id, String(i))) },
  ];
  const req = { model: "fixture", messages };
  const original = await capture("responses", req);
  for (const w of ["messages", "bedrock"] as const) {
    const body = await capture(w, req);
    checkBody(w, body);
    expect(await capture(w, structuredClone(req))).toEqual(body);
    expect(JSON.stringify(body)).toContain("native_1");
    expect(JSON.stringify(body)).toContain("b".repeat(64));
    expect(JSON.stringify(body)).not.toContain("functions/Read:0");
    expect(await capture("responses", req)).toEqual(original);
  }
  const ctx = wireContext("chat");
  ctx.connection.providerId = "mistral";
  messages[1]!.origin = { providerId: "openai", modelKey: "openai/fixture", family: "openai" };
  const body = await capture("chat", req, ctx);
  checkBody("chat", body);
  const calls = (body.messages as { tool_calls: { id: string }[] }[])[1]!.tool_calls;
  for (const c of calls) expect(c.id).toMatch(/^[a-zA-Z0-9]{9}$/);
  expect(new Set(calls.map((c) => c.id)).size).toBe(ids.length);
});
