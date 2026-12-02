// A read deny pattern's walk that can't finish (Linux): only the part the walk did not reach is masked for reads in that command, never the whole folder it walks. The walk
// goes level by level, each folder's names in order, so what it reaches is decided by the entries it may read; every folder it did not enter is masked, the matches it found are
// masked as any match, and what it walked stays readable. Past `UNWALKED_MASKS_PER_WALK` folders, the nearest common parents are masked instead, and named. A prefix reached
// with the command's allowance spent still has its own top level listed (the floor). The write side keeps its own rule: a root an unfinished walk covers is not writable.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeDenyPaths } from "../tools/sandbox-run-inputs.ts";
import { collapseUnwalked, expandPatternsChecked, perCommandExpander, setPatternWalkBudgetForTest, UNWALKED_MASKS_PER_WALK, type BwrapFs } from "./linux-bwrap.ts";
import { linuxSandboxListsFor, type SandboxSettings, type SeatbeltProfileInput } from "./profile.ts";
import { linuxSandboxReady, maskedForReadsLine, MASKED_FOR_READS_NOTE_CAP, runCommand } from "./spawn.ts";

const TEMP: string[] = [];
afterAll(() => { for (const d of TEMP.splice(0)) rmSync(d, { recursive: true, force: true }); });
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
      onStdout: (c: Buffer) => { out += c.toString(); }, onStderr: (c: Buffer) => { err += c.toString(); } } as never) as { notWritable?: string[]; unfinishedReadWalks?: { folder: string; masked: string[]; by?: string[]; collapsed?: string[] }[] };
    const read = Object.keys(files).filter((k) => out.includes(`R:${k}`));
    const ls = Number(/LS:\s*(\d+)/.exec(out)?.[1] ?? -1);
    const mounts = Number(/MOUNTS:\s*(\d+)/.exec(out)?.[1] ?? -1);
    const rel = (p: string) => p.split(root).join("<root>");
    const walks = (res.unfinishedReadWalks ?? []).map((u) => ({ folder: rel(u.folder), masked: u.masked.length > 6 ? [...u.masked.slice(0, 6).map(rel), `...${u.masked.length}`] : u.masked.map(rel), by: u.by, collapsed: (u.collapsed ?? []).map(rel) }));
    return { read, ls, mounts, wrote: out.includes("WROTE"), end: out.includes("end"), notWritable: (res.notWritable ?? []).map(rel), walks, raw: res.unfinishedReadWalks ?? [], ms: Date.now() - started, err };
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
  const say = (label: string, r: Awaited<ReturnType<typeof look>>) => console.log(`unfinished-read-walk [${label}]: ls cwd=${r.ls} read=${JSON.stringify(r.read)} wrote=${r.wrote} notWritable=${JSON.stringify(r.notWritable)} masked=${JSON.stringify(r.walks)} mounts=${r.mounts} ms=${r.ms} end=${r.end}`);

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
