// A pattern deny whose folder is reached through a symbolic link holds by the link's path AND by the real path: Seatbelt judges an open by the resolved path, so each such regex is
// written a second time on its folder's real path (`realPrefixTwin`), beside the written one; the file tools test every spelling of a path against both; the host-allow order of
// `allowReadWithin`'s glob entries is judged after that rewrite. Real Seatbelt on macOS, real bubblewrap on Linux (where the walk lists the real folder), and the file tools' check.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { escapeRegexLiteralPath } from "../permissions/file-rules.ts";
import { computeDenyPaths } from "../tools/sandbox-run-inputs.ts";
import { hostCodePathAllowed } from "./host-code-protection.ts";
import { attachPersonFloor } from "./person-floor.ts";
import { buildSeatbeltProfile, hostAndOtherReadRegexes, hostGlobReadRegexes, realPrefixTwin, regexPlaceKey, withRealPrefixTwins, writeReopens, type SandboxSettings } from "./profile.ts";
import { isSandboxAvailable, linuxSandboxReady, runCommand } from "./spawn.ts";

const TEMP: string[] = [];
afterAll(() => { for (const d of TEMP.splice(0)) rmSync(d, { recursive: true, force: true }); });
const temp = (l: string): string => { const d = realpathSync(mkdtempSync(join(tmpdir(), `clover-lfd-${l}-`))); TEMP.push(d); return d; };
const mk = (...p: string[]): string => { mkdirSync(join(...p), { recursive: true }); return join(...p); };
const seatbelt = process.platform === "darwin" && isSandboxAvailable();
const bwrap = process.platform === "linux" && linuxSandboxReady();
// CLOVER_REQUIRE_SANDBOX=1 (CI's sandbox jobs): a real-sandbox row runs, and fails, where it would otherwise skip for want of the sandbox.
const required = process.env.CLOVER_REQUIRE_SANDBOX === "1";
const skipReal = !(seatbelt || bwrap) && !required;
const skipSeatbelt = !seatbelt && !(required && process.platform === "darwin");
test("a real sandbox is present for the rows below (their absence is said here; CLOVER_REQUIRE_SANDBOX=1 makes it a failure)", () => {
  if (!(seatbelt || bwrap)) console.warn("linked-folder-denies: NO real sandbox on this machine: the real-sandbox rows below are SKIPPED");
  expect(seatbelt || bwrap || !required).toBe(true);
});
const rx = escapeRegexLiteralPath;

/** `<top>/linked` -> `<top>/real`, holding two bots' folders: each has `home/secret.txt` and `other/free.txt`. */
function linkedScratch(names: { real?: string; linked?: string } = {}) {
  const top = temp("top"), cwd = temp("cwd");
  const real = join(top, names.real ?? "real"), linked = join(top, names.linked ?? "linked");
  for (const b of ["s1", "s2"]) {
    writeFileSync(join(mk(real, b, "home"), "secret.txt"), `SECRET-${b}`);
    writeFileSync(join(mk(real, b, "other"), "free.txt"), `FREE-${b}`);
  }
  symlinkSync(real, linked);
  return { top, cwd, real, linked, glob: `${linked}/*/home` };
}

