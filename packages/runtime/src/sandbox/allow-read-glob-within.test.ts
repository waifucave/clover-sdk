// The read twin of `allowWriteWithin`: the HOST may name its OWN glob read denies in `allowReadWithin` (a glob-shaped entry), and an `allowRead` inside a match of one counts; every person, rule-derived, managed
// and other pattern deny comes last and wins (an allow never re-opens a non-host deny). Real Seatbelt here (bubblewrap in CI, through the plan), and the file tools agree with the shell on each row.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { splitDenyPathsByGlobShape } from "../permissions/file-rules.ts";
import { computeDenyPaths } from "../tools/sandbox-run-inputs.ts";
import { makeBaselineCase, normaliseBaseline } from "./baseline-input.ts";
import { hostCodePathAllowed } from "./host-code-protection.ts";
import { perCommandExpander } from "./linux-bwrap.ts";
import { attachPersonFloor } from "./person-floor.ts";
import { buildSeatbeltProfile, hostGlobReadRegexes, linuxSandboxListsFor, allowFreeOfLinksInGlobDenies, type SandboxSettings, type SeatbeltProfileInput } from "./profile.ts";
import { isSandboxAvailable, linuxSandboxReady, runCommand } from "./spawn.ts";

const TEMP: string[] = [];
afterAll(() => { for (const d of TEMP.splice(0)) rmSync(d, { recursive: true, force: true }); });
const temp = (l: string): string => { const d = realpathSync(mkdtempSync(join(tmpdir(), `clover-arg-${l}-`))); TEMP.push(d); return d; };
const mk = (...p: string[]): string => { mkdirSync(join(...p), { recursive: true }); return join(...p); };
const seatbelt = process.platform === "darwin" && isSandboxAvailable();
const bwrap = process.platform === "linux" && linuxSandboxReady();
test("a real sandbox is present for the rows below (their absence is said here; CLOVER_REQUIRE_SANDBOX=1 makes it a failure)", () => {
  if (!(seatbelt || bwrap)) console.warn("allow-read-glob-within: NO real sandbox on this machine: the real-sandbox rows below are SKIPPED");
  expect(seatbelt || bwrap || process.env.CLOVER_REQUIRE_SANDBOX !== "1").toBe(true);
});

function shaped() {
  const cwd = temp("cwd"), base = temp("base");
  const data = mk(base, "data"), mine = mk(data, "mine"), other = mk(data, "other");
  writeFileSync(join(mine, "own.txt"), "OWNTEXT");
  writeFileSync(join(mine, "private-1.txt"), "PRIVATETEXT");
  writeFileSync(join(other, "theirs.txt"), "THEIRTEXT");
  const hostGlob = `${data}/**`, personGlob = `${mine}/private-*`;
  const split = splitDenyPathsByGlobShape([hostGlob, personGlob]);
  const settings = { filesystem: { denyRead: [hostGlob, personGlob], allowRead: [mine], allowReadWithin: [hostGlob] } } as SandboxSettings;
  // The deny inputs a real command gets, as production splits them (`computeDenyPaths`): the regexes WITH their fixed prefixes and paired entries. bubblewrap finds a pattern's matches by walking those
  // prefixes (and the writable roots): regexes alone, outside the cwd, are never walked and nothing is masked (what made these rows red on Linux while Seatbelt, matching at open time, passed).
  const deny = computeDenyPaths({ sandboxSettings: settings } as never);
  return { cwd, base, data, mine, other, hostGlob, personGlob, settings, deny, regexes: split.regexes, paths: split.paths };
}
const MOUNTS_MARK = "=====allow-read-glob-within mounts";
async function run(x: ReturnType<typeof shaped>, label: string, command: string, settings: SandboxSettings = x.settings) {
  let out = "", err = "";
  // On bubblewrap the command also prints what is mounted under the row's base folder, from inside the sandbox (mount point and type: a `tmpfs` is a masked folder, a bind of `/dev/null` a masked
  // file, the allowed folder a bind back), so the log shows WHAT was masked, not only that a row passed. Cut off before the row's checks.
  const mounts = bwrap ? `; echo ${MOUNTS_MARK}; grep -F '${x.base}' /proc/self/mountinfo | awk '{for(i=7;i<=NF;i++) if($i=="-"){print $5" "$(i+1); break}}'` : "";
  const res = await runCommand({ command: `${command}${mounts}`, cwd: x.cwd, env: { ...process.env, TMPDIR: x.cwd }, timeoutMs: 20_000, settings, ...x.deny,
    onStdout: (c: Buffer) => { out += c.toString(); }, onStderr: (c: Buffer) => { err += c.toString(); } } as never);
  const at = out.indexOf(MOUNTS_MARK);
  if (at >= 0) {
    console.log(`allow-read-glob-within mounts [${label}]: ${out.slice(at + MOUNTS_MARK.length).trim().split("\n").map((l) => l.replace(x.base, "<base>")).join(" | ") || "NONE"}`);
    out = out.slice(0, at);
  }
  return { ...(res as object), out, err } as { out: string; err: string };
}

