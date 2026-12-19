// A caller's deny PATTERN on Linux: bubblewrap has no patterns, so a pattern's matches are found by a walk at spawn and masked. The walk goes under the folder the
// regex itself names (`regexAnchorDir`), so a caller that passes a regex alone (a host's own, as MOSS's storage fence builds them: `^<base>/[^/]+/<entry>(/|$)`) has it
// enforced, not silently unmasked outside the writable roots. A regex that names no folder is refused (typed); one anchored at `/` is the documented residual, reported; a read
// walk that can't finish masks its folder whole for reads in that command, reported, never refused.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeDenyPaths } from "../tools/sandbox-run-inputs.ts";
import { expandPatternsChecked, perCommandExpander, setPatternWalkBudgetForTest } from "./linux-bwrap.ts";
import { SandboxConfigError, linuxSandboxListsFor, regexMatchDepth, type SandboxSettings, type SeatbeltProfileInput } from "./profile.ts";
import { isSandboxAvailable, linuxSandboxReady, maskedForReadsLine, runCommand } from "./spawn.ts";
import { protectedPathsNote } from "../tools/impl/bash.ts";

const TEMP: string[] = [];
afterAll(() => { for (const d of TEMP.splice(0)) rmSync(d, { recursive: true, force: true }); });
const temp = (l: string): string => { const d = realpathSync(mkdtempSync(join(tmpdir(), `clover-dpw-${l}-`))); TEMP.push(d); return d; };
const seatbelt = process.platform === "darwin" && isSandboxAvailable();
const bwrap = process.platform === "linux" && linuxSandboxReady();
// CLOVER_REQUIRE_SANDBOX=1 (CI's sandbox jobs): a real-sandbox row below runs, and fails, where it would otherwise skip for want of the sandbox.
const required = process.env.CLOVER_REQUIRE_SANDBOX === "1";
const skipReal = !(seatbelt || bwrap) && !required;
const skipBwrap = !bwrap && !(required && process.platform === "linux");
test("a real sandbox is present for the rows below (their absence is said here; CLOVER_REQUIRE_SANDBOX=1 makes it a failure)", () => {
  if (!(seatbelt || bwrap)) console.warn("deny-pattern-walk: NO real sandbox on this machine: the real-sandbox rows below are SKIPPED");
  expect(seatbelt || bwrap || !required).toBe(true);
});
/** MOSS's escape for a literal in a hand-built regex (host-storage-fence.ts). */
const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A base folder whose name holds a dot, a space and a bracket, with two bots' scratch folders: each has `home/secret.txt` and `other/free.txt`. */
function scratch() {
  const top = temp("top"), cwd = temp("cwd");
  const base = join(top, "h o.m[e]", "scratch");
  for (const b of ["s1", "s2"]) {
    mkdirSync(join(base, b, "home"), { recursive: true });
    mkdirSync(join(base, b, "other"), { recursive: true });
    writeFileSync(join(base, b, "home", "secret.txt"), `SECRET-${b}`);
    writeFileSync(join(base, b, "other", "free.txt"), `FREE-${b}`);
  }
  const mossRegex = `^${escapeRegex(base)}/[^/]+/${escapeRegex("home")}(/|$)`;
  return { top, cwd, base, mossRegex };
}
const lists = (input: Record<string, unknown>) => linuxSandboxListsFor({ allowNetwork: false, ...input } as unknown as SeatbeltProfileInput, perCommandExpander() as never, { includeWalkDetails: true });

