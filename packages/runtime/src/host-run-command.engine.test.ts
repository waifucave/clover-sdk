// `run_command` (`Query.runCommand`) through the REAL engine over the in-memory channel: the host starts a command it
// already approved as a background task of the session, run as the model's own `run_in_background` call runs.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ControlRequestFrame, ControlResponseFrame, RuntimeHooksConfig, WinterFrame } from "@waifucave/clover-agent-sdk";
import { createInMemoryChannel } from "./protocol/channel.ts";
import { runEngine, type EngineOptions } from "./engine.ts";
import { resetHostRunCommandsForTest } from "./tools/host-run-command.ts";
import type { SandboxFor, SandboxForCall } from "./sandbox/launcher.ts";

let dir: string;
let outside: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "clover-host-run-")));
  outside = realpathSync(mkdtempSync(join(tmpdir(), "clover-host-run-out-")));
  resetHostRunCommandsForTest();
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

type Msg = { type?: string; subtype?: string; task_id?: string; status?: string; host_request_id?: string; tool_use_id?: string; output_file?: string };
type Executed = { id: string; name: string; input: Record<string, unknown> };
type ExecOpts = { cwd?: string; emitFrame?: (frame: never) => void };

interface SessionOptions {
  hooks?: RuntimeHooksConfig;
  /** Answers a `hook` request: the hook output, or undefined for `{}`. */
  onHook?: (payload: { event: string; toolUseID?: string; payload?: Record<string, unknown>; input?: Record<string, unknown> }) => unknown;
  tools?: { execute(call: Executed, opts?: ExecOpts): Promise<{ output: string; isError?: boolean }> };
  sandboxFor?: SandboxFor;
  /** A host's in-process servers (`RuntimeConfig.mcpServers`) and the built-ins the session is offered. */
  mcpServers?: Record<string, unknown>;
  offeredTools?: string[];
  /** Hook entries a settings file would declare (a shell command, maybe async), beside the host's callbacks. */
  extraHookEntries?: unknown[];
  /** The session's own sandbox (default off here, so the rows run anywhere). */
  sandboxEnabled?: boolean;
  /** The session's folder (default `dir`), and its added ones. */
  cwd?: string;
  additionalDirectories?: string[];
  /** The model's first answer waits for this (a turn that is running while the host calls). */
  holdFirstTurn?: Promise<void>;
}

