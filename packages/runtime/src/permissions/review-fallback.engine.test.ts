import { expect, test } from "bun:test";
import type { ControlRequestFrame, ProtocolSdkMessage, RuntimeConfig } from "@waifucave/clover-agent-sdk";
import { ProviderTurnError, runEngine, type ProviderRequest, type ProviderTurn } from "../engine.ts";
import { createInMemoryChannel } from "../protocol/channel.ts";
import { createModelClassifier } from "../provider/classifier/model-classifier.ts";
import { CLASSIFIER_TOOL_NAME } from "../provider/classifier/verdict-schema.ts";
import type { AutoAuditRecord } from "./auto/engine.ts";
import "../provider/mock.ts";

type Review = "offline" | "billing" | "timeout" | "refusal" | "allow" | "deny" | "unresolved";
async function exercise(review: Review, answer: "yes" | "no" | "unhandled", options: {
  mode?: RuntimeConfig["permissionMode"]; repeat?: boolean; recover?: boolean; resendMode?: boolean; hook?: "allow" | "deny"; turns?: number;
} = {}) {
  const { host, runtime } = createInMemoryChannel();
  const requests: ProviderRequest[] = [], prompts: Array<{ decisionReason: string; toolUseID: string }> = [];
  const executions: string[] = [], audit: AutoAuditRecord[] = [], results: ProtocolSdkMessage[] = [];
  let reviews = 0;
  const classifier = createModelClassifier({ model: "review", timeoutMs: 30, provider: {
    async generate(): Promise<ProviderTurn> {
      reviews++;
      if (options.recover && reviews > 1) return { kind: "tool_use", calls: [{ id: "v", name: CLASSIFIER_TOOL_NAME, input: { verdict: "allow" } }] };
      if (review === "timeout") return new Promise(() => {});
      if (review === "offline" || review === "billing") throw new ProviderTurnError("fixture detail", { code: review === "offline" ? "network" : "billing" });
      if (review === "refusal") return { kind: "text", text: "fixture detail", stopReason: "refusal" };
      return { kind: "tool_use", calls: [{ id: "v", name: CLASSIFIER_TOOL_NAME, input: { verdict: review } }] };
    },
  } });
  const done = runEngine({
    config: {
      sessionId: "review-fallback", cwd: process.cwd(), model: "fixture", persistSession: false,
      permissionMode: options.mode ?? "auto", autoClassifier: { model: "fixture/review" },
      ...(options.hook ? { hooks: { PermissionRequest: [{ hookCount: 1, source: "sdk" as const }] } } : {}),
    },
    input: runtime.input, output: runtime.output,
    ...(review === "unresolved" ? {} : { classifier }),
    autoAudit: { record(entry) { audit.push(entry); } },
    provider: { async generate(req) {
      requests.push(req);
      if (requests.length % 2 === 0) return { kind: "text", text: "done" };
      const ids = options.repeat ? ["a", "b"] : ["a"];
      return { kind: "tool_use", calls: ids.map(id => ({ id, name: "Bash", input: { command: "npm test" } })) };
    } },
    tools: { async execute(call) { executions.push(call.id); return { output: "ok" }; } },
  });
  host.output.write({ type: "user", text: "test" });
  for await (const frame of host.input) {
    if (frame.type === "control_request") {
      const { requestId, subtype, payload } = frame as ControlRequestFrame;
      if (subtype === "hook") {
        host.output.write({ type: "control_response", requestId, ok: true, payload: {
          hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: options.hook, message: "hook declined" } },
        } });
      } else {
        expect(subtype).toBe("permission");
        prompts.push(payload as typeof prompts[number]);
        if (options.resendMode && prompts.length === 1) {
          host.output.write({ type: "control_request", requestId: "same", subtype: "set_permission_mode", payload: "auto" });
        }
        host.output.write(answer === "unhandled"
          ? { type: "control_response", requestId, ok: false, error: { code: "unhandled", message: "no handler" } }
          : { type: "control_response", requestId, ok: true, payload: answer === "yes" ? { behavior: "allow" } : { behavior: "deny", message: "not now" } });
      }
    }
    if (frame.type === "data" && (frame.message as ProtocolSdkMessage).type === "result") {
      results.push(frame.message as ProtocolSdkMessage);
      if (results.length < (options.turns ?? 1)) host.output.write({ type: "user", text: "test again" });
      else host.output.write({ type: "control_request", requestId: "end", subtype: "end_input", payload: undefined });
    }
  }
  await done;
  const tools = requests[1]?.messages.find(m => m.role === "tool")?.content;
  return { reviews, prompts, executions, tools, audit, results };
}

