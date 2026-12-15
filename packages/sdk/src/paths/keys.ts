import { readdirSync, readFileSync, realpathSync, statSync, type Stats } from "node:fs";
import * as nodePath from "node:path";
import { transcriptProjectKey } from "./project-key.ts";

// The files this module reads, through one seam a test can count.
interface KeysFs {
  statSync(path: string): Stats;
  readFileSync(path: string, encoding: "utf8"): string;
  realpathSync(path: string): string;
  readdirSync(path: string): string[];
}
const REAL_FS: KeysFs = {
  statSync: (p) => statSync(p),
  readFileSync: (p, e) => readFileSync(p, e),
  realpathSync: (p) => realpathSync(p),
  readdirSync: (p) => readdirSync(p),
};
let fs: KeysFs = REAL_FS;
/** The path rules and the platform (a test runs Windows' through `path.win32` on any host). */
type PathOps = Pick<typeof nodePath, "resolve" | "dirname" | "isAbsolute" | "join" | "sep">;
let P: PathOps = nodePath;
let platform: NodeJS.Platform = process.platform;
// Monotonic: a wall clock stepped back (an NTP step) must not stretch a memo entry's life.
const monotonic = (): number => performance.now();
let now: () => number = monotonic;

/** Test seam: the files read (a counting wrapper), and the memo's clock. `undefined` restores the real ones. */
export function _setKeysSeamsForTest(seams: { fs?: KeysFs; now?: () => number; path?: PathOps; platform?: NodeJS.Platform } | undefined): void {
  fs = seams?.fs ?? REAL_FS;
  P = seams?.path ?? nodePath;
  platform = seams?.platform ?? process.platform;
  now = seams?.now ?? monotonic;
  memo.clear();
  discoveryMemo.clear();
}

function platformNormalize(p: string): string {
  return platform === "darwin" ? p.normalize("NFC") : p;
}

// resolve(relative-or-absolute) -> realpath (best effort) -> platform normalize: the canonical cwd a
// project key is derived from.
function resolveCanonical(raw: string): string {
  const resolved = P.resolve(raw);
  try {
    return platformNormalize(fs.realpathSync(resolved));
  } catch {
    return platformNormalize(resolved); // best-effort fallback: an unresolvable path keys as resolved
  }
}

// The main repo root for `resolvedCwd`, via git's own "common dir" -- deliberately NOT "toplevel",
// which would give every linked worktree its own separate directory and defeat shared memory.
//
// READ FROM GIT'S OWN FILES, NEVER BY RUNNING GIT. A key is computed at every engine start and per session, and a
// spawned `git` (an xcrun shim on macOS) blocked the thread for seconds on a loaded machine. The files give the same
// answer `git rev-parse --git-common-dir`, `git worktree list` and `git config core.worktree` gave:
//   - discovery: from the cwd upward, a `.git` folder that is a git dir, or a `.git` file `gitdir: <path>` (relative to
//     the file's folder), or the folder itself when it is a git dir (a bare repo, or inside `.git`); the walk stops at
//     the filesystem root, below the nearest GIT_CEILING_DIRECTORIES entry, and where the device changes (unless
//     GIT_DISCOVERY_ACROSS_FILESYSTEM); GIT_DIR, when set, is the git dir with no walk;
//   - the common dir: GIT_COMMON_DIR when set, else `<gitdir>/commondir` resolved against the git dir, else the git dir;
//   - worktrees: the main one (the common dir without its `/.git`), and each `<common>/worktrees/*/gitdir`, naming
//     `<worktree>/.git`;
//   - `core.worktree`: the [core] section of `<common>/config` (then `config.worktree` with extensions.worktreeConfig),
//     the last value winning, relative values resolved against the git dir.
// Returns null when `resolvedCwd` isn't inside a git repository.
//
// THE ROOT MUST OWN THE CWD. `--git-common-dir` is whatever the cwd's `.git` FILE says, so a
// directory whose `.git` reads `gitdir: /other/.git` resolved to `/other` and took `/other`'s memory
// directory (and every project-keyed thing derived from it). The candidate is kept only when it
// CONTAINS the cwd (a checkout, any subdirectory), or the cwd lies inside a worktree that common dir
// itself registers (read through the common dir, so the cwd's own `.git` file has no say), or that dir's own
// `core.worktree` names the checkout (a submodule: its common dir is `<outer>/.git/modules/<name>`). Otherwise the
// cwd is its own root (null). The Winter daemon applies the identical rule to its own project root (memory-dir.ts).
function gitCommonRoot(resolvedCwd: string): string | null {
  let commonDir: string;
  try {
    const found = discoverGitDir(resolvedCwd);
    if (found === null) return null;
    commonDir = platformNormalize(fs.realpathSync(commonDirOf(found.gitDir, resolvedCwd)));
  } catch {
    return null;
  }
  const candidate = P.dirname(commonDir);
  if (isWithin(resolvedCwd, candidate)) return candidate;
  if (registeredWorktrees(commonDir).some((worktree) => isWithin(resolvedCwd, worktree))) return candidate;
  const configured = configuredWorktree(commonDir);
  if (configured !== null && isWithin(resolvedCwd, configured)) return configured;
  return null;
}