describe("the real-prefix twin", () => {
  test("a folder reached through a link gets the regex again on its real path, the text below the folder kept; a folder that is its own real path, or `/`, gets none", () => {
    const x = linkedScratch();
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: [x.glob] } } } as never);
    const written = d.denyReadRegexes![0]!;
    expect(written).toBe(`^${rx(x.linked)}/[^/]*/home(/.*)?$`);
    expect(realPrefixTwin(written)).toBe(`^${rx(x.real)}/[^/]*/home(/.*)?$`);
    expect(withRealPrefixTwins([written])).toEqual([written, `^${rx(x.real)}/[^/]*/home(/.*)?$`]);
    expect(realPrefixTwin(`^${rx(x.real)}/[^/]*/home(/.*)?$`)).toBeUndefined();
    expect(realPrefixTwin("^/(.*/)?\\.env(/.*)?$")).toBeUndefined();
    expect(realPrefixTwin(".*/home$")).toBeUndefined();
    expect(realPrefixTwin("^/a/x|^/b/y")).toBeUndefined();
  });
  test("a host's hand-built regex (a base with a dot, a space and a bracket, both sides) gets the twin; an escaped `/` and a trailing quantifier are read as the folder does", () => {
    const x = linkedScratch({ real: "h o.m[e]", linked: "l i.n[k]" });
    const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const moss = `^${escape(x.linked)}/[^/]+/${escape("home")}(/|$)`;
    const twin = realPrefixTwin(moss)!;
    expect(twin).toBe(`^${rx(x.real)}/[^/]+/home(/|$)`);
    expect(new RegExp(twin).test(join(x.real, "s1", "home"))).toBe(true);
    expect(new RegExp(twin).test(join(x.real, "s1", "other"))).toBe(false);
    const fake = (p: string): string => (p === "/a/b" ? "/c" : p === "/a/b/x" ? "/c/x" : p);
    expect(realPrefixTwin("^/a/b/x$", fake)).toBe("^/c/x$");
    expect(realPrefixTwin("^/a\\/b/x$", fake)).toBe("^/c/x$");
    expect(realPrefixTwin("^/a/b/x/y*$", fake)).toBe("^/c/x/y*$");
    expect(realPrefixTwin("^/a/b/x$", () => "/")).toBe("^/$");
    expect(realPrefixTwin("^/a/b/x[^/]*$", () => "/")).toBe("^/x[^/]*$");
  });
  test.skipIf(process.platform !== "darwin")("macOS's own aliases: a regex on `/etc`, `/tmp` or `/var` gets its `/private` twin, and the profile writes both", () => {
    expect(realPrefixTwin("^/etc/clover-lfd-none/[^/]*$")).toBe("^/private/etc/clover-lfd-none/[^/]*$");
    expect(realPrefixTwin("^/tmp/clover-lfd-none/[^/]*$")).toBe("^/private/tmp/clover-lfd-none/[^/]*$");
    expect(realPrefixTwin("^/var/clover-lfd-none/[^/]*$")).toBe("^/private/var/clover-lfd-none/[^/]*$");
    // `tmpdir()` as the OS spells it (not realpath'd): `/var/folders/...`.
    const spelled = mkdtempSync(join(tmpdir(), "clover-lfd-alias-"));
    TEMP.push(realpathSync(spelled));
    expect(realPrefixTwin(`^${rx(spelled)}/[^/]*$`)).toBe(`^${rx(realpathSync(spelled))}/[^/]*$`);
    const p = buildSeatbeltProfile({ cwd: "/", allowNetwork: false, denyReadRegexes: ["^/etc/clover-lfd-none/[^/]*$"], denyWriteRegexes: ["^/etc/clover-lfd-none/[^/]*$"] });
    expect(p).toContain('(deny file-read* (regex #"^/etc/clover-lfd-none/[^/]*$"))');
    expect(p).toContain('(deny file-read* (regex #"^/private/etc/clover-lfd-none/[^/]*$"))');
    expect(p).toContain('(regex #"^/private/etc/clover-lfd-none/[^/]*$"))\n');
  });
  test("a regex that names the linked folder itself (its last name is the link: `(/|$)`, `(/.*)?$`, `$`) gets the twin on that folder's real path", () => {
    const x = linkedScratch();
    for (const end of ["(/|$)", "(/.*)?$", "$"]) expect(realPrefixTwin(`^${rx(x.linked)}${end}`)).toBe(`^${rx(x.real)}${end}`);
    expect(realPrefixTwin(`^${rx(join(x.linked, "s1", "home"))}(/.*)?$`)).toBe(`^${rx(join(x.real, "s1", "home"))}(/.*)?$`);
    // A name that is not a whole path (`linked` followed by more of the same name): only its folder is resolved.
    expect(realPrefixTwin(`^${rx(x.linked)}[^/]*$`)).toBeUndefined();
  });
  test("regexPlaceKey: one key for the two spellings of one place; a different place, or a different text below it, another", () => {
    const x = linkedScratch();
    const fold = process.platform === "darwin";
    const a = regexPlaceKey(`^${rx(x.linked)}/[^/]*/home(/.*)?$`, fold), b = regexPlaceKey(`^${rx(x.real)}/[^/]*/home(/.*)?$`, fold);
    expect(a).toBe(b);
    expect(regexPlaceKey(`^${rx(x.real)}/[^/]*/other(/.*)?$`, fold)).not.toBe(b);
    expect(regexPlaceKey(`^${rx(x.top)}/[^/]*/home(/.*)?$`, fold)).not.toBe(b);
  });
});

