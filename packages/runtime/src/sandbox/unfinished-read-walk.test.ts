// A read deny pattern's walk that can't finish (Linux): only the part the walk did not reach is masked for reads in that command, never the whole folder it walks. The walk
// goes level by level, each folder's names in order, so what it reaches is decided by the entries it may read; every folder it did not enter is masked, the matches it found are
// masked as any match, and what it walked stays readable. Past `UNWALKED_MASKS_PER_WALK` folders, the nearest common parents are masked instead, and named. A prefix reached
// with the command's allowance spent still has its own top level listed (the floor). The write side keeps its own rule: a root an unfinished walk covers is not writable.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeDenyPaths } from "../tools/sandbox-run-inputs.ts";
import { collapseUnwalked, expandPatternsChecked, perCommandExpander, realBwrapFs, setPatternWalkBudgetForTest, UNWALKED_MASKS_PER_COMMAND, UNWALKED_MASKS_PER_WALK, type BwrapFs } from "./linux-bwrap.ts";
import { linuxSandboxListsFor, type SandboxSettings, type SeatbeltProfileInput } from "./profile.ts";
import { linuxSandboxReady, maskedForReadsLine, MASKED_FOR_READS_NOTE_CAP, runCommand } from "./spawn.ts";

const TEMP: string[] = [];
afterAll(() => { for (const d of TEMP.splice(0)) rmSync(d, { recursive: true, force: true }); });
const mk = (...p: string[]): string => { mkdirSync(join(...p), { recursive: true }); return join(...p); };
const temp = (l: string): string => { const d = realpathSync(mkdtempSync(join(tmpdir(), `clover-urw-${l}-`))); TEMP.push(d); return d; };
const bwrap = process.platform === "linux" && linuxSandboxReady();
// CLOVER_REQUIRE_SANDBOX=1 (CI's sandbox jobs): the bubblewrap rows run, and fail, on Linux where they would otherwise skip for want of the sandbox.
const required = process.env.CLOVER_REQUIRE_SANDBOX === "1";
const skipBwrap = !bwrap && !(required && process.platform === "linux");
test("bubblewrap is present for the rows below on Linux (its absence is said here; CLOVER_REQUIRE_SANDBOX=1 makes it a failure)", () => {
  if (process.platform === "linux" && !bwrap) console.warn("unfinished-read-walk: NO bubblewrap on this machine: the real-sandbox rows below are SKIPPED");
  expect(bwrap || process.platform !== "linux" || !required).toBe(true);
});

function fakeFs(dirs: readonly string[], files: readonly string[] = []): BwrapFs {
  const d = new Set(dirs), f = new Set(files);
  return {
    kind: (p) => (d.has(p) ? "dir" : f.has(p) ? "file" : null),
    list: (dir) => [...d, ...f].filter((p) => p !== dir && p.startsWith(`${dir === "/" ? "" : dir}/`) && !p.slice(dir.length + 1).includes("/")).map((p) => p.slice(dir.length + 1)),
    mountStops: () => new Set(),
  };
}
const pad = (i: number) => String(i).padStart(4, "0");
const env = /\/\.env$/;