describe("the walk finds a caller's pattern under the folder its regex names (every OS: the lists only read the disk)", () => {
  test("MOSS's hand-built shape, the regex ALONE (no prefix, no entry), a base with a dot, a space and a bracket: both bots' homes are masked, nothing else", () => {
    const x = scratch();
    const l = lists({ cwd: x.cwd, writableRoots: [x.cwd], denyReadRegexes: [x.mossRegex] });
    expect(l.denyRead).toContain(join(x.base, "s1", "home"));
    expect(l.denyRead).toContain(join(x.base, "s2", "home"));
    expect(l.denyRead.filter((p) => p.startsWith(x.top))).toHaveLength(2);
    expect(l.denyPatternsNotWalkedEverywhere).toBeUndefined();
  });
  test("the write twin: the same shape as a write deny, its base in a writable root, is held", () => {
    const x = scratch();
    const l = lists({ cwd: x.cwd, writableRoots: [x.cwd, x.top], denyWriteRegexes: [x.mossRegex] });
    expect(l.denyWrite).toContain(join(x.base, "s1", "home"));
    expect(l.denyWrite).toContain(join(x.base, "s2", "home"));
    expect(l.denyWrite).not.toContain(join(x.base, "s1", "other"));
  });
  test("a READ regex that names no folder is REFUSED, naming the pattern and what is missing; a paired entry makes it walkable; a WRITE one is walked under the roots (all a write can reach) and held", () => {
    const x = scratch();
    for (const source of [".*/home/secret\\.txt$", `^${escapeRegex(x.base)}/s1/home$|^${escapeRegex(x.base)}/s2/home$`]) {
      let read: unknown;
      try { lists({ cwd: x.cwd, denyReadRegexes: [source] }); } catch (e) { read = e; }
      expect(read).toBeInstanceOf(SandboxConfigError);
      expect((read as SandboxConfigError).denyPatternWalkDetails).toEqual([{ pattern: source, folder: null, why: "no-walkable-folder" }]);
      expect([(read as SandboxConfigError).code, (read as SandboxConfigError).patterns]).toEqual(["unwalkable-read-pattern", [source]]);
      expect((read as Error).message).toContain(JSON.stringify(source));
      expect((read as Error).message).toContain("denyReadGlobEntries");
      const w = lists({ cwd: x.cwd, writableRoots: [x.cwd, x.top], denyWriteRegexes: [source] });
      expect(w.denyWrite.filter((p) => p.startsWith(x.top)).length).toBeGreaterThan(0);
      expect(w.denyPatternsNotWalkedEverywhere).toBeUndefined();
    }
    const source = ".*/home/secret\\.txt$";
    const l = lists({ cwd: x.cwd, denyReadRegexes: [source], denyReadGlobEntries: [{ regex: source, fixedPrefix: x.base }] });
    expect(l.denyRead).toContain(join(x.base, "s1", "home", "secret.txt"));
  });
  test("a pattern anchored at `/` is not refused: it is walked under the writable roots (the documented residual) and the lists name it", () => {
    const x = scratch();
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: ["/**/secret.txt"] } } } as never);
    const l = lists({ cwd: x.cwd, writableRoots: [x.cwd, x.top], ...d });
    expect(l.denyRead).toContain(join(x.base, "s1", "home", "secret.txt"));
    expect(l.denyPatternsNotWalkedEverywhere).toEqual(d.denyReadRegexes!);
    expect(l.denyPatternWalkDetails).toEqual([{ pattern: d.denyReadRegexes![0]!, folder: "/", why: "filesystem-root" }]);
  });
  test("a paired folder holding a root is reported once per folder with the original pattern", () => {
    const x = scratch();
    const regex = ".*/secret[.]txt$";
    const l = lists({ cwd: join(x.base, "s1"), denyReadGlobEntries: [x.top, x.base, x.base].map(fixedPrefix => ({ regex, fixedPrefix })) });
    expect(l.denyPatternsNotWalkedEverywhere).toEqual([regex]);
    expect(l.denyPatternWalkDetails).toEqual([x.top, x.base].map(folder => ({ pattern: regex, folder, why: "paired-folder-holds-root" })));
  });
  test("production's split is unchanged (computeDenyPaths): the regex, its prefix and its paired entry, as main gives them", () => {
    const B = "/nonexistent-clover-dpw/h o.m[e]/scratch";
    expect(JSON.stringify(computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: [`${B}/*/home`, "/**/.env"], denyWrite: [`${B}/*/home`] } } } as never))).toBe(
      String.raw`{"denyWriteRegexes":["^/nonexistent-clover-dpw/h o\\.me/scratch/[^/]*/home(/.*)?$"],"denyReadRegexes":["^/nonexistent-clover-dpw/h o\\.me/scratch/[^/]*/home(/.*)?$","^/(.*/)?\\.env(/.*)?$"],"denyWriteGlobFixedPrefixes":["/nonexistent-clover-dpw/h o.me/scratch"],"denyReadGlobFixedPrefixes":["/nonexistent-clover-dpw/h o.me/scratch"],"denyReadGlobEntries":[{"regex":"^/nonexistent-clover-dpw/h o\\.me/scratch/[^/]*/home(/.*)?$","fixedPrefix":"/nonexistent-clover-dpw/h o.me/scratch"},{"regex":"^/(.*/)?\\.env(/.*)?$","fixedPrefix":"/"}]}`);
  });
});

