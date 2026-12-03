// Write roots that are not there when a command's sandbox is drawn (Linux, real bubblewrap). Such a root gets its identity when the make reaches it: made by the
// runtime on the way to its project folder (`ensureProtectedFolders`, as every release did), or there by then (another spawn made it); from the folder itself,
// opened without following a link and read back as its own path. It is then bound as checked. A root that can't be made (`missing`), whose path is a link or
// leads elsewhere (`appeared`), or that is not a folder is LEFT OUT of the command's sandbox: never bound, nothing made there, the command runs, and the result
// names it. A root that had an identity and changed before the bind is refused (`WriteRootChangedError`).
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WriteRootChangedError, findBwrap, linuxAllowBindMode } from "./linux-bwrap.ts";
import { linuxSandboxReady, runCommand, setLinuxSpawnStepForTest, type RunCommandResult } from "./spawn.ts";
import type { EndSaid, EndSide } from "./missing-roots-end.fixture.ts";
import { WINTER_BRAND } from "@waifucave/clover-agent-sdk";
import { protectedPathsNote } from "../tools/impl/bash.ts";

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
  // A CI step that puts the temp folders on a given file system (`CLOVER_EXPECT_TEMP_FS`, ci.yml's overlayfs step): the rows below run there, or this fails.
  test("the temp folders are on the file system the step names, when it names one", () => {
    const want = process.env.CLOVER_EXPECT_TEMP_FS;
    const got = Bun.spawnSync(["stat", "-f", "-c", "%T", realpathSync(tmpdir())]).stdout.toString().trim();
    console.log(`missing-roots [temp file system]: ${got}${want !== undefined ? ` (the step names ${want})` : ""}`);
    if (want !== undefined) expect(got).toBe(want);
  });
  test("the bind mode a CI step forces for the whole run (`CLOVER_FORCE_BIND_MODE`) is the one these rows bind in, whatever ran before them in this process", () => {
    const step = process.env.CLOVER_FORCE_BIND_MODE;
    const answered = linuxAllowBindMode(findBwrap()!);
    console.log(`missing-roots [step mode]: forced=${step ?? "none"} answered=${answered}`);
    if (step === "path-recheck" || step === "descriptor") expect(answered).toBe(step);
  });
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

  for (const order of ["parent first", "child first"] as const) {
    for (const homeShape of ["the runtime's home is its own folder", "the runtime's home is the product home itself"] as const) {
      test(`a fresh bot with a nested root and a deny list (${order}; ${homeShape}): every root made and bound; one a write deny covers is named read-only, in the result and in Bash's note`, async () => {
        const person = temp("nested");
        const home = join(person, ".moss");
        const scratch = join(home, "scratch", "luna");
        mkdirSync(scratch, { recursive: true });
        const runtimeHome = homeShape === "the runtime's home is its own folder" ? join(home, "sdk") : home;
        mkdirSync(runtimeHome, { recursive: true });
        const outputs = join(home, "outputs", "b_luna"), routines = join(home, "routines", "luna"), memory = join(home, "bots", "luna", "memory");
        const plugins = join(home, "plugins"), plug = join(plugins, "alpha-plug");
        const nested = order === "parent first" ? [plugins, plug] : [plug, plugins];
        const writes = [outputs, routines, memory, plug, plugins];
        const command = `${writes.map((m, i) => `echo W${i} > '${join(m, "p.txt")}' 2>/dev/null && echo OK${i}`).join("; ")}; echo end`;
        let out = "";
        const res = await runCommand({ command, cwd: scratch, env: { ...process.env, TMPDIR: scratch }, timeoutMs: 30_000, settings: {}, home: person, winterHome: runtimeHome,
          writableRoots: [scratch, outputs, routines, memory, ...nested],
          denyWritePaths: [join(plugins, ".moss-kept-folder"), join(plug, ".moss-kept-folder"), join(plugins, "node_modules")],
          onStdout: (c: Buffer) => { out += c.toString(); }, onStderr: () => {} } as never) as RunCommandResult;
        const landed = writes.map((_, i) => out.includes(`OK${i}`));
        const rel = (v: unknown): string => JSON.stringify(v ?? []).split(person).join("<person>");
        console.log(`missing-roots [nested, ${order}, ${homeShape}]: exit=${res.exitCode} bound=${res.writeRootBind} left out=${rel(res.writeRootsLeftOut)} read-only=${rel(res.writeRootsReadOnly)} landed=${JSON.stringify(landed)}`);
        expect(res.exitCode).toBe(0);
        expect(res.writeRootsLeftOut).toBeUndefined();
        for (const m of writes) expect(isPlainFolder(m)).toBe(true);
        if (homeShape === "the runtime's home is its own folder") {
          expect(landed).toEqual([true, true, true, true, true]);
          expect(res.writeRootsReadOnly).toBeUndefined();
        } else {
          // The runtime's home floor keeps `<its home>/plugins` read-only: both roots there are named, the rest land.
          expect(landed).toEqual([true, true, true, false, false]);
          expect((res.writeRootsReadOnly ?? []).map((r) => r.path).sort()).toEqual([plugins, plug].sort());
          expect(protectedPathsNote(undefined, undefined, res)).toContain("named writable but read-only to this command");
        }
      }, 60_000);
    }
  }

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

  test("a left-out root is named at the command's start too (`onSpawned`'s start report, a background command's start note), not only on the result", async () => {
    const base = temp("start-note");
    const cwd = join(base, "cwd");
    mkdirSync(cwd);
    const parent = join(base, "locked");
    mkdirSync(parent);
    chmodSync(parent, 0o555);
    const root = join(parent, "outputs");
    let started: { writeRootsLeftOut?: unknown } | undefined;
    try {
      const res = await runCommand({ command: "true", cwd, env: { ...process.env, TMPDIR: cwd }, timeoutMs: 30_000, settings: {}, writableRoots: [cwd, root], onSpawned: (i: { startReport?: { writeRootsLeftOut?: unknown } }) => { started = i.startReport ?? {}; }, onStdout: () => {}, onStderr: () => {} } as never) as RunCommandResult;
      console.log(`missing-roots [start report]: exit=${res.exitCode} at start=${JSON.stringify(((started?.writeRootsLeftOut ?? []) as { path: string; reason: string }[]).map((l) => ({ ...l, path: l.path.split(base).join("<base>") })))}`);
      expect(res.exitCode).toBe(0);
      expect(started?.writeRootsLeftOut).toEqual([{ path: root, reason: "missing" }]);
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

  // Another account's folder needs `sudo` to make: only on a GitHub-hosted runner (never on a person's machine); elsewhere the row says it did not run.
  const hosted = process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted";
  test("a root another account makes after the record (here root, by sudo on a CI runner): not this user's, so left out (`appeared`), never bound, the command runs", async () => {
    if (!hosted) { console.log("missing-roots [made elsewhere, another owner]: NOT RUN (needs sudo, only on a GitHub-hosted runner)"); return; }
    const base = temp("appear-owner");
    const cwd = join(base, "cwd");
    mkdirSync(cwd);
    const root = join(base, "late");
    let made = -1;
    setLinuxSpawnStepForTest((step) => { if (step === "recorded") made = Bun.spawnSync(["sudo", "-n", "install", "-d", "-o", "root", "-g", "root", "-m", "0777", root]).exitCode; });
    try {
      const { res, out } = await run(cwd, [cwd, root], `echo X > '${join(root, "x")}' 2>/dev/null && echo ROOTWROTE; echo end`);
      setLinuxSpawnStepForTest(undefined);
      const owner = existsSync(root) ? statSync(root).uid : -1;
      console.log(`missing-roots [made elsewhere, another owner]: sudo=${made} owner=${owner} exit=${res.exitCode} left out=${JSON.stringify((res.writeRootsLeftOut ?? []).map((l) => ({ ...l, path: l.path.split(base).join("<base>") })))} root wrote=${out.includes("ROOTWROTE")}`);
      expect([made, owner]).toEqual([0, 0]);
      expect(res.exitCode).toBe(0);
      expect(res.writeRootsLeftOut).toEqual([{ path: root, reason: "appeared" }]);
      expect(out.includes("ROOTWROTE")).toBe(false);
    } finally {
      setLinuxSpawnStepForTest(undefined);
      Bun.spawnSync(["sudo", "-n", "rm", "-rf", "--", root]);
    }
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

  test("a missing root whose name comes to lead to a folder holding another root of the command's: that root's protected folder is made and held as any root's; the root that leads there is left out", async () => {
    const base = temp("lead-to-root");
    const cwd = join(base, "cwd");
    mkdirSync(cwd);
    const there = join(base, "there");
    const other = join(there, "other");
    mkdirSync(other, { recursive: true });
    const late = join(base, "late");
    const proj = WINTER_BRAND.projectDirName;
    setLinuxSpawnStepForTest((step) => { if (step === "recorded") symlinkSync(there, late); });
    const { res, out } = await run(cwd, [cwd, late, other], `mkdir -p '${join(other, proj, "m")}' 2>/dev/null && echo PM; echo Y > '${join(other, "ok")}' && echo OW; echo end`);
    setLinuxSpawnStepForTest(undefined);
    console.log(`missing-roots [leads to another root]: exit=${res.exitCode} left out=${JSON.stringify((res.writeRootsLeftOut ?? []).map((l) => ({ ...l, path: l.path.split(base).join("<base>") })))} other root wrote=${out.includes("OW")} its protected folder written=${out.includes("PM")}`);
    expect(res.exitCode).toBe(0);
    expect(res.writeRootsLeftOut).toEqual([{ path: late, reason: "appeared" }]);
    expect([out.includes("OW"), out.includes("PM")]).toEqual([true, false]);
    expect(existsSync(join(other, proj, "m"))).toBe(false);
  }, 60_000);

  test("the run's record (what a crash recovery reads) names the roots as they were at the start, a left-out root not among them, however its name leads by then", async () => {
    const base = temp("record-roots");
    const cwd = join(base, "cwd");
    mkdirSync(cwd);
    const wh = join(base, "wh");
    mkdirSync(wh);
    const target = join(base, "target");
    mkdirSync(target);
    const kept = join(base, "kept");
    mkdirSync(kept);
    const late = join(base, "late");
    setLinuxSpawnStepForTest((step) => { if (step === "recorded") symlinkSync(target, late); });
    let record: { roots?: { cwd?: string; writableRoots?: string[] } } | undefined;
    let records = -1;
    const res = await runCommand({ command: "echo UP; sleep 0.5; echo end", cwd, winterHome: wh, env: { ...process.env, TMPDIR: cwd }, timeoutMs: 30_000, settings: {}, writableRoots: [cwd, late, kept],
      onStdout: (c: Buffer) => {
        if (records >= 0 || !c.toString().includes("UP")) return;
        const dir = join(wh, "sandbox-runs");
        const names = existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith(".json")) : [];
        records = names.length;
        if (names.length === 1) record = JSON.parse(readFileSync(join(dir, names[0]!), "utf8")) as typeof record;
      }, onStderr: () => {} } as never) as RunCommandResult;
    setLinuxSpawnStepForTest(undefined);
    const roots = record?.roots;
    console.log(`missing-roots [record roots]: exit=${res.exitCode} records=${records} cwd=${roots?.cwd?.split(base).join("<base>")} roots=${JSON.stringify((roots?.writableRoots ?? []).map((r) => r.split(base).join("<base>")))}`);
    expect(res.exitCode).toBe(0);
    expect(res.writeRootsLeftOut).toEqual([{ path: late, reason: "appeared" }]);
    expect(records).toBe(1);
    expect(roots).toEqual({ cwd, writableRoots: [cwd, kept] });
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

// Two commands that share a write root or a project. The folders made for a command are kept at its end; a protected folder's identity is taken when it is
// held, and its end compares it; what would move aside moves only when no other command is live, and is otherwise left and said.
const END_FIXTURE = join(import.meta.dir, "missing-roots-end.fixture.ts");
const untilThere = async (p: string): Promise<boolean> => { const end = Date.now() + 30_000; while (!existsSync(p) && Date.now() < end) await Bun.sleep(10); return existsSync(p); };
type Harness = (a: EndSide) => Promise<EndSaid>;
const asProcess: Harness = async (a) => {
  const p = Bun.spawn([process.execPath, END_FIXTURE, JSON.stringify(a)], { stdout: "pipe", stderr: "pipe", env: process.env });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  const line = out.trim().split("\n").pop() ?? "";
  try { return JSON.parse(line) as EndSaid; } catch { return { error: `no result: ${line.slice(0, 200)} ${err.slice(-300)}` }; }
};
const asWorker: Harness = (a) => new Promise((resolve) => {
  const w = new Worker(END_FIXTURE);
  const done = (said: EndSaid): void => { clearTimeout(timer); resolve(said); void w.terminate(); };
  const timer = setTimeout(() => done({ error: "no result in 60 s" }), 60_000);
  w.onmessage = (e: MessageEvent<EndSaid>) => done(e.data);
  w.onerror = (e: ErrorEvent) => done({ error: String(e.message) });
  w.postMessage(a);
});
const HARNESSES = [["two processes", asProcess], ["two Workers in one process", asWorker]] as const;
const go = (barrier: string, name: string): void => writeFileSync(join(barrier, name), "");
/** A live run's record of another process (this test's own), so a command's end is not alone. */
const otherLiveRecord = (wh: string): void => {
  mkdirSync(join(wh, "sandbox-runs"), { recursive: true, mode: 0o700 });
  writeFileSync(join(wh, "sandbox-runs", `${process.pid}-0-other.json`), JSON.stringify({ unheld: [], made: [], roots: { cwd: "/", writableRoots: [] } }), { mode: 0o600 });
  chmodSync(join(wh, "sandbox-runs", `${process.pid}-0-other.json`), 0o600);
};
const rel = (base: string, v: unknown): string => JSON.stringify(v).split(base).join("<base>");

describe.skipIf(skip)("commands that share a write root or a project (real bubblewrap)", () => {
  for (const h of [0, 1] as const) {
    test(`one command alone${h === 1 ? ", with a home" : ", no home"}: the root and the protected folder made for it are still there at its end, empty`, async () => {
      const base = temp("end-alone");
      const cwd = join(base, "cwd");
      mkdirSync(cwd);
      const wh = join(base, "wh");
      mkdirSync(wh);
      const root = join(base, "home", "bots", "luna", "memory");
      const proj = join(root, WINTER_BRAND.projectDirName);
      const res = await runCommand({ command: "true", cwd, env: { ...process.env, TMPDIR: cwd }, timeoutMs: 30_000, settings: {}, writableRoots: [cwd, root], ...(h === 1 ? { winterHome: wh } : {}), onStdout: () => {}, onStderr: () => {} } as never) as RunCommandResult;
      console.log(`missing-roots [kept, alone, h=${h}]: exit=${res.exitCode} root=${isPlainFolder(root)} project folder=${isPlainFolder(proj)} entries=${JSON.stringify(isPlainFolder(proj) ? readdirSync(proj) : null)}`);
      expect(res.exitCode).toBe(0);
      expect([isPlainFolder(root), isPlainFolder(proj)]).toEqual([true, true]);
      expect(readdirSync(proj)).toEqual([]);
    }, 60_000);
  }

  for (const [label, harness] of HARNESSES) {
    for (const timing of ["B runs while A ends", "A ends inside B's start", "B starts after A ended", "B ends before A"] as const) {
      for (const h of [0, 1] as const) {
        test(`${label}, ${timing}${h === 1 ? ", with a home" : ", no home"}: the root and its protected folder stay held for B throughout; B's writes into the root land, a new name in the protected folder does not`, async () => {
          const base = temp("end-shared");
          const barrier = join(base, "barrier"), cwdA = join(base, "cwd-a"), cwdB = join(base, "cwd-b"), wh = join(base, "wh");
          for (const d of [barrier, cwdA, cwdB, wh]) mkdirSync(d);
          const root = join(base, "home", "bots", "luna", "memory");
          const proj = join(root, WINTER_BRAND.projectDirName);
          const forced = process.env.CLOVER_FORCE_BIND_MODE;
          const common = { root, barrier, ...(h === 1 ? { winterHome: wh } : {}), ...(forced !== undefined ? { forced } : {}) };
          const bSide: EndSide = { side: "B", cwd: cwdB, probe: join(proj, "m"), ...common, ...(timing === "A ends inside B's start" ? { hold: "made" as const } : {}) };
          const a = harness({ side: "A", cwd: cwdA, ...common });
          await untilThere(join(barrier, "A-up"));
          let saidA: EndSaid, saidB: EndSaid;
          if (timing === "B starts after A ended") {
            go(barrier, "A-go"); saidA = await a;
            const b = harness(bSide); await untilThere(join(barrier, "B-up")); go(barrier, "B-go"); saidB = await b;
          } else if (timing === "B ends before A") {
            const b = harness(bSide); await untilThere(join(barrier, "B-up")); go(barrier, "B-go"); saidB = await b;
            go(barrier, "A-go"); saidA = await a;
          } else {
            const b = harness(bSide);
            await untilThere(join(barrier, timing === "B runs while A ends" ? "B-up" : "B-made"));
            go(barrier, "A-go"); saidA = await a;
            go(barrier, "A-ended"); go(barrier, "B-go"); saidB = await b;
          }
          console.log(`missing-roots [shared, ${label}, ${timing}, h=${h}]: A=${rel(base, saidA)} B=${rel(base, saidB)} root=${isPlainFolder(root)} project folder=${isPlainFolder(proj)} entries=${JSON.stringify(isPlainFolder(proj) ? readdirSync(proj) : null)}`);
          expect([saidA.error, saidA.exit, saidB.error, saidB.exit]).toEqual([undefined, 0, undefined, 0]);
          expect([saidB.wrote, saidB.probed]).toEqual([true, false]);
          expect([isPlainFolder(root), isPlainFolder(proj)]).toEqual([true, true]);
          expect(readdirSync(proj)).toEqual([]);
          expect(readFileSync(join(root, "B"), "utf8")).toBe("B\n");
        }, 120_000);
      }
    }
  }

  // The protected folder made for B is taken away by another process: before B's plan is drawn (a protected name written there is checked at B's end like any
  // path missing at the start), once the plan is drawn (B's command does not run; B's end says the folder held for it is gone), or while B's command runs (B's
  // end compares the folder there with the one held, and moves another aside when no other command is live, else leaves it and says why).
  for (const [label, harness] of HARNESSES) {
    for (const when of ["before B's plan is drawn", "once B's plan is drawn", "while B's command runs"] as const) {
      for (const where of ["with a home, alone", "with a home, another command live", "no home"] as const) {
        test(`${label}: the protected folder made for B is taken away ${when} (${where}): B's end says what it found and moves aside only when alone`, async () => {
          const base = temp("end-replaced");
          const barrier = join(base, "barrier"), cwdB = join(base, "cwd-b"), wh = join(base, "wh");
          for (const d of [barrier, cwdB, wh]) mkdirSync(d);
          const root = join(base, "home", "bots", "luna", "memory");
          const proj = join(root, WINTER_BRAND.projectDirName);
          const forced = process.env.CLOVER_FORCE_BIND_MODE;
          if (where === "with a home, another command live") otherLiveRecord(wh);
          const named = join(proj, "settings.json");
          const b = harness({ side: "B", cwd: cwdB, root, barrier, alone: true, probe: join(proj, "m"), file: named, ...(where !== "no home" ? { winterHome: wh } : {}), ...(forced !== undefined ? { forced } : {}),
            ...(when === "once B's plan is drawn" ? { hold: "planned" as const } : when === "before B's plan is drawn" ? { hold: "made" as const } : {}) });
          if (when === "before B's plan is drawn") {
            await untilThere(join(barrier, "B-made"));
            rmdirSync(proj);
            go(barrier, "A-ended");
            go(barrier, "B-go");
          } else if (when === "once B's plan is drawn") {
            await untilThere(join(barrier, "B-planned"));
            rmdirSync(proj);
            go(barrier, "removed");
            go(barrier, "B-go");
          } else {
            await untilThere(join(barrier, "B-up"));
            rmdirSync(proj);
            go(barrier, "B-go");
          }
          const saidB = await b;
          const onDisk = existsSync(join(proj, "m"));
          console.log(`missing-roots [replaced, ${label}, ${when}, ${where}]: exit=${saidB.exit} moved=${rel(base, saidB.quarantined)} left=${rel(base, saidB.notMoved)} gone=${rel(base, saidB.heldGone)} m on disk=${onDisk} settings on disk=${existsSync(named)}`);
          expect(saidB.error).toBeUndefined();
          if (when === "before B's plan is drawn") {
            // Nothing was there to hold: the protected folder B's command made in its place is checked at its end as a path missing at the start, the folder
            // itself, whatever is in it.
            expect(saidB.exit).toBe(0);
            if (where === "with a home, alone") {
              expect(saidB.quarantined).toContain(proj);
              expect([existsSync(proj), onDisk]).toEqual([false, false]);
            } else {
              expect(saidB.notMoved).toContainEqual({ path: proj, why: where === "no home" ? "there is no quarantine folder to move it to" : "another command still holds it" });
            }
          } else if (when === "once B's plan is drawn") {
            // Nothing took its place and B's command never ran: the end says the folder held for B is gone.
            expect([saidB.exit === 0, saidB.wrote]).toEqual([false, false]);
            expect(saidB.heldGone).toContain(proj);
            expect(onDisk).toBe(false);
          } else if (where === "with a home, alone") {
            expect(saidB.quarantined).toContain(proj);
            expect(onDisk).toBe(false);
          } else {
            expect(saidB.notMoved).toContainEqual({ path: proj, why: where === "no home" ? "there is no quarantine folder to move it to" : "another command still holds it" });
          }
        }, 120_000);
      }
    }
  }

  // The mutation check for the rows above: with the held identities taken only from the write denies that are there, B's end misses the folder found in the
  // protected folder's place while B's command ran (the row "while B's command runs, with a home, alone" would fail).
  test("the check of those rows: held identities taken only from the write denies that are there miss the folder in the protected folder's place", async () => {
    const base = temp("end-mutation");
    const barrier = join(base, "barrier"), cwdB = join(base, "cwd-b"), wh = join(base, "wh");
    for (const d of [barrier, cwdB, wh]) mkdirSync(d);
    const root = join(base, "home", "bots", "luna", "memory");
    const proj = join(root, WINTER_BRAND.projectDirName);
    const forced = process.env.CLOVER_FORCE_BIND_MODE;
    const b = asProcess({ side: "B", cwd: cwdB, root, barrier, alone: true, probe: join(proj, "m"), winterHome: wh, heldFromDeniesOnly: true, ...(forced !== undefined ? { forced } : {}) });
    await untilThere(join(barrier, "B-up"));
    rmdirSync(proj);
    go(barrier, "B-go");
    const saidB = await b;
    console.log(`missing-roots [mutation, held from denies only]: moved=${rel(base, saidB.quarantined)} m on disk=${existsSync(join(proj, "m"))}`);
    expect(saidB.error).toBeUndefined();
    expect(saidB.quarantined).not.toContain(proj);
    expect(existsSync(join(proj, "m"))).toBe(true);
  }, 120_000);

  // A protected file one command wrote while another holds it read-only: the first command's end does not move it while the other lives, and says so; the
  // other's command still cannot write it.
  for (const [label, harness] of HARNESSES) {
    test(`${label}: a protected file A wrote that B then holds: A's end leaves it while B lives and says why; B cannot write it`, async () => {
      const base = temp("end-file");
      const barrier = join(base, "barrier"), project = join(base, "project"), wh = join(base, "wh");
      for (const d of [barrier, project, wh]) mkdirSync(d);
      const root = join(base, "home", "outputs");
      const file = join(project, ".mcp.json");
      const forced = process.env.CLOVER_FORCE_BIND_MODE;
      const common = { root, barrier, winterHome: wh, ...(forced !== undefined ? { forced } : {}) };
      const a = harness({ side: "A", cwd: project, plant: file, ...common });
      await untilThere(join(barrier, "A-up"));
      const b = harness({ side: "B", cwd: project, file, ...common });
      await untilThere(join(barrier, "B-up"));
      go(barrier, "A-go");
      const saidA = await a;
      go(barrier, "B-go");
      const saidB = await b;
      console.log(`missing-roots [file held by another, ${label}]: A left=${rel(base, saidA.notMoved)} A moved=${rel(base, saidA.quarantined)} B wrote it=${saidB.filed}`);
      expect([saidA.error, saidB.error]).toEqual([undefined, undefined]);
      expect(saidA.notMoved).toContainEqual({ path: file, why: "another command still holds it" });
      expect(saidA.quarantined).toEqual([]);
      expect(saidB.filed).toBe(false);
    }, 120_000);
  }

  test("the runtime's own bookkeeping in the home (its run records) is write-denied to the command, even with the home a write root", async () => {
    const base = temp("runs-denied");
    const cwd = join(base, "cwd");
    mkdirSync(cwd);
    const wh = join(base, "wh");
    mkdirSync(join(wh, "sandbox-runs"), { recursive: true });
    let out = "";
    const res = await runCommand({ command: `echo x > '${join(wh, "sandbox-runs", "x.json")}' 2>/dev/null && echo RUNSWROTE; mkdir '${join(wh, "sandbox-runs", "d")}' 2>/dev/null && echo RUNSMADE; echo end`, cwd, winterHome: wh, env: { ...process.env, TMPDIR: cwd }, timeoutMs: 30_000, settings: {}, writableRoots: [cwd, wh],
      onStdout: (c: Buffer) => { out += c.toString(); }, onStderr: () => {} } as never) as RunCommandResult;
    console.log(`missing-roots [runs folder]: exit=${res.exitCode} bound=${res.writeRootBind} written=${out.includes("RUNSWROTE")} made=${out.includes("RUNSMADE")}`);
    expect(res.exitCode).toBe(0);
    expect([out.includes("RUNSWROTE"), out.includes("RUNSMADE"), existsSync(join(wh, "sandbox-runs", "x.json"))]).toEqual([false, false, false]);
  }, 60_000);
});