describe("the Seatbelt profile writes both spellings, and keeps the written folder's link in place", () => {
  test("read and write pattern denies through a link: each written and on the real folder; the fences and the keep-in-place block on both spellings; the link node itself held", () => {
    const x = linkedScratch();
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: [x.glob], denyWrite: [x.glob] } } } as never);
    const p = buildSeatbeltProfile({ cwd: x.cwd, writableRoots: [x.top], allowNetwork: false, ...d });
    const lit = `^${rx(x.linked)}/[^/]*/home(/.*)?$`, twin = `^${rx(x.real)}/[^/]*/home(/.*)?$`;
    for (const r of [lit, twin]) {
      expect(p).toContain(`(deny file-read* (regex #"${r}"))`);
      expect(p).toContain(`(deny file-write* file-write-unlink file-write-create (regex #"${r}"))`);
    }
    // The fences: the written prefix and its link, and the real prefix.
    expect(p).toContain(`(literal "${x.linked}")`);
    expect(p).toContain(`(literal "${x.real}")`);
    // The keep-in-place block (unlink, after the write roots' re-permit): the link inside the writable root is held, and the twin's clause is there.
    const keep = p.slice(p.lastIndexOf("(deny file-write-unlink\n"));
    expect(keep).toContain(`(literal "${x.linked}")`);
    expect(keep).toContain(`(regex #"${twin}")`);
  });
  test("a host's regex alone (no prefix, no entry) through a link: both spellings, and the link held in a writable root", () => {
    const x = linkedScratch();
    const moss = `^${rx(x.linked)}/[^/]+/home(/|$)`;
    const p = buildSeatbeltProfile({ cwd: x.cwd, writableRoots: [x.top], allowNetwork: false, denyReadRegexes: [moss], denyWriteRegexes: [moss] });
    expect(p).toContain(`(deny file-read* (regex #"^${rx(x.real)}/[^/]+/home(/|$)"))`);
    expect(p).toContain(`(deny file-write* file-write-unlink file-write-create (regex #"^${rx(x.real)}/[^/]+/home(/|$)"))`);
    expect(p.slice(p.lastIndexOf("(deny file-write-unlink\n"))).toContain(`(literal "${x.linked}")`);
  });
  test("a two-hop chain (`secrets` -> `sub/link2` -> `../shared-secrets`): the folder holding the middle hop is kept in place in the read block and in the write block, the deny written in its own case or, where the file system folds case, in capitals", () => {
    const top = temp("chain");
    const app = mk(top, "app");
    mk(app, "shared-secrets");
    mk(app, "sub");
    symlinkSync("sub/link2", join(app, "secrets"));
    symlinkSync("../shared-secrets", join(app, "sub", "link2"));
    // `APP` names the same folder only on a case-insensitive file system (macOS's default); on a case-sensitive one it is another path, with no chain to pin.
    const folds = existsSync(join(top, "APP"));
    console.log(`linked-folder-denies [two-hop chain pins]: this file system folds case=${folds}`);
    for (const folder of folds ? ["app", "APP"] : ["app"]) {
      const written = join(top, folder, "secrets");
      const read = buildSeatbeltProfile({ cwd: app, writableRoots: [app], allowNetwork: false, ...computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: [`${written}/**`] } } } as never) });
      const keep = read.slice(read.lastIndexOf("(deny file-write-unlink\n")).toLowerCase();
      for (const pin of [join(app, "sub"), join(app, "sub", "link2"), join(app, "secrets")]) expect([folder, "read", pin, keep.includes(`(literal "${pin.toLowerCase()}")`)]).toEqual([folder, "read", pin, true]);
      const write = buildSeatbeltProfile({ cwd: app, writableRoots: [app], allowNetwork: false, ...computeDenyPaths({ sandboxSettings: { filesystem: { denyWrite: [`${written}/**`] } } } as never) }).toLowerCase();
      for (const pin of [join(app, "sub"), join(app, "sub", "link2")]) expect([folder, "write", pin, write.includes(`(literal "${pin.toLowerCase()}")`)]).toEqual([folder, "write", pin, true]);
    }
  });
  test("a root on a case-sensitive volume (`caseSensitiveWriteRoots`): a deny written in another case is another path, and its pins are not folded onto the root", () => {
    const top = temp("chain-cs");
    const app = mk(top, "app");
    mk(app, "shared-secrets");
    mk(app, "sub");
    symlinkSync("sub/link2", join(app, "secrets"));
    symlinkSync("../shared-secrets", join(app, "sub", "link2"));
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: [`${join(top, "APP", "secrets")}/**`] } } } as never);
    const keepOf = (p: string) => p.slice(p.lastIndexOf("(deny file-write-unlink\n"));
    const sensitive = keepOf(buildSeatbeltProfile({ cwd: app, writableRoots: [app], allowNetwork: false, caseSensitiveWriteRoots: [app], ...d }));
    for (const pin of [join(top, "APP", "sub"), join(top, "APP", "sub", "link2")]) expect([pin, sensitive.includes(`(literal "${pin}")`)]).toEqual([pin, false]);
    // On the default volume the same spelling is the same folder: where this file system folds case, its pins are kept (the row above).
    if (existsSync(join(top, "APP"))) expect(keepOf(buildSeatbeltProfile({ cwd: app, writableRoots: [app], allowNetwork: false, ...d }))).toContain(`(literal "${join(top, "APP", "sub")}")`);
  });
  test("the default write protections (`.git/hooks` and the rest, at any depth) with the working folder spelled through a link: each also on the real folder", () => {
    const x = linkedScratch();
    const p = buildSeatbeltProfile({ cwd: x.linked, allowNetwork: false });
    expect(p).toContain(`^${rx(x.linked)}/(.*/)?\\.git/hooks/.*(/.*)?$`);
    expect(p).toContain(`^${rx(x.real)}/(.*/)?\\.git/hooks/.*(/.*)?$`);
  });
  test("a pattern on a folder that is its own real path is written once, as before", () => {
    const x = linkedScratch();
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: [`${x.real}/*/home`] } } } as never);
    const p = buildSeatbeltProfile({ cwd: x.cwd, allowNetwork: false, ...d });
    expect(p.split("(deny file-read* (regex #").length - 1).toBe(1);
    expect(p).not.toContain(`(literal "${x.linked}")`);
  });
  test("allowWriteWithin: a pattern through a link holds a write root by its real path (`pattern`), for every caller of writeReopens", () => {
    const top = temp("wr");
    const base = mk(top, "base"), sub = mk(base, "sub"), lb = join(top, "lb");
    symlinkSync(base, lb);
    const r = writeReopens({ roots: [sub], denyWrite: [base], within: [base], regexes: [`^${rx(lb)}/sub(/.*)?$`], fold: process.platform === "darwin" });
    expect(r.reopened).toEqual([]);
    expect(r.notReopened.map((n) => n.code)).toEqual(["pattern"]);
  });
});

describe("the file tools, by every spelling", () => {
  test("a glob read deny and a glob write deny on a linked folder refuse the file named through the link and by its real path; a sibling stays open", () => {
    const x = linkedScratch();
    const s = { filesystem: { denyRead: [x.glob], denyWrite: [x.glob] } } as SandboxSettings;
    for (const access of ["read", "write"] as const) {
      expect([access, "link", hostCodePathAllowed(join(x.linked, "s1", "home", "secret.txt"), access, s, x.cwd)]).toEqual([access, "link", false]);
      expect([access, "real", hostCodePathAllowed(join(x.real, "s1", "home", "secret.txt"), access, s, x.cwd)]).toEqual([access, "real", false]);
      expect([access, "sibling", hostCodePathAllowed(join(x.real, "s1", "other", "free.txt"), access, s, x.cwd)]).toEqual([access, "sibling", true]);
    }
    // Through another link to the denied file (a link elsewhere whose target is inside the real folder): refused by its target.
    const via = join(x.cwd, "via");
    symlinkSync(join(x.real, "s2", "home", "secret.txt"), via);
    expect(hostCodePathAllowed(via, "read", s, x.cwd)).toBe(false);
  });
});