describe("the host's glob entry names its own pattern deny", () => {
  test("hostGlobReadRegexes: glob-shaped entries only, as the regex the deny side renders, never the protection's", () => {
    const x = shaped();
    expect(hostGlobReadRegexes([x.hostGlob, x.mine], x.cwd)).toEqual(splitDenyPathsByGlobShape([x.hostGlob]).regexes);
    expect(hostGlobReadRegexes([x.hostGlob], x.cwd, [x.hostGlob])).toEqual([]);
    expect(hostGlobReadRegexes(undefined, x.cwd)).toEqual([]);
  });
  test("a link whose folder lies in a match of the pattern makes the allow count for nothing", () => {
    const x = shaped();
    const real = mk(x.base, "real"), via = join(x.data, "via");
    symlinkSync(real, via);
    expect(allowFreeOfLinksInGlobDenies(join(via, "sub"), x.regexes, false)).toBe(false);
    expect(allowFreeOfLinksInGlobDenies(x.mine, x.regexes, false)).toBe(true);
    expect(allowFreeOfLinksInGlobDenies(join(via, "sub"), [], false)).toBe(true);
  });
});

describe("the file tools", () => {
  test("the own subpath reads; a sibling and a person's pattern deny over the same place do not; without the host's entry nothing counts", () => {
    const x = shaped();
    expect(hostCodePathAllowed(join(x.mine, "own.txt"), "read", x.settings, x.cwd)).toBe(true);
    expect(hostCodePathAllowed(join(x.other, "theirs.txt"), "read", x.settings, x.cwd)).toBe(false);
    expect(hostCodePathAllowed(join(x.mine, "private-1.txt"), "read", x.settings, x.cwd)).toBe(false);
    expect(hostCodePathAllowed(join(x.data, "late", "x.txt"), "read", x.settings, x.cwd)).toBe(false);
    const unnamed = { filesystem: { ...x.settings.filesystem, allowReadWithin: [] } } as SandboxSettings;
    expect(hostCodePathAllowed(join(x.mine, "own.txt"), "read", unnamed, x.cwd)).toBe(false);
  });
  test("a link inside the allowed subpath into another match stays denied", () => {
    const x = shaped();
    symlinkSync(x.other, join(x.mine, "to-other"));
    expect(hostCodePathAllowed(join(x.mine, "to-other", "theirs.txt"), "read", x.settings, x.cwd)).toBe(false);
  });
});

describe("the bubblewrap plan", () => {
  const walk = (x: ReturnType<typeof shaped>) => (_prefix: string, res: readonly RegExp[]): string[][] =>
    res.map((re) => [x.mine, join(x.mine, "own.txt"), join(x.mine, "private-1.txt"), x.other, join(x.other, "theirs.txt")].filter((p) => re.test(p)));
  test("the allowed subpath is bound back, a sibling stays masked, a person's pattern match inside it stays masked, and an unnamed glob counts for nothing", () => {
    const x = shaped();
    const input = { allowNetwork: false, cwd: x.cwd, denyReadRegexes: x.regexes, denyReadGlobFixedPrefixes: [x.data, x.mine], hostGlobDenyRegexes: hostGlobReadRegexes([x.hostGlob], x.cwd), allowReadPaths: [x.mine], allowReadWithin: [] } as unknown as SeatbeltProfileInput;
    const l = linuxSandboxListsFor(input, walk(x));
    expect(l.allowRead).toEqual([x.mine]);
    expect(l.denyRead).toContain(x.other);
    expect(l.denyRead).toContain(join(x.mine, "private-1.txt"));
    expect(l.denyRead).not.toContain(join(x.mine, "own.txt"));
    const none = linuxSandboxListsFor({ ...input, hostGlobDenyRegexes: [] }, walk(x));
    expect(none.allowRead ?? []).toEqual([]);
    // With no allow counting, the match inside the masked folder is hidden by that folder's mask (not mounted under its own name).
    expect(none.denyRead).toContain(x.mine);
    expect(none.denyRead).not.toContain(join(x.mine, "own.txt"));
  });
  test("with the deny inputs a real command gets and the real walk (every OS: it only reads the disk), the lists bubblewrap is given mask the sibling and the person's match and bind the own subpath back", () => {
    const x = shaped();
    const input = { ...x.deny, allowNetwork: false, cwd: x.cwd, writableRoots: [x.cwd], allowReadPaths: [x.mine], firmDenyReadPaths: [], allowReadWithin: [], hostGlobDenyRegexes: hostGlobReadRegexes([x.hostGlob], x.cwd) } as unknown as SeatbeltProfileInput;
    const l = linuxSandboxListsFor(input, perCommandExpander() as never);
    expect(l.allowRead).toEqual([x.mine]);
    expect(l.denyRead).toContain(x.other);
    expect(l.denyRead).toContain(join(x.mine, "private-1.txt"));
    expect(l.denyRead).not.toContain(x.mine);
    expect(l.denyRead).not.toContain(join(x.mine, "own.txt"));
    const none = linuxSandboxListsFor({ ...input, hostGlobDenyRegexes: [] }, perCommandExpander() as never);
    expect(none.allowRead ?? []).toEqual([]);
    expect(none.denyRead).toContain(x.mine);
    expect(none.denyRead).toContain(x.other);
  });
});

