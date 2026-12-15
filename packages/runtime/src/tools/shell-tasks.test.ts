// The shell kit (shell-tasks.ts): the runtime's command tools outside a session -- one process table with the runtime's
// own Bash, background tasks and write_stdin.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "../sandbox/spawn.ts";
import "./impl/index.ts";
import { bashExecutor } from "./impl/bash.ts";
import { writeStdinExecutor } from "./impl/write-stdin.ts";
import { getTask, listRunningTasks, resetBackgroundTaskRuntimeForTest, stopSessionShellTasks } from "./impl/background-task-runtime.ts";
import { configureBackgroundTaskRoot, resetBackgroundTaskRootForTest } from "./background-tasks.ts";
import { createSessionReadState } from "./read-state.ts";
import { createShellTasks, ShellTaskError, shellKitCountForTest, stopAllShellTasks, type ShellTaskNotice, type ShellTasks } from "./shell-tasks.ts";
import type { ToolExecutionContext } from "./registry.ts";

const dir = () => realpathSync(mkdtempSync(join(tmpdir(), "shell-kit-")));
// The sandbox is off in these rows so they run on every platform; the kit adds no fence of its own.
const settings = { enabled: false };
const sessions: string[] = [];

function kit(extra: Pick<Parameters<typeof createShellTasks>[0], "spawner" | "maxStreamedBytes"> = {}): { kit: ShellTasks; notices: ShellTaskNotice[]; sessionId: string; cwd: string } {
  const notices: ShellTaskNotice[] = [];
  const sessionId = `kit-${sessions.length}`;
  sessions.push(sessionId);
  const cwd = dir();
  return { kit: createShellTasks({ cwd, outputDir: dir(), sessionId, sandboxSettings: settings, notify: (n) => notices.push(n), ...extra }), notices, sessionId, cwd };
}

const until = async (ok: () => boolean, ms = 8_000) => {
  for (let i = 0; i < ms / 20 && !ok(); i++) await Bun.sleep(20);
  return ok();
};

beforeEach(() => {
  resetBackgroundTaskRuntimeForTest();
  resetBackgroundTaskRootForTest();
});
afterEach(() => {
  for (const id of sessions.splice(0)) stopSessionShellTasks({ sessionId: id });
  stopSessionShellTasks({ sessionId: "runtime-s" });
  resetBackgroundTaskRuntimeForTest();
  resetBackgroundTaskRootForTest();
});