describe("the walk names what it did not reach", () => {
  /** `/h`: a note, `aa/` (a file and a secret), `big/` (40 folders of one file), `proj/` (a secret, `src/app.txt`), `zz/` (a secret). */
  const tree = () => {
    const big = Array.from({ length: 40 }, (_, i) => `/h/big/d${pad(i)}`);
    return fakeFs(["/h", "/h/aa", "/h/big", ...big, "/h/proj", "/h/proj/src", "/h/zz"],
      ["/h/notes.txt", "/h/aa/ok.txt", "/h/aa/.env", ...big.map((b) => `${b}/f.txt`), "/h/proj/.env", "/h/proj/src/app.txt", "/h/zz/.env"]);
  };

  test("level by level, names in order: a stop names every folder not entered; the rest of a folder's listing is classified (a match found, a folder unwalked, a file nothing); the walked part's match is found", () => {
    // 5 at the top, 2 in aa, then big's listing runs out at its 13th name: d0012.. are classified from the listing, d0000..d0011 were queued, proj and zz were queued.
    const r = expandPatternsChecked("/h", [env], { fs: tree(), maxVisited: 19, maxMs: 60_000 });
    expect(r.complete).toBe(false);
    expect(r.short).toEqual(["entries"]);
    expect(r.found).toEqual([["/h/aa/.env"]]);
    expect(r.unwalked).toEqual([...Array.from({ length: 40 }, (_, i) => `/h/big/d${pad(i)}`), "/h/proj", "/h/zz"].sort());
    expect(r.unwalked).not.toContain("/h/aa");
    // The same tree, the same allowance: the same answer.
    expect(expandPatternsChecked("/h", [env], { fs: tree(), maxVisited: 19, maxMs: 60_000 })).toEqual(r);
  });

  test("a folder past the depth a walk goes, and node_modules past its own allowance, are unwalked while the walk goes on elsewhere", () => {
    const fs = fakeFs(["/p", "/p/a", "/p/a/b", "/p/a/b/c", "/p/node_modules", "/p/node_modules/x", "/p/node_modules/y", "/p/src", "/p/zz"], ["/p/src/app.txt", "/p/zz/.env", "/p/node_modules/x/i.js", "/p/node_modules/y/i.js"]);
    const deep = expandPatternsChecked("/p", [env], { fs, maxDepth: 1, maxMs: 60_000 });
    expect(deep.unwalked).toEqual(["/p/a/b"]);
    expect(deep.short).toEqual(["depth"]);
    expect(deep.found).toEqual([["/p/zz/.env"]]);
    const nm = expandPatternsChecked("/p", [env], { fs, maxSkippedVisited: 1, maxMs: 60_000 });
    expect(nm.unwalked).toEqual(["/p/node_modules/x", "/p/node_modules/y"]);
    expect(nm.found).toEqual([["/p/zz/.env"]]);
    expect(nm.complete).toBe(false);
  });

  test("the clock stops a walk only as a backstop, and the result says so", () => {
    let t = 0;
    const r = expandPatternsChecked("/h", [env], { fs: tree(), maxMs: 1_500, now: () => (t += 1_000) });
    expect(r.complete).toBe(false);
    expect(r.short).toEqual(["time"]);
    expect(r.unwalked!.length).toBeGreaterThan(0);
  });

  test("a match at the `levels` cut is found, a folder there is not entered and is not unwalked", () => {
    const r = expandPatternsChecked("/h", [/^\/h\/[^/]*\/\.env$/], { fs: tree(), maxVisited: 19, maxMs: 60_000, levels: 2 });
    // big's children lie at the cut: nothing below them can be a first match, so none is unwalked; proj and zz were queued, not entered.
    expect(r.unwalked).toEqual(["/h/proj", "/h/zz"]);
  });

  test("past the cap, the parents with the most unwalked children are put in their place, deepest first, never above the walk's folder; one inside another is dropped", () => {
    const groups = Array.from({ length: 10 }, (_, g) => Array.from({ length: 120 }, (_, i) => `/h/wide/g${g}/w${pad(i)}`));
    const dirs = [...groups[0]!.slice(0, 31), ...groups.slice(1).flat()];
    const c = collapseUnwalked("/h", dirs, 512);
    expect(c.unwalked.length).toBeLessThanOrEqual(512);
    expect(c.collapsed).toEqual(["/h/wide/g1", "/h/wide/g2", "/h/wide/g3", "/h/wide/g4", "/h/wide/g5", "/h/wide/g6"]);
    expect(c.unwalked).toContain("/h/wide/g0/w0000");
    expect(c.unwalked).not.toContain("/h/wide");
    expect(collapseUnwalked("/h", ["/h/a", "/h/a/b", "/h/c"], 512)).toEqual({ unwalked: ["/h/a", "/h/c"], collapsed: [] });
    // Every folder its own parent's only child: the deepest are lifted until they fit, at most to the walk's folder.
    expect(collapseUnwalked("/h", ["/h/a/x/1", "/h/b/y/2", "/h/c/z/3"], 2).unwalked).toEqual(["/h"]);
    expect(collapseUnwalked("/h", ["/h/a/x/1", "/h/b/y/2"], 2).unwalked).toEqual(["/h/a/x/1", "/h/b/y/2"]);
    expect(UNWALKED_MASKS_PER_WALK).toBe(512);
  });

  test("a prefix reached with the command's allowance spent: its own top level is listed (no entry counted, the clock not asked), each folder in it is unwalked, not the prefix", () => {
    const fs = fakeFs(["/w", "/w/a", "/q", "/q/sub"], ["/w/a/1", "/w/a/2", "/q/top.txt", "/q/.env", "/q/sub/f"]);
    const e = perCommandExpander({ fs, budget: { maxVisited: 2, maxMs: 60_000 }, sizes: new Map() });
    expect(e("/w", [env], { first: true }).complete).toBe(false);
    const q = e("/q", [env], { remaining: 1 });
    expect(q).toMatchObject({ complete: false, visited: 0, unwalked: ["/q/sub"], short: ["entries"], found: [["/q/.env"]] });
    let t = 0;
    const timed = perCommandExpander({ fs, budget: { maxVisited: 1_000, maxMs: 5 }, now: () => (t += 10), sizes: new Map() });
    timed("/w", [env], { first: true });
    expect(timed("/q", [env], { remaining: 1 })).toMatchObject({ complete: false, unwalked: ["/q/sub"], short: ["time"] });
  });
});

