// What the drawn Seatbelt profile is made of, and what `sandbox-exec` takes to apply it, on MOSS-shaped inputs (`moss-shape.fixture.ts`) and on
// inputs varied one at a time. Every profile is drawn by the runtime's own builder (`buildSeatbeltProfile`) from varied inputs or options; each is
// applied to `/usr/bin/true`, round-robin across the cases so a slow moment of the runner falls on all of them alike. The numbers are printed as
// `::notice` lines (`profile-cost`), a measurement, not a gate: the row asserts only that every profile applied.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { escapeRegexLiteralPath } from "../permissions/file-rules.ts";
import { anatomyLine, cleanupMossLayout, MOSS_LEVELS, mossLayout, profileAnatomy, regexPlainShape, withoutCasePairs, type MossLayout } from "./moss-shape.fixture.ts";
import { buildSeatbeltProfile, fitSeatbeltProfile, seatbeltPathFilterCount, type SeatbeltProfileInput } from "./profile.ts";
import { pruneSeatbeltProfile } from "./seatbelt-prune.ts";
import { isSandboxAvailable } from "./spawn.ts";
import { newSandboxViolationTag, tagSeatbeltDenials } from "./violations.ts";

const t = test.skipIf(process.platform !== "darwin" || !isSandboxAvailable());

const ROUNDS = 6;

const esc = (s: string): string => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const escTitle = (s: string): string => esc(s).replace(/:/g, "%3A").replace(/,/g, "%2C");
function notice(title: string, lines: string[]): void {
  console.log(`profile-cost ${title}\n  ${lines.join("\n  ")}`);
  console.log(`::notice title=${escTitle(`profile-cost ${title}`)}::${esc(lines.join("\n"))}`);
}

interface Case {
  name: string;
  /** The profile file applied, or undefined for the plain spawn (no sandbox). */
  file?: string;
  filters: number;
  bytes: number;
  times: number[];
  failed?: string;
}

function summary(xs: number[]): string {
  if (xs.length === 0) return "no samples";
  const s = [...xs].sort((a, b) => a - b);
  const med = s.length % 2 === 1 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
  return `min=${s[0]!.toFixed(0)} median=${med.toFixed(0)} p90=${s[Math.min(s.length - 1, Math.ceil(0.9 * s.length) - 1)]!.toFixed(0)} ms (n=${s.length})`;
}

/** The input with its regex sources (both lists and the paired read entries) mapped, and those `keep` refuses dropped. */
function mapRegexes(input: SeatbeltProfileInput, map: (r: string) => string, keep: (r: string) => boolean = () => true): SeatbeltProfileInput {
  return {
    ...input,
    denyWriteRegexes: (input.denyWriteRegexes ?? []).filter(keep).map(map),
    denyReadRegexes: (input.denyReadRegexes ?? []).filter(keep).map(map),
    denyReadGlobEntries: (input.denyReadGlobEntries ?? []).filter((e) => keep(e.regex)).map((e) => ({ ...e, regex: map(e.regex) })),
  };
}

/** As if the regexes that are a subpath once their case-pair classes are lower-cased were handed over as plain paths, the rest lower-cased. */
function asPlainWhereSubpath(input: SeatbeltProfileInput): SeatbeltProfileInput {
  const split = (list: readonly string[]): { plain: string[]; rest: string[] } => {
    const plain: string[] = [];
    const rest: string[] = [];
    for (const r of list) {
      const s = regexPlainShape(withoutCasePairs(r));
      if (s?.kind === "subpath") plain.push(s.path);
      else rest.push(withoutCasePairs(r));
    }
    return { plain, rest };
  };
  const w = split(input.denyWriteRegexes ?? []);
  const r = split(input.denyReadRegexes ?? []);
  const restRead = new Set(r.rest);
  return {
    ...input,
    denyWritePaths: [...(input.denyWritePaths ?? []), ...w.plain],
    denyWriteRegexes: w.rest,
    denyReadPaths: [...(input.denyReadPaths ?? []), ...r.plain],
    denyReadRegexes: r.rest,
    denyReadGlobEntries: (input.denyReadGlobEntries ?? []).map((e) => ({ ...e, regex: withoutCasePairs(e.regex) })).filter((e) => restRead.has(e.regex)),
  };
}