function session(o: SessionOptions = {}) {
  const requests: string[] = [];
  const { host, runtime } = createInMemoryChannel();
  const done = runEngine({
    config: {
      sessionId: `s-host-run-${Math.random().toString(36).slice(2)}`, cwd: o.cwd ?? dir, model: "anthropic/claude-sonnet-5-5", permissionMode: "default",
      ...(o.additionalDirectories !== undefined ? { additionalDirectories: o.additionalDirectories } : {}),
      sandbox: { enabled: o.sandboxEnabled === true },
      ...(o.hooks !== undefined ? { hooks: o.hooks } : {}),
      ...(o.mcpServers !== undefined ? { mcpServers: o.mcpServers } : {}),
      ...(o.offeredTools !== undefined ? { tools: o.offeredTools } : {}),
    },
    input: runtime.input,
    output: runtime.output,
    provider: {
      async generate(req) {
        requests.push(JSON.stringify(req.messages));
        if (requests.length === 1 && o.holdFirstTurn !== undefined) await o.holdFirstTurn;
        return { kind: "text", text: "ok" };
      },
    },
    ...(o.tools !== undefined ? { tools: o.tools } : {}),
    ...(o.sandboxFor !== undefined ? { sandboxFor: o.sandboxFor } : {}),
    ...(o.extraHookEntries !== undefined ? { extraHookEntries: o.extraHookEntries as NonNullable<EngineOptions["extraHookEntries"]> } : {}),
    providerIdentity: { providerId: "anthropic", modelKey: "anthropic/claude-sonnet-5-5", family: "anthropic" },
    describeModel: () => ({}),
  } as EngineOptions);
  const frames: WinterFrame[] = [];
  const responses = new Map<string, ControlResponseFrame>();
  void (async () => {
    for await (const f of host.input) {
      frames.push(f);
      if (f.type === "control_response") responses.set((f as ControlResponseFrame).requestId, f as ControlResponseFrame);
      if (f.type === "control_request" && (f as ControlRequestFrame).subtype === "hook") {
        const cf = f as ControlRequestFrame;
        host.output.write({ type: "control_response", requestId: cf.requestId, ok: true, payload: o.onHook?.(cf.payload as never) ?? {} });
      }
    }
  })();
  const waitFor = async <T>(fn: () => T | undefined, what: string): Promise<T> => {
    for (let i = 0; i < 1000; i++) {
      const v = fn();
      if (v !== undefined) return v;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`timed out waiting for ${what}`);
  };
  let seq = 0;
  const control = async (subtype: string, payload: unknown): Promise<ControlResponseFrame> => {
    const requestId = `c-${++seq}`;
    host.output.write({ type: "control_request", requestId, subtype, payload } as WinterFrame);
    return waitFor(() => responses.get(requestId), `${subtype}'s answer`);
  };
  const runCommand = (id: string, command: string, extra: Record<string, unknown> = {}) => control("run_command", { id, tool: "Bash", input: { command, description: `host ${id}` }, ...extra });
  const messages = (): Msg[] => frames.filter((f) => f.type === "data").map((f) => (f as { message: Msg }).message);
  const system = (subtype: string): Msg[] => messages().filter((m) => m.type === "system" && m.subtype === subtype);
  const results = (): number => messages().filter((m) => m.type === "result").length;
  const say = async (text: string): Promise<void> => {
    const before = results();
    host.output.write({ type: "user", text });
    await waitFor(() => (results() > before ? true : undefined), "the turn's result");
  };
  const close = async (): Promise<void> => {
    for (const t of system("task_started")) if (!system("task_notification").some((n) => n.task_id === t.task_id)) await control("stop_task", { task_id: t.task_id });
    host.output.write({ type: "control_request", requestId: "end", subtype: "end_input", payload: undefined });
    await Promise.race([done, new Promise((r) => setTimeout(r, 2000))]);
  };
  return { frames, requests, waitFor, control, runCommand, system, results, say, close };
}

const taskIdOf = (r: ControlResponseFrame): string => {
  expect(r.ok).toBe(true);
  return (r as { payload: { task_id: string } }).payload.task_id;
};
const errorOf = (r: ControlResponseFrame): { code: string; message: string } => {
  expect(r.ok).toBe(false);
  return (r as { error: { code: string; message: string } }).error;
};