describe("the lists mask the unreached part only", () => {
  type Lists = Parameters<typeof linuxSandboxListsFor>[0];
  /** A real folder: `<h>/aa` (a file, a secret), `<h>/big` (60 folders), `<h>/proj` (a write root of its own), `<h>/zz` (a secret). */
  function home() {
    const h = temp("home");
    mkdirSync(join(h, "aa"));
    writeFileSync(join(h, "aa", "ok.txt"), "OK");
    writeFileSync(join(h, "aa", ".env"), "S");
    for (let i = 0; i < 60; i++) { mkdirSync(join(h, "big", `d${pad(i)}`), { recursive: true }); writeFileSync(join(h, "big", `d${pad(i)}`, "f.txt"), "F"); }
    mkdirSync(join(h, "proj", "src"), { recursive: true });
    writeFileSync(join(h, "proj", "src", "app.txt"), "APP");
    writeFileSync(join(h, "proj", ".env"), "S");
    mkdirSync(join(h, "zz"));
    writeFileSync(join(h, "zz", ".env"), "S");
    return h;
  }
  const small = (n: number) => perCommandExpander({ budget: { maxVisited: n, maxMs: 60_000 }, sizes: new Map() });

  test("the folders the walk did not enter are masked, the matches it found are masked, the walked part is not; the report names them; the root is not writable (the write side's rule)", () => {
    const h = home();
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: ["/**/.env"] } } } as never);
    const l = linuxSandboxListsFor({ allowNetwork: false, cwd: h, writableRoots: [h], ...d } as unknown as Lists, small(20) as never);
    const walk = l.unfinishedReadWalks!.find((u) => u.folder === h)!;
    expect(walk.masked).toEqual([...Array.from({ length: 60 }, (_, i) => join(h, "big", `d${pad(i)}`)), join(h, "proj"), join(h, "zz")].sort());
    expect(walk.by).toEqual(["entries"]);
    for (const m of walk.masked) expect(l.denyRead).toContain(m);
    expect(l.denyRead).toContain(join(h, "aa", ".env"));
    expect(l.denyRead).not.toContain(h);
    expect(l.denyRead).not.toContain(join(h, "aa"));
    expect(l.writableRoots).not.toContain(h);
    expect(maskedForReadsLine(l.unfinishedReadWalks!)).toContain(`${join(h, "big", "d0000")}, `);
    expect(maskedForReadsLine(l.unfinishedReadWalks!)).toContain(` and ${walk.masked.length - MASKED_FOR_READS_NOTE_CAP} more`);
    expect(maskedForReadsLine(l.unfinishedReadWalks!)).not.toContain(".env");
  });

  test("a write root inside the walk whose own walk finished whole keeps what lies in it unmasked (its walk reached it) and stays writable", () => {
    const h = home();
    const proj = join(h, "proj");
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: [`${h}/*/.env`] } } } as never);
    // The working folder's walk first, whole; the home's walk (a bounded pattern, two levels) runs out.
    const l = linuxSandboxListsFor({ allowNetwork: false, cwd: proj, writableRoots: [proj], ...d } as unknown as Lists, small(14) as never);
    const walk = l.unfinishedReadWalks!.find((u) => u.folder === h)!;
    expect(walk.masked).toEqual([join(h, "zz")]);
    expect(l.denyRead).not.toContain(proj);
    expect(l.denyRead).toContain(join(proj, ".env"));
    expect(l.writableRoots).toContain(proj);
  });

  test("the read patterns all bounded: a folder below their depth is not masked for reads, though the walk (deeper for the write protections at the same folder) did not enter it", () => {
    const h = home();
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: [`${h}/*/.env`] } } } as never);
    const l = linuxSandboxListsFor({ allowNetwork: false, cwd: h, writableRoots: [h], ...d } as unknown as Lists, small(20) as never);
    expect(l.unfinishedReadWalks!.find((u) => u.folder === h)!.masked).toEqual([join(h, "proj"), join(h, "zz")]);
    expect(l.writableRoots).not.toContain(h);
  });

  test("an allow inside a masked folder counts for nothing; one in the walked part counts", () => {
    const h = home();
    const zz = join(h, "zz"), aa = join(h, "aa");
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: ["/**/.env", zz, aa] } } } as never);
    const l = linuxSandboxListsFor({ allowNetwork: false, cwd: h, writableRoots: [h], ...d, allowReadWithin: [zz, aa], allowReadPaths: [join(zz, "x"), join(aa, "ok.txt")] } as unknown as Lists, small(20) as never);
    expect(l.unfinishedReadWalks!.find((u) => u.folder === h)!.masked).toContain(zz);
    expect(l.allowRead ?? []).not.toContain(join(zz, "x"));
    expect(l.allowRead ?? []).toContain(join(aa, "ok.txt"));
  });
});

