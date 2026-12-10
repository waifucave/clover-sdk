// The Seatbelt profile goes to `sandbox-exec` as a file (`-f`), never on the command line: a profile past the
// argument limit (about 1 MB) used to fail with E2BIG before anything ran. Rows, under the REAL sandbox-exec:
//   - a command with thousands of write denies runs, and the denied paths are still refused;
//   - the profile file is gone after the command, however it ended (success, failure, abort, spawn error);
//   - a sandboxed command cannot write the profile folder, even with the temp folder as a write root.
// Every path is inside a temp folder this file makes. Skipped (visibly) where there is no sandbox-exec.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isSandboxAvailable, runCommand, seatbeltProfileDir } from "./spawn.ts";

const t = test.skipIf(process.platform !== "darwin" || !isSandboxAvailable());

function dir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/** `count` plain write denies spread over `roots` (folders `deny-<i>`, most of them not there). */
function plainDenies(roots: readonly string[], count: number): string[] {
  return Array.from({ length: count }, (_, i) => join(roots[i % roots.length]!, `proj-${Math.floor(i / roots.length)}`, "deny"));
}

async function run(command: string, cwd: string, o: { writableRoots?: string[]; denyWritePaths?: string[]; signal?: AbortSignal; timeoutMs?: number } = {}) {
  let stdout = "", stderr = "";
  const r = await runCommand({ command, cwd, env: { ...process.env, TMPDIR: cwd }, timeoutMs: o.timeoutMs ?? 600_000, settings: {}, onStdout: (c) => { stdout += c.toString(); }, onStderr: (c) => { stderr += c.toString(); }, ...o });
  return { ...r, stdout, stderr };
}

const profileFiles = (): string[] => readdirSync(seatbeltProfileDir());

describe("the Seatbelt profile as a file", () => {
  for (const count of [2000, 7000]) {
    t(
      `a ${count}-deny profile runs \`true\`, and the denied paths are still refused while the others are written`,
      async () => {
        const cwd = dir("sbx-file-");
        const roots = Array.from({ length: 7 }, (_, i) => join(cwd, `root-${i}`));
        for (const r of roots) mkdirSync(r);
        const denies = plainDenies(roots, count);
        // Some denied folders exist (a write inside one is refused), the rest don't (making one is refused).
        for (const d of denies.slice(0, 20)) mkdirSync(d, { recursive: true });
        const ok = await run("true", cwd, { writableRoots: roots, denyWritePaths: denies });
        expect({ exitCode: ok.exitCode, stderr: ok.stderr.slice(0, 400) }).toEqual({ exitCode: 0, stderr: "" });
        expect(Buffer.byteLength(ok.profile ?? "")).toBeGreaterThan(count * 50);
        // A few probes: each command compiles the whole profile again (seconds at these sizes).
        const probes = [denies[0]!, denies[7]!, denies[count - 1]!];
        for (const d of probes) {
          const r = await run(`mkdir -p '${d}' 2>/dev/null; echo x > '${d}/f' 2>/dev/null; test -e '${d}/f' && echo WROTE || echo REFUSED`, cwd, { writableRoots: roots, denyWritePaths: denies });
          expect(`${d} ${r.stdout.trim()}`).toBe(`${d} REFUSED`);
        }
        const free = join(roots[3]!, "free", "f");
        const w = await run(`mkdir -p '${join(roots[3]!, "free")}' && echo x > '${free}' && echo WROTE`, cwd, { writableRoots: roots, denyWritePaths: denies });
        expect(w.stdout.trim()).toBe("WROTE");
        expect(existsSync(free)).toBe(true);
      },
      1_800_000,
    );
  }

  t("the profile file is gone after the command: success, failure, abort, and a command that could not start", async () => {
    const cwd = dir("sbx-file-gone-");
    expect((await run("true", cwd)).exitCode).toBe(0);
    expect(profileFiles()).toEqual([]);
    expect((await run("exit 3", cwd)).exitCode).toBe(3);
    expect(profileFiles()).toEqual([]);
    const abort = new AbortController();
    const pending = run("sleep 30", cwd, { signal: abort.signal });
    setTimeout(() => abort.abort(), 300);
    await pending;
    expect(profileFiles()).toEqual([]);
    // A working directory that is gone when the command starts: it does not start.
    const gone = join(cwd, "not-there");
    await run("true", gone).catch(() => undefined);
    expect(profileFiles()).toEqual([]);
  }, 120_000);

  t("a sandboxed command cannot write the profile folder, even with the temp folder as a write root", async () => {
    const cwd = dir("sbx-file-folder-");
    const folder = seatbeltProfileDir();
    const planted = join(folder, "planted.sb");
    const r = await run(
      `echo x > '${planted}' 2>/dev/null; mv '${folder}' '${folder}.moved' 2>/dev/null; rm -rf '${folder}' 2>/dev/null; test -e '${planted}' && echo WROTE; test -d '${folder}' && echo KEPT`,
      cwd,
      { writableRoots: [realpathSync(tmpdir())] },
    );
    expect(r.stdout.trim()).toBe("KEPT");
    expect(existsSync(planted)).toBe(false);
    expect(existsSync(`${folder}.moved`)).toBe(false);
  }, 120_000);
});
