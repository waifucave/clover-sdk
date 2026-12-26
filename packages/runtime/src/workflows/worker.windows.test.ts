// Real Windows worker, real bridge and policy. Only the model and the agents it requests are stand-ins.
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createContextAccountant } from "../engine.ts";
import { makeDir, runExec } from "../exec/exec.test-support.ts";
import { execCellAvailable } from "../exec/cell.ts";
import { fakeStructuredOutputSeam } from "../structured/seam.ts";
import type { ChildHandle } from "../subagents/child-handle.ts";
import { realWorkerSpawner, WorkflowRuntime } from "./runtime.ts";
import { setHostWorkflowWorkerCommand, workflowSandboxAvailable } from "./sandbox.ts";
import { fakeWorkflowRunHost } from "./seam.ts";
import { windowsWorkerConfined, workflowWorkerMain } from "./subprocess-entry.ts";
import { PassThrough } from "node:stream";

describe.skipIf(process.platform !== "win32")("Windows script workers", () => {
  test("the launcher is present; a plain process refuses the bridge before reading input", async () => {
    expect(workflowSandboxAvailable()).toBe(true);
    expect(execCellAvailable()).toBe(true);
    expect(windowsWorkerConfined()).toBe(false);
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
    expect(await workflowWorkerMain(["worker", "--bridge"], { stdin, stdout, stderr })).toBe(77);
    expect(stdout.readableLength).toBe(0);
  });

  test("one script reads two files over the bridge; the session's rule still refuses the third", async () => {
    const { dir, cleanup } = makeDir();
    try {
      writeFileSync(join(dir, "a.txt"), "spring");
      writeFileSync(join(dir, "b.txt"), "ocean");
      writeFileSync(join(dir, "private.txt"), "withheld");
      const code = [
        'const a = await tools.read_file({path: "a.txt"});',
        'const b = await tools.read_file({path: "b.txt"});',
        'text(a.includes("spring"), b.includes("ocean"));',
        'try { text(await tools.read_file({path: "private.txt"})); } catch (e) { text(e.message); }',
      ].join("\n");
      const run = await runExec({ cwd: dir, spawner: realWorkerSpawner(), disallowedTools: ["Read(private.txt)"], rounds: [{ exec: { code } }], timeoutMs: 60_000 });
      expect(run.resultText(1)).toContain("true true");
      expect(run.resultText(1)).not.toContain("withheld");
      expect(run.resultText(1)).toMatch(/denied|refused|not allowed|blocked/i);
    } finally { cleanup(); }
  }, 90_000);

  test("a workflow asks before each agent, starts two and honours Stop", async () => {
    const { dir, cleanup } = makeDir();
    const sessionTempDir = join(dir, "temp");
    mkdirSync(sessionTempDir);
    const common = { structured: fakeStructuredOutputSeam(), accountant: createContextAccountant({ limit: 100_000 }) };
    const asked: number[] = [], started: string[] = [];
    const runtime = new WorkflowRuntime({ session: {
      ...common, winterHome: dir, projectKey: "test", sessionTempDir, agentsAtOnce: 2,
      askAgent: async ({ started }) => { asked.push(started); return started < 2 ? "start" : "stop"; },
    } });
    const host = fakeWorkflowRunHost({ ...common, spawnAgent: async ({ prompt }) => {
      started.push(prompt);
      return { result: async () => ({ status: "completed", content: prompt }), stop: async () => {} } as ChildHandle;
    } });
    const { runId } = runtime.launch({
      sessionId: "test", parentToolUseId: "call", cwd: sessionTempDir, trustedWorkspace: false,
      meta: { name: "notes", description: "Read three notes" },
      source: 'return await parallel(["a", "b", "c"].map((item) => () => agent(item)));',
    }, host);
    try {
      const result = await runtime.await(runId);
      expect([result.status, result.error]).toEqual(["stopped", expect.stringContaining("Stopped by the user")]);
      expect(asked).toEqual([0, 1, 2]);
      expect(started).toEqual(["a", "b"]);
    } finally { runtime.killWorkerForTest(runId); cleanup(); }
  }, 90_000);

  test("a compiled worker runs under the same Windows launcher and refuses a bare start", async () => {
    const { dir, cleanup } = makeDir();
    const file = join(dir, "script host.exe");
    const args = ["__workflow-worker", "--bridge"];
    const restore = setHostWorkflowWorkerCommand({ file, args });
    try {
      const build = Bun.spawnSync([process.execPath, "build", "--compile", "--no-compile-autoload-bunfig", "--no-compile-autoload-dotenv", join(import.meta.dir, "../main.ts"), "--outfile", file], { env: { ...process.env } });
      expect(build.exitCode, build.stderr.toString().slice(-800)).toBe(0);
      const plain = Bun.spawnSync([file, ...args], { cwd: dir, stdin: "ignore", env: { ...process.env } });
      expect([plain.exitCode, plain.stdout.length]).toEqual([77, 0]);
      const run = await runExec({ cwd: dir, spawner: realWorkerSpawner(), rounds: [{ exec: { code: 'text("hello", 3 + 4)' } }], timeoutMs: 60_000 });
      expect(run.resultText(1)).toBe("hello 7");
    } finally { restore(); cleanup(); }
  }, 120_000);
});
