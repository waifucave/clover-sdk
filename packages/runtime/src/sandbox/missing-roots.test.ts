// Write roots that are not there when a command's sandbox is drawn (Linux, real bubblewrap). Such a root gets its identity when the make reaches it: made by the
// runtime on the way to its project folder (`ensureProtectedFolders`, as every release did), or there by then (another spawn made it); from the folder itself,
// opened without following a link and read back as its own path. It is then bound as checked. A root that can't be made (`missing`), whose path is a link or
// leads elsewhere (`appeared`), or that is not a folder is LEFT OUT of the command's sandbox: never bound, nothing made there, the command runs, and the result
// names it. A root that had an identity and changed before the bind is refused (`WriteRootChangedError`).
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

  test("a root another process makes after the record, as a plain folder: recorded when the make reaches it, bound as checked, the write lands", async () => {
    const base = temp("appear-dir");
    const cwd = join(base, "cwd");
    mkdirSync(cwd);
    const root = join(base, "late");
    setLinuxSpawnStepForTest((step) => { if (step === "recorded") mkdirSync(root); });
    const { res, out } = await run(cwd, [cwd, root], `echo X > '${join(root, "x")}' && echo ROOTWROTE; echo end`);
    setLinuxSpawnStepForTest(undefined);
    console.log(`missing-roots [made elsewhere, a folder]: exit=${res.exitCode} left out=${JSON.stringify(res.writeRootsLeftOut ?? [])} roots bound=${res.writeRootBind} root wrote=${out.includes("ROOTWROTE")}`);
    expect(res.exitCode).toBe(0);
    expect(res.writeRootsLeftOut).toBeUndefined();
    expect(out).toContain("ROOTWROTE");
    expect(readFileSync(join(root, "x"), "utf8")).toBe("X\n");
  }, 60_000);

  test("a root that appears after the record as a symbolic link to another folder: judged by its own path, left out (`appeared`), never bound, nothing made at the target, the command runs", async () => {
    const base = temp("appear-link");
    const cwd = join(base, "cwd");
    mkdirSync(cwd);
    const target = join(base, "target");
    mkdirSync(target);
    const root = join(base, "late");
    setLinuxSpawnStepForTest((step) => { if (step === "recorded") symlinkSync(target, root); });
    const { res, out } = await run(cwd, [cwd, root], `echo X > '${join(root, "x")}' 2>/dev/null && echo ROOTWROTE; echo end`);
    setLinuxSpawnStepForTest(undefined);
    console.log(`missing-roots [appeared, a link]: exit=${res.exitCode} left out=${JSON.stringify((res.writeRootsLeftOut ?? []).map((l) => ({ ...l, path: l.path.split(base).join("<base>") })))} root wrote=${out.includes("ROOTWROTE")} target entries=${readdirSync(target).length}`);
    expect(res.exitCode).toBe(0);
    expect(out).toContain("end");
    expect(res.writeRootsLeftOut).toEqual([{ path: root, reason: "appeared" }]);
    expect(out.includes("ROOTWROTE")).toBe(false);
    expect(readdirSync(target)).toEqual([]);
  }, 60_000);

  test("an upper level of a missing root's chain swapped for a link after its make: the root's real place is not its path, so it is left out (`appeared`), nothing bound behind the link, the command runs", async () => {
    const base = temp("chain-swap");
    const cwd = join(base, "cwd");
    mkdirSync(cwd);
    const elsewhere = join(base, "elsewhere");
    mkdirSync(elsewhere);
    const upper = join(base, "a");
    const root = join(upper, "b", "outputs");
    let swapped = false;
    setLinuxSpawnStepForTest((step, path) => {
      if (step !== "mkdir" || path !== upper || swapped) return;
      swapped = true;
      renameSync(upper, join(base, "a-moved"));
      symlinkSync(elsewhere, upper);
    });
    const { res, out } = await run(cwd, [cwd, root], `echo X > '${join(root, "x")}' 2>/dev/null && echo ROOTWROTE; echo end`);
    setLinuxSpawnStepForTest(undefined);
    console.log(`missing-roots [upper level swapped]: swapped=${swapped} exit=${res.exitCode} left out=${JSON.stringify((res.writeRootsLeftOut ?? []).map((l) => ({ ...l, path: l.path.split(base).join("<base>") })))} root wrote=${out.includes("ROOTWROTE")} written behind the link=${existsSync(join(elsewhere, "b", "outputs", "x"))}`);
    expect(swapped).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(res.writeRootsLeftOut).toEqual([{ path: root, reason: "appeared" }]);
    expect(out.includes("ROOTWROTE")).toBe(false);
    expect(existsSync(join(elsewhere, "b", "outputs", "x"))).toBe(false);
  }, 60_000);

  test("two spawns in two processes find one root missing and race to make it (a barrier after both recorded): both record it, both commands write into it", async () => {
    const base = temp("race");
    const cwd = join(base, "cwd");
    mkdirSync(cwd);
    const barrier = join(base, "barrier");
    mkdirSync(barrier);
    const root = join(base, "home", "outputs", "s_1");
    const fixture = join(import.meta.dir, "missing-roots-race.fixture.ts");
    const winterHome = join(base, "winter-home");
    mkdirSync(winterHome);
    const start = (me: string, other: string) => Bun.spawn([process.execPath, fixture, cwd, root, barrier, me, other, winterHome], { stdout: "pipe", stderr: "pipe", env: process.env });
    const procs = [start("A", "B"), start("B", "A")];
    const said = await Promise.all(procs.map(async (p) => { const text = await new Response(p.stdout).text(); await p.exited; return text.trim().split("\n").pop() ?? ""; }));
    console.log(`missing-roots [race]: ${said.map((l) => l.split(base).join("<base>")).join(" | ")}`);
    for (const line of said) {
      const r = JSON.parse(line) as { exit?: number | null; leftOut?: unknown[]; wrote?: boolean; error?: string };
      expect(r.error).toBeUndefined();
      expect([r.exit, r.leftOut, r.wrote]).toEqual([0, [], true]);
    }
    expect([readFileSync(join(root, "A"), "utf8"), readFileSync(join(root, "B"), "utf8")]).toEqual(["A\n", "B\n"]);
  }, 90_000);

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
