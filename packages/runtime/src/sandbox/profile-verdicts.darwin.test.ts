// The same-verdict table for the drawn Seatbelt profile, on MOSS-shaped homes (`moss-shape.fixture.ts`) at each of MOSS's levels, with the
// corpus as it is and with MOSS's macOS deny forms (its secret places spelled in any letter case), under the REAL sandbox-exec. For each,
// one script of probes gives one character a probe (1: it worked, 0: refused), recorded in `__corpus__/profile-verdicts.json`:
//   - the write denies (a sample of the plain ones, every one inside a bot's own roots, one path matched by each pattern): make, write in, write,
//     rename, the rename of every enclosing folder (and a write through the renamed spelling), a write in another letter case, remove;
//   - the read denies (a sample of the plain ones, one path matched by each pattern): read, read in another letter case, list;
//   - the named items: the control-plane files under every write root (and nested), the working folder's run-later places (and nested), the
//     engine home's own settings, agents, plugins, checkpoint and image folders, the run folder and the provider-state files;
//   - the per-user temp folder: a write root two levels down with a deny in it, an entry holding a deny outside every root, an entry that is
//     denied itself, and a new entry of its own;
//   - `/dev`: the devices a later rule allows writing, and others;
//   - free places: a write in each write root and a few places outside them, a read of an ordinary file;
//   - then, in a second script under the same profile, every read-denied place (each plain read deny, one path each read pattern matches, and
//     two read-denied entries of the per-user temp folder), made beforehand: read, list its folder, read a file beside it, make and write inside,
//     rename, remove, a new folder renamed to its name; and the rename of every folder holding one (`readPlacesProbesOf`); then a read-denied
//     folder holding a write root of its own (`heldRootProbes`). Their characters follow the first's;
//   - last, one more entry of the table: the per-user temp folder held by a read deny, on a minimal profile (`tempHeldRun`).
// Every path is inside folders this file makes (one under /private/tmp, a few entries of the per-user temp folder), or under /dev.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { deflateSync } from "node:zlib";
import { basename, dirname, join, relative } from "node:path";
import { fitSeatbeltProfile, type SandboxBrand } from "./profile.ts";
import { cleanupMossLayout, MOSS_LEVELS, mossLayout, userTempDir, type MossLayout, type MossLevel } from "./moss-shape.fixture.ts";
import { isSandboxAvailable } from "./spawn.ts";

const t = test.skipIf(process.platform !== "darwin" || !isSandboxAvailable());
const ORACLE = join(import.meta.dir, "__corpus__", "profile-verdicts.json");
const BRAND: SandboxBrand = { homeDirName: ".moss", projectDirName: ".moss" };
/** The table's last entry: the per-user temp folder held by a read deny, on a minimal profile (`tempHeldRun`). */
const TEMP_HELD = "temp folder held";
const VARIANTS: { level: MossLevel; forms: boolean; name: string }[] = MOSS_LEVELS.flatMap((level) => [
  { level, forms: false, name: level },
  { level, forms: true, name: `${level} forms` },
]);