const MOUNTS = "=====unfinished-read-walk mounts";
async function look(root: string, files: Record<string, string>, extra: Record<string, unknown>, writableRoots: string[], budget: { maxVisited: number; maxMs: number }, cwd = root) {
  const cats = Object.entries(files).map(([k, f]) => `cat '${join(root, f)}' >/dev/null 2>&1 && echo "R:${k}"`).join("; ");
  const command = `echo "LS:$(ls -A '${root}' 2>/dev/null | wc -l)"; ${cats}; echo X > '${join(cwd, "w.txt")}' 2>/dev/null && echo WROTE; echo "MOUNTS:$(grep -cF '${root}' /proc/self/mountinfo)"; echo end`;
  let out = "", err = "";
  setPatternWalkBudgetForTest(budget);
  const started = Date.now();
  try {
    const res = await runCommand({ command, cwd, env: { ...process.env, TMPDIR: cwd }, timeoutMs: 30_000, settings: {} as SandboxSettings, writableRoots, ...extra,
      onStdout: (c: Buffer) => { out += c.toString(); }, onStderr: (c: Buffer) => { err += c.toString(); } } as never) as { notWritable?: string[]; unfinishedReadWalks?: { folder: string; masked: string[]; by?: string[]; collapsed?: string[] }[]; writeRootBind?: string };
    const read = Object.keys(files).filter((k) => out.includes(`R:${k}`));
    const ls = Number(/LS:\s*(\d+)/.exec(out)?.[1] ?? -1);
    const mounts = Number(/MOUNTS:\s*(\d+)/.exec(out)?.[1] ?? -1);
    const rel = (p: string) => p.split(root).join("<root>");
    const walks = (res.unfinishedReadWalks ?? []).map((u) => ({ folder: rel(u.folder), masked: u.masked.length > 6 ? [...u.masked.slice(0, 6).map(rel), `...${u.masked.length}`] : u.masked.map(rel), by: u.by, collapsed: (u.collapsed ?? []).map(rel) }));
    return { read, ls, mounts, wrote: out.includes("WROTE"), end: out.includes("end"), notWritable: (res.notWritable ?? []).map(rel), walks, raw: res.unfinishedReadWalks ?? [], ms: Date.now() - started, err, writeRootBind: res.writeRootBind };
  } finally { setPatternWalkBudgetForTest(undefined); }
}

