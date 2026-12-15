// Bash's `workdir` (nested callers only): the command runs in that folder, judged as a `cd` into it, and the
// session's remembered folder never moves.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./bash.ts";
import { getRegisteredTool, type ToolExecutionContext } from "../registry.ts";
import { createSessionReadState } from "../read-state.ts";
import { parseBashInput } from "./bash.ts";
import { configureBackgroundTaskRoot, resetBackgroundTaskRootForTest } from "../background-tasks.ts";
import { resetBackgroundTaskRuntimeForTest } from "./background-task-runtime.ts";

const t = test.skipIf(process.platform !== "darwin");
const proj = () => realpathSync(mkdtempSync(join(tmpdir(), "winter-bash-workdir-")));

function ctxFor(cwd: string, carried: string[]): ToolExecutionContext {
  return {
    cwd,
    home: "/home/test",
    sessionId: "s1",
    readState: createSessionReadState({ cwd: process.cwd() }),
    emitFrame: () => {},
    permissions: { probeReadAccess: () => "silent" },
    tempDir: proj(),
    sandboxSettings: {},
    session: { setCwd: (p) => carried.push(p), addBoundedRoot() {}, removeBoundedRoot() {}, setPermissionMode() {}, getBoundedRoots: () => [cwd], getPermissionMode: () => "default", getSessionRoot: () => cwd, setSessionRoot() {} },
  };
}

const bash = (input: unknown, ctx: ToolExecutionContext) => getRegisteredTool("Bash")!.executor!.execute(input, ctx);

describe("Bash workdir", () => {
  beforeEach(() => {
    resetBackgroundTaskRootForTest();
    resetBackgroundTaskRuntimeForTest();
    const root = proj();
    configureBackgroundTaskRoot(() => ({ root, scratchpad: join(root, "scratchpad"), tasks: join(root, "tasks") }));
  });
  afterEach(() => {
    resetBackgroundTaskRootForTest();
    resetBackgroundTaskRuntimeForTest();
  });

  test("the field is checked", () => {
    expect("error" in parseBashInput({ command: "ls", workdir: "sub" })).toBe(false);
    expect("error" in parseBashInput({ command: "ls", workdir: "" })).toBe(true);
    expect("error" in parseBashInput({ command: "ls", workdir: 3 })).toBe(true);
  });

  t("the command runs in that folder, relative to the session's", async () => {
    const cwd = proj();
    mkdirSync(join(cwd, "sub"));
    const res = await bash({ command: "pwd", workdir: "sub" }, ctxFor(cwd, []));
    expect(res.output).toContain(join(cwd, "sub"));
    expect(res.output).toContain("[exit 0]");
  });

  t("a folder outside the session's is refused with a cd refusal, and nothing runs", async () => {
    const cwd = proj();
    const outside = proj();
    const res = await bash({ command: `touch ${join(cwd, "ran")}`, workdir: outside }, ctxFor(cwd, []));
    expect(res.isError).toBe(true);
    expect(res.output).toContain(`cd to '${outside}' was refused`);
    expect(existsSync(join(cwd, "ran"))).toBe(false);
  });

  t("a folder that does not exist is refused", async () => {
    const cwd = proj();
    const res = await bash({ command: "pwd", workdir: "nope" }, ctxFor(cwd, []));
    expect(res.isError).toBe(true);
    expect(res.output).toContain("no such folder");
  });

  t("the next call without it runs in the old folder, even when the command cd'd inside its workdir", async () => {
    const cwd = proj();
    mkdirSync(join(cwd, "sub", "deeper"), { recursive: true });
    const carried: string[] = [];
    const ctx = ctxFor(cwd, carried);
    const first = await bash({ command: "cd deeper && pwd", workdir: "sub" }, ctx);
    expect(first.output).toContain(join(cwd, "sub", "deeper"));
    expect(carried).toEqual([]); // the session's folder did not move
    const next = await bash({ command: "pwd" }, ctx);
    expect(next.output).toContain(cwd);
    expect(next.output).not.toContain("sub");
  });

  t("background: runs there too", async () => {
    const cwd = proj();
    mkdirSync(join(cwd, "sub"));
    const res = await bash({ command: "pwd > where.txt", workdir: "sub", run_in_background: true }, ctxFor(cwd, []));
    expect(res.output).toContain("background task");
    for (let i = 0; i < 50 && !existsSync(join(cwd, "sub", "where.txt")); i++) await new Promise((r) => setTimeout(r, 100));
    expect(existsSync(join(cwd, "sub", "where.txt"))).toBe(true);
  });
});