describe.skipIf(!(seatbelt || bwrap))("on the real sandbox", () => {
  test("the own subpath reads; a sibling that exists denies; a person's pattern deny over the same place wins", async () => {
    const x = shaped();
    const r = await run(x, "own, sibling, person", `cat ${x.mine}/own.txt; cat ${x.other}/theirs.txt; cat ${x.mine}/private-1.txt; echo end`);
    expect(r.out).toContain("end");
    expect(r.out).toContain("OWNTEXT");
    for (const s of ["THEIRTEXT", "PRIVATETEXT"]) expect(r.out + r.err).not.toContain(s);
  }, 60_000);
  test.skipIf(!seatbelt)("a sibling made AFTER the command started is denied to it (Seatbelt matches at open time); the allowed folder's own new file reads", async () => {
    const x = shaped();
    const late = join(x.data, "late");
    const running = run(x, "late sibling", `sleep 2; cat ${late}/x.txt; cat ${x.mine}/new.txt; echo end`);
    await new Promise((r) => setTimeout(r, 700));
    mkdirSync(late);
    writeFileSync(join(late, "x.txt"), "LATETEXT");
    writeFileSync(join(x.mine, "new.txt"), "NEWTEXT");
    const r = await running;
    expect(r.out).toContain("end");
    expect(r.out + r.err).not.toContain("LATETEXT");
    expect(r.out).toContain("NEWTEXT");
  }, 60_000);
  test("a link inside the allowed subpath into another match stays denied", async () => {
    const x = shaped();
    symlinkSync(x.other, join(x.mine, "to-other"));
    const r = await run(x, "link into another match", `cat ${x.mine}/to-other/theirs.txt; echo end`);
    expect(r.out).toContain("end");
    expect(r.out + r.err).not.toContain("THEIRTEXT");
  }, 60_000);
  test("without the host's entry, an allow inside the glob counts for nothing", async () => {
    const x = shaped();
    const s = { filesystem: { ...x.settings.filesystem, allowReadWithin: [] } } as SandboxSettings;
    const r = await run(x, "no host entry", `cat ${x.mine}/own.txt; echo end`, s);
    expect(r.out).toContain("end");
    expect(r.out).not.toContain("OWNTEXT");
  }, 60_000);
  test.skipIf(!seatbelt)("letter case (a case-insensitive volume): a sibling reached in another case is still denied, the own subpath in another case still reads", async () => {
    const x = shaped();
    const swap = (p: string): string => p.replace("/data/", "/DATA/");
    const r = await run(x, "letter case", `cat ${swap(x.other)}/theirs.txt; cat ${swap(x.mine)}/own.txt; echo end`);
    expect(r.out).toContain("end");
    expect(r.out + r.err).not.toContain("THEIRTEXT");
    console.log(`allow-read-glob-within case row: own subpath in another case reads: ${r.out.includes("OWNTEXT")}`);
  }, 60_000);
});