for (const reason of ["offline", "billing", "timeout", "refusal", "unresolved"] as const) {
  test(reason + " review asks once and only an approval runs the command", async () => {
    const yes = await exercise(reason, "yes");
    expect(yes.prompts).toMatchObject([{ toolUseID: "a", decisionReason: expect.stringContaining("review") }]);
    expect(yes.prompts).toHaveLength(1);
    expect(yes.executions).toEqual(["a"]);
    expect(yes.audit.some(r => r.type === "permission_denied")).toBe(false);
    const no = await exercise(reason, "no");
    expect(no.prompts).toHaveLength(1);
    expect(no.executions).toEqual([]);
    expect(no.tools).toMatchObject([{ denied: true, content: "not now" }]);
    const absent = await exercise(reason, "unhandled");
    expect(absent.executions).toEqual([]);
    expect(absent.tools).toMatchObject([{ denied: true, content: expect.stringContaining("approval") }]);
    expect(JSON.stringify([absent.prompts, absent.tools])).not.toContain("fixture detail");
    expect(absent.audit.filter(r => r.type === "permission_denied")).toHaveLength(1);
  });
}

test("a repeat in the same turn never reuses a person's approval or asks twice", async () => {
  const run = await exercise("offline", "yes", { repeat: true, turns: 2 });
  expect(run.prompts).toHaveLength(2);
  expect(run.reviews).toBe(4);
  expect(run.executions).toEqual(["a", "a"]);
  expect(run.tools).toMatchObject([{ content: "ok" }, { denied: true }]);
});

test("a recovered reviewer can decide a later command after a timeout", async () => {
  const run = await exercise("timeout", "yes", { repeat: true, recover: true });
  expect(run.prompts).toHaveLength(1);
  expect(run.executions).toEqual(["a", "b"]);
  expect(run.reviews).toBe(2);
});

test("resending the current mode while a card is open preserves the answer", async () => {
  const run = await exercise("offline", "yes", { resendMode: true });
  expect(run.prompts).toHaveLength(1);
  expect(run.executions).toEqual(["a"]);
});

test("a declined command and its declined repeat never claim that either ran", async () => {
  const run = await exercise("offline", "no", { repeat: true });
  expect(run.executions).toEqual([]);
  expect(run.prompts).toHaveLength(1);
  expect(run.tools).toMatchObject([{ denied: true }, { denied: true, content: expect.stringContaining("did not run.") }]);
});

test("a hook can refuse the action but cannot substitute for the person's approval", async () => {
  const yes = await exercise("offline", "no", { hook: "allow" });
  expect(yes.prompts).toHaveLength(1);
  expect(yes.executions).toEqual([]);
  const no = await exercise("offline", "yes", { hook: "deny" });
  expect(no.prompts).toHaveLength(0);
  expect(no.executions).toEqual([]);
});

test("a real verdict stays final and dontAsk never asks for review or approval", async () => {
  for (const verdict of ["allow", "deny"] as const) {
    const run = await exercise(verdict, "yes");
    expect(run.prompts).toHaveLength(0);
    expect(run.executions).toEqual(verdict === "allow" ? ["a"] : []);
  }
  const quiet = await exercise("offline", "yes", { mode: "dontAsk" });
  expect(quiet.reviews).toBe(0);
  expect(quiet.prompts).toHaveLength(0);
  expect(quiet.executions).toEqual([]);
});