describe("the Seatbelt profile's cost, on MOSS-shaped inputs", () => {
  // One notice for the two rows below (a step keeps only so many notices): the profile as drawn against a command's, then the read side compacted.
  const beforeAfter: string[] = [];
  afterAll(() => { if (beforeAfter.length > 0) notice("before and after", beforeAfter); });
  t("what the profile is made of, and the time sandbox-exec takes to apply it, case by case", () => {
    const layouts: MossLayout[] = [];
    const scratch = realpathSync(mkdtempSync("/private/tmp/profile-cost-"));
    const cases: Case[] = [];
    const anatomy: string[] = [];
    const inputs: string[] = [];
    const failures: string[] = [];
    let n = 0;
    const add = (name: string, draw: () => string, withAnatomy = false): void => {
      try {
        const profile = draw();
        const file = join(scratch, `p${n++}.sb`);
        writeFileSync(file, profile);
        cases.push({ name, file, filters: seatbeltPathFilterCount(profile), bytes: Buffer.byteLength(profile), times: [] });
        if (withAnatomy) anatomy.push(`${name}: path-filters=${seatbeltPathFilterCount(profile)} ${anatomyLine(profileAnatomy(profile))}`);
      } catch (err) {
        failures.push(`${name}: ${String(err).slice(0, 300)}`);
      }
    };
    const counts = (l: MossLayout): string => `plain write ${(l.input.denyWritePaths ?? []).length}, write regexes ${(l.input.denyWriteRegexes ?? []).length}, plain read ${(l.input.denyReadPaths ?? []).length}, read regexes ${(l.input.denyReadRegexes ?? []).length}, write roots ${1 + (l.input.writableRoots ?? []).length}`;
    try {
      const sw = spawnSync("/usr/bin/sw_vers", ["-productVersion"], { encoding: "utf8" });
      cases.push({ name: "spawn /usr/bin/true, no sandbox", filters: 0, bytes: 0, times: [] });
      const minCwd = join(scratch, "cwd");
      mkdirSync(minCwd);
      add("minimal profile (cwd only)", () => buildSeatbeltProfile({ cwd: minCwd, allowNetwork: false }), true);

      // Each level, the corpus as it is.
      for (const level of MOSS_LEVELS) {
        try {
          const l = mossLayout(level, { prefix: "profile-cost-" });
          layouts.push(l);
          inputs.push(`${level}: ${counts(l)}`);
          add(`level ${level}`, () => buildSeatbeltProfile(l.input), true);
          add(`level ${level}, as a command gets it (fitSeatbeltProfile)`, () => fitSeatbeltProfile(l.input).profile, true);
        } catch (err) {
          failures.push(`layout ${level}: ${String(err).slice(0, 300)}`);
        }
      }
      // The default and the automatic level with MOSS's macOS deny forms (the secret places spelled in any letter case).
      for (const level of ["ask-risky", "automatic"] as const) {
        try {
          const l = mossLayout(level, { forms: true, prefix: "profile-cost-f-" });
          layouts.push(l);
          inputs.push(`${level} with forms: ${counts(l)}`);
          add(`level ${level}, forms`, () => buildSeatbeltProfile(l.input), true);
          add(`level ${level}, forms, as a command gets it (fitSeatbeltProfile)`, () => fitSeatbeltProfile(l.input).profile, true);
          if (level !== "automatic") continue;
          const i = l.input;
          add("automatic forms, tagged (with message)", () => {
            const p = buildSeatbeltProfile(i);
            return tagSeatbeltDenials(p, newSandboxViolationTag()) ?? p;
          }, true);
          add("automatic forms, compact", () => buildSeatbeltProfile({ ...i, compact: true }), true);
          add("automatic forms, no write regexes", () => buildSeatbeltProfile({ ...i, denyWriteRegexes: [] }), true);
          add("automatic forms, no read regexes", () => buildSeatbeltProfile({ ...i, denyReadRegexes: [], denyReadGlobEntries: [] }), true);
          add("automatic forms, no regexes", () => buildSeatbeltProfile({ ...i, denyWriteRegexes: [], denyReadRegexes: [], denyReadGlobEntries: [] }), true);
          add("automatic forms, no plain write denies", () => buildSeatbeltProfile({ ...i, denyWritePaths: [] }), true);
          add("automatic forms, no plain read denies", () => buildSeatbeltProfile({ ...i, denyReadPaths: [] }), true);
          add("automatic forms, regexes without case-pair classes", () => buildSeatbeltProfile(mapRegexes(i, withoutCasePairs)), true);
          add("automatic forms, only any-depth regexes", () => buildSeatbeltProfile(mapRegexes(i, (r) => r, (r) => r.includes("(.*/)?"))), true);
          add("automatic forms, only regexes that are not any-depth", () => buildSeatbeltProfile(mapRegexes(i, (r) => r, (r) => !r.includes("(.*/)?"))), true);
          add("automatic forms, as if subpath-shaped regexes were plain and the rest without case pairs", () => buildSeatbeltProfile(asPlainWhereSubpath(i)), true);
        } catch (err) {
          failures.push(`layout ${level} forms: ${String(err).slice(0, 300)}`);
        }
      }

      // Synthetic series: one thing varied at a time, everything else the minimal profile's.
      const syn = join(scratch, "syn");
      const synCwd = join(syn, "cwd");
      mkdirSync(synCwd, { recursive: true });
      const base = escapeRegexLiteralPath(syn);
      const long = `${syn}/h/${"x".repeat(150)}`;
      const series = (name: string, sizes: readonly number[], input: (n: number) => Partial<SeatbeltProfileInput>): void => {
        for (const size of sizes) add(`${name} N=${size}`, () => buildSeatbeltProfile({ cwd: synCwd, allowNetwork: false, ...input(size) }));
      };
      const ks = (size: number): number[] => Array.from({ length: size }, (_, k) => k);
      const SECRET_CASE = "[sS][eE][cC][rR][eE][tT]";
      series("plain read denies", [128, 512, 1024], (size) => ({ denyReadPaths: ks(size).map((k) => `${syn}/h/d${k}/secret`) }));
      series("read regex, any depth, case pairs", [32, 128, 256], (size) => ({ denyReadRegexes: ks(size).map((k) => String.raw`^/(.*/)?\.${SECRET_CASE}-${k}(/.*)?$`) }));
      series("read regex, any depth, no case pairs", [32, 128, 256], (size) => ({ denyReadRegexes: ks(size).map((k) => String.raw`^/(.*/)?\.secret-${k}(/.*)?$`) }));
      series("read regex, folder-anchored, case pairs", [32, 128, 256], (size) => ({ denyReadRegexes: ks(size).map((k) => `^${base}/h/d${k}/${SECRET_CASE}(/.*)?$`) }));
      series("read regex, folder-anchored, no case pairs (subpath-shaped)", [32, 128, 256], (size) => ({ denyReadRegexes: ks(size).map((k) => `^${base}/h/d${k}/secret(/.*)?$`) }));
      series("read regex, folder-anchored, no case pairs, 150-char longer prefix", [128, 256], (size) => ({ denyReadRegexes: ks(size).map((k) => `^${escapeRegexLiteralPath(long)}/d${k}/secret(/.*)?$`) }));
      series("write regex (three operations), folder-anchored, case pairs", [128, 256], (size) => ({ denyWriteRegexes: ks(size).map((k) => `^${base}/h/d${k}/${SECRET_CASE}(/.*)?$`) }));
      series("write regex (three operations), folder-anchored, no case pairs", [128, 256], (size) => ({ denyWriteRegexes: ks(size).map((k) => `^${base}/h/d${k}/secret(/.*)?$`) }));

      // Round-robin: one warm-up round, then ROUNDS timed.
      for (let round = 0; round <= ROUNDS; round++) {
        for (const c of cases) {
          if (c.failed !== undefined) continue;
          const at = performance.now();
          const r = c.file === undefined ? spawnSync("/usr/bin/true") : spawnSync("/usr/bin/sandbox-exec", ["-f", c.file, "/usr/bin/true"], { encoding: "utf8" });
          const ms = performance.now() - at;
          if (r.status !== 0) { c.failed = `exit ${r.status} ${String(r.stderr ?? "").slice(0, 200)}`; failures.push(`${c.name}: ${c.failed}`); continue; }
          if (round > 0) c.times.push(ms);
        }
      }

      notice("runner and inputs", [`macOS ${String(sw.stdout).trim()}, ${process.arch}`, "the brief's measured MOSS draw: write 457 plain + 258 regex, read 165 plain + 132 regex; profile 300,820 chars, 2,453 lines; apply 1300 ms median", ...inputs]);
      notice("anatomy", anatomy);
      const line = (c: Case): string => `${c.name}: ${c.failed !== undefined ? `FAILED ${c.failed}` : summary(c.times)} | path-filters=${c.filters} bytes=${c.bytes}`;
      const synthetic = (c: Case): boolean => / N=\d+$/.test(c.name);
      notice("apply times, MOSS-shaped", cases.filter((c) => !synthetic(c)).map(line));
      notice("apply times, synthetic series", cases.filter(synthetic).map(line));
      if (failures.length > 0) notice("FAILED cases", failures);
    } finally {
      for (const l of layouts) cleanupMossLayout(l);
      rmSync(scratch, { recursive: true, force: true });
    }
    expect(failures).toEqual([]);
  }, 1_500_000);

  t("a command's profile (fitSeatbeltProfile) holds under three quarters of the path filters of the profile as drawn (buildSeatbeltProfile) and fewer bytes, on MOSS's automatic level; both apply times printed", () => {
    const rows: string[] = [];
    try {
    for (const forms of [false, true]) {
      const l = mossLayout("automatic", { forms, prefix: "profile-cost-t-" });
      try {
        const before = buildSeatbeltProfile(l.input);
        const after = fitSeatbeltProfile(l.input).profile;
        const files = [before, after].map((p, i) => { const f = join(l.base, `t${i}.sb`); writeFileSync(f, p); return f; });
        const times: number[][] = [[], []];
        for (let round = 0; round <= 10; round++) {
          files.forEach((f, i) => {
            const at = performance.now();
            const r = spawnSync("/usr/bin/sandbox-exec", ["-f", f, "/usr/bin/true"], { encoding: "utf8" });
            const ms = performance.now() - at;
            expect({ status: r.status, stderr: r.stderr }).toEqual({ status: 0, stderr: "" });
            if (round > 0) times[i]!.push(ms);
          });
        }
        const med = (xs: number[]): number => { const s = [...xs].sort((a, b) => a - b); return (s[(s.length - 1) >> 1]! + s[s.length >> 1]!) / 2; };
        const [b, a] = [med(times[0]!), med(times[1]!)];
        rows.push(`automatic${forms ? " forms" : ""}: as drawn ${summary(times[0]!)}, ${seatbeltPathFilterCount(before)} path filters, ${Buffer.byteLength(before)} bytes | as a command gets it ${summary(times[1]!)}, ${seatbeltPathFilterCount(after)} path filters, ${Buffer.byteLength(after)} bytes | ratio ${(a / b).toFixed(2)}`);
        // The times are printed only (a shared runner's timing is noisy); what is asserted is the draw itself, which decides the time.
        const [fb, fa, bb, ba] = [seatbeltPathFilterCount(before), seatbeltPathFilterCount(after), Buffer.byteLength(before), Buffer.byteLength(after)];
        expect({ forms, filtersUnderThreeQuarters: fa < 0.75 * fb, fewerBytes: ba < bb }).toEqual({ forms, filtersUnderThreeQuarters: true, fewerBytes: true });
      } finally {
        cleanupMossLayout(l);
      }
    }
    } finally {
      beforeAfter.push(...rows);
    }
  }, 900_000);

  t("the read side's create-and-remove block, compacted: a command's profile holds the pinned path filter counts at every level, against the profile with that block whole (0.0.114's); apply times printed", () => {
    // [level, forms, listed roots] -> [path filters with the read side's block whole (as 0.0.114 drew it), path filters now].
    const PINNED: [MossLayoutCase, number, number][] = [
      [["read-only", false, false], 811, 472], [["read-only", true, false], 848, 608],
      [["ask", false, false], 817, 478], [["ask", true, false], 854, 614],
      [["ask-risky", false, false], 842, 503], [["ask-risky", true, false], 879, 639],
      [["accept-edits", false, false], 862, 523], [["accept-edits", true, false], 899, 659],
      [["automatic", false, false], 1552, 1552], [["automatic", true, false], 1457, 1457],
      [["automatic", false, true], 1511, 1261], [["automatic", true, true], 1491, 1281],
    ];
    const rows: string[] = [];
    const got: [MossLayoutCase, number, number][] = [];
    try {
      for (const [[level, forms, listedRoots]] of PINNED) {
        const l = mossLayout(level, { forms, listedRoots, prefix: "profile-cost-r-" });
        try {
          const before = withWholeReadBlock(l.input);
          const after = fitSeatbeltProfile(l.input).profile;
          got.push([[level, forms, listedRoots], seatbeltPathFilterCount(before), seatbeltPathFilterCount(after)]);
          const name = `${level}${forms ? " forms" : ""}${listedRoots ? " listed roots" : ""} (${1 + (l.input.writableRoots ?? []).length} write roots)`;
          // Timed for the corpus as it is and for the listed roots: the forms change the counts, not what is measured.
          if (forms && !listedRoots) { rows.push(`${name}: path filters ${seatbeltPathFilterCount(before)} -> ${seatbeltPathFilterCount(after)}`); continue; }
          const files = [before, after].map((p, i) => { const f = join(l.base, `r${i}.sb`); writeFileSync(f, p); return f; });
          const times: number[][] = [[], []];
          for (let round = 0; round <= 5; round++) {
            files.forEach((f, i) => {
              const at = performance.now();
              const r = spawnSync("/usr/bin/sandbox-exec", ["-f", f, "/usr/bin/true"], { encoding: "utf8" });
              const ms = performance.now() - at;
              expect({ status: r.status, stderr: r.stderr }).toEqual({ status: 0, stderr: "" });
              if (round > 0) times[i]!.push(ms);
            });
          }
          rows.push(`${name}: path filters ${seatbeltPathFilterCount(before)} -> ${seatbeltPathFilterCount(after)}, bytes ${Buffer.byteLength(before)} -> ${Buffer.byteLength(after)} | apply, block whole ${summary(times[0]!)} | compacted ${summary(times[1]!)}`);
        } finally {
          cleanupMossLayout(l);
        }
      }
    } finally {
      beforeAfter.push("read side's create-and-remove block whole (0.0.114) -> compacted:", ...rows);
    }
    // The counts are asserted (they decide the time); the times are printed only.
    expect(got).toEqual(PINNED);
  }, 900_000);
});

type MossLayoutCase = [level: (typeof MOSS_LEVELS)[number], forms: boolean, listedRoots: boolean];

/** A command's profile as 0.0.114 drew it (the read side's create-and-remove block whole): the fitted draw with that block (its
 *  `(deny file-write-unlink file-write-create` rules before the write roots' re-permit) as the uncompacted builder writes it, then pruned as
 *  `fitSeatbeltProfile` prunes. On the base code it is `fitSeatbeltProfile`'s text itself, for these layouts. */
function withWholeReadBlock(input: SeatbeltProfileInput): string {
  const compact = buildSeatbeltProfile({ ...input, compact: true });
  const whole = buildSeatbeltProfile(input);
  const block = (p: string): { start: number; end: number } => {
    const from = p.indexOf("(allow file-read*)\n");
    const end = p.indexOf("(allow file-write-unlink file-write-create", from);
    const start = p.indexOf("(deny file-write-unlink file-write-create", from);
    return start < 0 || start > end ? { start: end, end } : { start, end };
  };
  const c = block(compact);
  const w = block(whole);
  return pruneSeatbeltProfile(`${compact.slice(0, c.start)}${whole.slice(w.start, w.end)}${compact.slice(c.end)}`);
}
