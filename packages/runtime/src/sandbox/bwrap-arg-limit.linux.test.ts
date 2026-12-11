// bubblewrap refuses to start past 9,000 arguments (`BWRAP_MAX_ARGS`), arguments read through `--args` included. A command
// whose sandbox would need more runs with the write roots holding the most protected paths left out (read-only to it, said on
// the result as `too-many-mounts`); when its working directory alone needs more, it is refused with a message naming the
// limit, never a silent failure. Rows under the real bubblewrap, every path inside a temp folder this file makes.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BWRAP_MAX_ARGS, linuxSandboxReady, rootsOverArgLimit, runCommand, SandboxUnavailableError } from "./spawn.ts";

const ready = process.platform === "linux" && linuxSandboxReady();
const linuxTest = test.skipIf(!ready);

function dir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

async function run(command: string, cwd: string, o: { writableRoots?: string[]; denyWritePaths?: string[] } = {}) {
  let stdout = "";
  const r = await runCommand({ command, cwd, env: { ...process.env, TMPDIR: cwd }, timeoutMs: 600_000, settings: {}, onStdout: (c) => { stdout += c.toString(); }, ...o });
  return { ...r, stdout };
}

describe("bubblewrap's argument limit", () => {
  test("the roots left out are the ones with the most paths in the plan, never the working directory", () => {
    const lists = { writableRoots: ["/w/cwd", "/w/a", "/w/b", "/w/c"] };
    // A plan of 3 arguments per path: `b` holds the most, then `a`.
    const argsOf = (l: { writableRoots: string[] }): string[] => {
      const per: Record<string, number> = { "/w/cwd": 100, "/w/a": 1500, "/w/b": 2500, "/w/c": 10 };
      return l.writableRoots.flatMap((r) => Array.from({ length: per[r]! }, (_, i) => ["--ro-bind", `${r}/p${i}`, `${r}/p${i}`]).flat());
    };
    expect(rootsOverArgLimit(lists as never, "/w/cwd", argsOf as never)).toEqual(["/w/b"]);
    const big = { "/w/cwd": 100, "/w/a": 2900, "/w/b": 2900, "/w/c": 10 };
    const argsOfBig = (l: { writableRoots: string[] }): string[] => l.writableRoots.flatMap((r) => Array.from({ length: big[r as keyof typeof big] }, (_, i) => ["--ro-bind", `${r}/p${i}`, `${r}/p${i}`]).flat());
    expect(rootsOverArgLimit(lists as never, "/w/cwd", argsOfBig as never).sort()).toEqual(["/w/a", "/w/b"]);
    // The working directory alone over the limit: refused, naming the limit.
    const argsOfCwd = (l: { writableRoots: string[] }): string[] => l.writableRoots.flatMap((r) => Array.from({ length: r === "/w/cwd" ? 3100 : 1 }, (_, i) => ["--ro-bind", `${r}/p${i}`, `${r}/p${i}`]).flat());
    expect(() => rootsOverArgLimit(lists as never, "/w/cwd", argsOfCwd as never)).toThrow(String(BWRAP_MAX_ARGS));
  });

  linuxTest(
    "a command whose sandbox would pass the limit runs, with the roots holding the most protected paths left out and said",
    async () => {
      const base = dir("bwrap-args-");
      const cwd = join(base, "cwd");
      mkdirSync(cwd);
      // 40 roots of 100 existing denied folders each: about 4,000 read-only mounts, past the limit; the cwd holds none.
      const roots = Array.from({ length: 40 }, (_, i) => join(base, `root-${i}`));
      const denies: string[] = [];
      for (const r of roots) {
        for (let k = 0; k < 100; k++) {
          const d = join(r, `held-${k}`);
          mkdirSync(d, { recursive: true });
          denies.push(d);
        }
      }
      const r = await run(`echo x > '${join(cwd, "f")}' && echo WROTE`, cwd, { writableRoots: roots, denyWritePaths: denies });
      expect(r.exitCode).toBe(0);
      expect(r.stdout.trim()).toBe("WROTE");
      const leftOut = (r.writeRootsLeftOut ?? []).filter((l) => l.reason === "too-many-mounts").map((l) => l.path);
      expect(leftOut.length).toBeGreaterThan(0);
      expect(leftOut).not.toContain(cwd);
      // A left-out root is read-only to the command; a kept one is written; a denied folder in a kept root is refused.
      const kept = roots.find((x) => !leftOut.includes(x))!;
      const out = await run(`echo x > '${join(leftOut[0]!, "f")}' 2>/dev/null && echo LEFT-WROTE; echo x > '${join(kept, "f")}' && echo KEPT-WROTE; echo x > '${join(kept, "held-0", "f")}' 2>/dev/null && echo HELD-WROTE; true`, cwd, { writableRoots: roots, denyWritePaths: denies });
      expect(out.stdout.trim()).toBe("KEPT-WROTE");
      expect(existsSync(join(leftOut[0]!, "f"))).toBe(false);
    },
    600_000,
  );

  linuxTest(
    "a working directory whose protected paths alone pass the limit is refused, naming the limit",
    async () => {
      const cwd = dir("bwrap-args-cwd-");
      const denies: string[] = [];
      for (let k = 0; k < 3200; k++) {
        const d = join(cwd, `held-${k}`);
        mkdirSync(d);
        denies.push(d);
      }
      const err = await run("true", cwd, { denyWritePaths: denies }).then(() => undefined, (e: unknown) => e);
      expect(err).toBeInstanceOf(SandboxUnavailableError);
      expect((err as Error).message).toContain(String(BWRAP_MAX_ARGS));
    },
    600_000,
  );
});