describe("the walk goes only as deep as a pattern's first match can lie, and a read walk that can't finish masks its folder whole", () => {
  test("regexMatchDepth: each recognised ending, escapes and classes that leave `/` out, give the exact depth", () => {
    const cases: [string, number][] = [
      ["^/a/[^/]+/home(/|$)", 2],
      ["^/a/b/[^/]*/x(/.*)?$", 2],
      ["^/a/x$", 1],
      ["^/a/[^/]+", 1],
      ["^/a\\ b\\[c\\]/\\.moss/[^/]+/e\\.f(/|$)", 2],
      ["^/a/[a-z0-9_]+/[^/]{1,3}/x$", 3],
      ["^/a/x\\/y/z$", 1], // its folder is /a/x/y (an escaped `/` is a literal one)
      ["^/a/b*/c?$", 2],
    ];
    for (const [s, d] of cases) expect([s, regexMatchDepth(s)]).toEqual([s, d]);
  });
  test("regexMatchDepth declines (unbounded, never shallower) for every shape it can't read exactly", () => {
    for (const s of [
      "^/a/(b/)?x$", // an optional group
      "^/a/(b/)+x$", // a quantifier over a group holding `/`
      "^/a/[!-0]/x$", // a class whose range holds `/`
      "^/a/[^a]/x$", // a negated class that doesn't list `/`
      "^/a/[/]x$", // a class listing `/`
      "^/a/[\\w]/x$", // an escape in a class
      "^/a/.*/x$", // a dot
      "^/a/(.*/)?x(/.*)?$", // the recursive glob form
      "^/a/+x$", // a quantified `/`
      "^/a/\\w+/x$", // a class escape
      "^/a/x|^/b/y", // a top-level `|`
      ".*/x$", // no folder
      "^/a/x(/|$)y", // an ending that isn't the end
    ]) expect([s, regexMatchDepth(s)]).toEqual([s, undefined]);
  });
  test("MOSS's shape is walked two levels under its base and the cut is not an unfinished walk; a deep tree costs nothing", () => {
    const x = scratch();
    for (let i = 0; i < 40; i++) mkdirSync(join(x.base, "s1", "other", ...Array.from({ length: 10 }, (_, j) => `d${i}-${j}`)), { recursive: true });
    const hints = new Map<string, unknown>();
    const real = perCommandExpander();
    linuxSandboxListsFor({ allowNetwork: false, cwd: x.cwd, writableRoots: [x.cwd], denyReadRegexes: [x.mossRegex] } as unknown as SeatbeltProfileInput, ((p: string, rs: readonly RegExp[], h?: { levels?: number }) => { hints.set(p, h?.levels); return real(p, rs, h); }) as never);
    expect(hints.get(x.base)).toBe(2);
    const deep = expandPatternsChecked(x.base, [new RegExp(x.mossRegex, "s")], { levels: 2 });
    expect(deep.complete).toBe(true);
    expect(deep.found[0]!.sort()).toEqual([join(x.base, "s1", "home"), join(x.base, "s2", "home")]);
    expect(deep.visited).toBeLessThan(20);
    expect(expandPatternsChecked(x.base, [new RegExp(x.mossRegex, "s")]).visited).toBeGreaterThan(400);
  });
  test("an unfinished walk of a READ pattern masks the folder it could not finish, whole, for reads, and names it with its patterns; never refused; outside the roots and in one", () => {
    const x = scratch();
    // The walk of the pattern's own folder can't finish (what it found so far is masked with it); every other walk finishes.
    const unfinishedAt = (folder: string) => ((p: string, rs: readonly RegExp[], h?: object) => (p === folder ? { found: rs.map(() => [join(x.base, "s1", "home")]), complete: false } : (perCommandExpander() as never as (a: string, b: readonly RegExp[], c?: object) => unknown)(p, rs, h))) as never;
    const out = linuxSandboxListsFor({ allowNetwork: false, cwd: x.cwd, writableRoots: [x.cwd], denyReadRegexes: [x.mossRegex] } as unknown as SeatbeltProfileInput, unfinishedAt(x.base));
    expect(out.denyRead).toContain(x.base);
    // The match found inside it is hidden by that mask, not mounted under its own name.
    expect(out.denyRead).not.toContain(join(x.base, "s1", "home"));
    expect(out.unfinishedReadWalks).toEqual([{ folder: x.base, patterns: [x.mossRegex], masked: [x.base] }]);
    expect(out.writableRoots).toContain(x.cwd);
    // An UNBOUNDED pattern at a folder holding no root (a sibling tree) is walked whole too, and masked the same way when that walk can't finish.
    // (Its glob is written on the top folder: the scratch base's `[e]` would read as a glob class.)
    const unboundedSibling = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: [`${x.top}/**/secret.txt`] } } } as never);
    const sib = linuxSandboxListsFor({ allowNetwork: false, cwd: x.cwd, writableRoots: [x.cwd], ...unboundedSibling } as unknown as SeatbeltProfileInput, unfinishedAt(x.top));
    expect(sib.denyRead).toContain(x.top);
    expect(sib.unfinishedReadWalks!.map((u) => u.folder)).toEqual([x.top]);
    // Inside a writable root (the pattern's folder is walked with the root): the root is dropped as before (not writable), and the root's unfinished walk is masked whole for reads too.
    const inRoot = linuxSandboxListsFor({ allowNetwork: false, cwd: x.cwd, writableRoots: [x.cwd, x.top], denyReadRegexes: [x.mossRegex] } as unknown as SeatbeltProfileInput, unfinishedAt(x.top));
    expect(inRoot.writableRoots).not.toContain(x.top);
    expect(inRoot.denyRead).toContain(x.top);
    expect(inRoot.unfinishedReadWalks).toEqual([{ folder: x.top, patterns: [x.mossRegex], masked: [x.top] }]);
    // A WRITE pattern's unfinished walk masks nothing for reads (its root is dropped, as before).
    const w = linuxSandboxListsFor({ allowNetwork: false, cwd: x.cwd, writableRoots: [x.cwd, x.top], denyWriteRegexes: [x.mossRegex] } as unknown as SeatbeltProfileInput, unfinishedAt(x.top));
    expect(w.writableRoots).not.toContain(x.top);
    expect(w.unfinishedReadWalks).toBeUndefined();
    expect(w.denyRead).not.toContain(x.top);
  });
  test("Bash's note names each folder hidden from reads (never the pattern), for every command", () => {
    const walks = [{ folder: "/x/a\nb", patterns: ["^/x/secret-pattern$"] }];
    expect(maskedForReadsLine([])).toBe("");
    const line = maskedForReadsLine(walks);
    expect(line).toContain("hidden from reads this run");
    expect(line).toContain("/x/a\\u000ab");
    expect(line).not.toContain("secret-pattern");
    expect(protectedPathsNote(undefined, undefined, { unfinishedReadWalks: walks })).toContain(line);
  });
  test("an allow inside a folder masked for an unfinished read walk counts for nothing (it would show what the walk did not reach)", () => {
    const x = scratch();
    const unfinished = ((p: string, rs: readonly RegExp[]) => ({ found: rs.map(() => []), complete: p !== x.base })) as never;
    const plain = join(x.base, "s1");
    const l = linuxSandboxListsFor({ allowNetwork: false, cwd: x.cwd, writableRoots: [x.cwd], denyReadPaths: [x.base], allowReadWithin: [x.base], allowReadPaths: [plain], denyReadRegexes: [x.mossRegex] } as unknown as SeatbeltProfileInput, unfinished);
    expect(l.allowRead ?? []).toEqual([]);
    const done = linuxSandboxListsFor({ allowNetwork: false, cwd: x.cwd, writableRoots: [x.cwd], denyReadPaths: [x.base], allowReadWithin: [x.base], allowReadPaths: [plain], denyReadRegexes: [x.mossRegex] } as unknown as SeatbeltProfileInput, perCommandExpander() as never);
    expect(done.allowRead).toEqual([plain]);
  });
});

