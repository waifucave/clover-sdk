import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createShellTasks, type ShellSpawner, type ShellTasks } from "./shell-tasks.ts";
import { resetBackgroundTaskRuntimeForTest } from "./impl/background-task-runtime.ts";
import type { RunCommandResult } from "../sandbox/spawn.ts";

const done: RunCommandResult = { exitCode: 0, timedOut: false, aborted: false, streamKilled: false, posture: "sandboxed", sandboxOverrideRequested: false };
let kit: ShellTasks;
let root: string;
function setup(spawner: ShellSpawner) {
  root = realpathSync(mkdtempSync(join(tmpdir(), "shell-answers-")));
  kit = createShellTasks({ cwd: root, outputDir: root, sandboxSettings: { enabled: false }, spawner });
}
afterEach(() => {
  kit.dispose();
  resetBackgroundTaskRuntimeForTest();
  rmSync(root, { recursive: true, force: true });
});

test("stdout and stderr each keep UTF-8 characters split between chunks", async () => {
  setup(async (opts) => {
    const a = Buffer.from("🌍");
    const b = Buffer.from("é");
    opts.onStdout!(a.subarray(0, 2));
    opts.onStderr!(b.subarray(0, 1));
    opts.onStdout!(a.subarray(2));
    opts.onStderr!(b.subarray(1));
    return done;
  });
  expect(await kit.exec_command({ cmd: "example" })).toMatchObject({ output: "🌍\né" });
});