describe.skipIf(skipBwrap)("on real bubblewrap: a command's own folder when a read walk there runs out", () => {
  /** A home-like folder, about 3,000 entries: a note, `aa/` (walked: a file and a secret), `big/` (1,500 folders), `proj/` and `zz/` (each a secret). */
  function homeTree() {
    const h = temp("home");
    writeFileSync(join(h, "notes.txt"), "NOTES");
    mkdirSync(join(h, "aa"));
    writeFileSync(join(h, "aa", "ok.txt"), "OK-aa");
    writeFileSync(join(h, "aa", ".env"), "SECRET-aa");
    for (let i = 0; i < 1500; i++) { mkdirSync(join(h, "big", `d${pad(i)}`), { recursive: true }); writeFileSync(join(h, "big", `d${pad(i)}`, "f.txt"), "F"); }
    mkdirSync(join(h, "proj", "src"), { recursive: true });
    writeFileSync(join(h, "proj", "src", "app.txt"), "APP");
    writeFileSync(join(h, "proj", ".env"), "SECRET-proj");
    mkdirSync(join(h, "zz"));
    writeFileSync(join(h, "zz", ".env"), "SECRET-zz");
    return h;
  }
  const homeFiles = { notes: "notes.txt", "aa/ok": "aa/ok.txt", far: "big/d1499/f.txt", app: "proj/src/app.txt", "SECRET-aa": "aa/.env", "SECRET-proj": "proj/.env", "SECRET-zz": "zz/.env" };
  const small = { maxVisited: 300, maxMs: 60_000 };
  const say = (label: string, r: Awaited<ReturnType<typeof look>>) => console.log(`unfinished-read-walk [${label}]: ls cwd=${r.ls} read=${JSON.stringify(r.read)} wrote=${r.wrote} notWritable=${JSON.stringify(r.notWritable)} masked=${JSON.stringify(r.walks)} mounts=${r.mounts} ms=${r.ms} writeRootBind=${r.writeRootBind} end=${r.end}`);

  for (const shape of ["/**/.env", "<home>/**/.env"] as const) {
    test(`home as the working folder and write root, \`${shape}\`: the walked part reads (a match in it does not), the folders not reached do not, the home is not empty`, async () => {
      const h = homeTree();
      const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: [shape === "/**/.env" ? shape : `${h}/**/.env`] } } } as never);
      const r = await look(h, homeFiles, d, [h], small);
      say(`home ${shape}`, r);
      expect(r.end).toBe(true);
      // The home is not empty: its five names at least (the runtime may make its protected folders there too).
      expect(r.ls).toBeGreaterThanOrEqual(5);
      expect(r.read).toEqual(["notes", "aa/ok"]);
      expect(r.notWritable).toEqual(["<root>"]);
      expect(r.walks.map((w) => [w.folder, w.by, w.collapsed])).toEqual([["<root>", ["entries"], ["<root>/big"]]]);
      expect(r.raw[0]!.masked).toEqual([join(h, "big"), join(h, "proj"), join(h, "zz")]);
    }, 60_000);
  }
  test("a home outside the write roots, a BOUNDED pattern (`<home>/*/.env`, walked at the home to its depth): the folders below its depth are not unwalked; only the folders not entered at it are masked", async () => {
    const h = homeTree();
    const cwd = temp("cwd");
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: [`${h}/*/.env`] } } } as never);
    const r = await look(h, homeFiles, d, [cwd], small, cwd);
    say("home outside the roots <home>/*/.env", r);
    expect(r.end).toBe(true);
    expect(r.ls).toBeGreaterThanOrEqual(5);
    expect(r.read).toEqual(["notes", "aa/ok", "far"]);
    expect(r.raw[0]!.masked).toEqual([join(h, "proj"), join(h, "zz")]);
  }, 60_000);
  test("a project with node_modules (`/**/.env`): node_modules past its own allowance is masked, the rest of the project reads, the secrets do not", async () => {
    const p = temp("proj");
    writeFileSync(join(p, "README.md"), "README");
    mkdirSync(join(p, "src"));
    writeFileSync(join(p, "src", "app.txt"), "APP");
    writeFileSync(join(p, ".env"), "SECRET-proj");
    mkdirSync(join(p, "zz"));
    writeFileSync(join(p, "zz", ".env"), "SECRET-zz");
    for (let i = 0; i < 1500; i++) { mkdirSync(join(p, "node_modules", `pkg${pad(i)}`), { recursive: true }); writeFileSync(join(p, "node_modules", `pkg${pad(i)}`, "index.js"), "PKG"); }
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: ["/**/.env"] } } } as never);
    const r = await look(p, { readme: "README.md", app: "src/app.txt", pkg: "node_modules/pkg1499/index.js", "SECRET-proj": ".env", "SECRET-zz": "zz/.env" }, d, [p], small);
    say("project /**/.env", r);
    expect(r.end).toBe(true);
    expect(r.read).toEqual(["readme", "app"]);
    expect(r.raw[0]!.masked).toEqual([join(p, "node_modules")]);
  }, 60_000);
  test("the cap: past 512 unwalked folders the densest parents are masked instead and named; the command starts; the mounts and the time are said", async () => {
    const h = temp("wide");
    writeFileSync(join(h, "top.txt"), "TOP");
    for (let g = 0; g < 10; g++) for (let i = 0; i < 120; i++) { mkdirSync(join(h, "wide", `g${g}`, `w${pad(i)}`), { recursive: true }); writeFileSync(join(h, "wide", `g${g}`, `w${pad(i)}`, "f.txt"), "W"); }
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: ["/**/.env"] } } } as never);
    // 2 at the top, 10 in wide, 1,200 in the groups, then 89 of g0's folders entered: 31 of g0's and every other group's 120 are not.
    const r = await look(h, { top: "top.txt", "g0 walked": "wide/g0/w0000/f.txt", "g0 not": "wide/g0/w0119/f.txt", "g1 collapsed": "wide/g1/w0000/f.txt", "g9 not": "wide/g9/w0119/f.txt" }, d, [h], { maxVisited: 1_301, maxMs: 60_000 });
    say("cap", r);
    const w = r.raw[0]!;
    expect(r.end).toBe(true);
    expect(w.masked.length).toBeLessThanOrEqual(512);
    expect(w.collapsed).toEqual([1, 2, 3, 4, 5, 6].map((g) => join(h, "wide", `g${g}`)));
    expect(r.read).toEqual(["top", "g0 walked"]);
  }, 60_000);
  test("a second write root reached with the command's allowance spent: its own top level reads, the folders in it do not", async () => {
    const p = temp("first"), q = temp("second");
    for (let i = 0; i < 400; i++) writeFileSync(join(p, `f${pad(i)}`), "P");
    writeFileSync(join(q, "top.txt"), "TOP-q");
    mkdirSync(join(q, "sub"));
    writeFileSync(join(q, "sub", "f.txt"), "SUB-q");
    writeFileSync(join(q, ".env"), "SECRET-q");
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: ["/**/.env"] } } } as never);
    const r = await look(q, { top: "top.txt", sub: "sub/f.txt", "SECRET-q": ".env" }, d, [p, q], small, p);
    console.log(`unfinished-read-walk [floor]: read in the second root=${JSON.stringify(r.read)} masked=${JSON.stringify(r.walks)} end=${r.end}`);
    expect(r.end).toBe(true);
    expect(r.read).toEqual(["top"]);
    expect(r.raw.find((u) => u.folder === q)!.masked).toEqual([join(q, "sub")]);
    expect(existsSync(join(p, "w.txt"))).toBe(false);
  }, 60_000);
});