/** The scratch folders behind a LINK: `<top>/linked` -> `<top>/real` (a home reached through a link, Fedora Atomic's `/home` -> `/var/home`): the regex names
 *  `<top>/linked/...` while bubblewrap's walk lists `<top>/real/...`. */
function linkedScratch() {
  const top = temp("ltop"), cwd = temp("lcwd");
  const real = join(top, "real");
  for (const b of ["s1", "s2"]) {
    mkdirSync(join(real, b, "home"), { recursive: true });
    mkdirSync(join(real, b, "other"), { recursive: true });
    writeFileSync(join(real, b, "home", "secret.txt"), `SECRET-${b}`);
    writeFileSync(join(real, b, "other", "free.txt"), `FREE-${b}`);
  }
  const linked = join(top, "linked");
  symlinkSync(real, linked);
  return { top, cwd, real, linked, base: linked, mossRegex: `^${escapeRegex(linked)}/[^/]+/home(/|$)` };
}

describe("a pattern whose folder is reached through a link (every OS: the lists only read the disk)", () => {
  test("production's own glob (computeDenyPaths) on a linked folder: the REAL matches are masked (on main: nothing was)", () => {
    const x = linkedScratch();
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: [`${x.linked}/*/home`] } } } as never);
    expect(d.denyReadRegexes![0]).toContain("/linked/");
    const l = lists({ cwd: x.cwd, writableRoots: [x.cwd], ...d });
    expect(l.denyRead).toContain(join(x.real, "s1", "home"));
    expect(l.denyRead).toContain(join(x.real, "s2", "home"));
    expect(l.denyRead.filter((p) => p.includes("/other"))).toEqual([]);
  });
  test("a host's hand-built regex on a linked folder, the regex alone: the real matches are masked", () => {
    const x = linkedScratch();
    const l = lists({ cwd: x.cwd, writableRoots: [x.cwd], denyReadRegexes: [x.mossRegex] });
    expect(l.denyRead).toContain(join(x.real, "s1", "home"));
    expect(l.denyRead).toContain(join(x.real, "s2", "home"));
  });
  test("the write twin, the linked folder inside a writable root: the real matches are held", () => {
    const x = linkedScratch();
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyWrite: [`${x.linked}/*/home`] } } } as never);
    const l = lists({ cwd: x.cwd, writableRoots: [x.cwd, x.top], ...d });
    expect(l.denyWrite).toContain(join(x.real, "s1", "home"));
    expect(l.denyWrite).not.toContain(join(x.real, "s1", "other"));
  });
});

