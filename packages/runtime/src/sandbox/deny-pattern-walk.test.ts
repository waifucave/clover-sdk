// A caller's deny PATTERN on Linux: bubblewrap has no patterns, so a pattern's matches are found by a walk at spawn and masked. The walk goes under the folder the
// regex itself names (`regexAnchorDir`), so a caller that passes a regex alone (a host's own, as MOSS's storage fence builds them: `^<base>/[^/]+/<entry>(/|$)`) has it
// enforced, not silently unmasked outside the writable roots. A regex that names no folder is refused; one anchored at `/` is the documented residual, reported.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeDenyPaths } from "../tools/sandbox-run-inputs.ts";
import { expandPatternsChecked, perCommandExpander } from "./linux-bwrap.ts";
import { SandboxConfigError, linuxSandboxListsFor, regexMatchDepth, type SandboxSettings, type SeatbeltProfileInput } from "./profile.ts";
import { isSandboxAvailable, linuxSandboxReady, runCommand } from "./spawn.ts";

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
const lists = (input: Record<string, unknown>) => linuxSandboxListsFor({ allowNetwork: false, ...input } as unknown as SeatbeltProfileInput, perCommandExpander() as never);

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
  });
  test("production's split is unchanged (computeDenyPaths): the regex, its prefix and its paired entry, as main gives them", () => {
    const B = "/nonexistent-clover-dpw/h o.m[e]/scratch";
    expect(JSON.stringify(computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: [`${B}/*/home`, "/**/.env"], denyWrite: [`${B}/*/home`] } } } as never))).toBe(
      String.raw`{"denyWriteRegexes":["^/nonexistent-clover-dpw/h o\\.me/scratch/[^/]*/home(/.*)?$"],"denyReadRegexes":["^/nonexistent-clover-dpw/h o\\.me/scratch/[^/]*/home(/.*)?$","^/(.*/)?\\.env(/.*)?$"],"denyWriteGlobFixedPrefixes":["/nonexistent-clover-dpw/h o.me/scratch"],"denyReadGlobFixedPrefixes":["/nonexistent-clover-dpw/h o.me/scratch"],"denyReadGlobEntries":[{"regex":"^/nonexistent-clover-dpw/h o\\.me/scratch/[^/]*/home(/.*)?$","fixedPrefix":"/nonexistent-clover-dpw/h o.me/scratch"},{"regex":"^/(.*/)?\\.env(/.*)?$","fixedPrefix":"/"}]}`);
  });
});

describe("the walk goes only as deep as a pattern's first match can lie, and a read walk that can't finish outside the roots refuses", () => {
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
  test("an unfinished walk of a READ pattern outside every writable root refuses, naming the pattern and the folder; inside a root the root is dropped as before", () => {
    const x = scratch();
    const unfinished = ((_p: string, rs: readonly RegExp[]) => ({ found: rs.map(() => []), complete: false })) as never;
    let refused: unknown;
    try { linuxSandboxListsFor({ allowNetwork: false, cwd: x.cwd, writableRoots: [x.cwd], denyReadRegexes: [x.mossRegex] } as unknown as SeatbeltProfileInput, unfinished); } catch (e) { refused = e; }
    expect(refused).toBeInstanceOf(SandboxConfigError);
    expect((refused as Error).message).toContain(JSON.stringify(x.mossRegex));
    expect((refused as Error).message).toContain(x.base);
    expect((refused as Error).message).toContain("ran out of the time or the entries");
    // An UNBOUNDED pattern at a folder holding no root (a sibling tree) is walked whole too, and refused the same way when that walk can't finish.
    const unboundedSibling = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: [`${x.base}/**/secret.txt`] } } } as never);
    expect(() => linuxSandboxListsFor({ allowNetwork: false, cwd: x.cwd, writableRoots: [x.cwd], ...unboundedSibling } as unknown as SeatbeltProfileInput, unfinished)).toThrow(SandboxConfigError);
    const inRoot = linuxSandboxListsFor({ allowNetwork: false, cwd: x.cwd, writableRoots: [x.cwd, x.top], denyReadRegexes: [x.mossRegex] } as unknown as SeatbeltProfileInput, unfinished);
    expect(inRoot.writableRoots).not.toContain(x.top);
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
    const l = linuxSandboxListsFor({ allowNetwork: false, cwd: y.proj, writableRoots: [y.proj], ...d } as unknown as SeatbeltProfileInput, ((p: string, rs: readonly RegExp[], h?: object) => { asked.push(p); return p === y.proj ? real(p, rs, h as never) : { found: rs.map(() => []), complete: false }; }) as never);
    expect(asked).not.toContain(y.h);
    expect(l.denyRead).toContain(join(y.proj, "sub", "secret.txt"));
    expect(l.denyPatternsNotWalkedEverywhere).toContain(d.denyReadRegexes![0]);
  });
  test("(b) a BOUNDED pattern at the same home (`~/*/secret.txt`) is walked at the home to its depth, whole; when that walk can't finish the run is refused", () => {
    const y = home();
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: [`${y.h}/*/secret.txt`] } } } as never);
    const hints = new Map<string, unknown>();
    const real = perCommandExpander();
    const l = linuxSandboxListsFor({ allowNetwork: false, cwd: y.proj, writableRoots: [y.proj], ...d } as unknown as SeatbeltProfileInput, ((p: string, rs: readonly RegExp[], h?: { levels?: number }) => { hints.set(p, h?.levels); return real(p, rs, h); }) as never);
    expect(hints.get(y.h)).toBe(2);
    expect(l.denyRead).toContain(join(y.big, "secret.txt"));
    expect(l.denyRead).not.toContain(join(y.big, "b1", "secret.txt"));
    expect(l.denyPatternsNotWalkedEverywhere).toBeUndefined();
    expect(() => linuxSandboxListsFor({ allowNetwork: false, cwd: y.proj, writableRoots: [y.proj], ...d } as unknown as SeatbeltProfileInput, ((_p: string, rs: readonly RegExp[]) => ({ found: rs.map(() => []), complete: false })) as never)).toThrow(SandboxConfigError);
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
  return { ...(res as object), out, err } as { out: string; err: string; denyPatternsNotWalkedEverywhere?: string[] };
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
  test.skipIf(skipBwrap)("a `/`-anchored pattern is named on the run's result", async () => {
    const x = scratch();
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: ["/**/secret.txt"] } } } as never);
    const r = await run("root-anchored", x, "echo end", d, [x.top]);
    expect(r.out).toContain("end");
    expect(r.denyPatternsNotWalkedEverywhere).toEqual(d.denyReadRegexes!);
  }, 60_000);
});