describe("the bounds around the masks and the walk", () => {
  type Lists = Parameters<typeof linuxSandboxListsFor>[0];
  test("a folder with more names than a walk may still read and classify is never listed past that: it is left unwalked whole, and the walk stops", () => {
    const d = temp("many");
    for (let i = 0; i < 3_000; i++) writeFileSync(join(d, `f${pad(i)}`), "x");
    const lens: number[] = [];
    const fs: BwrapFs = { ...realBwrapFs, list: (dir, max) => { const r = realBwrapFs.list(dir, max); lens.push(r.length); return r; }, mountStops: () => new Set() };
    const r = expandPatternsChecked(d, [env], { fs, maxVisited: 10, maxClassify: 100, maxMs: 60_000 });
    expect(r).toMatchObject({ complete: false, unwalked: [d], short: ["entries"] });
    expect(lens).toEqual([111]);
  });
  test("the clock is asked after a folder is listed: a slow listing ends the walk there, its names classified", () => {
    const base = fakeFs(["/c", "/c/a", "/c/b"], ["/c/a/1", "/c/.env"]);
    let t = 0;
    const fs: BwrapFs = { ...base, list: (dir, max) => { t += 2_000; return base.list(dir, max); } };
    const r = expandPatternsChecked("/c", [env], { fs, maxMs: 1_500, now: () => t });
    expect(r).toMatchObject({ complete: false, short: ["time"], unwalked: ["/c/a", "/c/b"], found: [["/c/.env"]], visited: 0 });
  });
  test("the classifying is bounded for the whole command, apart from the entries walked", () => {
    const dirs = ["/a", "/b", ...Array.from({ length: 30 }, (_, i) => `/a/d${pad(i)}`), ...Array.from({ length: 30 }, (_, i) => `/b/d${pad(i)}`)];
    const e = perCommandExpander({ fs: fakeFs(dirs), budget: { maxVisited: 2, maxMs: 60_000 }, sizes: new Map() });
    const a = e("/a", [env], { first: true });
    expect(a.classified).toBeGreaterThan(0);
    expect(a.unwalked!.length).toBe(30);
  });
  test("past `UNWALKED_MASKS_PER_COMMAND` for all walks together, a walk's folders go under their parents, at the least the walk's own folder whole; the working folder's walk keeps its own", () => {
    const top = temp("cap");
    const cwd = mk(top, "w"), b = mk(top, "b"), c = mk(top, "c");
    const many = (p: string, n: number, g: number) => Array.from({ length: n }, (_, i) => join(p, `g${i % g}`, `x${pad(i)}`));
    // The working folder's walk: 600 folders, kept one by one; the next: 600 in 6 groups, put under their groups to fit what is left (424); the last: nothing left, whole.
    const fake = ((p: string, rs: readonly RegExp[]) => ({ found: rs.map(() => []), complete: false, unwalked: p === cwd ? many(cwd, 600, 600) : p === b ? many(b, 600, 6) : many(c, 600, 3), short: ["entries"] })) as never;
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: ["/**/.env"] } } } as never);
    const l = linuxSandboxListsFor({ allowNetwork: false, cwd, writableRoots: [cwd, b, c], ...d } as unknown as Lists, fake);
    const of = (f: string) => l.unfinishedReadWalks!.find((u) => u.folder === f)!;
    expect(UNWALKED_MASKS_PER_COMMAND).toBe(1_024);
    expect(of(cwd).masked.length).toBe(600);
    expect(of(b).masked.length).toBeLessThanOrEqual(424);
    expect(of(b).collapsed!.length).toBeGreaterThan(0);
    const total = l.unfinishedReadWalks!.reduce((n, u) => n + u.masked.length, 0);
    expect(total).toBeLessThanOrEqual(1_024);
    // A walk reached with no masks left is masked whole: one more past the cap.
    const full = ((p: string, rs: readonly RegExp[]) => ({ found: rs.map(() => []), complete: false, unwalked: p === cwd ? many(cwd, 1_024, 1_024) : many(p, 600, 3), short: ["entries"] })) as never;
    const l2 = linuxSandboxListsFor({ allowNetwork: false, cwd, writableRoots: [cwd, b, c], ...d } as unknown as Lists, full);
    expect(l2.unfinishedReadWalks!.find((u) => u.folder === cwd)!.masked.length).toBe(1_024);
    for (const f of [b, c]) expect(l2.unfinishedReadWalks!.find((u) => u.folder === f)).toMatchObject({ masked: [f], collapsed: [f] });
  });
  test("a pattern's match inside a person's plain read deny is not mounted on its own; one in an allowed folder there, or outside the deny, is", () => {
    const h = temp("match");
    const secret = mk(h, "secret"), pub = mk(secret, "pub");
    for (const f of [join(secret, ".env"), join(pub, ".env"), join(h, ".env")]) writeFileSync(f, "S");
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: ["/**/.env", secret] } } } as never);
    const l = linuxSandboxListsFor({ allowNetwork: false, cwd: h, writableRoots: [h], ...d, allowReadWithin: [secret], allowReadPaths: [pub] } as unknown as Lists, perCommandExpander({ sizes: new Map() }) as never);
    expect(l.denyRead).not.toContain(join(secret, ".env"));
    expect(l.denyRead).toContain(join(pub, ".env"));
    expect(l.denyRead).toContain(join(h, ".env"));
    expect(l.denyRead).toContain(secret);
  });
  test("a folder masked only for the walk, inside a person's plain read deny, is not mounted on its own (its name never shows), unless an allowed path holds it", () => {
    const h = temp("plain");
    const secret = mk(h, "secret"), inner = mk(secret, "inner"), pub = mk(secret, "pub");
    mk(pub, "deep");
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: ["/**/.env", secret] } } } as never);
    const fake = ((p: string, rs: readonly RegExp[]) => ({ found: rs.map(() => []), complete: false, unwalked: [inner, join(pub, "deep"), mk(h, "open")], short: ["entries"] })) as never;
    const l = linuxSandboxListsFor({ allowNetwork: false, cwd: h, writableRoots: [h], ...d, allowReadWithin: [secret], allowReadPaths: [pub] } as unknown as Lists, fake);
    const w = l.unfinishedReadWalks!.find((u) => u.folder === h)!;
    expect(w.masked).toEqual([join(pub, "deep"), join(h, "open")]);
    expect(l.denyRead).not.toContain(inner);
    expect(l.denyRead).toContain(secret);
    expect(l.denyRead).toContain(join(pub, "deep"));
  });
});