describe("by shape: an unbounded read pattern above a writable root is the residual; a bounded one there is walked whole", () => {
  /** A home holding the project (the write root) and a large folder beside it. */
  function home() {
    const h = temp("home");
    const proj = join(h, "proj"), big = join(h, "big");
    mkdirSync(join(proj, "sub"), { recursive: true });
    writeFileSync(join(proj, "sub", "secret.txt"), "S");
    for (let i = 0; i < 20; i++) mkdirSync(join(big, `b${i}`, "deep", "deeper"), { recursive: true });
    writeFileSync(join(big, "b1", "secret.txt"), "S");
    writeFileSync(join(big, "secret.txt"), "S");
    return { h, proj, big };
  }
  test("(a) `~/**/secret.txt` with the project inside the home: walked under the roots only, never at the home, reported, NOT refused when the home's walk would not finish", () => {
    const y = home();
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: [`${y.h}/**/secret.txt`] } } } as never);
    const asked: string[] = [];
    const real = perCommandExpander();
    const l = linuxSandboxListsFor({ allowNetwork: false, cwd: y.proj, writableRoots: [y.proj], ...d } as unknown as SeatbeltProfileInput, ((p: string, rs: readonly RegExp[], h?: object) => { asked.push(p); return p === y.proj ? real(p, rs, h as never) : { found: rs.map(() => []), complete: false }; }) as never, { includeWalkDetails: true });
    expect(asked).not.toContain(y.h);
    expect(l.denyRead).toContain(join(y.proj, "sub", "secret.txt"));
    expect(l.denyPatternWalkDetails).toEqual([{ pattern: d.denyReadRegexes![0]!, folder: y.h, why: "unbounded-above-root" }]);
    expect(l.denyPatternsNotWalkedEverywhere).toContain(d.denyReadRegexes![0]);
  });
  test("(b) a BOUNDED pattern at the same home (`~/*/secret.txt`) is walked at the home to its depth, whole; when that walk can't finish the home is masked whole for reads and named", () => {
    const y = home();
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: [`${y.h}/*/secret.txt`] } } } as never);
    const hints = new Map<string, unknown>();
    const real = perCommandExpander();
    const l = linuxSandboxListsFor({ allowNetwork: false, cwd: y.proj, writableRoots: [y.proj], ...d } as unknown as SeatbeltProfileInput, ((p: string, rs: readonly RegExp[], h?: { levels?: number }) => { hints.set(p, h?.levels); return real(p, rs, h); }) as never);
    expect(hints.get(y.h)).toBe(2);
    expect(l.denyRead).toContain(join(y.big, "secret.txt"));
    expect(l.denyRead).not.toContain(join(y.big, "b1", "secret.txt"));
    expect(l.denyPatternsNotWalkedEverywhere).toBeUndefined();
    const cut = linuxSandboxListsFor({ allowNetwork: false, cwd: y.proj, writableRoots: [y.proj], ...d } as unknown as SeatbeltProfileInput, ((p: string, rs: readonly RegExp[]) => ({ found: rs.map(() => []), complete: p !== y.h })) as never);
    expect(cut.denyRead).toContain(y.h);
    expect(cut.unfinishedReadWalks).toEqual([{ folder: y.h, patterns: d.denyReadRegexes!, masked: [y.h] }]);
    // The project inside it (a write root whose own walk finished whole) stays writable: bubblewrap binds it back over the masked home.
    expect(cut.writableRoots).toContain(y.proj);
  });
});

