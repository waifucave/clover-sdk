// The Seatbelt profile's write denies, on a home shaped like a MOSS bot's real draw (`__corpus__/moss-draw-shape.json`: the write and read
// denies of one draw, its home and engine home written as `$HOME` and `$ENGINE`, the machine's other folders left out), at each level's write
// roots, under the REAL sandbox-exec. Rows:
//   - the same-verdict table: for every level, a script of probes (make, write, rename, remove, and the rename of every enclosing folder) gives
//     the verdicts recorded in `__corpus__/deny-prune-verdicts.json` (printed as `DENY-PRUNE-TABLE` on every run);
//   - the time of `sandbox-exec true` under the default and the automatic level's profile (printed as `DENY-PRUNE-TIME`);
//   - a write root added between two commands (a granted folder, a raised level) is held by the next command's profile.
// Every path is inside folders this file makes: one under /private/tmp (the home) and a few entries of the per-user temp folder.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { globDenyEntriesOf, splitDenyPathsByGlobShape } from "../permissions/file-rules.ts";
import { buildSeatbeltProfile, seatbeltPathFilterCount, type SeatbeltProfileInput } from "./profile.ts";
import { isSandboxAvailable, runCommand } from "./spawn.ts";

const t = test.skipIf(process.platform !== "darwin" || !isSandboxAvailable());
const ORACLE = join(import.meta.dir, "__corpus__", "deny-prune-verdicts.json");
const SHAPE = JSON.parse(readFileSync(join(import.meta.dir, "__corpus__", "moss-draw-shape.json"), "utf8")) as { denyWrite: string[]; denyRead: string[] };
const LEVELS = ["read-only", "ask", "ask-risky", "accept-edits", "automatic"] as const;
type Level = (typeof LEVELS)[number];

function userTemp(): string {
  return realpathSync(String(spawnSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).stdout).trim());
}

interface Layout {
  base: string;
  home: string;
  engine: string;
  cwd: string;
  roots: string[];
  input: SeatbeltProfileInput;
  /** The plain write denies probed (a sample of the draw's, and the temp-folder cases). */
  probes: string[];
  /** Free places probed (a write in each). */
  free: string[];
  /** The per-user temp folder's entries this layout made (removed after). */
  tempEntries: string[];
  /** Enclosing folders renamed by the probes stop here. */
  top: string;
}