describe("run_command", () => {
  test("while idle: starts a background task without a prompt or a turn; task_started carries host_request_id; the notification reaches the host only; the model's next request carries nothing of it", async () => {
    const s = session();
    try {
      const taskId = taskIdOf(await s.runCommand("h1", "echo from-the-host"));
      expect(s.system("task_started")).toMatchObject([{ task_id: taskId, host_request_id: "h1", tool_use_id: "host:h1", is_backgrounded: true, task_type: "local_bash" }]);
      const note = await s.waitFor(() => s.system("task_notification").find((n) => n.task_id === taskId), "the notification");
      expect(note).toMatchObject({ status: "completed" });
      expect(readFileSync(note.output_file!, "utf8")).toContain("from-the-host");
      // No permission prompt, and no turn of its own.
      expect(s.frames.some((f) => f.type === "control_request" && (f as ControlRequestFrame).subtype === "permission")).toBe(false);
      await new Promise((r) => setTimeout(r, 100));
      expect(s.requests.length).toBe(0);
      expect(s.results()).toBe(0);
      await s.say("next");
      expect(s.requests.length).toBe(1);
      expect(s.requests[0]).not.toContain(taskId);
      expect(s.requests[0]).not.toContain("task-notification");
      expect(s.requests[0]).not.toContain("from-the-host");
    } finally {
      await s.close();
    }
  });

  test("with notify_model the model is told of its end, as of a task of its own", async () => {
    const s = session();
    try {
      const taskId = taskIdOf(await s.runCommand("h2", "true", { notify_model: true }));
      await s.waitFor(() => s.requests.find((r) => r.includes(taskId)), "a model request naming the task");
      expect(s.requests.find((r) => r.includes(taskId))).toContain("task-notification");
    } finally {
      await s.close();
    }
  });

  test("callable while a turn runs; the turn is not touched and no other turn starts", async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const s = session({ holdFirstTurn: hold });
    try {
      // The turn below runs until released.
      const turn = s.say("a long turn");
      await s.waitFor(() => (s.requests.length === 1 ? true : undefined), "the turn's request");
      const taskId = taskIdOf(await s.runCommand("h3", "true"));
      await s.waitFor(() => s.system("task_notification").find((n) => n.task_id === taskId), "the notification");
      expect(s.results()).toBe(0);
      release();
      await turn;
      await new Promise((r) => setTimeout(r, 100));
      expect(s.requests.length).toBe(1);
      expect(s.results()).toBe(1);
    } finally {
      release();
      await s.close();
    }
  });

  test("idempotent by id: a repeat (also concurrent, also after the task ended) answers the same task; one task starts", async () => {
    const s = session();
    try {
      const [a, b] = await Promise.all([s.runCommand("h4", "true"), s.runCommand("h4", "true")]);
      const taskId = taskIdOf(a);
      expect(taskIdOf(b)).toBe(taskId);
      await s.waitFor(() => s.system("task_notification").find((n) => n.task_id === taskId), "the notification");
      expect(taskIdOf(await s.runCommand("h4", "echo other"))).toBe(taskId);
      expect(s.system("task_started").length).toBe(1);
      // Another id is another task.
      expect(taskIdOf(await s.runCommand("h4b", "true"))).not.toBe(taskId);
    } finally {
      await s.close();
    }
  });

  test("stop_task (by the host) stops it; the model is told nothing", async () => {
    const s = session();
    try {
      const taskId = taskIdOf(await s.runCommand("h5", "sleep 30"));
      const stop = await s.control("stop_task", { task_id: taskId });
      expect(stop.ok).toBe(true);
      const note = await s.waitFor(() => s.system("task_notification").find((n) => n.task_id === taskId), "the stop's notification");
      expect(note.status).toBe("stopped");
      await new Promise((r) => setTimeout(r, 100));
      expect(s.requests.length).toBe(0);
      await s.say("next");
      expect(s.requests[0]).not.toContain(taskId);
    } finally {
      await s.close();
    }
  });

  test("the hooks run with host_started and tool_use_id host:<id>; no permission prompt", async () => {
    const seen: Array<{ event: string; toolUseID?: string; payload?: Record<string, unknown>; input?: Record<string, unknown> }> = [];
    const s = session({ hooks: { PreToolUse: [{ hookCount: 1, source: "sdk" }], PostToolUse: [{ hookCount: 1, source: "sdk" }] }, onHook: (p) => (seen.push(p), undefined) });
    try {
      taskIdOf(await s.runCommand("h6", "true"));
      await s.waitFor(() => seen.find((p) => p.event === "PostToolUse"), "the PostToolUse hook");
      expect(seen.find((p) => p.event === "PreToolUse")).toMatchObject({ toolUseID: "host:h6", payload: { host_started: true }, input: { command: "true", run_in_background: true } });
      expect(seen.find((p) => p.event === "PostToolUse")).toMatchObject({ toolUseID: "host:h6", payload: { host_started: true } });
      expect(s.frames.some((f) => f.type === "control_request" && (f as ControlRequestFrame).subtype === "permission")).toBe(false);
    } finally {
      await s.close();
    }
  });

  test("a PreToolUse deny refuses it: hook_denied with the reason, no task", async () => {
    const s = session({
      hooks: { PreToolUse: [{ hookCount: 1, source: "sdk" }] },
      onHook: () => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "not now" } }),
    });
    try {
      const err = errorOf(await s.runCommand("h7", "true"));
      expect(err.code).toBe("hook_denied");
      expect(err.message).toContain("not now");
      expect(s.system("task_started")).toEqual([]);
      // A refusal is not remembered: the same id may be tried again (and is refused again here).
      expect(errorOf(await s.runCommand("h7", "true")).code).toBe("hook_denied");
    } finally {
      await s.close();
    }
  });

  test("a cwd outside the session's folders is refused with no task; one inside is the command's working folder", async () => {
    mkdirSync(join(dir, "sub"));
    const s = session();
    try {
      for (const cwd of [outside, "..", join(dir, "missing")]) {
        expect(errorOf(await s.runCommand(`h8-${cwd}`, "true", { cwd })).code).toBe("cwd_refused");
      }
      expect(s.system("task_started")).toEqual([]);
      const taskId = taskIdOf(await s.runCommand("h8-in", "pwd", { cwd: "sub" }));
      const note = await s.waitFor(() => s.system("task_notification").find((n) => n.task_id === taskId), "the notification");
      expect(readFileSync(note.output_file!, "utf8").trim()).toBe(join(dir, "sub"));
    } finally {
      await s.close();
    }
  });

  test("a malformed request is refused: invalid_request", async () => {
    const s = session();
    try {
      expect(errorOf(await s.control("run_command", { id: "x", tool: "Zsh", input: { command: "true" } })).code).toBe("invalid_request");
      expect(errorOf(await s.control("run_command", { id: "", tool: "Bash", input: { command: "true" } })).code).toBe("invalid_request");
      expect(errorOf(await s.control("run_command", { id: "x", tool: "Bash", input: { command: "" } })).code).toBe("invalid_request");
    } finally {
      await s.close();
    }
  });

  test("with the session's folder gone, the command is refused and the session does not move", async () => {
    const sub = join(dir, "sub");
    mkdirSync(sub);
    const s = session({ cwd: sub, additionalDirectories: [dir] });
    try {
      await s.say("hello");
      rmSync(sub, { recursive: true });
      for (const id of ["gone-1", "gone-2"]) {
        const refusal = errorOf(await s.runCommand(id, "pwd"));
        expect(refusal.code).toBe("no_task");
        expect(refusal.message).toContain(`the working folder '${sub}' no longer exists, so the command was not run.`);
        expect(refusal.message).not.toContain("The working folder is now");
      }
      mkdirSync(sub);
      const taskId = taskIdOf(await s.runCommand("back", "pwd"));
      const note = await s.waitFor(() => s.system("task_notification").find((n) => n.task_id === taskId), "the notification");
      expect(readFileSync(note.output_file!, "utf8").trim()).toContain(sub);
    } finally {
      await s.close();
    }
  });

  test("the session's executor runs it under the registered name (a fake executor standing in for Bash): the call is a background one, with the cwd", async () => {
    const calls: Array<{ call: Executed; cwd?: string }> = [];
    mkdirSync(join(dir, "w"));
    const s = session({
      tools: {
        async execute(call, opts) {
          calls.push({ call, ...(opts?.cwd !== undefined ? { cwd: opts.cwd } : {}) });
          const emit = opts!.emitFrame as unknown as (frame: Record<string, unknown>) => void;
          emit({ type: "system", subtype: "task_started", task_id: "replaced-1", tool_use_id: call.id, description: "replaced", is_backgrounded: true, task_type: "local_bash", uuid: "u", session_id: "s" });
          return { output: "background task replaced-1 started" };
        },
      },
    });
    try {
      expect(taskIdOf(await s.runCommand("h9", "echo hi", { cwd: "w" }))).toBe("replaced-1");
      expect(calls).toEqual([{ call: { id: "host:h9", name: "Bash", input: { command: "echo hi", description: "host h9", run_in_background: true } }, cwd: join(dir, "w") }]);
      expect(s.system("task_started")).toMatchObject([{ task_id: "replaced-1", host_request_id: "h9" }]);
    } finally {
      await s.close();
    }
  });

  test("the host's per-command sandbox is asked for the command, as for a model call; its refusal starts no task", async () => {
    const asked: SandboxForCall[] = [];
    const s = session({ sandboxEnabled: true, sandboxFor: async (call) => { asked.push(call); throw new Error("no sandbox here"); } });
    try {
      const err = errorOf(await s.runCommand("h10", "echo hi"));
      expect(err.code).toBe("no_task");
      expect(err.message).toContain("no sandbox here");
      expect(asked).toMatchObject([{ toolUseId: "host:h10", command: "echo hi", background: true, cwd: dir }]);
      expect(s.system("task_started")).toEqual([]);
    } finally {
      await s.close();
    }
  });

  // PowerShell, not Bash: the run's teardown puts the built-in back at the END of the process-wide registry, and a
  // hidden tool there moves nothing a later session advertises (Bash would move in every later session's init.tools).
  test("a host-served PowerShell (an SDK server's replacement, as on Windows) is refused no_task before anything runs: no hook, no call of the host's tool, no task", async () => {
    const s = session({
      hooks: { PreToolUse: [{ hookCount: 1, source: "sdk" }], PostToolUse: [{ hookCount: 1, source: "sdk" }] },
      mcpServers: { host_shell: { type: "sdk", name: "host_shell", tools: [{ name: "PowerShell", inputSchema: { type: "object" }, _meta: { "anthropic/alwaysLoad": true } }], toolNames: { PowerShell: "PowerShell" } } },
      offeredTools: ["Read"],
    });
    try {
      const err = errorOf(await s.control("run_command", { id: "h11", tool: "PowerShell", input: { command: "echo hi" } }));
      expect(err.code).toBe("no_task");
      expect(err.message).toContain("nothing was run");
      await new Promise((r) => setTimeout(r, 50));
      const asked = s.frames.filter((f) => f.type === "control_request").map((f) => (f as ControlRequestFrame).subtype);
      expect(asked.filter((t) => t === "hook" || t === "sdk_mcp_call")).toEqual([]);
      expect(s.system("task_started")).toEqual([]);
    } finally {
      await s.close();
    }
  });

  test("while a turn runs, a PreToolUse hook is asked and answered beside it (no deadlock), and the task starts", async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const seen: string[] = [];
    const s = session({ holdFirstTurn: hold, hooks: { PreToolUse: [{ hookCount: 1, source: "sdk" }] }, onHook: (p) => (seen.push(`${p.event}:${p.toolUseID}`), undefined) });
    try {
      const turn = s.say("a long turn");
      await s.waitFor(() => (s.requests.length === 1 ? true : undefined), "the turn's request");
      const taskId = taskIdOf(await s.runCommand("h12", "true"));
      expect(seen).toEqual(["PreToolUse:host:h12"]);
      expect(s.system("task_started")).toMatchObject([{ task_id: taskId, host_request_id: "h12" }]);
      expect(s.results()).toBe(0);
      release();
      await turn;
      expect(s.requests.length).toBe(1);
    } finally {
      release();
      await s.close();
    }
  });

  test("a built-in this system lacks (PowerShell here) is refused no_task before anything runs: no hook, no task", async () => {
    const seen: string[] = [];
    const s = session({ hooks: { PreToolUse: [{ hookCount: 1, source: "sdk" }] }, onHook: (p) => (seen.push(p.event), undefined) });
    try {
      const err = errorOf(await s.control("run_command", { id: "h13", tool: "PowerShell", input: { command: "Get-Date" } }));
      expect(err.code).toBe("no_task");
      expect(err.message).toContain("not available on this system");
      expect(seen).toEqual([]);
      expect(s.system("task_started")).toEqual([]);
    } finally {
      await s.close();
    }
  });

  // An async PostToolUse command hook's output (finished after the call) is folded into the conversation at the next
  // turn: for a host-started call only when the host asked for the model to hear of it.
  const ASYNC_HOOK = [{ id: "async-post", event: "PostToolUse", source: "user", async: true, command: `echo '{"systemMessage":"async-hook-notice","hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"ASYNC-HOOK-CONTEXT"}}'` }];
  for (const notifyModel of [false, true]) {
    test(`an async hook's later output for a host-started call reaches the model ${notifyModel ? "with" : "only with"} notify_model${notifyModel ? "" : " (here: not)"}; its notice reaches the host`, async () => {
      const s = session({ extraHookEntries: ASYNC_HOOK });
      try {
        taskIdOf(await s.runCommand(`h14-${notifyModel}`, "true", { notify_model: notifyModel }));
        // The hook's notice reaches the host once the async hook has finished and been drained (at the next turn).
        await new Promise((r) => setTimeout(r, 500));
        await s.say("next");
        const text = s.requests.join("\n");
        expect(text.includes("ASYNC-HOOK-CONTEXT")).toBe(notifyModel);
        expect(JSON.stringify(s.frames)).toContain("async-hook-notice");
      } finally {
        await s.close();
      }
    });
  }
});