function statOrNull(path: string): Stats | null {
  try {
    return fs.statSync(path);
  } catch {
    return null;
  }
}

function readOrNull(path: string): string | null {
  try {
    return fs.readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** A file's first line, as git reads `commondir` and `gitdir` (trailing CR/LF dropped). */
function firstLine(text: string): string {
  const end = text.search(/\r?\n/);
  return end < 0 ? text : text.slice(0, end);
}

/** `path` is a git dir, as git's own check has it: a valid HEAD, and `objects` and `refs` folders (in the common dir). */
function isGitDirectory(path: string): boolean {
  const head = readOrNull(P.join(path, "HEAD"));
  if (head === null || !/^(ref: refs\/|[0-9a-f]{40}\b|[0-9a-f]{64}\b)/.test(head)) return false;
  const commondir = readOrNull(P.join(path, "commondir"));
  const base = commondir === null ? path : P.resolve(path, firstLine(commondir));
  return statOrNull(P.join(base, "objects"))?.isDirectory() === true && statOrNull(P.join(base, "refs"))?.isDirectory() === true;
}

/** Thrown where git itself stops with an error (a `.git` file it can't use): the cwd is then in no repository. */
class NotARepository extends Error {}

/** The git dir of `.git` FILE `path`: its `gitdir:` line, relative to the file's folder. */
function gitFileTarget(path: string): string {
  const text = readOrNull(path);
  const match = text === null ? null : /^gitdir: (.*)$/.exec(firstLine(text));
  if (match === null || match[1]!.length === 0) throw new NotARepository();
  const target = P.resolve(P.dirname(path), match[1]!);
  if (!isGitDirectory(target)) throw new NotARepository();
  return target;
}


/** The nearest GIT_CEILING_DIRECTORIES entry strictly above `cwd`, or null. Entries after an empty one are not resolved. */
function ceilingFor(cwd: string): string | null {
  const raw = process.env.GIT_CEILING_DIRECTORIES;
  if (raw === undefined || raw === "") return null;
  let resolveEntries = true;
  let best: string | null = null;
  for (const entry of raw.split(platform === "win32" ? ";" : ":")) {
    if (entry === "") {
      resolveEntries = false;
      continue;
    }
    if (!P.isAbsolute(entry)) continue;
    let ceiling = entry;
    if (resolveEntries) {
      try {
        ceiling = platformNormalize(fs.realpathSync(entry));
      } catch {
        continue;
      }
    }
    ceiling = ceiling.length > 1 && ceiling.endsWith(P.sep) ? ceiling.slice(0, -1) : ceiling;
    if (cwd !== ceiling && isWithin(cwd, ceiling) && (best === null || ceiling.length > best.length)) best = ceiling;
  }
  return best;
}

/** The git dir for `cwd`, found as git finds it; null outside a repository. */
/** Where discovery found the git dir: `holder` is the folder whose `.git` it was (null: the folder itself is the git dir), `env` when GIT_DIR named it. */
interface Found {
  gitDir: string;
  holder: string | null;
  env: boolean;
}

function discoverGitDir(cwd: string): Found | null {
  const envDir = process.env.GIT_DIR;
  if (envDir !== undefined && envDir !== "") {
    const gitDir = P.resolve(cwd, envDir);
    const st = statOrNull(gitDir);
    if (st?.isFile() === true) return { gitDir: gitFileTarget(gitDir), holder: null, env: true };
    return isGitDirectory(gitDir) ? { gitDir, holder: null, env: true } : null;
  }
  const ceiling = ceilingFor(cwd);
  const acrossFilesystems = /^(1|true|yes|on)$/i.test(process.env.GIT_DISCOVERY_ACROSS_FILESYSTEM ?? "");
  const device = acrossFilesystems ? undefined : statOrNull(cwd)?.dev;
  let dir = cwd;
  try {
    for (;;) {
      const dotGit = P.join(dir, ".git");
      const st = statOrNull(dotGit);
      if (st?.isFile() === true) return { gitDir: gitFileTarget(dotGit), holder: dir, env: false };
      if (st?.isDirectory() === true && isGitDirectory(dotGit)) return { gitDir: dotGit, holder: dir, env: false };
      if (isGitDirectory(dir)) return { gitDir: dir, holder: null, env: false };
      const parent = P.dirname(dir);
      if (parent === dir) return null; // the filesystem root
      if (ceiling !== null && !isWithin(parent, ceiling)) return null;
      if (ceiling !== null && parent === ceiling) return null; // git never looks in the ceiling itself
      if (device !== undefined && statOrNull(parent)?.dev !== device) return null; // a mount point
      dir = parent;
    }
  } catch (err) {
    if (err instanceof NotARepository) return null;
    throw err;
  }
}

/** `gitDir`'s common dir: GIT_COMMON_DIR (relative to the cwd), else its `commondir` file resolved against it, else itself. */
function commonDirOf(gitDir: string, cwd: string): string {
  const env = process.env.GIT_COMMON_DIR;
  if (env !== undefined && env !== "") return P.resolve(cwd, env);
  const commondir = readOrNull(P.join(gitDir, "commondir"));
  return commondir === null ? gitDir : P.resolve(gitDir, firstLine(commondir));
}

/** `path` is `dir` or lies beneath it (both canonical). */
function isWithin(path: string, dir: string): boolean {
  if (path === dir) return true;
  // `/` everywhere, and the platform's own separator too (`\` on Windows).
  return [...new Set(["/", P.sep])].some((s) => path.startsWith(dir.endsWith(s) ? dir : `${dir}${s}`));
}

/** The worktrees `commonDir` registers, canonical: the main one, then each `worktrees/<id>/gitdir`. */
function registeredWorktrees(commonDir: string): string[] {
  const stripDotGit = (p: string): string => p.replace(/[\\/]\.git$/, "");
  const found = [resolveCanonical(stripDotGit(commonDir))];
  let ids: string[];
  try {
    ids = fs.readdirSync(P.join(commonDir, "worktrees"));
  } catch {
    return found;
  }
  for (const id of ids.sort()) {
    const holder = P.join(commonDir, "worktrees", id);
    const text = readOrNull(P.join(holder, "gitdir"));
    if (text === null) continue;
    const line = firstLine(text).trim();
    if (line.length === 0) continue;
    found.push(resolveCanonical(stripDotGit(P.resolve(holder, line))));
  }
  return found;
}

/** `core.worktree` from `commonDir`'s OWN config (a submodule's checkout), canonical; relative values
 *  resolve against the git dir, as git resolves them. Null when unset. */
function configuredWorktree(commonDir: string, gitDir: string = commonDir): string | null {
  const config = readOrNull(P.join(commonDir, "config"));
  if (config === null) return null;
  const main = parseGitConfig(config);
  let raw = main.get("core.worktree");
  if (/^(true|yes|on|1)$/i.test(main.get("extensions.worktreeconfig") ?? "")) {
    const own = readOrNull(P.join(commonDir, "config.worktree"));
    const fromWorktree = own === null ? undefined : parseGitConfig(own).get("core.worktree");
    if (fromWorktree !== undefined) raw = fromWorktree;
  }
  if (raw === undefined || raw.length === 0) return null;
  return resolveCanonical(P.isAbsolute(raw) ? raw : P.resolve(gitDir, raw));
}

/**
 * The plain `section.key` values of a git config file, the last one of each winning (keys lower-cased; a section with a
 * subsection is skipped). Values as git writes and reads them: surrounding blanks dropped, `"..."` quoting, the
 * escapes `\\` `\"` `\n` `\t` `\b`, a trailing `\` continuing the line, `#` or `;` starting a comment outside quotes.
 */
export function parseGitConfig(text: string): Map<string, string> {
  const values = new Map<string, string>();
  let section: string | null = null;
  let i = 0;
  const n = text.length;
  const skipLine = (): void => {
    while (i < n && text[i] !== "\n") i++;
    i++;
  };
  while (i < n) {
    while (i < n && (text[i] === " " || text[i] === "\t" || text[i] === "\r" || text[i] === "\n")) i++;
    if (i >= n) break;
    const c = text[i]!;
    if (c === "#" || c === ";") {
      skipLine();
      continue;
    }
    if (c === "[") {
      const close = text.indexOf("]", i);
      if (close < 0) break;
      const header = text.slice(i + 1, close).trim();
      // `[core]` or the old `[section.sub]`; `[section "sub"]` has a subsection and is not a plain section.
      section = /^[A-Za-z0-9.-]+$/.test(header) && !header.includes(".") ? header.toLowerCase() : null;
      i = close + 1;
      continue;
    }
    const keyMatch = /^[A-Za-z][A-Za-z0-9-]*/.exec(text.slice(i, i + 256));
    if (keyMatch === null) {
      skipLine();
      continue;
    }
    const key = keyMatch[0].toLowerCase();
    i += keyMatch[0].length;
    while (i < n && (text[i] === " " || text[i] === "\t")) i++;
    let value = "";
    if (text[i] === "=") {
      i++;
      let quoted = false;
      let pendingSpace = "";
      let out = "";
      while (i < n) {
        const ch = text[i]!;
        if (ch === "\n" || (ch === "\r" && text[i + 1] === "\n")) break;
        if (!quoted && (ch === "#" || ch === ";")) {
          while (i < n && text[i] !== "\n") i++;
          break;
        }
        if (!quoted && (ch === " " || ch === "\t")) {
          if (out.length > 0) pendingSpace += ch;
          i++;
          continue;
        }
        if (pendingSpace.length > 0) {
          out += pendingSpace;
          pendingSpace = "";
        }
        if (ch === '"') {
          quoted = !quoted;
          i++;
          continue;
        }
        if (ch === "\\") {
          const next = text[i + 1];
          if (next === "\n") i += 2;
          else if (next === "\r" && text[i + 2] === "\n") i += 3;
          else {
            out += next === "n" ? "\n" : next === "t" ? "\t" : next === "b" ? "\b" : next === "\\" || next === '"' ? next : "";
            i += 2;
          }
          continue;
        }
        out += ch;
        i++;
      }
      value = out;
    }
    skipLine();
    if (section !== null) values.set(`${section}.${key}`, value);
  }
  return values;
}

/** What git finds for a folder: its git dir, the common dir its worktrees share, and the checkout it belongs to. */
export interface GitDiscovery {
  /** The git dir (`<checkout>/.git`, a linked worktree's `<common>/worktrees/<id>`, a submodule's `<outer>/.git/modules/<name>`). */
  gitDir: string;
  /** The common dir (the main repo's `.git` for every linked worktree). */
  commonDir: string;
  /**
   * The checkout's top folder, as `git rev-parse --show-toplevel` gives it: GIT_WORK_TREE, else `core.worktree`, else the
   * folder holding the `.git` that was found (a `--separate-git-dir` checkout's own folder), else the cwd under
   * GIT_DIR. Null for a bare repository or inside a git dir.
   */
  worktreeRoot: string | null;
}

/**
 * Finds `cwd`'s repository as git does, from git's own files and with no process started (the same walk, variables and
 * 5 s memo as `compatibilityKeys`). Null outside a repository. All paths are canonical.
 */
export function gitDiscover(cwd: string): GitDiscovery | null {
  const memoKey = memoKeyFor(cwd) + "\0" + (process.env.GIT_WORK_TREE ?? "");
  const at = now();
  const kept = discoveryMemo.get(memoKey);
  if (kept !== undefined && at >= kept.at && at - kept.at < MEMO_TTL_MS) {
    discoveryMemo.delete(memoKey);
    discoveryMemo.set(memoKey, kept);
    return kept.value;
  }
  const value = discoverNow(resolveCanonical(cwd));
  discoveryMemo.delete(memoKey);
  discoveryMemo.set(memoKey, { at, value });
  while (discoveryMemo.size > MEMO_MAX) discoveryMemo.delete(discoveryMemo.keys().next().value!);
  return value;
}

function discoverNow(resolvedCwd: string): GitDiscovery | null {
  try {
    const found = discoverGitDir(resolvedCwd);
    if (found === null) return null;
    const gitDir = platformNormalize(fs.realpathSync(found.gitDir));
    const commonDir = platformNormalize(fs.realpathSync(commonDirOf(found.gitDir, resolvedCwd)));
    const envTree = process.env.GIT_WORK_TREE;
    let worktreeRoot: string | null;
    if (envTree !== undefined && envTree !== "") worktreeRoot = resolveCanonical(P.resolve(resolvedCwd, envTree));
    else {
      // A linked worktree's own folder is its checkout: git ignores the main repo's core.worktree there.
      const configured = gitDir === commonDir ? configuredWorktree(commonDir, gitDir) : null;
      worktreeRoot = configured ?? (found.holder !== null ? found.holder : found.env ? resolvedCwd : null);
    }
    return Object.freeze({ gitDir, commonDir, worktreeRoot });
  } catch {
    return null;
  }
}

export interface CompatibilityKeys {
  transcriptProjectKey: string; // transcript/list/resume scope
  memoryProjectKey: string; // git-common-root scope, so worktrees (and subdirectories) share memory
  tempProjectKey: string; // actual session cwd scope, matching Claude temp behavior
}

// WS-05 §3.2's three named keys. They normally match; only memoryProjectKey can diverge, and only
// when `cwd` sits inside a git repository whose common dir resolves to a root DIFFERENT from `cwd`
// itself — a linked worktree, or simply any subdirectory of a repo.
//
// MEMOIZED, BRIEFLY: the keys of one cwd (as resolved, with the git variables that steer discovery) are kept for
// MEMO_TTL_MS in an LRU of MEMO_MAX entries, so the calls of one start or one session read the disk once. The time
// bound is what keeps a `.git` that appears, moves or goes away from sticking: within a few seconds the next call reads
// the files again. The kept object is frozen, so every caller sees the same values.
export function compatibilityKeys(cwd: string): CompatibilityKeys {
  const memoKey = memoKeyFor(cwd);
  const at = now();
  const kept = memo.get(memoKey);
  if (kept !== undefined && at >= kept.at && at - kept.at < MEMO_TTL_MS) {
    memo.delete(memoKey); // most recently used goes last
    memo.set(memoKey, kept);
    return kept.keys;
  }
  const resolvedCwd = resolveCanonical(cwd);
  const cwdKey = transcriptProjectKey(resolvedCwd);
  const commonRoot = gitCommonRoot(resolvedCwd);
  const memoryKey = commonRoot === null ? cwdKey : transcriptProjectKey(commonRoot);
  const keys: CompatibilityKeys = Object.freeze({ transcriptProjectKey: cwdKey, memoryProjectKey: memoryKey, tempProjectKey: cwdKey });
  memo.delete(memoKey);
  memo.set(memoKey, { at, keys });
  while (memo.size > MEMO_MAX) memo.delete(memo.keys().next().value!);
  return keys;
}

const MEMO_TTL_MS = 5_000;
const MEMO_MAX = 256;
const memo = new Map<string, { at: number; keys: CompatibilityKeys }>();
const discoveryMemo = new Map<string, { at: number; value: GitDiscovery | null }>();

/** A memo entry's key: the cwd as resolved, with the git variables that steer discovery. */
function memoKeyFor(cwd: string): string {
  return [P.resolve(cwd), process.env.GIT_DIR ?? "", process.env.GIT_COMMON_DIR ?? "", process.env.GIT_CEILING_DIRECTORIES ?? "", process.env.GIT_DISCOVERY_ACROSS_FILESYSTEM ?? ""].join("\0");
}
