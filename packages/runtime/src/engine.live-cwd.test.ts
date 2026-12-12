// A Bash call's live working folder -- the one an earlier call's `cd` carried to -- reaches the host in
// `canUseTool`'s `cwd` and in the PreToolUse hook's `tool_cwd`, through the real engine and the real Bash
// tool (sandbox off: this is about the folder, not the sandbox). Every other tool names none.
import { test, expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ControlRequestFrame, PermissionResult, RuntimeConfig } from "@waifucave/clover-agent-sdk";
import { createInMemoryChannel } from "./protocol/channel.ts";
import { runEngine, type Provider, type ProviderTurn } from "./engine.ts";

function scripted(turns: ProviderTurn[]): Provider {
  let i = 0;
  return { async generate() { return turns[Math.min(i++, turns.length - 1)]!; } };
}

interface Seen {
  permissions: Array<{ toolUseID: string; cwd?: string }>;
  preToolUse: Array<{ toolUseID?: string; toolCwd?: string }>;
}

async function runCalls(projectDir: string, calls: Array<{ id: string; name: string; input: Record<string, unknown> }>): Promise<Seen> {
  const { host, runtime } = createInMemoryChannel();
  const config: RuntimeConfig = {
    sessionId: "live-cwd",
    cwd: projectDir,
    model: "winter-test/echo",
    sandbox: { enabled: false },
    hooks: { PreToolUse: [{ hookCount: 1, source: "sdk" }] },
  };
  const turns: ProviderTurn[] = [...calls.map((c) => ({ kind: "tool_use" as const, calls: [c] })), { kind: "text", text: "done" }];
  const done = runEngine({ config, input: runtime.input, output: runtime.output, provider: scripted(turns) });
  host.output.write({ type: "user", text: "go" });
  host.output.write({ type: "control_request", requestId: "end", subtype: "end_input", payload: undefined });
  const seen: Seen = { permissions: [], preToolUse: [] };
  for await (const f of host.input) {
    if (f.type !== "control_request") continue;
    const cf = f as ControlRequestFrame;
    if (cf.subtype === "permission") {
      const p = cf.payload as { toolUseID: string; cwd?: string };
      seen.permissions.push({ toolUseID: p.toolUseID, ...(p.cwd !== undefined ? { cwd: p.cwd } : {}) });
      const allow: PermissionResult = { behavior: "allow" };
      host.output.write({ type: "control_response", requestId: cf.requestId, ok: true, payload: allow });
    } else if (cf.subtype === "hook") {
      const p = cf.payload as { event: string; toolUseID?: string; toolCwd?: string };
      if (p.event === "PreToolUse") seen.preToolUse.push({ ...(p.toolUseID !== undefined ? { toolUseID: p.toolUseID } : {}), ...(p.toolCwd !== undefined ? { toolCwd: p.toolCwd } : {}) });
      host.output.write({ type: "control_response", requestId: cf.requestId, ok: true, payload: {} });
    }
  }
  await done;
  return seen;
}

const withProject = async (body: (dir: string) => Promise<void>): Promise<void> => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "winter-live-cwd-")));
  try {
    mkdirSync(join(dir, "sub"));
    await body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test("after `cd sub` in one Bash call, the next call's canUseTool cwd and PreToolUse tool_cwd name sub, and the command runs there", () =>
  withProject(async (dir) => {
    const sub = join(dir, "sub");
    const seen = await runCalls(dir, [
      { id: "c1", name: "Bash", input: { command: "cd sub" } },
      { id: "c2", name: "Bash", input: { command: "touch ran-here.txt" } },
    ]);
    expect(seen.permissions.find((p) => p.toolUseID === "c2")?.cwd).toBe(sub);
    expect(seen.preToolUse.find((p) => p.toolUseID === "c2")?.toolCwd).toBe(sub);
    expect(existsSync(join(sub, "ran-here.txt"))).toBe(true);
    expect(existsSync(join(dir, "ran-here.txt"))).toBe(false);
  }));

test("a Bash call with no carried folder names the session folder", () =>
  withProject(async (dir) => {
    const seen = await runCalls(dir, [{ id: "c1", name: "Bash", input: { command: "touch first.txt" } }]);
    expect(seen.permissions.find((p) => p.toolUseID === "c1")?.cwd).toBe(dir);
    expect(seen.preToolUse.find((p) => p.toolUseID === "c1")?.toolCwd).toBe(dir);
  }));

test("a tool that is not a shell names no folder", () =>
  withProject(async (dir) => {
    const seen = await runCalls(dir, [{ id: "c1", name: "Write", input: { file_path: join(dir, "w.txt"), content: "x" } }]);
    expect(seen.permissions.find((p) => p.toolUseID === "c1")?.cwd).toBeUndefined();
    expect(seen.preToolUse.find((p) => p.toolUseID === "c1")?.toolCwd).toBeUndefined();
  }));

test("a round of [cd sub, pwd] runs pwd in sub, and pwd's tool_cwd names sub", () =>
  withProject(async (dir) => {
    const sub = join(dir, "sub");
    const { host, runtime } = createInMemoryChannel();
    const requests: unknown[][] = [];
    let i = 0;
    const turns: ProviderTurn[] = [
      { kind: "tool_use", calls: [{ id: "c1", name: "Bash", input: { command: "cd sub" } }, { id: "c2", name: "Bash", input: { command: "pwd" } }] },
      { kind: "text", text: "done" },
    ];
    const provider: Provider = { async generate(input) { requests.push([...input.messages]); return turns[Math.min(i++, turns.length - 1)]!; } };
    const config: RuntimeConfig = { sessionId: "live-cwd-round", cwd: dir, model: "winter-test/echo", sandbox: { enabled: false }, hooks: { PreToolUse: [{ hookCount: 1, source: "sdk" }] }, permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true };
    const done = runEngine({ config, input: runtime.input, output: runtime.output, provider });
    host.output.write({ type: "user", text: "go" });
    host.output.write({ type: "control_request", requestId: "end", subtype: "end_input", payload: undefined });
    const toolCwds = new Map<string, string | undefined>();
    for await (const f of host.input) {
      if (f.type !== "control_request" || (f as ControlRequestFrame).subtype !== "hook") continue;
      const cf = f as ControlRequestFrame;
      const p = cf.payload as { event: string; toolUseID?: string; toolCwd?: string };
      if (p.event === "PreToolUse" && p.toolUseID !== undefined) toolCwds.set(p.toolUseID, p.toolCwd);
      host.output.write({ type: "control_response", requestId: cf.requestId, ok: true, payload: {} });
    }
    await done;
    expect(toolCwds.get("c2")).toBe(sub);
    expect(JSON.stringify(requests[1])).toContain(sub);
  }));
