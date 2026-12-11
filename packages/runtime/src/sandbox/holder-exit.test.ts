// A command run under the host's process holder (macOS, `native/process-holder.c`) reports its own exit code, not
// the holder's (which is 0 whenever the holder itself ran fine).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommandLocally } from "./spawn.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "holder-exit-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** The holder, built from its source here (the host builds and signs its own). */
let holder: string | undefined;
beforeAll(() => {
  if (process.platform !== "darwin") return;
  const out = join(dir, "process-holder");
  const built = spawnSync("/usr/bin/clang", ["-O2", "-o", out, join(import.meta.dir, "../../native/process-holder.c")], { encoding: "utf8" });
  if (built.status === 0) holder = out;
  else console.warn(`process-holder did not build: ${built.stderr}`);
});

const run = (command: string, sandboxed: boolean) =>
  runCommandLocally({ command, cwd: dir, env: { PATH: "/usr/bin:/bin:/opt/homebrew/bin", HOME: dir }, timeoutMs: 30_000, settings: { enabled: sandboxed }, processHolder: holder! });

describe.if(process.platform === "darwin")("a command under the process holder", () => {
  for (const sandboxed of [false, true]) {
    const where = sandboxed ? "sandboxed" : "unsandboxed";
    test(`exit 3 reports exit code 3 (${where})`, async () => {
      expect(holder).toBeDefined();
      const r = await run("exit 3", sandboxed);
      expect(r.exitCode).toBe(3);
      expect(r.leftBehind).toBeUndefined();
    }, 30_000);
    test(`true reports 0 (${where})`, async () => {
      const r = await run("true", sandboxed);
      expect(r.exitCode).toBe(0);
    }, 30_000);
    test(`a command killed by a signal reports no exit code (${where})`, async () => {
      const r = await run("kill -KILL $$", sandboxed);
      expect(r.exitCode).toBeNull();
      expect(r.timedOut).toBe(false);
    }, 30_000);
  }
});
