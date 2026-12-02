// The read twin of `allowWriteWithin`: the HOST may name its OWN glob read denies in `allowReadWithin` (a glob-shaped entry), and an `allowRead` inside a match of one counts; every person, rule-derived, managed
// and other pattern deny comes last and wins (an allow never re-opens a non-host deny). Real Seatbelt here (bubblewrap in CI, through the plan), and the file tools agree with the shell on each row.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { splitDenyPathsByGlobShape } from "../permissions/file-rules.ts";
import { hostCodePathAllowed } from "./host-code-protection.ts";
import { hostGlobReadRegexes, linuxSandboxListsFor, allowFreeOfLinksInGlobDenies, type SandboxSettings, type SeatbeltProfileInput } from "./profile.ts";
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
  return { cwd, base, data, mine, other, hostGlob, personGlob, settings, regexes: split.regexes, paths: split.paths };
}
async function run(x: ReturnType<typeof shaped>, command: string, settings: SandboxSettings = x.settings) {
  let out = "", err = "";
  const res = await runCommand({ command, cwd: x.cwd, env: { ...process.env, TMPDIR: x.cwd }, timeoutMs: 20_000, settings, denyReadPaths: x.paths, denyReadRegexes: x.regexes,
    onStdout: (c: Buffer) => { out += c.toString(); }, onStderr: (c: Buffer) => { err += c.toString(); } } as never);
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
    expect(none.denyRead).toContain(join(x.mine, "own.txt"));
  });
});

describe.skipIf(!(seatbelt || bwrap))("on the real sandbox", () => {
  test("the own subpath reads; a sibling that exists denies; a person's pattern deny over the same place wins", async () => {
    const x = shaped();
    const r = await run(x, `cat ${x.mine}/own.txt; cat ${x.other}/theirs.txt; cat ${x.mine}/private-1.txt; echo end`);
    expect(r.out).toContain("end");
    expect(r.out).toContain("OWNTEXT");
    for (const s of ["THEIRTEXT", "PRIVATETEXT"]) expect(r.out + r.err).not.toContain(s);
  }, 60_000);
  test.skipIf(!seatbelt)("a sibling made AFTER the command started is denied to it (Seatbelt matches at open time); the allowed folder's own new file reads", async () => {
    const x = shaped();
    const late = join(x.data, "late");
    const running = run(x, `sleep 2; cat ${late}/x.txt; cat ${x.mine}/new.txt; echo end`);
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
    const r = await run(x, `cat ${x.mine}/to-other/theirs.txt; echo end`);
    expect(r.out).toContain("end");
    expect(r.out + r.err).not.toContain("THEIRTEXT");
  }, 60_000);
  test("without the host's entry, an allow inside the glob counts for nothing", async () => {
    const x = shaped();
    const s = { filesystem: { ...x.settings.filesystem, allowReadWithin: [] } } as SandboxSettings;
    const r = await run(x, `cat ${x.mine}/own.txt; echo end`, s);
    expect(r.out).toContain("end");
    expect(r.out).not.toContain("OWNTEXT");
  }, 60_000);
  test.skipIf(!seatbelt)("letter case (a case-insensitive volume): a sibling reached in another case is still denied, the own subpath in another case still reads", async () => {
    const x = shaped();
    const swap = (p: string): string => p.replace("/data/", "/DATA/");
    const r = await run(x, `cat ${swap(x.other)}/theirs.txt; cat ${swap(x.mine)}/own.txt; echo end`);
    expect(r.out).toContain("end");
    expect(r.out + r.err).not.toContain("THEIRTEXT");
    console.log(`allow-read-glob-within case row: own subpath in another case reads: ${r.out.includes("OWNTEXT")}`);
  }, 60_000);
});
