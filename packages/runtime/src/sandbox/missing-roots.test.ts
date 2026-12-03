// Write roots that are not there when a command's sandbox is drawn (Linux, real bubblewrap). The runtime makes a missing root on the way to its project folder
// (`ensureProtectedFolders`, as every release did) and binds it as checked: its identity comes from the folder that make created. A root it can't make
// (`missing`), one that appears from elsewhere in the meantime (`appeared`) or one that is not a folder is LEFT OUT of the command's sandbox: never bound, nothing
// made there, the command runs, and the result names it. A root that had an identity and changed before the bind is refused (`WriteRootChangedError`).
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WriteRootChangedError, findBwrap, linuxAllowBindMode } from "./linux-bwrap.ts";
import { linuxSandboxReady, runCommand, setLinuxSpawnStepForTest, type RunCommandResult } from "./spawn.ts";

const TEMP: string[] = [];
afterAll(() => {
  for (const d of TEMP.splice(0)) {
    try { chmodSync(d, 0o755); } catch { /* gone */ }
    rmSync(d, { recursive: true, force: true });
  }
});
afterEach(() => setLinuxSpawnStepForTest(undefined));
const temp = (l: string): string => { const d = realpathSync(mkdtempSync(join(tmpdir(), `clover-mr-${l}-`))); TEMP.push(d); return d; };
const bwrap = process.platform === "linux" && linuxSandboxReady();
// CLOVER_REQUIRE_SANDBOX=1 or WINTER_REQUIRE_LINUX_SANDBOX=1 (CI's sandbox jobs): the rows run, and fail, on Linux where they would otherwise skip for want of the sandbox.
const required = process.env.CLOVER_REQUIRE_SANDBOX === "1" || process.env.WINTER_REQUIRE_LINUX_SANDBOX === "1";
const skip = !bwrap && !(required && process.platform === "linux");
test("bubblewrap is present for the rows below on Linux (its absence is said here; either makes it a failure)", () => {
  if (process.platform === "linux" && !bwrap) console.warn("missing-roots: NO bubblewrap on this machine: the real-sandbox rows below are SKIPPED");
  expect(bwrap || process.platform !== "linux" || !required).toBe(true);
});

const isPlainFolder = (p: string): boolean => { try { const s = lstatSync(p); return s.isDirectory() && !s.isSymbolicLink(); } catch { return false; } };

async function run(cwd: string, writableRoots: string[], command: string): Promise<{ res: RunCommandResult; out: string }> {
  let out = "";
  const res = await runCommand({ command, cwd, env: { ...process.env, TMPDIR: cwd }, timeoutMs: 30_000, settings: {}, writableRoots, onStdout: (c: Buffer) => { out += c.toString(); }, onStderr: (c: Buffer) => { out += c.toString(); } } as never);
  return { res, out };
}