describe.skipIf(skipBwrap)("on real bubblewrap: the bounds", () => {
  test("a project in a full folder that is a write root too, with a pattern beside it: the command starts in the project and writes there; what the walk did not reach stays hidden", async () => {
    const t = temp("full");
    for (let i = 0; i < 400; i++) mk(t, "aa", `a${pad(i)}`);
    const work = mk(t, "run", "work"), home = mk(t, "run", "home", "bots", "one", "memory");
    writeFileSync(join(work, "here.txt"), "HERE");
    writeFileSync(join(home, "note.txt"), "NOTE");
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: [`${t}/run/home/bots/*/memory`] } } } as never);
    const r = await look(t, { here: "run/work/here.txt", note: "run/home/bots/one/memory/note.txt" }, d, [work, t], { maxVisited: 100, maxMs: 60_000 }, work);
    console.log(`unfinished-read-walk [a pattern beside]: read=${JSON.stringify(r.read)} wrote=${r.wrote} notWritable=${JSON.stringify(r.notWritable)} masked=${JSON.stringify(r.walks)} end=${r.end} err=${r.err.slice(0, 200)}`);
    expect(r.end).toBe(true);
    expect(r.read).toEqual(["here"]);
    expect(r.wrote).toBe(true);
    expect(r.notWritable).toEqual(["<root>"]);
    expect(existsSync(join(t, "w.txt"))).toBe(false);
  }, 60_000);

  test("a folder inside a person's plain read deny that the walk did not reach shows no mount point of its own; a write root bound back inside a masked folder is written", async () => {
    const h = temp("bw");
    // Sorted first, the person's denied folder is where the home's walk runs out: the folders in it it did not reach are hidden by that deny already.
    const secret = mk(h, "a-secret");
    for (let i = 0; i < 400; i++) mk(secret, `s${pad(i)}`);
    // A match of the pattern inside the denied folder: hidden by that deny, never mounted under its own name.
    mkdirSync(join(secret, "s0000", "x"));
    writeFileSync(join(secret, "s0000", "x", ".env"), "S");
    const root = mk(h, "zz", "work");
    for (let i = 0; i < 400; i++) mk(h, "aa", `a${pad(i)}`);
    // A bounded pattern at the home (walked at the home to its depth, whole); the person's plain deny on the folder.
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: [`${h}/*/*/.env`, secret] } } } as never);
    setPatternWalkBudgetForTest({ maxVisited: 100, maxMs: 60_000 });
    let out = "";
    try {
      // The working folder is `root` (walked whole, first); the home's walk runs out before `zz`, so `zz` is masked and `root` is bound back inside it.
      const res = await runCommand({ command: `grep -cF '${secret}/' /proc/self/mountinfo; echo X > '${join(root, "w.txt")}' && echo ROOTWROTE; echo end`, cwd: root, env: { ...process.env, TMPDIR: root }, timeoutMs: 30_000,
        settings: {} as SandboxSettings, writableRoots: [root], ...d,
        onStdout: (c: Buffer) => { out += c.toString(); }, onStderr: () => {} } as never) as { unfinishedReadWalks?: { folder: string; masked: string[] }[]; notWritable?: string[] };
      const lines = out.trim().split("\n");
      const masked = (res.unfinishedReadWalks ?? []).flatMap((u) => u.masked);
      console.log(`unfinished-read-walk [bounds]: mount points inside the denied folder=${lines[0]} masked inside it=${masked.filter((m) => m.startsWith(`${secret}/`)).length} zz masked=${masked.includes(join(h, "zz"))} root written=${out.includes("ROOTWROTE")} on disk=${existsSync(join(root, "w.txt"))} notWritable=${JSON.stringify(res.notWritable ?? [])}`);
      expect(out).toContain("end");
      expect(lines[0]).toBe("0");
      expect(masked.filter((m) => m.startsWith(`${secret}/`))).toEqual([]);
      expect(masked).toContain(join(h, "zz"));
      expect(out).toContain("ROOTWROTE");
      expect(existsSync(join(root, "w.txt"))).toBe(true);
    } finally { setPatternWalkBudgetForTest(undefined); }
  }, 60_000);
});