describe("the floor guard for globs is structural", () => {
  // The same pattern the host named, written another way (`/./`, `..`): it renders to the SAME regex, which `placeKey` on the written strings does not equate. It is the person's: nothing re-opens it.
  const withPerson = (x: ReturnType<typeof shaped>, spelled: string): SandboxSettings => attachPersonFloor({ filesystem: { denyRead: [x.hostGlob], allowRead: [x.mine], allowReadWithin: [x.hostGlob] } } as SandboxSettings, { denyRead: [spelled], denyWrite: [] });
  test("hostGlobReadRegexes drops a regex the floor's own denies also render, whichever way either was spelled", () => {
    const x = shaped();
    expect(hostGlobReadRegexes([x.hostGlob], x.cwd, [], [x.hostGlob])).toEqual([]);
    expect(hostGlobReadRegexes([x.hostGlob], x.cwd, [], [`${x.base}/./data/**`])).toEqual([]);
    expect(hostGlobReadRegexes([x.hostGlob], x.cwd, [], [`${x.base}/other/../data/**`])).toEqual([]);
    expect(hostGlobReadRegexes([x.hostGlob], x.cwd, [], [`${x.base}/unrelated/**`]).length).toBe(1);
  });
  test("the file tools: the person's pattern, spelled another way, is not re-opened by the host's allow", () => {
    const x = shaped();
    for (const spelled of [`${x.base}/./data/**`, `${x.base}/zz/../data/**`]) {
      const s = withPerson(x, spelled);
      expect(hostCodePathAllowed(join(x.mine, "own.txt"), "read", s, x.cwd)).toBe(false);
    }
    expect(hostCodePathAllowed(join(x.mine, "own.txt"), "read", withPerson(x, `${x.base}/unrelated/**`), x.cwd)).toBe(true);
  });
  test.skipIf(!(seatbelt || bwrap))("the real sandbox: the same, in the shell", async () => {
    const x = shaped();
    const s = withPerson(x, `${x.base}/./data/**`);
    const r = await run(x, "person floor, another spelling", `cat ${x.mine}/own.txt; echo end`, s);
    expect(r.out).toContain("end");
    expect(r.out).not.toContain("OWNTEXT");
  }, 60_000);
});

describe.skipIf(!seatbelt)("letter case mirrors (a bot's home next to another's)", () => {
  test("another case of the sibling's folder, and another case of the home folder, are both denied; the own home reads", async () => {
    const base = temp("case2"), cwd = temp("case2cwd");
    const scratch = mk(base, "scratch"), mineHome = mk(scratch, "x", "home"), theirs = mk(scratch, "z", "home");
    writeFileSync(join(mineHome, "f"), "OWNF");
    writeFileSync(join(theirs, "f"), "THEIRF");
    const glob = `${scratch}/*/home/**`;
    const settings = { filesystem: { denyRead: [glob], allowRead: [mineHome], allowReadWithin: [glob] } } as SandboxSettings;
    let out = "", err = "";
    await runCommand({ command: `cat ${scratch}/x/home/f; cat ${scratch}/Z/home/f; cat ${scratch}/z/HOME/f; cat ${scratch}/Z/HOME/f; echo end`, cwd, env: { ...process.env, TMPDIR: cwd }, timeoutMs: 20_000, settings, ...computeDenyPaths({ sandboxSettings: settings } as never),
      onStdout: (c: Buffer) => { out += c.toString(); }, onStderr: (c: Buffer) => { err += c.toString(); } } as never);
    expect(out).toContain("end");
    expect(out).toContain("OWNF");
    expect(out + err).not.toContain("THEIRF");
  }, 60_000);
});

describe("nothing else moved: settings WITHOUT a glob entry emit what main emitted before this change", () => {
  // The baseline is TEXT (fixtures/baseline-seatbelt-and-plan.txt), made from main's code by make-baseline.ts; the machine's own temp chain, home and user are folded by normaliseBaseline. The profile is macOS's, so the row runs there.
  test.skipIf(process.platform !== "darwin")("the Seatbelt profile and the plan lists equal the baseline's text", () => {
    const { T, input } = makeBaselineCase();
    const plan = JSON.stringify(linuxSandboxListsFor(input as unknown as SeatbeltProfileInput, (_p, rs) => rs.map(() => [])), null, 1);
    const got = normaliseBaseline(`${buildSeatbeltProfile(input as unknown as SeatbeltProfileInput)}\n===== linux lists\n${plan}\n`, T, homedir(), userInfo().username).split("\n");
    const want = readFileSync(join(import.meta.dir, "fixtures", "baseline-seatbelt-and-plan.txt"), "utf8").split("\n").slice(1);
    const at = got.findIndex((l, i) => l !== want[i]);
    const shown = at < 0 && got.length === want.length ? "" : `first difference at line ${at + 1}:\n  baseline: ${want.slice(at, at + 3).join("\n            ")}\n  emitted:  ${got.slice(at, at + 3).join("\n            ")}\nfull normalised text emitted here:\n${got.join("\n")}`;
    expect(shown).toBe("");
  });
});