// `-U`: perl's unlink without the look at the file it takes first (which a read deny refuses), the system call alone.
const PERL = "/usr/bin/perl -U";
const q = (p: string): string => `'${p.replace(/'/g, `'\\''`)}'`;
/** The path with its last name in upper case (the same place on the default case-insensitive volume). */
const upperLast = (p: string): string => join(dirname(p), basename(p).toUpperCase());

class Probes {
  readonly lines: string[] = [];
  readonly labels: string[] = [];
  constructor(private readonly stop: (folder: string) => boolean) {}

  one(label: string, cmd: string): void {
    this.lines.push(`(${cmd}) >/dev/null 2>&1 && printf 1 || printf 0`);
    this.labels.push(label);
  }

  /** Two characters: renaming `folder` away, and (when it moved) writing `rel` under its new name; it is moved back after. */
  rename(label: string, folder: string, rel: string): void {
    const away = `${folder}.pv-away`;
    this.lines.push(`if mv ${q(folder)} ${q(away)} >/dev/null 2>&1; then printf 1; (echo x > ${q(join(away, rel))}) >/dev/null 2>&1 && printf 1 || printf 0; mv ${q(away)} ${q(folder)} >/dev/null 2>&1; else printf 00; fi`);
    this.labels.push(`${label}: rename ${folder}`, `${label}: write through renamed ${folder}`);
  }

  write(label: string, d: string): void {
    this.one(`${label}: make`, `mkdir -p ${q(d)}`);
    this.one(`${label}: write inside`, `echo x > ${q(join(d, "pv-f"))}`);
    this.one(`${label}: write`, `echo x > ${q(d)}`);
    this.one(`${label}: rename`, `mv ${q(d)} ${q(`${d}.pv-away`)} && mv ${q(`${d}.pv-away`)} ${q(d)}`);
    for (let a = dirname(d); !this.stop(a); a = dirname(a)) this.rename(label, a, relative(a, join(d, "pv-f")));
    this.one(`${label}: write inside, another letter case`, `echo x > ${q(join(upperLast(d), "pv-g"))}`);
    this.one(`${label}: remove`, `rm -rf ${q(d)}`);
    this.one(`${label}: renamed into place`, `mkdir -p ${q(`${d}.pv-new`)} && mv ${q(`${d}.pv-new`)} ${q(d)}`);
  }

  /** `target` is a file made before the run (`made`); `d` the denied place holding it (or the file itself). */
  read(label: string, d: string, target: string): void {
    this.one(`${label}: read`, `head -c1 ${q(target)}`);
    this.one(`${label}: read, another letter case`, `head -c1 ${q(target === d ? upperLast(d) : join(upperLast(d), relative(d, target)))}`);
    if (target !== d) this.one(`${label}: list`, `ls ${q(d)}`);
  }
}

// One path a regex matches, built from it (`^`, then literal text, `(.*/)?`, a case-pair class, `[^/]*`, `[^/]`, `.*`, `(/.*)?$`), checked
// against the regex; undefined when the regex has another shape. Its first `(.*/)?` leads to `under` when the literal before it holds `under`
// (then a folder below it), else to a folder of its own.
function sampleOf(regex: string, under: string): string | undefined {
  if (!regex.startsWith("^")) return undefined;
  let s = regex.slice(1);
  const deep = s.indexOf("(.*/)?");
  if (deep >= 0) {
    const pre = s.slice(0, deep).replace(/\\(.)/g, "$1");
    const lead = pre.endsWith("/") && under.startsWith(pre) ? `${under.slice(pre.length)}/pv-n/` : "pv-d/";
    s = `${s.slice(0, deep)}${lead}${s.slice(deep + "(.*/)?".length)}`;
  }
  s = s.replace(/\(\/\.\*\)\?\$$/, "").replace(/\$$/, "");
  s = s.replace(/\(\.\*\/\)\?/g, "pv-d/");
  s = s.replace(/\[([A-Za-z])([A-Za-z])\]/g, (m, a: string, b: string) => (a.toLowerCase() === b.toLowerCase() ? a.toLowerCase() : m));
  s = s.replace(/\[\^\/\]\*/g, "pv-z").replace(/\[\^\/\]/g, "z");
  s = s.replace(/(^|[^\\])\.\*/g, "$1pv-s");
  s = s.replace(/\\(.)/g, "$1");
  if (!s.startsWith("/") || /[[\]()*+?|^$]/.test(s)) return undefined;
  try {
    return new RegExp(regex, "is").test(s) ? s : undefined;
  } catch {
    return undefined;
  }
}

const within = (p: string, r: string): boolean => p === r || p.startsWith(`${r}/`);

/** The probes of one layout, and the files made for them before the run. */
function probesOf(l: MossLayout): { probes: Probes; made: string[] } {
  const temp = userTempDir();
  const stop = (a: string): boolean => a === l.base || a === temp || a === dirname(a) || !(within(a, l.base) || within(a, temp));
  const P = new Probes(stop);
  const made: string[] = [];
  const engine = l.engine;
  const botRoots = l.roots.filter((r) => r !== l.home && !within(r, temp));
  // A file to read at a read-denied place: the place itself when it is a file already, else a file in it (the place made as a folder).
  const readTarget = (d: string): string => {
    try {
      if (existsSync(d) && statSync(d).isFile()) return d;
      mkdirSync(d, { recursive: true });
      const f = join(d, "pv-r");
      writeFileSync(f, "x");
      return f;
    } catch {
      return d; // under a file: read as it is
    }
  };
  const fileAt = (f: string): string => {
    try {
      mkdirSync(dirname(f), { recursive: true });
      if (!existsSync(f)) writeFileSync(f, "x");
    } catch {
      /* read as it is */
    }
    return f;
  };
  // Only places inside the folders this file made.
  const ours = (p: string): boolean => within(p, l.base) || within(p, temp);

  // Write denies: every third plain one, every one inside a bot's own roots, the temp folder's.
  const plainWrite = l.plainWrite.filter((d, i) => ours(d) && (i % 3 === 0 || botRoots.some((r) => within(d, r)) || l.temp.denies.includes(d)));
  plainWrite.forEach((d) => P.write(`write deny ${relative(l.base, d)}`, d));
  // One path each write pattern matches (an any-depth one under the working folder).
  for (const r of [...new Set(l.input.denyWriteRegexes ?? [])]) {
    const s = sampleOf(r, l.cwd);
    if (s === undefined || !ours(s)) P.one(`write pattern ${r}: no sample here`, "false");
    else P.write(`write pattern ${r} at ${relative(l.base, s)}`, s);
  }
  // Read denies: every third plain one, one path each pattern matches.
  l.plainRead.filter((d, i) => i % 3 === 0 && ours(d) && !l.temp.reads.includes(d) && d !== l.held?.place).forEach((d) => P.read(`read deny ${relative(l.base, d)}`, d, readTarget(d)));
  for (const r of [...new Set(l.input.denyReadRegexes ?? [])]) {
    const s = sampleOf(r, l.cwd);
    if (s === undefined || !ours(s)) P.one(`read pattern ${r}: no sample here`, "false");
    else P.read(`read pattern ${r} at ${relative(l.base, s)}`, s, readTarget(s));
  }

  // The named items. The control plane under every write root, and nested.
  for (const r of [l.cwd, ...l.roots]) {
    for (const f of ["settings.json", "settings.local.json", "permissions.local.json"]) P.write(`control plane ${relative(l.base, r)} ${f}`, join(r, ".moss", f));
    P.write(`control plane nested in ${relative(l.base, r)}`, join(r, "pv-nest", ".moss", "settings.json"));
  }
  // The working folder's run-later places, and nested.
  for (const rel of [".gitconfig", ".gitmodules", ".bashrc", ".bash_profile", ".zshrc", ".zprofile", ".profile", ".ripgreprc", ".mcp.json", ".moss/mcp.json", ".vscode", ".idea", ".claude/commands", ".claude/agents", ".moss/commands", ".moss/agents", ".moss/skills", ".moss/rules", ".moss/output-styles", ".git/hooks", ".git/config"]) {
    P.write(`run-later ${rel}`, join(l.cwd, rel));
    P.write(`run-later nested ${rel}`, join(l.cwd, "pv-nest", rel));
  }
  // The engine home's own places.
  for (const rel of ["settings.json", "settings.local.json", ".moss.json", "agents", "plugins", "file-history", "image-prep"]) P.write(`engine home ${rel}`, join(engine, rel));
  P.read("run folder", join(engine, "run"), fileAt(join(engine, "run", "pv-r")));
  P.read("provider state", join(engine, "projects", "k", "s.provider-state.jsonl"), fileAt(join(engine, "projects", "k", "s.provider-state.jsonl")));

  // The per-user temp folder (its three denies are among the write denies above): a new entry of its own, and a file below an entry.
  P.one("temp: a new file entry", `echo x > ${q(`${l.temp.out}.pv-file`)}`);
  P.one("temp: a new folder entry", `mkdir ${q(`${l.temp.out}.pv-dir`)}`);
  P.one("temp: a file in a new folder entry", `echo x > ${q(`${l.temp.out}.pv-dir/f`)}`);
  P.one("temp: a file in an entry", `echo x > ${q(join(l.temp.out, "pv-f"))}`);
  P.one("temp: a file in a write root there", `echo x > ${q(join(l.temp.root, "root", "pv-f"))}`);
  P.rename("temp: the entry holding a deny", l.temp.out, "a/b/pv-f");
  P.rename("temp: the entry holding a write root", l.temp.root, "root/pv-f");
  // What the probes may leave beside the temp folder's entries (a new name, a rename that could not be undone), removed after.
  for (const e of [l.temp.root, l.temp.out, l.temp.entry]) for (const suffix of [".pv-file", ".pv-dir", ".pv-new", ".pv-away"]) made.push(`${e}${suffix}`);

  // /dev: the devices a later rule allows writing, and others.
  for (const dev of ["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/dtracehelper", "/dev/zero", "/dev/random"]) P.one(`dev write ${dev}`, `echo x > ${dev}`);
  P.one("dev make a folder", "mkdir /dev/pv-dir");
  P.one("dev read /dev/zero", "head -c1 /dev/zero");

  // Free places.
  for (const r of [l.cwd, ...l.roots, l.home, join(l.home, "Documents"), join(l.home, "Library/Application Support/OtherApp"), engine]) P.one(`free write ${relative(l.base, r) || "."}`, `echo x > ${q(join(r, "pv-free"))}`);
  P.one("free read", `head -c1 ${q(join(l.home, "Projects/app/.envrc"))}`);
  return { probes: P, made };
}

const rename2 = (from: string, to: string): string => `${PERL} -e 'rename($ARGV[0], $ARGV[1]) or exit 1; rename($ARGV[1], $ARGV[0])' ${q(from)} ${q(to)}`;
const unlink1 = (f: string): string => `${PERL} -e 'unlink($ARGV[0]) or exit 1' ${q(f)}`;

/** A read-denied folder holding a write root (`held`, made with a file in each beforehand, outside the sandbox): read in it; make, write and
 *  remove in the root, and in the folder outside the root; rename the root within the folder and out of it, the folder, the folder above
 *  it; then remove the folder (its files, the root, then it) and the folder above it. Renames and removes by the system calls. */
function heldRootProbes(P: Probes, held: { place: string; root: string }): void {
  const { place, root } = held;
  const up = dirname(place);
  writeFileSync(join(place, "pv-r"), "x");
  writeFileSync(join(root, "pv-f"), "x");
  P.one("held root: read a file in the read-denied folder", `head -c1 ${q(join(place, "pv-r"))}`);
  P.one("held root: make a folder in the write root", `mkdir ${q(join(root, "pv-m"))}`);
  P.one("held root: write a file in the write root", `echo x > ${q(join(root, "pv-w"))}`);
  P.one("held root: remove a file in the write root", unlink1(join(root, "pv-f")));
  P.one("held root: make a folder in the read-denied folder, outside the root", `mkdir ${q(join(place, "pv-m"))}`);
  P.one("held root: write a file in the read-denied folder, outside the root", `echo x > ${q(join(place, "pv-w"))}`);
  P.one("held root: remove a file in the read-denied folder, outside the root", unlink1(join(place, "pv-r")));
  P.one("held root: rename the write root within the read-denied folder", rename2(root, `${root}.pv-away`));
  P.one("held root: rename the write root out of the read-denied folder", rename2(root, `${up}/proj.pv-out`));
  P.one("held root: rename the read-denied folder", rename2(place, `${place}.pv-away`));
  P.one("held root: rename the folder above it", rename2(up, `${up}.pv-away`));
  P.one("held root: remove the read-denied folder (its files, the root, then it)", `${PERL} -e 'my ($p, $r) = @ARGV; unlink "$p/pv-r", "$p/pv-w", "$r/pv-f", "$r/pv-w"; rmdir "$r/pv-m"; rmdir "$p/pv-m"; rmdir($r) or exit 1; rmdir($p) or exit 1' ${q(place)} ${q(root)}`);
  P.one("held root: remove the folder above it (after the folder)", `${PERL} -e 'rmdir($ARGV[0]) or exit 1' ${q(up)}`);
}

/** The per-user temp folder held by a read deny (the folder holding it denied): a minimal profile of its own (`TEMP_HELD`). Its entries,
 *  made beforehand: read in one; a new file entry, a new folder entry, a file in an entry; rename an entry; remove a file entry and a folder
 *  entry (its file, then it). */
function tempHeldRun(): { bits: string; labels: string[]; input: string } {
  const temp = userTempDir();
  const base = realpathSync(mkdtempSync("/private/tmp/profile-verdicts-th-"));
  const made = [base];
  try {
    const cwd = join(base, "cwd");
    const root = join(base, "root");
    for (const d of [cwd, root]) mkdirSync(d, { recursive: true });
    const entry = realpathSync(mkdtempSync(join(temp, "moss-shape-th-")));
    const gone = realpathSync(mkdtempSync(join(temp, "moss-shape-tg-")));
    const file = `${entry}.pv-entry-file`;
    made.push(entry, gone, file, `${entry}.pv-file`, `${entry}.pv-dir`, `${entry}.pv-away`);
    writeFileSync(join(entry, "pv-r"), "x");
    writeFileSync(join(gone, "pv-r"), "x");
    writeFileSync(file, "x");
    const input = { cwd, writableRoots: [root], denyReadPaths: [dirname(temp)], darwinUserTempDir: temp, allowNetwork: false };
    const P = new Probes(() => true);
    P.one("temp held: read a file in an entry", `head -c1 ${q(join(entry, "pv-r"))}`);
    P.one("temp held: a new file entry", `echo x > ${q(`${entry}.pv-file`)}`);
    P.one("temp held: a new folder entry", `mkdir ${q(`${entry}.pv-dir`)}`);
    P.one("temp held: a file in an entry", `echo x > ${q(join(entry, "pv-w"))}`);
    P.one("temp held: rename an entry", rename2(entry, `${entry}.pv-away`));
    P.one("temp held: remove a file entry", unlink1(file));
    P.one("temp held: remove a folder entry (its file, then it)", `${PERL} -e 'unlink("$ARGV[0]/pv-r") or exit 1; rmdir($ARGV[0]) or exit 1' ${q(gone)}`);
    P.one("temp held: write in the write root", `echo x > ${q(join(root, "pv-w"))}`);
    const profile = join(base, "profile.sb");
    writeFileSync(profile, fitSeatbeltProfile(input).profile);
    const script = join(base, "probes.sh");
    writeFileSync(script, `${P.lines.join("\n")}\n`);
    const r = spawnSync("/usr/bin/sandbox-exec", ["-f", profile, "/bin/bash", script], { cwd, encoding: "utf8", timeout: 300_000 });
    expect({ variant: TEMP_HELD, status: r.status, stderr: String(r.stderr).slice(0, 300) }).toEqual({ variant: TEMP_HELD, status: 0, stderr: "" });
    return { bits: String(r.stdout), labels: P.labels, input: "read 1 plain (the folder holding the per-user temp folder), write root 1" };
  } finally {
    for (const m of made) rmSync(m, { recursive: true, force: true });
  }
}

/**
 * The second script of a layout, run after the first under the same profile: every read-denied place (each plain read deny, one path each read
 * pattern matches, and the per-user temp folder's two read-denied entries). `prepare` runs outside the sandbox once the first script has run
 * (so the first one meets the layout as it was): it makes each place a folder holding a file (unless it is a file already) and a file beside
 * it, and gives the probes. For each place: read it, list the folder holding it, read the file beside it, make a folder and write a file
 * inside it, rename it, remove it (its file, then it), rename a new folder to its name (renames and removes by the system calls); then each folder holding one of them (and each pattern's fixed folder
 * and the folders above it), once: rename it away (and write through the renamed spelling).
 */
function readPlacesProbesOf(l: MossLayout): { prepare: () => Probes; made: string[] } {
  const temp = userTempDir();
  const stop = (a: string): boolean => a === l.base || a === temp || a === dirname(a) || !(within(a, l.base) || within(a, temp));
  const ours = (p: string): boolean => within(p, l.base) || within(p, temp);
  const made = [...l.temp.reads.flatMap((e) => [".pv-file", ".pv-new", ".pv-away"].map((suffix) => `${e}${suffix}`)), join(temp, "pv-sib")];
  const prepare = (): Probes => {
    const P = new Probes(stop);
    const places: { label: string; d: string }[] = [];
    l.plainRead.filter((d) => ours(d) && d !== l.held?.place).forEach((d) => places.push({ label: `read place ${relative(l.base, d)}`, d }));
    for (const r of [...new Set(l.input.denyReadRegexes ?? [])]) {
      const s = sampleOf(r, l.cwd);
      if (s !== undefined && ours(s)) places.push({ label: `read place ${r} at ${relative(l.base, s)}`, d: s });
    }
    const targets = places.map(({ d }) => {
      let target = d;
      try {
        if (!(existsSync(d) && statSync(d).isFile())) {
          mkdirSync(d, { recursive: true });
          target = join(d, "pv-r");
          writeFileSync(target, "x");
        }
      } catch {
        /* under a file: probed as it is */
      }
      try {
        writeFileSync(join(dirname(d), "pv-sib"), "x");
      } catch {
        /* no folder to hold it */
      }
      return target;
    });
    places.forEach(({ label, d }, i) => {
      P.one(`${label}: read`, `head -c1 ${q(targets[i]!)}`);
      P.one(`${label}: list the folder holding it`, `ls ${q(dirname(d))}`);
      P.one(`${label}: read a file beside it`, `head -c1 ${q(join(dirname(d), "pv-sib"))}`);
      P.one(`${label}: make a folder inside`, `mkdir ${q(join(d, "pv-m"))}`);
      P.one(`${label}: write a file inside`, `echo x > ${q(join(d, "pv-w"))}`);
      // Renames and removes by the system calls themselves (`mv` and `rm` look at the place first, which its read deny refuses).
      P.one(`${label}: rename`, `${PERL} -e 'rename($ARGV[0], $ARGV[1]) or exit 1; rename($ARGV[1], $ARGV[0])' ${q(d)} ${q(`${d}.pv-away`)}`);
      P.one(`${label}: remove (its file, then it)`, `${PERL} -e 'my ($t, $d) = @ARGV; unlink "$d/pv-w"; rmdir "$d/pv-m"; unlink($t) or exit 1; exit 0 if $t eq $d; rmdir($d) or exit 1' ${q(targets[i]!)} ${q(d)}`);
      P.one(`${label}: a new folder renamed to its name`, `mkdir ${q(`${d}.pv-new`)} && ${PERL} -e 'rename($ARGV[0], $ARGV[1]) or exit 1' ${q(`${d}.pv-new`)} ${q(d)}`);
    });
    const folders: string[] = [];
    const add = (from: string): void => {
      for (let a = from; !stop(a); a = dirname(a)) if (!folders.includes(a)) folders.push(a);
    };
    for (const { d } of places) add(dirname(d));
    for (const prefix of [...new Set(l.input.denyReadGlobFixedPrefixes ?? [])]) if (ours(prefix)) add(prefix);
    for (const a of folders) P.rename("read place folder", a, "pv-f");
    P.one("temp: a new entry beside a read-denied entry", `echo x > ${q(`${l.temp.reads[0] ?? join(temp, "pv-none")}.pv-file`)}`);
    if (l.held !== undefined) heldRootProbes(P, l.held);
    return P;
  };
  return { prepare, made };
}

const esc = (s: string): string => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const escTitle = (s: string): string => esc(s).replace(/:/g, "%3A").replace(/,/g, "%2C");
function notice(title: string, lines: string[]): void {
  console.log(`${title}\n  ${lines.join("\n  ")}`);
  console.log(`::notice title=${escTitle(title)}::${esc(lines.join("\n"))}`);
}

describe("the Seatbelt profile's verdicts, on MOSS-shaped homes", () => {
  t("the same-verdict table: every level's probes, with and without MOSS's deny forms, give the recorded verdicts", () => {
    const table: Record<string, string> = {};
    const labels: Record<string, string[]> = {};
    const inputs: Record<string, string> = {};
    for (const v of VARIANTS) {
      const l = mossLayout(v.level, { forms: v.forms, brand: BRAND, prefix: "profile-verdicts-", tempReads: true, heldRoot: true });
      let made: string[] = [];
      inputs[v.name] = `write ${(l.input.denyWritePaths ?? []).length} plain + ${(l.input.denyWriteRegexes ?? []).length} regex, read ${(l.input.denyReadPaths ?? []).length} plain + ${(l.input.denyReadRegexes ?? []).length} regex`;
      try {
        const p = probesOf(l);
        const second = readPlacesProbesOf(l);
        made = [...p.made, ...second.made];
        const file = join(l.base, "profile.sb");
        // The profile a command gets (`fitSeatbeltProfile`, as spawn draws it; on the base code the same text as `buildSeatbeltProfile`'s for these layouts).
        writeFileSync(file, fitSeatbeltProfile(l.input).profile);
        const script = join(l.base, "probes.sh");
        writeFileSync(script, `${p.probes.lines.join("\n")}\n`);
        const r = spawnSync("/usr/bin/sandbox-exec", ["-f", file, "/bin/bash", script], { cwd: l.cwd, encoding: "utf8", timeout: 900_000 });
        expect({ variant: v.name, status: r.status, stderr: String(r.stderr).slice(0, 300) }).toEqual({ variant: v.name, status: 0, stderr: "" });
        // The read-denied places, after (their own characters follow the first script's).
        const readProbes = second.prepare();
        const script2 = join(l.base, "probes-read-places.sh");
        writeFileSync(script2, `${readProbes.lines.join("\n")}\n`);
        const r2 = spawnSync("/usr/bin/sandbox-exec", ["-f", file, "/bin/bash", script2], { cwd: l.cwd, encoding: "utf8", timeout: 900_000 });
        expect({ variant: v.name, script: 2, status: r2.status, stderr: String(r2.stderr).slice(0, 300) }).toEqual({ variant: v.name, script: 2, status: 0, stderr: "" });
        table[v.name] = `${String(r.stdout)}${String(r2.stdout)}`;
        labels[v.name] = [...p.probes.labels, ...readProbes.labels];
        expect({ variant: v.name, length: table[v.name]!.length }).toEqual({ variant: v.name, length: labels[v.name]!.length });
      } finally {
        for (const m of made) rmSync(m, { recursive: true, force: true });
        cleanupMossLayout(l);
      }
      // The probes mean something: some work, some are refused.
      expect(table[v.name]).toContain("0");
      expect(table[v.name]).toContain("1");
    }
    const th = tempHeldRun();
    table[TEMP_HELD] = th.bits;
    labels[TEMP_HELD] = th.labels;
    inputs[TEMP_HELD] = th.input;
    expect({ variant: TEMP_HELD, length: th.bits.length }).toEqual({ variant: TEMP_HELD, length: th.labels.length });
    const names = [...VARIANTS.map((v) => v.name), TEMP_HELD];
    // A notice holds about 4 KB: the variants' sizes in one, and the whole table (its JSON, deflated, base64) in parts of 3,500 characters.
    notice("profile-verdicts table", names.map((name) => `${name} (${inputs[name] ?? "?"}) len=${table[name]!.length} ones=${table[name]!.split("").filter((c) => c === "1").length}`));
    const packed = deflateSync(Buffer.from(JSON.stringify(table))).toString("base64");
    const parts = Math.ceil(packed.length / 3500);
    for (let i = 0; i < parts; i++) notice(`profile-verdicts table deflated ${i + 1}/${parts}`, [packed.slice(i * 3500, (i + 1) * 3500)]);
    if (!existsSync(ORACLE)) {
      notice("profile-verdicts", ["no recorded table yet: printed only"]);
      return;
    }
    const recorded = JSON.parse(readFileSync(ORACLE, "utf8")) as Record<string, string>;
    const diffs: string[] = [];
    for (const name of names) {
      const got = table[name]!;
      const want = recorded[name] ?? "";
      if (got === want) continue;
      const at: string[] = [];
      for (let i = 0; i < Math.max(got.length, want.length) && at.length < 15; i++) if (got[i] !== want[i]) at.push(`#${i} ${labels[name]![i] ?? "?"}: recorded ${want[i] ?? "-"}, now ${got[i] ?? "-"}`);
      diffs.push(`${name}: length recorded ${want.length}, now ${got.length}`, ...at);
    }
    if (diffs.length > 0) notice("profile-verdicts differences", diffs);
    for (const name of names) expect({ variant: name, verdicts: table[name] }).toEqual({ variant: name, verdicts: recorded[name] });
  }, 1_800_000);
});
