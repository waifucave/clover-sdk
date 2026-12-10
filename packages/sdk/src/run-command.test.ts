// `Query.runCommand()` through the WRAPPER, against the real engine over the in-memory process (the `stopTask()` tests'
// pattern): the host starts a command it already approved as a background task of the session; its hooks see
// `host_started`; a hook's deny and a refused cwd reject typed; `stopTask` stops it.
import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query, type Query } from "./query.ts";
import { WinterRpcError } from "./errors.ts";
import type { HookInput } from "./permissions/types.ts";
import { inMemoryProcess } from "@waifucave/clover-agent-runtime/testing";
import type { Provider } from "@waifucave/clover-agent-runtime";

type Frame = { type: string; subtype?: string; task_id?: string; status?: string; host_request_id?: string };
type HookCallback = (input: HookInput) => Promise<Record<string, unknown>>;

/** One idle session (its first turn answered), drained in the background so the test may await control requests. */
function session(hooks?: { pre?: HookCallback; post?: HookCallback }) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "clover-run-command-")));
  const requests: string[] = [];
  const provider: Provider = {
    async generate(req) {
      requests.push(JSON.stringify(req));
      return { kind: "text", text: "ok" };
    },
  };
  let end!: () => void;
  const endGate = new Promise<void>((resolve) => (end = resolve));
  async function* prompt() {
    yield "hello";
    await endGate;
  }
  const q: Query = query({
    prompt: prompt(),
    options: {
      cwd,
      model: "winter-test/echo",
      allowedTools: ["Bash"],
      sandbox: { enabled: false },
      spawnClaudeCodeProcess: (opts) => inMemoryProcess(opts.args, provider),
      ...(hooks !== undefined
        ? {
            hooks: {
              ...(hooks.pre !== undefined ? { PreToolUse: [{ matcher: "Bash", hooks: [hooks.pre] }] } : {}),
              ...(hooks.post !== undefined ? { PostToolUse: [{ matcher: "Bash", hooks: [hooks.post] }] } : {}),
            },
          }
        : {}),
    },
  });
  const frames: Frame[] = [];
  const done = (async () => {
    for await (const msg of q) frames.push(msg as Frame);
  })();
  const waitFor = async <T>(fn: () => T | undefined, what: string): Promise<T> => {
    for (let i = 0; i < 400; i++) {
      const v = fn();
      if (v !== undefined) return v;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`timed out waiting for ${what}`);
  };
  const system = (subtype: string) => frames.filter((f) => f.type === "system" && f.subtype === subtype);
  const close = async () => {
    for (const t of system("task_started")) await q.stopTask!(t.task_id!).catch(() => {});
    end();
    await done;
    rmSync(cwd, { recursive: true, force: true });
  };
  return { q, cwd, frames, requests, waitFor, system, close };
}

test("runCommand(): starts the host's command as a background task; task_started carries host_request_id; no turn; a repeat id answers the same task", async () => {
  const s = session();
  try {
    await s.waitFor(() => s.frames.find((f) => f.type === "result"), "the first turn");
    const { taskId } = await s.q.runCommand!({ id: "r1", tool: "Bash", input: { command: "echo hi", description: "say hi" } });
    expect(s.system("task_started")).toMatchObject([{ task_id: taskId, host_request_id: "r1" }]);
    await s.waitFor(() => s.system("task_notification").find((f) => f.task_id === taskId), "the notification");
    expect(await s.q.runCommand!({ id: "r1", tool: "Bash", input: { command: "echo hi" } })).toEqual({ taskId });
    await new Promise((r) => setTimeout(r, 100));
    expect(s.requests.length).toBe(1);
    expect(s.frames.filter((f) => f.type === "result").length).toBe(1);
  } finally {
    await s.close();
  }
});

test("runCommand(): the hooks see host_started and tool_use_id host:<id>; a PreToolUse deny rejects `hook_denied` and starts nothing", async () => {
  const seen: HookInput[] = [];
  let deny = false;
  const s = session({
    pre: async (input) => {
      seen.push(input);
      return deny ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "not this one" } } : {};
    },
    post: async (input) => (seen.push(input), {}),
  });
  try {
    await s.waitFor(() => s.frames.find((f) => f.type === "result"), "the first turn");
    await s.q.runCommand!({ id: "r2", tool: "Bash", input: { command: "true" } });
    await s.waitFor(() => seen.find((i) => i.hook_event_name === "PostToolUse"), "the PostToolUse hook");
    expect(seen.find((i) => i.hook_event_name === "PreToolUse")).toMatchObject({ host_started: true, tool_use_id: "host:r2", tool_name: "Bash", tool_input: { command: "true", run_in_background: true } });
    expect(seen.find((i) => i.hook_event_name === "PostToolUse")).toMatchObject({ host_started: true, tool_use_id: "host:r2" });
    deny = true;
    const err = await s.q.runCommand!({ id: "r3", tool: "Bash", input: { command: "true" } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WinterRpcError);
    expect((err as WinterRpcError).code).toBe("hook_denied");
    expect((err as Error).message).toContain("not this one");
    expect(s.system("task_started").length).toBe(1);
  } finally {
    await s.close();
  }
});

test("runCommand(): a cwd outside the session's folders rejects `cwd_refused`; stopTask() stops a running one", async () => {
  const s = session();
  try {
    await s.waitFor(() => s.frames.find((f) => f.type === "result"), "the first turn");
    const err = await s.q.runCommand!({ id: "r4", tool: "Bash", input: { command: "true" }, cwd: tmpdir() }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WinterRpcError);
    expect((err as WinterRpcError).code).toBe("cwd_refused");
    expect(s.system("task_started")).toEqual([]);
    const { taskId } = await s.q.runCommand!({ id: "r5", tool: "Bash", input: { command: "sleep 30" }, cwd: s.cwd });
    expect(await s.q.stopTask!(taskId)).toMatchObject({ taskId, taskType: "local_bash" });
    await s.waitFor(() => s.system("task_notification").find((f) => f.task_id === taskId), "the stop's notification");
    expect(s.system("task_notification").find((f) => f.task_id === taskId)?.status).toBe("stopped");
  } finally {
    await s.close();
  }
});
