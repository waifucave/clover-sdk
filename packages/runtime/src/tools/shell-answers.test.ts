import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, readFileSync } from "node:fs";
import { resetBackgroundTaskRootForTest } from "./background-tasks.ts";
import { clearNotificationQueue, notificationQueueFor } from "../subagents/notification-queue.ts";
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
  kit = createShellTasks({ cwd: root, sessionId: root, outputDir: root, sandboxSettings: { enabled: false }, spawner });
}
afterEach(() => {
  kit.dispose();
  clearNotificationQueue(root);
  resetBackgroundTaskRuntimeForTest();
  rmSync(root, { recursive: true, force: true });
});

test("a million-line script result names its full output and cuts between characters", async () => {
  const text = "a".repeat(29_999) + "🌍" + "\nx".repeat(999_999);
  setup(async (opts) => {
    opts.onStdout!(Buffer.from(text));
    return done;
  });
  const result = await kit.exec_command({ cmd: "example" });
  if (!("output" in result)) throw new Error("expected foreground output");
  const path = /Full output: (.+)\]$/.exec(result.output)?.[1];
  expect(path).toBeDefined();
  expect(result.output.split("\n")[0]?.length).toBe(29_999);
  expect(readFileSync(path!, "utf8") === text).toBe(true);
});

test("a synchronous launch failure leaves no running command", async () => {
  setup(() => { throw new Error("runner unavailable"); });
  await expect(kit.exec_command({ cmd: "example", run_in_background: true })).rejects.toThrow("runner unavailable");
  expect(kit.list()).toEqual([]);
});

test("an immediately completed shell kit task does not also notify the model", async () => {
  setup(async () => done);
  await kit.exec_command({ cmd: "example", run_in_background: true });
  for (let i = 0; i < 100 && kit.list().length; i++) await Bun.sleep(5);
  expect(kit.list()).toEqual([]);
  expect(notificationQueueFor(root).drainFor()).toHaveLength(0);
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

test("a standalone command's surviving child has an output file in the kit", async () => {
  resetBackgroundTaskRootForTest();
  let finish!: () => void;
  const ended = new Promise<void>((resolve) => { finish = resolve; });
  setup(async () => ({ ...done, leftBehind: {
    pid: 1, stop: finish, done: ended, onOutput: (write) => write(Buffer.from("child")),
  } }));
  await kit.exec_command({ cmd: "example" });
  const [child] = kit.list();
  finish();
  expect(child?.output_file).toBe(join(root, "tasks", child!.task_id + ".output"));
  for (let i = 0; i < 100 && kit.list().length; i++) await Bun.sleep(5);
  expect(readFileSync(child!.output_file, "utf8")).toBe("child");
  expect(notificationQueueFor(root).drainFor()).toHaveLength(0);
});