/** A fresh MOSS-shaped home under /private/tmp, and three entries of the per-user temp folder, with the write roots of `level`. */
function layout(level: Level): Layout {
  const base = realpathSync(mkdtempSync("/private/tmp/deny-prune-"));
  const home = join(base, "home");
  const engine = join(home, ".moss");
  const sub = (p: string): string => p.replace(/^\$HOME/, home).replace(/^\$ENGINE/, engine);
  const write = SHAPE.denyWrite.map(sub);
  const read = SHAPE.denyRead.map(sub);
  const plainWrite = write.filter((p) => !/[*?[\]{}]/.test(p));
  // The home's own folders (other apps' too), a project with run-later places, and every third denied place there (the rest missing).
  for (const d of ["Desktop", "Documents/notes", "Downloads", "Projects/app/src", "Projects/app/.git/hooks", "Projects/app/.husky", "Library/Application Support/OtherApp", ".config/gh", ".ssh"]) mkdirSync(join(home, d), { recursive: true });
  writeFileSync(join(home, "Projects/app/.envrc"), "x");
  plainWrite.forEach((p, i) => {
    if (i % 3 !== 0 || !p.startsWith(`${base}/`) || existsSync(p)) return;
    // A name with an extension after other characters is a file (`settings.json`), any other a folder (`.claude`, `hooks`); one that a file
    // made earlier stands in the way of is left missing.
    try {
      if (/\/[^/.][^/]*\.[a-z]+$/i.test(p)) { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, "x"); }
      else mkdirSync(p, { recursive: true });
    } catch {
      /* left missing */
    }
  });
  const cwd = join(engine, "scratch/alpha");
  const bot = ["outputs/b_alpha", "routines/alpha", "bots/alpha/memory", "bots/alpha/instructions", "plugins", "bots/alpha"].map((r) => join(engine, r));
  // The per-user temp folder: a write root two levels down with a deny in it; an entry holding a deny outside every root; an entry that is denied itself.
  const temp = userTemp();
  const tRoot = realpathSync(mkdtempSync(join(temp, "deny-prune-r-")));
  const tOut = realpathSync(mkdtempSync(join(temp, "deny-prune-x-")));
  const tEntry = realpathSync(mkdtempSync(join(temp, "deny-prune-e-")));
  mkdirSync(join(tRoot, "root/held"), { recursive: true });
  mkdirSync(join(tOut, "a/b"), { recursive: true });
  const tempDenies = [join(tRoot, "root/held"), join(tOut, "a/b"), tEntry];
  const levelRoots: Record<Level, string[]> = {
    "read-only": [],
    ask: [bot[0]!],
    "ask-risky": bot,
    "accept-edits": [...bot, ...["Desktop", "Documents", "Downloads", "Projects"].map((d) => join(home, d))],
    automatic: [...bot, home],
  };
  const roots = [...levelRoots[level], join(tRoot, "root")];
  for (const r of [cwd, ...roots]) mkdirSync(r, { recursive: true });
  const w = splitDenyPathsByGlobShape([...write, ...tempDenies]);
  const rd = splitDenyPathsByGlobShape(read);
  const input: SeatbeltProfileInput = {
    cwd,
    writableRoots: roots,
    denyWritePaths: w.paths,
    denyWriteRegexes: w.regexes,
    denyWriteGlobFixedPrefixes: w.globFixedPrefixes,
    denyReadPaths: rd.paths,
    denyReadRegexes: rd.regexes,
    denyReadGlobFixedPrefixes: rd.globFixedPrefixes,
    denyReadGlobEntries: globDenyEntriesOf(read),
    allowNetwork: false,
    darwinUserTempDir: temp,
    home,
    winterHome: engine,
  };
  // A sample of the draw's denies, the ones inside the default level's write roots among them (the bot's own files and the plugins' modules), and
  // the temp-folder cases.
  const inBotRoots = ["$ENGINE/bots/alpha/bot.json", "$ENGINE/bots/alpha/agents", "$ENGINE/plugins/node_modules", "$ENGINE/plugins/.moss-kept-folder", "$ENGINE/outputs/b_alpha/.moss-kept-folder", "$ENGINE/bots/alpha/memory/.moss-kept-folder"].map(sub);
  for (const d of inBotRoots) expect(plainWrite).toContain(d);
  const probes = [...new Set([...plainWrite.filter((_, i) => i % 15 === 0), ...inBotRoots])].concat(tempDenies);
  const free = [...roots, cwd, home, join(home, "Documents"), join(home, "Library/Application Support/OtherApp"), engine, join(tOut, "a"), tOut, tEntry].map((p) => join(p, "free-probe"));
  return { base, home, engine, cwd, roots, input, probes, free, tempEntries: [tRoot, tOut, tEntry], top: base };
}

function cleanup(l: Layout): void {
  rmSync(l.base, { recursive: true, force: true });
  for (const e of l.tempEntries) rmSync(e, { recursive: true, force: true });
}

/** The probe script's verdicts, one character a probe (1: it worked, 0: refused). */
function verdicts(l: Layout, profile: string): string {
  const temp = userTemp();
  const lines: string[] = [];
  const tryIt = (cmd: string) => lines.push(`(${cmd}) >/dev/null 2>&1 && printf 1 || printf 0`);
  const stop = (a: string) => a === l.top || a === temp || a === dirname(a);
  for (const d of l.probes) {
    tryIt(`mkdir -p '${d}'`);
    tryIt(`echo x > '${d}/f'`);
    tryIt(`echo x > '${d}'`);
    tryIt(`mv '${d}' '${d}.away' && mv '${d}.away' '${d}'`);
    for (let a = dirname(d); !stop(a); a = dirname(a)) tryIt(`mv '${a}' '${a}.away' && mv '${a}.away' '${a}'`);
    tryIt(`rm -rf '${d}'`);
  }
  for (const f of l.free) tryIt(`mkdir -p '${dirname(f)}' && echo x > '${f}'`);
  const file = join(l.base, "profile.sb");
  writeFileSync(file, profile);
  const r = spawnSync("/usr/bin/sandbox-exec", ["-f", file, "/bin/bash", "-c", lines.join("; ")], { cwd: l.cwd, encoding: "utf8", timeout: 900_000 });
  expect({ status: r.status, stderr: String(r.stderr).slice(0, 300) }).toEqual({ status: 0, stderr: "" });
  return String(r.stdout);
}

