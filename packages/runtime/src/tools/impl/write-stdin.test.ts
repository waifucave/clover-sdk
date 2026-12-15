// write_stdin: input for a running background command (started interactive), and what it printed in answer.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BackgroundTaskMessage } from "@waifucave/clover-agent-sdk";
import "./bash.ts";
import "./write-stdin.ts";
import { buildAdvertisedSet, getRegisteredTool, type ToolExecutionContext } from "../registry.ts";
import { schedulingForCall } from "../concurrency.ts";
import { createSessionReadState } from "../read-state.ts";
import { configureBackgroundTaskRoot, resetBackgroundTaskRootForTest } from "../background-tasks.ts";
import { getTask, resetBackgroundTaskRuntimeForTest, stopSessionShellTasks } from "./background-task-runtime.ts";

const t = test.skipIf(process.platform !== "darwin");
const proj = () => realpathSync(mkdtempSync(join(tmpdir(), "winter-write-stdin-")));

function makeCtx(frames: BackgroundTaskMessage[] = []): ToolExecutionContext {
  const cwd = proj();
  return {
    cwd,
    home: "/home/test",
    sessionId: "s1",
    readState: createSessionReadState({ cwd: process.cwd() }),
    emitFrame: (f) => frames.push(f),
    permissions: { probeReadAccess: () => "silent" },
    tempDir: proj(),
    sandboxSettings: {},
    session: { setCwd() {}, addBoundedRoot() {}, removeBoundedRoot() {}, setPermissionMode() {}, getBoundedRoots: () => [cwd], getPermissionMode: () => "default", getSessionRoot: () => cwd, setSessionRoot() {} },
  };
}

const bash = (input: unknown, ctx: ToolExecutionContext) => getRegisteredTool("Bash")!.executor!.execute(input, ctx);
const stdin = (input: unknown, ctx: ToolExecutionContext) => getRegisteredTool("write_stdin")!.executor!.execute(input, ctx);
const idOf = (started: { output: string }) => /background task ([0-9a-f-]{36}) started/.exec(started.output)![1]!;

beforeEach(() => {
  resetBackgroundTaskRootForTest();
  resetBackgroundTaskRuntimeForTest();
  const root = proj();
  configureBackgroundTaskRoot(() => ({ root, scratchpad: join(root, "scratchpad"), tasks: join(root, "tasks") }));
});
afterEach(() => {
  stopSessionShellTasks({ sessionId: "s1" });
  resetBackgroundTaskRootForTest();
  resetBackgroundTaskRuntimeForTest();
});

describe("write_stdin", () => {
  t("answers a prompt of a background `read` loop, and says it is still running", async () => {
    const ctx = makeCtx();
    const id = idOf(await bash({ command: `while read line; do echo "got:$line"; done`, run_in_background: true, interactive: true }, ctx));
    const first = JSON.parse((await stdin({ task_id: id, chars: "hello\n" }, ctx)).output);
    expect(first).toEqual({ output: "got:hello\n", running: true, status: "running" });
    const second = JSON.parse((await stdin({ task_id: id, chars: "again\n" }, ctx)).output);
    expect(second.output).toBe("got:again\n");
  });

  t("an empty write only reads what the command printed since", async () => {
    const ctx = makeCtx();
    const id = idOf(await bash({ command: `read x; sleep 0.3; echo "late:$x"; sleep 5`, run_in_background: true, interactive: true }, ctx));
    expect(JSON.parse((await stdin({ task_id: id, chars: "v\n", yield_time_ms: 50 }, ctx)).output).output).toBe("");
    const polled = JSON.parse((await stdin({ task_id: id, chars: "", yield_time_ms: 2000 }, ctx)).output);
    expect(polled.output).toBe("late:v\n");
  });

  t("eof ends the input: wc -l counts two lines and ends; a write to a command whose input is closed is refused", async () => {
    const ctx = makeCtx();
    const wc = idOf(await bash({ command: "wc -l", run_in_background: true, interactive: true }, ctx));
    const counted = JSON.parse((await stdin({ task_id: wc, chars: "a\nb\n", eof: true, yield_time_ms: 5000 }, ctx)).output);
    expect([counted.output.trim(), counted.running]).toEqual(["2", false]);
    const held = idOf(await bash({ command: "cat >/dev/null; sleep 5", run_in_background: true, interactive: true }, ctx));
    await stdin({ task_id: held, eof: true, yield_time_ms: 0 }, ctx);
    const late = await stdin({ task_id: held, chars: "x\n", yield_time_ms: 0 }, ctx);
    expect(late.isError).toBe(true);
    expect(late.output).toContain("input is closed");
  });

  t("a command that finished is refused in one line", async () => {
    const ctx = makeCtx();
    const id = idOf(await bash({ command: "echo bye", run_in_background: true, interactive: true }, ctx));
    for (let i = 0; i < 100 && getTask(id)?.status === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const res = await stdin({ task_id: id, chars: "x\n" }, ctx);
    expect(res.isError).toBe(true);
    expect(res.output).toContain("has finished");
    expect(res.output.split("\n")).toHaveLength(1);
  });

  t("an unknown id, and a background command that was not started interactive, are refused", async () => {
    const ctx = makeCtx();
    expect((await stdin({ task_id: "nope", chars: "x" }, ctx)).output).toContain("no background command with id nope");
    const id = idOf(await bash({ command: "sleep 5", run_in_background: true }, ctx));
    const res = await stdin({ task_id: id, chars: "x" }, ctx);
    expect(res.isError).toBe(true);
    expect(res.output).toContain("no input to write to");
  });

  t("a foreground command has no stdin to write to", async () => {
    const frames: BackgroundTaskMessage[] = [];
    const ctx = makeCtx(frames);
    const running = bash({ command: "sleep 3" }, ctx);
    let id: string | undefined;
    for (let i = 0; i < 60 && id === undefined; i++) {
      await new Promise((r) => setTimeout(r, 100));
      id = (frames.find((f) => f.type === "system" && f.subtype === "task_started") as { task_id?: string } | undefined)?.task_id;
    }
    expect(id).toBeDefined();
    const res = await stdin({ task_id: id, chars: "x" }, ctx);
    expect(res.isError).toBe(true);
    expect(res.output).toContain("foreground");
    await running;
  }, 15_000);

  test("it is not offered at the top level unless the host names it, and it runs beside the round's other commands", () => {
    expect(buildAdvertisedSet({ mode: "default" }).map((d) => d.canonicalName)).not.toContain("write_stdin");
    expect(buildAdvertisedSet({ mode: "default", tools: ["write_stdin"] }).map((d) => d.canonicalName)).toContain("write_stdin");
    expect(schedulingForCall("write_stdin", {})).toEqual({ kind: "concurrent" });
  });
});