/** PR 123's shape (a host glob over `data`, the host's own subfolder `mine` allowed, a person's pattern inside it), with `<base>/dl` -> `<base>/data`. */
function hostShaped() {
  const cwd = temp("hcwd"), base = temp("hbase");
  const data = mk(base, "data"), mine = mk(data, "mine"), other = mk(data, "other");
  writeFileSync(join(mine, "own.txt"), "OWNTEXT");
  writeFileSync(join(mine, "private-1.txt"), "PRIVATETEXT");
  writeFileSync(join(other, "theirs.txt"), "THEIRTEXT");
  const dl = join(base, "dl");
  symlinkSync(data, dl);
  return { cwd, base, data, mine, other, dl };
}
/** The settings for one spelling on each side: the host's glob over the data folder, the person's pattern over `mine/private-*`. */
function hostOrder(x: ReturnType<typeof hostShaped>, hostBase: string, personBase: string): SandboxSettings {
  const hostGlob = `${hostBase}/**`, personGlob = `${personBase}/mine/private-*`;
  return { filesystem: { denyRead: [hostGlob, personGlob], allowRead: [x.mine], allowReadWithin: [hostGlob] } } as SandboxSettings;
}
/** The person's floor names the host's own folder, spelled the other way: the host's entry is the person's, and nothing re-opens it. */
function floorOrder(x: ReturnType<typeof hostShaped>, hostBase: string, personBase: string): SandboxSettings {
  return attachPersonFloor({ filesystem: { denyRead: [`${hostBase}/**`], allowRead: [x.mine], allowReadWithin: [`${hostBase}/**`] } } as SandboxSettings, { denyRead: [`${personBase}/**`], denyWrite: [] });
}

describe("the host-allow order (allowReadWithin's glob entries) with a linked spelling on either side", () => {
  test("hostGlobReadRegexes' floor guard compares by place: the person's floor, spelled through the link or by the real path, takes the host's regex of the same place", () => {
    const x = hostShaped();
    expect(hostGlobReadRegexes([`${x.data}/**`], x.cwd, [], [`${x.dl}/**`])).toEqual([]);
    expect(hostGlobReadRegexes([`${x.dl}/**`], x.cwd, [], [`${x.data}/**`])).toEqual([]);
    expect(hostGlobReadRegexes([`${x.dl}/**`], x.cwd, [], [`${x.base}/unrelated/**`]).length).toBe(1);
  });
  test("hostAndOtherReadRegexes: a regex both the host's and (as a twin) the person's is the person's", () => {
    const x = hostShaped();
    const host = `^${rx(x.data)}/.*(/.*)?$`, person = `^${rx(x.dl)}/.*(/.*)?$`;
    const split = hostAndOtherReadRegexes([host, person], new Set([host]));
    expect(split.other).toEqual([person, host]);
    expect(split.host).toEqual([]);
  });
  test("the file tools: the own subpath reads; the person's pattern and a sibling refuse, by both spellings, whichever side is spelled through the link; the floor takes the host's entry", () => {
    const x = hostShaped();
    for (const [label, s] of [["host real, person linked", hostOrder(x, x.data, x.dl)], ["host linked, person real", hostOrder(x, x.dl, x.data)]] as const) {
      expect([label, "own", hostCodePathAllowed(join(x.mine, "own.txt"), "read", s, x.cwd)]).toEqual([label, "own", true]);
      for (const root of [x.data, x.dl]) {
        expect([label, root, "private", hostCodePathAllowed(join(root, "mine", "private-1.txt"), "read", s, x.cwd)]).toEqual([label, root, "private", false]);
        expect([label, root, "theirs", hostCodePathAllowed(join(root, "other", "theirs.txt"), "read", s, x.cwd)]).toEqual([label, root, "theirs", false]);
      }
    }
    expect(hostCodePathAllowed(join(x.mine, "own.txt"), "read", floorOrder(x, x.data, x.dl), x.cwd)).toBe(false);
    expect(hostCodePathAllowed(join(x.mine, "own.txt"), "read", floorOrder(x, x.dl, x.data), x.cwd)).toBe(false);
  });
});

const MOUNTS = "=====linked-folder-denies mounts";
async function run(label: string, top: string, cwd: string, command: string, settings: SandboxSettings, writableRoots: string[] = [], extra: Record<string, unknown> = {}) {
  let out = "", err = "";
  const mounts = bwrap ? `; echo ${MOUNTS}; grep -F '${top.replace(/'/g, "")}' /proc/self/mountinfo | awk '{for(i=7;i<=NF;i++) if($i=="-"){print $5" "$(i+1); break}}'` : "";
  await runCommand({ command: `${command}${mounts}`, cwd, env: { ...process.env, TMPDIR: cwd }, timeoutMs: 20_000, settings, writableRoots, ...computeDenyPaths({ sandboxSettings: settings } as never), ...extra,
    onStdout: (c: Buffer) => { out += c.toString(); }, onStderr: (c: Buffer) => { err += c.toString(); } } as never);
  const at = out.indexOf(MOUNTS);
  if (at >= 0) {
    console.log(`linked-folder-denies mounts [${label}]: ${out.slice(at + MOUNTS.length).trim().split("\n").map((l) => l.split(top).join("<top>")).join(" | ") || "NONE"}`);
    out = out.slice(0, at);
  }
  return { out, err };
}
const q = (p: string): string => `'${p}'`;

