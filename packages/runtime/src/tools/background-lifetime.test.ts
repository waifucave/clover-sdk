import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "../sandbox/spawn.ts";
import { BASH_DEFAULT_TIMEOUT_MS } from "../sandbox/execution-limits.ts";
import { getTask, stopSessionShellTasks } from "./impl/background-task-runtime.ts";
import { stopOwnTask } from "./impl/task-stop.ts";
import { createShellTasks, type ShellSpawner, type ShellTaskNotice } from "./shell-tasks.ts";

const windows = process.platform === "win32";
const dir = () => realpathSync(mkdtempSync(join(tmpdir(), "background-lifetime-")));
async function until(check: () => boolean) {
  for (let i = 0; i < 250 && !check(); i++) await Bun.sleep(20);
  expect(check()).toBe(true);
}

test.skipIf(windows)("only foreground Bash inherits the default, explicit deadlines and output limits still kill", async () => {
  const cwd = dir();
  const notices: ShellTaskNotice[] = [];
  const deadlines: number[] = [];
  const outcomes: string[] = [];
  const kit = createShellTasks({
    cwd, outputDir: cwd, sandboxSettings: { enabled: false }, notify: n => notices.push(n),
    async spawner(opts) {
      deadlines.push(opts.timeoutMs);
      // Shorten the actual foreground default for this test, wherever it was applied.
      const result = await runCommand({ ...opts, timeoutMs: opts.timeoutMs === BASH_DEFAULT_TIMEOUT_MS ? 50 : opts.timeoutMs, maxStreamedBytes: 1024 });
      outcomes.push(result.timedOut ? "timeout" : result.streamKilled ? "output" : "exit");
      return result;
    },
  });
  try {
    const cmd = "sleep 0.25";
    expect(await kit.exec_command({ cmd })).toMatchObject({ exit_code: null });
    await kit.exec_command({ cmd, run_in_background: true });
    await until(() => notices.length === 1);
    await kit.exec_command({ cmd, run_in_background: true, timeout: 50 });
    await until(() => notices.length === 2);
    await kit.exec_command({ cmd: "head -c 2048 /dev/zero; sleep 2", run_in_background: true });
    await until(() => notices.length === 3);
    expect(deadlines).toEqual([120_000, 0, 50, 0]);
    expect(outcomes).toEqual(["timeout", "exit", "timeout", "output"]);
    expect(notices.map(n => n.status)).toEqual(["completed", "failed", "failed"]);
  } finally { kit.dispose(); }
});

// The SDK has no built-in Windows command sandbox. Exercise the host spawner contract
// on a real PowerShell tree. Only this fixture owns the tree and may terminate it.
const powerShellHost: ShellSpawner = opts => new Promise((resolve, reject) => {
  const child = spawn("pwsh.exe", ["-NoProfile", "-NonInteractive", "-Command", opts.command], { cwd: opts.cwd, stdio: "ignore" });
  child.once("error", reject);
  child.once("close", exitCode => resolve({ exitCode, timedOut: false, streamKilled: false, aborted: false, posture: "config-disabled", sandboxOverrideRequested: false }));
  if (child.pid) opts.onSpawned?.({ pid: child.pid, stopOwnedProcess() {
    if (child.exitCode === null) spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"]);
  } });
});

function alive(pid: number): boolean {
  try { process.kill(pid, 0); } catch { return false; }
  // An orphaned zombie may wait for init to reap it in Linux containers.
  if (process.platform === "linux") {
    try { return !readFileSync(`/proc/${pid}/stat`, "utf8").includes(") Z "); } catch { return false; }
  }
  return true;
}

for (const stop of ["TaskStop", "session end"]) {
  test(`${stop} ends an unlimited background shell and its child`, async () => {
    const cwd = dir();
    const sessionId = `lifetime-${crypto.randomUUID()}`;
    let deadline: number | undefined;
    const kit = createShellTasks({
      cwd, sessionId, outputDir: cwd, sandboxSettings: { enabled: false },
      spawner(opts) {
        deadline = opts.timeoutMs;
        return windows ? powerShellHost(opts) : runCommand(opts);
      },
    });
    try {
      const cmd = windows
        ? `$p = Start-Process pwsh.exe -ArgumentList '-NoProfile -Command "Start-Sleep 30"' -PassThru; Set-Content -Path child.pid -Value $p.Id; $p.WaitForExit()`
        : "sleep 30 & echo $! > child.pid; wait";
      const started = await kit.exec_command({ cmd, run_in_background: true });
      if (!("task_id" in started)) throw new Error("no task started");
      const pid = getTask(started.task_id)!.pid!;
      let child = 0;
      await until(() => {
        try { child = Number(readFileSync(join(cwd, "child.pid"), "utf8")); } catch { return false; }
        return child > 1 && alive(child);
      });
      expect(deadline).toBe(0);
      expect(alive(pid)).toBe(true);
      if (stop === "TaskStop") expect(stopOwnTask(started.task_id, { sessionId, emitFrame() {} })?.output).toContain("stopped task");
      else expect(stopSessionShellTasks({ sessionId })).toEqual([started.task_id]);
      await until(() => !alive(pid) && !alive(child));
      expect(getTask(started.task_id)?.status).toBe("stopped");
    } finally { kit.dispose(); }
  }, 15_000);
}