const MOUNTS = "=====deny-pattern-walk mounts";
async function run(label: string, x: ReturnType<typeof scratch>, command: string, extra: Record<string, unknown>, writableRoots: string[] = []) {
  let out = "", err = "";
  const mounts = bwrap ? `; echo ${MOUNTS}; grep -F '${x.top.replace(/'/g, "")}' /proc/self/mountinfo | awk '{for(i=7;i<=NF;i++) if($i=="-"){print $5" "$(i+1); break}}'` : "";
  const res = await runCommand({ command: `${command}${mounts}`, cwd: x.cwd, env: { ...process.env, TMPDIR: x.cwd }, timeoutMs: 20_000, settings: {} as SandboxSettings, writableRoots, ...extra,
    onStdout: (c: Buffer) => { out += c.toString(); }, onStderr: (c: Buffer) => { err += c.toString(); } } as never);
  const at = out.indexOf(MOUNTS);
  if (at >= 0) {
    console.log(`deny-pattern-walk mounts [${label}]: ${out.slice(at + MOUNTS.length).trim().split("\n").map((l) => l.replace(x.top, "<top>")).join(" | ") || "NONE"}`);
    out = out.slice(0, at);
  }
  return { ...(res as object), out, err } as { out: string; err: string; denyPatternsNotWalkedEverywhere?: string[]; denyPatternWalkDetails?: unknown[]; unfinishedReadWalks?: { folder: string; patterns: string[] }[]; notWritable?: string[] };
}