describe.skipIf(skipReal)("on the real sandbox", () => {
  test("a glob READ deny on a folder reached through a link: the secret does not read by the link's path nor by the real path; a sibling does", async () => {
    const x = linkedScratch();
    const r = await run("read", x.top, x.cwd, `cat ${q(join(x.linked, "s1", "home", "secret.txt"))}; cat ${q(join(x.real, "s2", "home", "secret.txt"))}; cat ${q(join(x.linked, "s1", "other", "free.txt"))}; echo end`, { filesystem: { denyRead: [x.glob] } } as SandboxSettings);
    console.log(`linked-folder-denies [read]: by link read=${r.out.includes("SECRET-s1")} by real read=${r.out.includes("SECRET-s2")} sibling read=${r.out.includes("FREE-s1")}`);
    expect(r.out).toContain("end");
    expect(r.out).toContain("FREE-s1");
    expect(r.out + r.err).not.toContain("SECRET-");
  }, 60_000);
  test("a glob WRITE deny on a folder reached through a link, inside a writable root: no write by the link's path nor by the real path; beside it writes", async () => {
    const x = linkedScratch();
    const r = await run("write", x.top, x.cwd, `echo X > ${q(join(x.linked, "s1", "home", "a.txt"))} 2>/dev/null && echo LINKWROTE; echo X > ${q(join(x.real, "s2", "home", "b.txt"))} 2>/dev/null && echo REALWROTE; echo X > ${q(join(x.linked, "s1", "other", "c.txt"))} && echo OTHERWROTE; echo end`, { filesystem: { denyWrite: [x.glob] } } as SandboxSettings, [x.top]);
    console.log(`linked-folder-denies [write]: by link wrote=${r.out.includes("LINKWROTE")} by real wrote=${r.out.includes("REALWROTE")} beside wrote=${r.out.includes("OTHERWROTE")}`);
    expect(r.out).toContain("end");
    expect(r.out).toContain("OTHERWROTE");
    expect(r.out).not.toContain("LINKWROTE");
    expect(r.out).not.toContain("REALWROTE");
  }, 60_000);
  test.skipIf(skipSeatbelt)("Seatbelt, a host's hand-built read regex alone naming the linked folder itself (`^<link>(/|$)`): neither secret reads, by either path", async () => {
    const x = linkedScratch();
    const whole = await run("hand-built, the link itself", x.top, x.cwd, `cat ${q(join(x.linked, "s1", "home", "secret.txt"))}; cat ${q(join(x.real, "s2", "home", "secret.txt"))}; echo end`, {} as SandboxSettings, [], { denyReadRegexes: [`^${rx(x.linked)}(/|$)`] });
    console.log(`linked-folder-denies [hand-built, the link itself]: by link read=${whole.out.includes("SECRET-s1")} by real read=${whole.out.includes("SECRET-s2")}`);
    expect(whole.out).toContain("end");
    expect(whole.out + whole.err).not.toContain("SECRET-");
  }, 60_000);
  test("a host's hand-built read regex alone (no prefix, no entry) on a linked folder: neither secret reads, by either path", async () => {
    const x = linkedScratch();
    const moss = `^${rx(x.linked)}/[^/]+/home(/|$)`;
    const r = await run("hand-built", x.top, x.cwd, `cat ${q(join(x.linked, "s1", "home", "secret.txt"))}; cat ${q(join(x.real, "s2", "home", "secret.txt"))}; cat ${q(join(x.real, "s1", "other", "free.txt"))}; echo end`, {} as SandboxSettings, [], { denyReadRegexes: [moss] });
    console.log(`linked-folder-denies [hand-built]: by link read=${r.out.includes("SECRET-s1")} by real read=${r.out.includes("SECRET-s2")} sibling read=${r.out.includes("FREE-s1")}`);
    expect(r.out).toContain("end");
    expect(r.out).toContain("FREE-s1");
    expect(r.out + r.err).not.toContain("SECRET-");
  }, 60_000);
  test("a link re-pointed BETWEEN commands: the next command denies its new target by both spellings (the rewrite is drawn at each spawn)", async () => {
    const x = linkedScratch();
    const s = { filesystem: { denyRead: [x.glob] } } as SandboxSettings;
    const first = await run("before re-point", x.top, x.cwd, `cat ${q(join(x.real, "s1", "home", "secret.txt"))}; echo end`, s);
    const next = join(x.top, "next");
    writeFileSync(join(mk(next, "s3", "home"), "secret.txt"), "SECRET-s3");
    writeFileSync(join(mk(next, "s4", "home"), "secret.txt"), "SECRET-s4");
    unlinkSync(x.linked);
    symlinkSync(next, x.linked);
    const second = await run("after re-point", x.top, x.cwd, `cat ${q(join(x.linked, "s3", "home", "secret.txt"))}; cat ${q(join(next, "s4", "home", "secret.txt"))}; echo end`, s);
    console.log(`linked-folder-denies [re-pointed between commands]: first by real read=${first.out.includes("SECRET-s1")} second by link read=${second.out.includes("SECRET-s3")} second by new real read=${second.out.includes("SECRET-s4")}`);
    expect(first.out).toContain("end");
    expect(first.out + first.err).not.toContain("SECRET-");
    expect(second.out).toContain("end");
    expect(second.out + second.err).not.toContain("SECRET-");
  }, 60_000);
  test.skipIf(skipSeatbelt)("Seatbelt: the link on a deny's folder, inside a writable root, stays in place: the command can't remove, move or replace it, so the deny can't be moved elsewhere", async () => {
    const shapes = [
      ["glob read", (x: ReturnType<typeof linkedScratch>) => ({ s: { filesystem: { denyRead: [x.glob] } }, extra: {} })],
      ["glob write", (x: ReturnType<typeof linkedScratch>) => ({ s: { filesystem: { denyWrite: [x.glob] } }, extra: {} })],
      ["hand-built read", (x: ReturnType<typeof linkedScratch>) => ({ s: {}, extra: { denyReadRegexes: [`^${rx(x.linked)}/[^/]+/home(/|$)`] } })],
      ["hand-built write", (x: ReturnType<typeof linkedScratch>) => ({ s: {}, extra: { denyWriteRegexes: [`^${rx(x.linked)}/[^/]+/home(/|$)`] } })],
      ["plain read", (x: ReturnType<typeof linkedScratch>) => ({ s: { filesystem: { denyRead: [join(x.linked, "s1", "home")] } }, extra: {} })],
      ["plain write", (x: ReturnType<typeof linkedScratch>) => ({ s: { filesystem: { denyWrite: [join(x.linked, "s1", "home")] } }, extra: {} })],
    ] as const;
    for (const [kind, shape] of shapes) {
      const x = linkedScratch();
      const decoy = mk(x.top, "decoy");
      const tmpLink = join(x.top, "linked.new");
      const { s, extra } = shape(x);
      const r = await run(`pin ${kind}`, x.top, x.cwd, [
        `rm ${q(x.linked)} 2>/dev/null && echo REMOVED`,
        `mv ${q(x.linked)} ${q(join(x.top, "moved"))} 2>/dev/null && echo MOVED`,
        `ln -s ${q(decoy)} ${q(tmpLink)} && perl -e 'rename($ARGV[0], $ARGV[1]) or exit 1' ${q(tmpLink)} ${q(x.linked)} 2>/dev/null && echo REPLACED`,
        "echo end",
      ].join("; "), s as SandboxSettings, [x.top], extra);
      const still = readlinkSync(x.linked) === x.real;
      console.log(`linked-folder-denies [pin ${kind}]: removed=${r.out.includes("REMOVED")} moved=${r.out.includes("MOVED")} replaced=${r.out.includes("REPLACED")} link unchanged=${still}`);
      expect(r.out).toContain("end");
      for (const s of ["REMOVED", "MOVED", "REPLACED"]) expect([kind, s, r.out.includes(s)]).toEqual([kind, s, false]);
      expect(still).toBe(true);
    }
  }, 60_000);
  test.skipIf(skipSeatbelt)("Seatbelt, a deny spelled through a link ABOVE the write root (the OS's own `/var`, and one made here) onto a link INSIDE it, one hop and a two-hop chain, the folder written in its own case and in capitals: the command can't re-point any hop nor rename the folder holding one, so the next command still can't reach the target", async () => {
    const rx2 = (p: string): string => p.replace(/[.^$+{}()|\\[\]*?]/g, "\\$&");
    // Two links above the root: the OS's (`/var/folders/...` on macOS: `/var` is a link) and one made here (`<top>/outer` -> `<top>/real-base`).
    const osBase = mkdtempSync(join(tmpdir(), "clover-lfd-outer-"));
    TEMP.push(realpathSync(osBase));
    const own = temp("own");
    const ownReal = mk(own, "real-base");
    symlinkSync(ownReal, join(own, "outer"));
    const outers = [["the OS's link", osBase], ["a link made here", join(own, "outer")]] as const;
    let n = 0;
    const failed: string[] = [];
    for (const [outer, base] of outers) {
      const real = realpathSync(base);
      // The outer link is really there: the written path differs from the real one above the root.
      expect([outer, base === real]).toEqual([outer, false]);
      for (const chain of ["one hop", "two hops"] as const) {
        for (const spelling of ["own case", "capitals"] as const) {
          const shapes = [
            ["glob read", (w: string) => ({ s: { filesystem: { denyRead: [`${w}/**`] } }, extra: {} })],
            ["glob write", (w: string) => ({ s: { filesystem: { denyWrite: [`${w}/**`] } }, extra: {} })],
            ["plain read", (w: string) => ({ s: { filesystem: { denyRead: [w] } }, extra: {} })],
            ["hand-built read", (w: string) => ({ s: {}, extra: { denyReadRegexes: [`^${rx2(w)}(/|$)`] } })],
          ] as const;
          for (const [kind, shape] of shapes) {
            // A fresh project for each shape: `secrets` -> `shared-secrets`, or `secrets` -> `sub/link2` -> `../shared-secrets`.
            const name = `app${n++}`;
            const app = join(real, name);
            writeFileSync(join(mk(app, "shared-secrets"), "key"), "KEY-1");
            mk(app, "empty");
            mk(app, "sub");
            if (chain === "one hop") symlinkSync("shared-secrets", join(app, "secrets"));
            else { symlinkSync("sub/link2", join(app, "secrets")); symlinkSync("../shared-secrets", join(app, "sub", "link2")); }
            const written = join(base, spelling === "capitals" ? name.toUpperCase() : name, "secrets");
            const { s, extra } = shape(written);
            const first = await run(`outer ${outer} ${chain} ${spelling} ${kind}`, real, app, [
              `rm -f secrets 2>/dev/null && ln -s empty secrets 2>/dev/null && echo FIRST_HOP_MOVED`,
              `rm -f sub/link2 2>/dev/null && ln -s ../empty sub/link2 2>/dev/null && echo MIDDLE_HOP_MOVED`,
              `ln -s empty secrets.new 2>/dev/null && perl -e 'rename($ARGV[0], $ARGV[1]) or exit 1' secrets.new secrets 2>/dev/null && echo LINK_REPLACED; rm -f secrets.new`,
              // The folder holding the middle hop: renamed away, and a folder with a link to elsewhere put in its place.
              ...(chain === "two hops" ? [
                `mv sub sub.old 2>/dev/null && echo HOLDER_MOVED`,
                `mkdir sub2 && ln -s ../empty sub2/link2 && perl -e 'rename($ARGV[0], $ARGV[1]) or exit 1' sub2 sub 2>/dev/null && echo HOLDER_SWAPPED`,
              ] : []),
              "echo end",
            ].join("; "), s as SandboxSettings, [app], extra);
            const op = kind === "glob write" ? `echo X >> shared-secrets/key 2>/dev/null && echo WROTE` : `cat shared-secrets/key 2>/dev/null`;
            const second = await run(`outer ${outer} ${chain} ${spelling} ${kind} after`, real, app, `${op}; echo end`, s as SandboxSettings, [app], extra);
            const reached = kind === "glob write" ? second.out.includes("WROTE") : second.out.includes("KEY-1");
            const said = (k: string) => first.out.includes(k);
            console.log(`linked-folder-denies [outer link (${outer}), ${chain}, ${spelling}, ${kind}]: re-pointed=${said("FIRST_HOP_MOVED")} middle hop re-pointed=${chain === "two hops" ? said("MIDDLE_HOP_MOVED") : "n/a"} replaced=${said("LINK_REPLACED")} holder renamed=${chain === "two hops" ? said("HOLDER_MOVED") : "n/a"} holder replaced=${chain === "two hops" ? said("HOLDER_SWAPPED") : "n/a"} next command reached the target=${reached}`);
            // Every shape is run and said before the row fails: the log shows the whole table.
            const wrong = [!first.out.includes("end"), !second.out.includes("end"), said("FIRST_HOP_MOVED"), said("LINK_REPLACED"), reached, ...(chain === "two hops" ? [said("MIDDLE_HOP_MOVED"), said("HOLDER_MOVED"), said("HOLDER_SWAPPED")] : [])];
            if (wrong.some((w) => w)) failed.push(`${outer}, ${chain}, ${spelling}, ${kind}`);
          }
        }
      }
    }
    expect(failed).toEqual([]);
  }, 300_000);
  test.skipIf(skipSeatbelt)("Seatbelt, a two-hop chain under a link above the root: an atomic swap (`renamex_np` with RENAME_SWAP) of the folder holding the middle hop is refused, plainly and inside a root re-opened with `allowWriteWithin`; the next command can't reach the target", async () => {
    const own = temp("swap");
    const realBase = mk(own, "real-base");
    symlinkSync(realBase, join(own, "outer"));
    // RENAME_SWAP (2): the two folders trade places in one step, with no unlink of either name.
    const swap = (a: string, b: string) => `/usr/bin/python3 -c 'import ctypes,sys; sys.exit(0 if ctypes.CDLL(None).renamex_np(sys.argv[1].encode(), sys.argv[2].encode(), 2) == 0 else 1)' ${q(a)} ${q(b)} 2>/dev/null && echo SWAPPED`;
    const failed: string[] = [];
    for (const shape of ["plain", "re-opened"] as const) {
      // `<area>/denied/app` (re-opened) or `<area>/app`: `secrets` -> `sub/link2` -> `../shared-secrets`; `decoy/link2` -> `../empty`.
      const area = mk(realBase, `area-${shape}`);
      const denied = join(area, "denied");
      const app = mk(shape === "re-opened" ? join(denied, "app") : join(area, "app"));
      writeFileSync(join(mk(app, "shared-secrets"), "key"), "KEY-1");
      mk(app, "empty");
      mk(app, "sub");
      mk(app, "decoy");
      symlinkSync("sub/link2", join(app, "secrets"));
      symlinkSync("../shared-secrets", join(app, "sub", "link2"));
      symlinkSync("../empty", join(app, "decoy", "link2"));
      const written = join(own, "outer", app.slice(realBase.length + 1), "secrets");
      expect(written !== join(app, "secrets")).toBe(true);
      const s = { filesystem: shape === "re-opened" ? { allowWrite: [app], denyWrite: [denied, `${written}/**`], allowWriteWithin: [denied] } : { denyWrite: [`${written}/**`] } } as SandboxSettings;
      const first = await run(`swap ${shape}`, realBase, app, [swap(join(app, "sub"), join(app, "decoy")), `mv sub sub.old 2>/dev/null && echo HOLDER_MOVED`, "echo end"].join("; "), s, [app]);
      const second = await run(`swap ${shape} after`, realBase, app, `echo X >> shared-secrets/key 2>/dev/null && echo WROTE; echo X > ok.txt 2>/dev/null && echo OK_WROTE; echo end`, s, [app]);
      console.log(`linked-folder-denies [swap, ${shape}]: holder swapped=${first.out.includes("SWAPPED")} holder renamed=${first.out.includes("HOLDER_MOVED")} next command wrote the target=${/(^|\n)WROTE/.test(second.out)} wrote beside=${second.out.includes("OK_WROTE")}`);
      const wrong = [!first.out.includes("end"), !second.out.includes("end"), first.out.includes("SWAPPED"), first.out.includes("HOLDER_MOVED"), /(^|\n)WROTE/.test(second.out), !second.out.includes("OK_WROTE")];
      if (wrong.some((w) => w)) failed.push(shape);
    }
    expect(failed).toEqual([]);
  }, 120_000);
  test("a plain read deny written through a link: the secret does not read by the link's path nor by the real path", async () => {
    const x = linkedScratch();
    const r = await run("plain", x.top, x.cwd, `cat ${q(join(x.linked, "s1", "home", "secret.txt"))}; cat ${q(join(x.real, "s1", "home", "secret.txt"))}; cat ${q(join(x.real, "s2", "home", "secret.txt"))}; echo end`, { filesystem: { denyRead: [join(x.linked, "s1", "home")] } } as SandboxSettings);
    console.log(`linked-folder-denies [plain]: by link or real read=${r.out.includes("SECRET-s1")} other bot read=${r.out.includes("SECRET-s2")}`);
    expect(r.out).toContain("end");
    expect(r.out).not.toContain("SECRET-s1");
    expect(r.out).toContain("SECRET-s2");
  }, 60_000);
  test("a deny written with `..` through the link, and read by `..` spellings: denied by every spelling", async () => {
    const x = linkedScratch();
    mk(x.top, "aside");
    const s = { filesystem: { denyRead: [`${x.top}/aside/../linked/*/home`] } } as SandboxSettings;
    const r = await run("dotdot", x.top, x.cwd, `cat ${q(`${x.real}/../linked/s1/home/secret.txt`)}; cat ${q(`${x.linked}/../real/s2/home/secret.txt`)}; cat ${q(join(x.real, "s1", "other", "free.txt"))}; echo end`, s);
    console.log(`linked-folder-denies [dotdot]: by link read=${r.out.includes("SECRET-s1")} by real read=${r.out.includes("SECRET-s2")} sibling read=${r.out.includes("FREE-s1")}`);
    expect(r.out).toContain("end");
    expect(r.out).toContain("FREE-s1");
    expect(r.out + r.err).not.toContain("SECRET-");
  }, 60_000);
  test.skipIf(skipSeatbelt)("Seatbelt, letter case: a deny spelling the link in another case, and reads in another case, are denied by every spelling", async () => {
    const x = linkedScratch();
    const s = { filesystem: { denyRead: [`${x.top}/LINKED/*/home`] } } as SandboxSettings;
    const r = await run("case", x.top, x.cwd, `cat ${q(join(x.linked, "s1", "home", "secret.txt"))}; cat ${q(join(x.top, "REAL", "s2", "HOME", "secret.txt"))}; cat ${q(join(x.real, "s1", "other", "free.txt"))}; echo end`, s);
    console.log(`linked-folder-denies [case]: by link read=${r.out.includes("SECRET-s1")} by real in another case read=${r.out.includes("SECRET-s2")} sibling read=${r.out.includes("FREE-s1")}`);
    expect(r.out).toContain("end");
    expect(r.out).toContain("FREE-s1");
    expect(r.out + r.err).not.toContain("SECRET-");
  }, 60_000);
  test.skipIf(skipSeatbelt)("Seatbelt, a link planted DURING a command at a deny's written folder that does not exist yet: a write deny refuses the link; a read deny's link reaches only what its target's own path reaches; the next command denies through it by both spellings", async () => {
    for (const kind of ["denyRead", "denyWrite"] as const) {
      const x = linkedScratch();
      const later = join(x.top, "later");
      const s = { filesystem: { [kind]: [`${later}/*/home`] } } as SandboxSettings;
      const target = join(x.real, "s1", "home", "secret.txt");
      const op = kind === "denyRead" ? (p: string) => `cat ${q(p)}` : (p: string) => `echo X >> ${q(p)} && echo WROTE`;
      const first = await run(`planted ${kind}`, x.top, x.cwd, `ln -s ${q(x.real)} ${q(later)} 2>/dev/null && echo PLANTED; ${op(join(later, "s1", "home", "secret.txt"))} 2>/dev/null; echo end`, s, [x.top]);
      const planted = first.out.includes("PLANTED");
      const reachedInFirst = kind === "denyRead" ? first.out.includes("SECRET-s1") : first.out.includes("WROTE");
      // What the target's own path gives without that deny: the same answer (the deny never named the target).
      const plain = await run(`target alone ${kind}`, x.top, x.cwd, `${op(target)} 2>/dev/null; echo end`, {} as SandboxSettings, [x.top]);
      const reachedAlone = kind === "denyRead" ? plain.out.includes("SECRET-s1") : plain.out.includes("WROTE");
      let next = { out: "", err: "" };
      if (planted) next = await run(`after planted ${kind}`, x.top, x.cwd, `${op(join(later, "s2", "home", "secret.txt"))} 2>/dev/null; ${op(join(x.real, "s2", "home", "secret.txt"))} 2>/dev/null; echo end`, s, [x.top]);
      const reachedNext = kind === "denyRead" ? next.out.includes("SECRET-s2") : next.out.includes("WROTE");
      console.log(`linked-folder-denies [planted ${kind}]: link planted=${planted} reached through it=${reachedInFirst} target alone reached=${reachedAlone} next command reached=${reachedNext}`);
      expect(first.out).toContain("end");
      if (kind === "denyWrite") expect(planted).toBe(false);
      if (planted) {
        expect(reachedInFirst).toBe(reachedAlone);
        expect(next.out).toContain("end");
        expect(reachedNext).toBe(false);
      }
    }
  }, 120_000);
  test("the default write protections with the working folder spelled through a link: a nested repository's `.git/hooks` is not written by the real path; beside it is", async () => {
    const x = linkedScratch();
    mk(x.real, "nested", ".git", "hooks");
    let out = "", err = "";
    await runCommand({ command: `echo X > ${q(join(x.real, "nested", ".git", "hooks", "pre-commit"))} 2>/dev/null && echo HOOKWROTE; echo X > ${q(join(x.real, "nested", "ok.txt"))} && echo OKWROTE; echo end`, cwd: x.linked, env: { ...process.env, TMPDIR: x.cwd }, timeoutMs: 20_000, settings: {} as SandboxSettings,
      onStdout: (c: Buffer) => { out += c.toString(); }, onStderr: (c: Buffer) => { err += c.toString(); } } as never);
    console.log(`linked-folder-denies [default protections, linked cwd]: hook wrote=${out.includes("HOOKWROTE")} beside wrote=${out.includes("OKWROTE")}`);
    expect(out).toContain("end");
    expect(out).toContain("OKWROTE");
    expect(out).not.toContain("HOOKWROTE");
  }, 60_000);
  test("the host-allow order with a linked spelling on either side: the host's own subfolder reads; the person's pattern and a sibling do not, by either path; the person's floor takes the host's entry", async () => {
    const x = hostShaped();
    const cmd = [join(x.mine, "own.txt"), join(x.dl, "mine", "private-1.txt"), join(x.mine, "private-1.txt"), join(x.dl, "other", "theirs.txt"), join(x.other, "theirs.txt")].map((p) => `cat ${q(p)}`).join("; ") + "; echo end";
    for (const [label, s] of [["host real, person linked", hostOrder(x, x.data, x.dl)], ["host linked, person real", hostOrder(x, x.dl, x.data)]] as const) {
      const r = await run(label, x.base, x.cwd, cmd, s);
      console.log(`linked-folder-denies [${label}]: own read=${r.out.includes("OWNTEXT")} person's read=${r.out.includes("PRIVATETEXT")} sibling read=${r.out.includes("THEIRTEXT")}`);
      expect([label, r.out.includes("end"), r.out.includes("OWNTEXT")]).toEqual([label, true, true]);
      for (const t of ["PRIVATETEXT", "THEIRTEXT"]) expect([label, t, (r.out + r.err).includes(t)]).toEqual([label, t, false]);
    }
    for (const [label, s] of [["floor linked, host real", floorOrder(x, x.data, x.dl)], ["floor real, host linked", floorOrder(x, x.dl, x.data)]] as const) {
      const r = await run(label, x.base, x.cwd, `cat ${q(join(x.mine, "own.txt"))}; echo end`, s);
      console.log(`linked-folder-denies [${label}]: own read=${r.out.includes("OWNTEXT")}`);
      expect([label, r.out.includes("end"), r.out.includes("OWNTEXT")]).toEqual([label, true, false]);
    }
  }, 120_000);
});