describe.skipIf(skip)("write roots not there when the sandbox is drawn (real bubblewrap)", () => {
  test("the host's shape, a fresh bot: its scratch is there; its session's outputs, routines, memory and the plugins folder are not: made, bound as checked, and the command's writes land", async () => {
    const person = temp("person");
    const home = join(person, ".moss");
    const scratch = join(home, "scratch", "luna");
    mkdirSync(scratch, { recursive: true });
    const outputs = join(home, "outputs", "b_luna"), routines = join(home, "routines", "luna"), memory = join(home, "bots", "luna", "memory"), plugins = join(home, "plugins");
    const made = [outputs, routines, memory, plugins];
    for (const m of made) expect(existsSync(m)).toBe(false);
    const writes = made.map((m, i) => `echo W${i} > '${join(m, "x")}' && echo OK${i}`).join("; ");
    const { res, out } = await run(scratch, [scratch, ...made], `${writes}; echo end`);
    const mode = linuxAllowBindMode(findBwrap()!);
    console.log(`missing-roots [host shape]: exit=${res.exitCode} bind mode=${mode} roots bound=${res.writeRootBind} left out=${JSON.stringify(res.writeRootsLeftOut ?? [])} writes=${made.map((_, i) => out.includes(`OK${i}`)).join(",")}`);
    expect(res.exitCode).toBe(0);
    expect(res.writeRootsLeftOut).toBeUndefined();
    // How the roots were bound: by descriptor (some by path where a root's place can't be read back: `mixed`), or all by path where this bubblewrap can't bind a descriptor.
    if (mode === "path-recheck") expect(res.writeRootBind).toBe("path-recheck");
    else expect(["descriptor", "mixed"]).toContain(res.writeRootBind!);
    made.forEach((m, i) => {
      expect([m, readFileSync(join(m, "x"), "utf8")]).toEqual([m, `W${i}\n`]);
      expect(statSync(join(m, "x")).uid).toBe(process.getuid!());
      expect(isPlainFolder(m)).toBe(true);
    });
  }, 60_000);

  test("a missing root whose parent the runtime can't write: left out (`missing`), nothing made, the command runs; a write there fails", async () => {
    const base = temp("ro");
    const cwd = join(base, "cwd");
    mkdirSync(cwd);
    const parent = join(base, "locked");
    mkdirSync(parent);
    chmodSync(parent, 0o555);
    const root = join(parent, "outputs");
    try {
      const { res, out } = await run(cwd, [cwd, root], `echo X > '${join(root, "x")}' 2>/dev/null && echo ROOTWROTE; echo X > '${join(cwd, "ok")}' && echo CWDWROTE; echo end`);
      console.log(`missing-roots [read-only parent]: exit=${res.exitCode} left out=${JSON.stringify((res.writeRootsLeftOut ?? []).map((l) => ({ ...l, path: l.path.split(base).join("<base>") })))} root wrote=${out.includes("ROOTWROTE")} cwd wrote=${out.includes("CWDWROTE")}`);
      expect(res.exitCode).toBe(0);
      expect(res.writeRootsLeftOut).toEqual([{ path: root, reason: "missing" }]);
      expect([out.includes("ROOTWROTE"), out.includes("CWDWROTE")]).toEqual([false, true]);
      expect(existsSync(root)).toBe(false);
    } finally {
      chmodSync(parent, 0o755);
    }
  }, 60_000);

  for (const shape of ["a folder", "a symbolic link to another folder"] as const) {
    test(`a root that appears from elsewhere after the record, as ${shape}: left out (\`appeared\`), never bound, nothing made there, the command runs`, async () => {
      const base = temp("appear");
      const cwd = join(base, "cwd");
      mkdirSync(cwd);
      const target = join(base, "target");
      mkdirSync(target);
      const root = join(base, "late");
      setLinuxSpawnStepForTest((step) => {
        if (step !== "recorded") return;
        if (shape === "a folder") mkdirSync(root);
        else symlinkSync(target, root);
      });
      const { res, out } = await run(cwd, [cwd, root], `echo X > '${join(root, "x")}' 2>/dev/null && echo ROOTWROTE; echo end`);
      setLinuxSpawnStepForTest(undefined);
      console.log(`missing-roots [appeared, ${shape}]: exit=${res.exitCode} left out=${JSON.stringify((res.writeRootsLeftOut ?? []).map((l) => ({ ...l, path: l.path.split(base).join("<base>") })))} root wrote=${out.includes("ROOTWROTE")} target entries=${readdirSync(target).length}`);
      expect(res.exitCode).toBe(0);
      expect(out).toContain("end");
      expect(res.writeRootsLeftOut).toEqual([{ path: root, reason: "appeared" }]);
      expect(out.includes("ROOTWROTE")).toBe(false);
      expect(readdirSync(target)).toEqual([]);
      if (shape === "a folder") expect(readdirSync(root)).toEqual([]);
    }, 60_000);
  }

  test("a root the runtime made, replaced by a symbolic link before the bind: refused (`WriteRootChangedError`), the link's target untouched", async () => {
    const base = temp("swap-made");
    const cwd = join(base, "cwd");
    mkdirSync(cwd);
    const target = join(base, "target");
    mkdirSync(target);
    const root = join(base, "outputs");
    setLinuxSpawnStepForTest((step) => {
      if (step !== "made") return;
      renameSync(root, join(base, "moved"));
      symlinkSync(target, root);
    });
    const got = await run(cwd, [cwd, root], `echo X > '${join(root, "x")}'; echo end`).then((v) => v, (e: unknown) => e);
    setLinuxSpawnStepForTest(undefined);
    console.log(`missing-roots [made, then swapped]: refused=${got instanceof WriteRootChangedError} target entries=${readdirSync(target).length}`);
    expect(got).toBeInstanceOf(WriteRootChangedError);
    expect(readdirSync(target)).toEqual([]);
  }, 60_000);

  test("a root that was there, replaced by another folder before the bind: refused (`WriteRootChangedError`), as before", async () => {
    const base = temp("swap-there");
    const cwd = join(base, "cwd");
    mkdirSync(cwd);
    const root = join(base, "outputs");
    mkdirSync(root);
    setLinuxSpawnStepForTest((step) => {
      if (step !== "made") return;
      renameSync(root, join(base, "moved"));
      mkdirSync(root);
    });
    const got = await run(cwd, [cwd, root], `echo X > '${join(root, "x")}'; echo end`).then((v) => v, (e: unknown) => e);
    setLinuxSpawnStepForTest(undefined);
    console.log(`missing-roots [there, then swapped]: refused=${got instanceof WriteRootChangedError}`);
    expect(got).toBeInstanceOf(WriteRootChangedError);
    expect(existsSync(join(root, "x"))).toBe(false);
  }, 60_000);
});