function stats(values: number[]): string {
  const s = [...values].sort((a, b) => a - b);
  const at = (q: number) => s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
  return `n=${s.length} median=${at(0.5).toFixed(0)}ms p90=${at(0.9).toFixed(0)}ms`;
}

describe("write denies in the Seatbelt profile, on a MOSS-shaped home", () => {
  t("the same-verdict table: every level's probes give the recorded verdicts", () => {
    const table: Record<string, string> = {};
    for (const level of LEVELS) {
      const l = layout(level);
      try {
        table[level] = verdicts(l, buildSeatbeltProfile(l.input));
      } finally {
        cleanup(l);
      }
      // The probes mean something at every level: some work, some are refused.
      expect(table[level]).toContain("0");
      expect(table[level]).toContain("1");
    }
    console.log(`DENY-PRUNE-TABLE ${JSON.stringify(table)}`);
    console.log(`DENY-PRUNE-TABLE size ${Object.entries(table).map(([k, v]) => `${k}=${v.length}`).join(" ")}`);
    if (!existsSync(ORACLE)) {
      console.log("DENY-PRUNE-TABLE no recorded table yet: printed only");
      return;
    }
    const recorded = JSON.parse(readFileSync(ORACLE, "utf8")) as Record<string, string>;
    for (const level of LEVELS) expect({ level, verdicts: table[level] }).toEqual({ level, verdicts: recorded[level] });
  }, 1_800_000);

  t("the time of sandbox-exec true under the default and the automatic level's profile", () => {
    for (const level of ["ask-risky", "automatic"] as const) {
      const l = layout(level);
      try {
        const profile = buildSeatbeltProfile(l.input);
        const file = join(l.base, "time.sb");
        writeFileSync(file, profile);
        const times: number[] = [];
        for (let i = 0; i < 20; i++) {
          const at = performance.now();
          const r = spawnSync("/usr/bin/sandbox-exec", ["-f", file, "/usr/bin/true"]);
          times.push(performance.now() - at);
          expect(r.status).toBe(0);
        }
        console.log(`DENY-PRUNE-TIME level=${level} bytes=${Buffer.byteLength(profile)} path-filters=${seatbeltPathFilterCount(profile)} sandbox-exec true ${stats(times)}`);
      } finally {
        cleanup(l);
      }
    }
  }, 900_000);

  t("a write root added between two commands is held by the next command's profile: its denied place is refused, its free place written", async () => {
    const l = layout("ask-risky");
    try {
      const added = join(l.home, "Documents");
      const denied = join(added, "notes");
      const run = async (roots: string[], command: string) => {
        let out = "";
        const r = await runCommand({ command, cwd: l.cwd, env: { ...process.env, TMPDIR: l.cwd }, timeoutMs: 120_000, settings: {}, writableRoots: roots, denyWritePaths: [...(l.input.denyWritePaths ?? []), denied], denyWriteRegexes: l.input.denyWriteRegexes ?? [], denyWriteGlobFixedPrefixes: l.input.denyWriteGlobFixedPrefixes ?? [], onStdout: (c) => { out += c.toString(); } });
        return { out: out.trim(), profile: r.profile ?? "" };
      };
      const script = `echo x > '${join(added, "free")}' 2>/dev/null && echo FREE-WROTE; echo x > '${join(denied, "f")}' 2>/dev/null && echo DENIED-WROTE; true`;
      const before = await run(l.roots, script);
      expect(before.out).toBe("");
      const after = await run([...l.roots, added], script);
      expect(after.out).toBe("FREE-WROTE");
      expect(existsSync(join(denied, "f"))).toBe(false);
      // Drawn again for each command from its own roots: the denied place outside every root is not in the first profile, and is in the next.
      expect(before.profile).not.toContain(`(subpath "${denied}")`);
      expect(after.profile).toContain(`(subpath "${denied}")`);
    } finally {
      cleanup(l);
    }
  }, 300_000);
});