describe("the shell kit, standalone", () => {
  test("a foreground command: output, exit code (non-zero is a result) and wall time", async () => {
    const { kit: k } = kit();
    const done = await k.exec_command({ cmd: "echo hi; exit 3" });
    expect(done).toMatchObject({ exit_code: 3 });
    expect((done as { output: string }).output).toContain("hi");
    expect(typeof (done as { wall_time_seconds: number }).wall_time_seconds).toBe("number");
  });

  test("workdir runs the command in that folder and does not move the kit's folder", async () => {
    const { kit: k, cwd } = kit();
    await Bun.write(join(cwd, "sub", "f"), "x");
    const done = (await k.exec_command({ cmd: "pwd", workdir: "sub" })) as { output: string };
    expect(done.output).toContain(join(cwd, "sub"));
    const again = ((await k.exec_command({ cmd: "pwd" })) as { output: string }).output;
    expect(again).toContain(cwd);
    expect(again).not.toContain(join(cwd, "sub"));
  });

  test("a refused command throws the runtime's own line and nothing runs", async () => {
    const { kit: k } = kit();
    await expect(k.exec_command({ cmd: "pwd", workdir: dir() })).rejects.toThrow("was refused");
    await expect(k.exec_command({ cmd: "pwd", workdir: "nope" })).rejects.toBeInstanceOf(ShellTaskError);
  });

  test("a background command returns at once, is listed while it runs, and its end is notified once", async () => {
    const { kit: k, notices } = kit();
    const started = (await k.exec_command({ cmd: "echo a; sleep 0.4; echo b", run_in_background: true })) as { task_id: string; output_file: string };
    expect(started.task_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(k.list().map((t) => t.task_id)).toEqual([started.task_id]);
    expect(k.list()[0]!.interactive).toBe(true);
    expect(await until(() => notices.length > 0)).toBe(true);
    expect(notices).toEqual([{ task_id: started.task_id, status: "completed", summary: expect.stringContaining("completed"), output_file: started.output_file }]);
    expect(await until(() => readFileSync(started.output_file, "utf8") === "a\nb\n")).toBe(true); // the file is flushed just after the notice
    expect(k.list()).toEqual([]);
  });

  test("write_stdin answers a prompt, and eof lets a command like sort finish", async () => {
    const { kit: k, notices } = kit();
    const loop = (await k.exec_command({ cmd: `while read l; do echo "got:$l"; done`, run_in_background: true })) as { task_id: string };
    expect(await k.write_stdin({ task_id: loop.task_id, chars: "hello\n" })).toEqual({ output: "got:hello\n", running: true, status: "running" });
    expect(k.stop(loop.task_id)).toBe(true);
    const sorter = (await k.exec_command({ cmd: "sort", run_in_background: true })) as { task_id: string };
    expect(await k.write_stdin({ task_id: sorter.task_id, chars: "b\na\n", eof: true })).toEqual({ output: "a\nb\n", running: false, status: "completed" });
    expect(notices.map((n) => n.status).sort()).toEqual(["completed", "stopped"]);
    await expect(k.write_stdin({ task_id: sorter.task_id, chars: "late\n" })).rejects.toThrow("has finished");
    await expect(k.write_stdin({ task_id: "nope" })).rejects.toThrow("no background command with id nope");
  });

  test("stop ends a running background command, notifies it as stopped, and refuses a second stop", async () => {
    const { kit: k, notices } = kit();
    const started = (await k.exec_command({ cmd: "sleep 30", run_in_background: true })) as { task_id: string };
    expect(k.stop(started.task_id)).toBe(true);
    expect(notices.map((n) => n.status)).toEqual(["stopped"]);
    expect(k.stop(started.task_id)).toBe(false);
    expect(k.stop("unknown")).toBe(false);
  });

  test("the spawner is the caller's when it passes one", async () => {
    let calls = 0;
    const { kit: k } = kit({ spawner: (o) => { calls++; return runCommand(o); } });
    await k.exec_command({ cmd: "true" });
    expect(calls).toBe(1);
  });
});

describe("one process table with the runtime's own tools", () => {
  function runtimeCtx(sessionId: string): ToolExecutionContext {
    const cwd = dir();
    const root = dir();
    configureBackgroundTaskRoot(() => ({ root, scratchpad: join(root, "scratchpad"), tasks: join(root, "tasks") }));
    return {
      cwd,
      home: "/home/test",
      sessionId,
      readState: createSessionReadState({ cwd }),
      emitFrame: () => {},
      permissions: { probeReadAccess: () => "silent" },
      tempDir: dir(),
      sandboxSettings: settings,
      session: { setCwd() {}, addBoundedRoot() {}, removeBoundedRoot() {}, setPermissionMode() {}, getBoundedRoots: () => [cwd], getPermissionMode: () => "default", getSessionRoot: () => cwd, setSessionRoot() {} },
    };
  }

  test("a kit task and a runtime Bash task are rows of the same table; each owner sees only its own", async () => {
    const { kit: k, sessionId } = kit();
    const mine = (await k.exec_command({ cmd: "sleep 30", run_in_background: true })) as { task_id: string };
    const ctx = runtimeCtx("runtime-s");
    const theirs = /background task ([0-9a-f-]{36}) started/.exec((await bashExecutor.execute({ command: "sleep 30", run_in_background: true }, ctx)).output)![1]!;
    expect(getTask(mine.task_id)?.emitter?.sessionId).toBe(sessionId);
    expect(getTask(theirs)?.emitter?.sessionId).toBe("runtime-s");
    expect(listRunningTasks().map((t) => t.taskId).sort()).toEqual([mine.task_id, theirs].sort());
    expect(k.list().map((t) => t.task_id)).toEqual([mine.task_id]);
    expect(k.stop(theirs)).toBe(false);
    expect(getTask(theirs)?.status).toBe("running");
  });

  test("the runtime's write_stdin tool and the kit give the same answer for the same task", async () => {
    const { kit: k, sessionId } = kit();
    const started = (await k.exec_command({ cmd: `while read l; do echo "got:$l"; done`, run_in_background: true })) as { task_id: string };
    const viaTool = await writeStdinExecutor.execute({ task_id: started.task_id, chars: "one\n" }, { ...runtimeCtx(sessionId), sessionId });
    expect(JSON.parse(viaTool.output)).toEqual({ output: "got:one\n", running: true, status: "running" });
    expect(await k.write_stdin({ task_id: started.task_id, chars: "two\n" })).toEqual({ output: "got:two\n", running: true, status: "running" });
  });
});

describe("a remote run fed through onOutput", () => {
  test("its output lands in the task's file, write_stdin reads it back and sends input through writeInput, and its end is notified", async () => {
    const { kit: k, notices } = kit();
    const sent: Array<[string, boolean]> = [];
    const remote = k.remote({
      command: "remote prompt",
      writeInput: (data, eof) => {
        sent.push([data, eof]);
        if (data.length > 0) setTimeout(() => remote.onOutput(`echo:${data}`, "stdout"), 30);
      },
    });
    remote.onOutput("ready\n", "stdout");
    expect(await until(() => readFileSync(remote.output_file, "utf8") === "ready\n")).toBe(true);
    expect(k.list()).toMatchObject([{ task_id: remote.task_id, command: "remote prompt", interactive: true }]);
    expect(await k.write_stdin({ task_id: remote.task_id, chars: "x\n" })).toEqual({ output: "echo:x\n", running: true, status: "running" });
    expect(sent).toEqual([["x\n", false]]);
    await k.write_stdin({ task_id: remote.task_id, eof: true, yield_time_ms: 50 });
    expect(sent[1]).toEqual(["", true]);
    remote.onOutput("bye\n", "stderr");
    remote.end({ exit_code: 0 });
    expect(await until(() => notices.length > 0)).toBe(true);
    expect(notices[0]).toMatchObject({ task_id: remote.task_id, status: "completed" });
    expect(await until(() => readFileSync(remote.output_file, "utf8") === "ready\necho:x\nbye\n")).toBe(true);
    await expect(k.write_stdin({ task_id: remote.task_id, chars: "late" })).rejects.toThrow("has finished");
    remote.end({ exit_code: 1 }); // a second end changes nothing
    expect(notices).toHaveLength(1);
  });

  test("stop calls the caller's stop and notifies it as stopped; a remote with no writeInput takes no input", async () => {
    const { kit: k, notices } = kit();
    let stopped = 0;
    const remote = k.remote({ command: "long", stop: () => { stopped++; } });
    await expect(k.write_stdin({ task_id: remote.task_id, chars: "x" })).rejects.toThrow("no input to write to");
    expect(k.stop(remote.task_id)).toBe(true);
    expect(stopped).toBe(1);
    expect(notices.map((n) => n.status)).toEqual(["stopped"]);
    remote.end({ exit_code: null });
    expect(notices).toHaveLength(1);
  });
});

describe("stopping every command of a kit", () => {
  test("stopAll stops the kit's background commands and its remote runs; a remote whose host never ended it is ended and its file closed", async () => {
    const { kit: k, notices } = kit();
    const local = (await k.exec_command({ cmd: "sleep 30", run_in_background: true })) as { task_id: string };
    let remoteStopped = 0;
    const remote = k.remote({ command: "remote long", stop: () => { remoteStopped++; } });
    await remote.onOutput("before\n", "stdout");
    k.stopAll();
    expect(getTask(local.task_id)?.status).toBe("stopped");
    expect(getTask(remote.task_id)?.status).toBe("stopped");
    expect(remoteStopped).toBe(1);
    expect(k.list()).toEqual([]);
    await remote.onOutput("after\n", "stdout"); // the file is closed: nothing more is written
    expect(await until(() => readFileSync(remote.output_file, "utf8") === "before\n")).toBe(true);
    remote.end({ exit_code: 0 }); // a late end changes nothing
    expect(notices.filter((n) => n.task_id === remote.task_id).map((n) => n.status)).toEqual(["stopped"]);
  });

  test("stopAllShellTasks(sessionId) stops that kit only; with no id it stops every kit", async () => {
    const a = kit();
    const b = kit();
    const ra = a.kit.remote({ command: "a" });
    const rb = b.kit.remote({ command: "b" });
    stopAllShellTasks(a.sessionId);
    expect(getTask(ra.task_id)?.status).toBe("stopped");
    expect(getTask(rb.task_id)?.status).toBe("running");
    stopAllShellTasks();
    expect(getTask(rb.task_id)?.status).toBe("stopped");
  });
});

describe("a remote run's output cap", () => {
  test("a chatty remote run stays under the cap: the head is kept, a note says where it was cut, and the command is stopped", async () => {
    const { kit: k } = kit({ maxStreamedBytes: 1000 });
    let stopped = 0;
    const remote = k.remote({ command: "chatty", stop: () => { stopped++; } });
    for (let i = 0; i < 200; i++) await remote.onOutput("x".repeat(100), "stdout");
    const kept = await (async () => {
      await until(() => readFileSync(remote.output_file, "utf8").includes("output cut at 1000 bytes"));
      return readFileSync(remote.output_file, "utf8");
    })();
    expect(kept.startsWith("x".repeat(1000))).toBe(true);
    expect(kept).toContain("[output cut at 1000 bytes]");
    expect(kept.length).toBeLessThan(1100);
    expect(stopped).toBe(1);
    expect(getTask(remote.task_id)?.status).toBe("stopped");
  });
});

describe("a kit is let go of", () => {
  test("after stopAll(), dispose() or stopAllShellTasks(id), the module no longer holds the kit", () => {
    stopAllShellTasks();
    expect(shellKitCountForTest()).toBe(0);
    const a = kit();
    const b = kit();
    const c = kit();
    expect(shellKitCountForTest()).toBe(3);
    a.kit.stopAll();
    expect(shellKitCountForTest()).toBe(2);
    b.kit.dispose();
    expect(shellKitCountForTest()).toBe(1);
    stopAllShellTasks(c.sessionId);
    expect(shellKitCountForTest()).toBe(0);
    // A command started afterwards registers the kit again, so a later stop still reaches it.
    a.kit.remote({ command: "again" });
    expect(shellKitCountForTest()).toBe(1);
    stopAllShellTasks();
    expect(shellKitCountForTest()).toBe(0);
  });
});