describe.skipIf(skipReal)("on the real sandbox", () => {
  test("MOSS's hand-built read deny, the regex alone, outside every writable root: neither bot's secret reads, the other folders do", async () => {
    const x = scratch();
    const q = (p: string) => `'${p}'`;
    const r = await run("moss shape read", x, `cat ${q(join(x.base, "s1", "home", "secret.txt"))}; cat ${q(join(x.base, "s2", "home", "secret.txt"))}; cat ${q(join(x.base, "s1", "other", "free.txt"))}; echo end`, { denyReadRegexes: [x.mossRegex] });
    expect(r.out).toContain("end");
    expect(r.out).toContain("FREE-s1");
    expect(r.out + r.err).not.toContain("SECRET-");
  }, 60_000);
  test("the write twin: the same shape as a write deny inside a writable root refuses a write into a bot's home, not beside it", async () => {
    const x = scratch();
    const q = (p: string) => `'${p}'`;
    const r = await run("moss shape write", x, `echo X > ${q(join(x.base, "s1", "home", "new.txt"))} 2>/dev/null && echo HOMEWROTE; echo X > ${q(join(x.base, "s1", "other", "new.txt"))} && echo OTHERWROTE; echo end`, { denyWriteRegexes: [x.mossRegex] }, [x.top]);
    expect(r.out).toContain("end");
    expect(r.out).toContain("OTHERWROTE");
    expect(r.out).not.toContain("HOMEWROTE");
  }, 60_000);
  test.skipIf(skipBwrap)("bubblewrap, production's glob on a linked folder: a bot's secret does not read, by the link or by the real path", async () => {
    const x = linkedScratch();
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: [`${x.linked}/*/home`] } } } as never);
    const r = await run("linked base", x as never, `cat '${join(x.linked, "s1", "home", "secret.txt")}'; cat '${join(x.real, "s2", "home", "secret.txt")}'; cat '${join(x.linked, "s1", "other", "free.txt")}'; echo end`, d);
    expect(r.out).toContain("end");
    expect(r.out).toContain("FREE-s1");
    expect(r.out + r.err).not.toContain("SECRET-");
  }, 60_000);
  test.skipIf(skipBwrap)("bubblewrap, the depth cut: MOSS's shape over a deep tree is walked two levels down within a small allowance; the secrets are masked, the rest reads, nothing is masked whole", async () => {
    const x = scratch();
    for (let i = 0; i < 40; i++) mkdirSync(join(x.base, "s1", "other", ...Array.from({ length: 10 }, (_, j) => `d${i}-${j}`)), { recursive: true });
    setPatternWalkBudgetForTest({ maxVisited: 200, maxMs: 3_000 });
    try {
      const r = await run("depth cut", x, `cat '${join(x.base, "s1", "home", "secret.txt")}'; cat '${join(x.base, "s2", "home", "secret.txt")}'; cat '${join(x.base, "s1", "other", "free.txt")}'; echo end`, { denyReadRegexes: [x.mossRegex] });
      console.log(`deny-pattern-walk [depth cut]: secret read=${(r.out + r.err).includes("SECRET-")} free read=${r.out.includes("FREE-s1")} masked whole=${JSON.stringify((r.unfinishedReadWalks ?? []).map((u) => u.folder.replace(x.top, "<top>")))}`);
      expect(r.out).toContain("end");
      expect(r.out).toContain("FREE-s1");
      expect(r.out + r.err).not.toContain("SECRET-");
      expect(r.unfinishedReadWalks).toBeUndefined();
    } finally { setPatternWalkBudgetForTest(undefined); }
  }, 60_000);
  test.skipIf(skipBwrap)("bubblewrap, a read walk that can't finish (outside the roots): its folder is hidden whole from this command, named on the result, and the run is NOT refused; a folder beside it reads", async () => {
    const x = scratch();
    const beside = join(temp("beside"), "beside.txt");
    writeFileSync(beside, "BESIDE");
    // Unbounded under the base, so the walk must read the whole tree: a tiny allowance can't finish it.
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: [`${x.top}/h*/**/secret.txt`] } } } as never);
    setPatternWalkBudgetForTest({ maxVisited: 3, maxMs: 3_000 });
    try {
      // What the sandbox decided at the start reaches `onSpawned` (a background command's start note says it).
      let atStart: { unfinishedReadWalks?: { folder: string }[] } | undefined;
      const r = await run("unfinished outside", x, `cat '${join(x.base, "s1", "home", "secret.txt")}'; cat '${join(x.base, "s1", "other", "free.txt")}'; cat '${beside}'; echo end`, { ...d, onSpawned: (i: { startReport?: typeof atStart }) => { atStart = i.startReport; } });
      console.log(`deny-pattern-walk [unfinished outside]: secret read=${(r.out + r.err).includes("SECRET-")} inside the folder read=${r.out.includes("FREE-s1")} beside read=${r.out.includes("BESIDE")} masked whole=${JSON.stringify((r.unfinishedReadWalks ?? []).map((u) => u.folder.replace(x.top, "<top>")))} at the start=${JSON.stringify((atStart?.unfinishedReadWalks ?? []).map((u) => u.folder.replace(x.top, "<top>")))}`);
      expect((atStart?.unfinishedReadWalks ?? []).map((u) => u.folder)).toContain(x.top);
      expect(r.out).toContain("end");
      expect(r.out).toContain("BESIDE");
      expect(r.out + r.err).not.toContain("SECRET-");
      expect(r.out).not.toContain("FREE-s1");
      expect((r.unfinishedReadWalks ?? []).map((u) => u.folder)).toContain(x.top);
    } finally { setPatternWalkBudgetForTest(undefined); }
  }, 60_000);
  test.skipIf(skipBwrap)("bubblewrap, a read walk that can't finish INSIDE a writable root: the folder is hidden whole from reads and nothing reaches the root on disk this run; named on the result", async () => {
    const x = scratch();
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: [`${x.top}/h*/**/secret.txt`] } } } as never);
    setPatternWalkBudgetForTest({ maxVisited: 3, maxMs: 3_000 });
    try {
      const r = await run("unfinished in a root", x, `cat '${join(x.base, "s1", "home", "secret.txt")}'; cat '${join(x.base, "s1", "other", "free.txt")}'; echo X > '${join(x.top, "w.txt")}' 2>/dev/null && echo WROTE; echo end`, d, [x.top]);
      // The hidden folder is an empty in-memory folder for the command: a write there lands in it and is gone at the end, never on the disk.
      const onDisk = existsSync(join(x.top, "w.txt"));
      console.log(`deny-pattern-walk [unfinished in a root]: secret read=${(r.out + r.err).includes("SECRET-")} inside the folder read=${r.out.includes("FREE-s1")} root written on disk=${onDisk} not writable=${JSON.stringify((r.notWritable ?? []).map((p) => p.replace(x.top, "<top>")))} masked whole=${JSON.stringify((r.unfinishedReadWalks ?? []).map((u) => u.folder.replace(x.top, "<top>")))}`);
      expect(r.out).toContain("end");
      expect(r.out + r.err).not.toContain("SECRET-");
      expect(r.out).not.toContain("FREE-s1");
      expect(onDisk).toBe(false);
      // The hidden folder is read-only too: the command's own write there fails (it no longer lands in memory and vanishes).
      expect(r.out).not.toContain("WROTE");
      expect(r.notWritable ?? []).toContain(x.top);
      expect((r.unfinishedReadWalks ?? []).length).toBeGreaterThan(0);
    } finally { setPatternWalkBudgetForTest(undefined); }
  }, 60_000);
  test.skipIf(skipBwrap)("bubblewrap, a masked folder is read-only: a write into a read-denied folder inside a writable root fails, beside it writes, and nothing reaches the disk", async () => {
    const x = scratch();
    const denied = join(x.top, "denied");
    mkdirSync(denied);
    const r = await run("masked write", x, `echo X > '${join(denied, "w.txt")}' 2>/dev/null && echo MASKWROTE; echo X > '${join(x.top, "ok.txt")}' && echo BESIDEWROTE; echo end`, { denyReadPaths: [denied] }, [x.top]);
    console.log(`deny-pattern-walk [masked write]: into the masked folder wrote=${r.out.includes("MASKWROTE")} beside wrote=${r.out.includes("BESIDEWROTE")} on disk=${existsSync(join(denied, "w.txt"))}`);
    expect(r.out).toContain("end");
    expect(r.out).toContain("BESIDEWROTE");
    expect(r.out).not.toContain("MASKWROTE");
    expect(existsSync(join(denied, "w.txt"))).toBe(false);
  }, 60_000);
  test.skipIf(skipBwrap)("a `/`-anchored pattern is named on the run's result", async () => {
    const x = scratch();
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: ["/**/secret.txt"] } } } as never);
    const r = await run("root-anchored", x, "echo end", d, [x.top]);
    expect(r.out).toContain("end");
    expect(r.denyPatternsNotWalkedEverywhere).toEqual(d.denyReadRegexes!);
    expect(r.denyPatternWalkDetails).toEqual([{ pattern: d.denyReadRegexes![0]!, folder: "/", why: "filesystem-root" }]);
  }, 60_000);
});
