import { lstatSync, statSync } from "node:fs";
import { isAbsolute, normalize, resolve } from "node:path";
import { comparedPlace } from "./place-compare.ts";
import { splitDenyPathsByGlobShape } from "../permissions/file-rules.ts";
import { resolveSymlinkEnds, type RealpathMemo } from "../permissions/paths.ts";
import { personFloorOf } from "./person-floor.ts";
import { allowFreeOfLinksInDenies, allowFreeOfLinksInGlobDenies, canonicalizePath, globHoldsAllow, hostAndOtherReadRegexes, hostGlobReadRegexes, hostReadDenyKeys, placeKey, withRealPrefixTwins, writeReopens, type SandboxSettings } from "./profile.ts";

export const HOST_CODE_PROTECTION_CONTRACT_VERSION = 1;
export const HOST_CODE_PROTECTION_CAPABILITY = "host-code-path-protection-v1";
/** Versioned source-reader inventory; does not promise transcript scrubbing or a child drain. */
export const HOST_CODE_PROTECTION_COVERAGE = Object.freeze({
  fileTools: Object.freeze(["Read", "Write", "Edit", "NotebookEdit", "Glob", "Grep"]),
  ordinarySandboxPathChecks: true,
  approvedEscapesKeepMainBehavior: true,
  contextReadChecksVersion: 1,
  sourceReaderFamilies: Object.freeze(["instructions-imports-memory", "rules", "output-styles", "settings-mcp", "skills", "agent-definitions", "plugin-components-manifests-installed", "commands", "workflow-source"]),
});

/** Host-owned path policy, not an execution floor. Does not wrap approved escapes or third-party
 * subprocesses. NEVER construct from RuntimeConfig, settings, environment or model arguments. */
export interface HostCodeProtection {
  revision: number;
  denyReadPaths: readonly string[];
  denyWritePaths: readonly string[];
  /** Folders no walk of the runtime enters (the pattern walks, Glob and Grep): a host's live mounts of another
   *  computer's files, whose far end judges every change; a walk into one could stall on the link. Literal paths, as
   *  the host's mount points are while they are live. Omitted: none.
   *  A WRITE ROOT that is one of these, or lies under one (Linux, `servedWriteRoots`): the runtime holds NOTHING there. It
   *  creates no folder in it (not even the project folder it makes in every other root), and binds, masks and walks nothing
   *  inside it; the root itself is bound writable. Its content may exist only where the command runs (a launcher stage
   *  mounts it), and the serving computer guards what it serves (its own control folder, its run-later places). A stop on a mount
   *  of another type serves nothing. A stop this process's mount table does not list serves only when no part of its path is a symbolic link and it is an EMPTY folder
   *  here (`servedWriteRootsChecked`); otherwise every root there keeps every protection and is named on the run's result. */
  walkStops?: readonly string[];
}
export class HostCodeProtectionError extends Error {
  readonly code = "host_code_path_denied";
  constructor(message: string) { super(message); this.name = "HostCodeProtectionError"; }
}
export function copyHostCodeProtection(value: HostCodeProtection): Readonly<HostCodeProtection> {
  if (!value || !Number.isSafeInteger(value.revision) || value.revision < 0) throw new HostCodeProtectionError("invalid host path-policy revision");
  const copy = (paths: readonly string[]) => {
    if (!Array.isArray(paths) || paths.length > 4096) throw new HostCodeProtectionError("invalid host path-policy bounds");
    for (const path of paths) if (typeof path !== "string" || !isAbsolute(path) || path === "/" || path.length > 8192 || /[\0\r\n]/.test(path) || normalize(path) !== path) throw new HostCodeProtectionError("invalid host path-policy path");
    // Validate glob syntax before publishing a new snapshot.
    for (const regex of splitDenyPathsByGlobShape(paths).regexes) new RegExp(regex);
    return Object.freeze([...new Set(paths)]);
  };
  // A stop is matched literally (never as a glob): one written with a glob character, a trailing slash or any other
  // non-canonical spelling would be silently missed, so it is refused.
  const stops = (paths: readonly string[]) => {
    const out = copy(paths);
    for (const path of out) if (/[*?[\]{}]/.test(path) || path.endsWith("/") || resolve(path) !== path) throw new HostCodeProtectionError("invalid host walk stop (a literal, canonical absolute path)");
    return out;
  };
  return Object.freeze({
    revision: value.revision, denyReadPaths: copy(value.denyReadPaths), denyWritePaths: copy(value.denyWritePaths),
    ...(value.walkStops === undefined ? {} : { walkStops: stops(value.walkStops) }),
  });
}
const owners = new Map<object, Readonly<HostCodeProtection>>();
let generation = 0;
export function hostCodeProtectionGeneration(): number { return generation; }
export interface HostCodeProtectionLease {
  update(value: HostCodeProtection): number;
  close(): void;
}
export function installHostCodeProtection(value: HostCodeProtection): HostCodeProtectionLease {
  const owner = {}, initial = copyHostCodeProtection(value);
  owners.set(owner, initial);
  generation++;
  return Object.freeze({
    update(value: HostCodeProtection) {
      const previous = owners.get(owner);
      if (!previous) throw new HostCodeProtectionError("host path-policy owner is closed");
      const next = copyHostCodeProtection(value);
      if (next.revision < previous.revision || (next.revision === previous.revision && JSON.stringify(next) !== JSON.stringify(previous))) throw new HostCodeProtectionError("stale or conflicting host path-policy revision");
      if (JSON.stringify(next) !== JSON.stringify(previous)) generation++;
      owners.set(owner, next); return next.revision;
    },
    close() { if (owners.delete(owner)) generation++; },
  });
}
/** The folders no walk enters now: every host's `walkStops`. */
export function currentHostWalkStops(): Set<string> {
  return new Set([...owners.values()].flatMap((value) => [...(value.walkStops ?? [])]));
}
export function currentHostCodeProtectionPaths(): Pick<HostCodeProtection, "denyReadPaths" | "denyWritePaths"> {
  return { denyReadPaths: [...new Set([...owners.values()].flatMap(value => [...value.denyReadPaths]))], denyWritePaths: [...new Set([...owners.values()].flatMap(value => [...value.denyWritePaths]))] };
}
/** Canonical spelling/symlink checks for SDK tool operations. Defense in depth: does not prevent
 * arbitrary same-user access, hardlink aliases or an external race after this synchronous check. The
 * writing file tools close that race for their writes by checking and opening the same resolved real
 * file (`tools/no-follow-write.ts`). */
/** A pattern deny's folder resolved to its real path (`realPrefixTwin`), kept for a short time: a scan (Glob, Grep) asks the check of every file it meets, each time for the same few folders. Short-lived
 *  (1 s), so a link re-pointed later is followed from the next second on; the shell's sandbox resolves them at each spawn. */
const REAL_PREFIX_TTL_MS = 1000;
const realPrefixes = new Map<string, { at: number; real: string }>();
function realPrefixOf(p: string): string {
  const now = Date.now();
  const hit = realPrefixes.get(p);
  if (hit !== undefined && now - hit.at < REAL_PREFIX_TTL_MS) return hit.real;
  if (realPrefixes.size > 4096) realPrefixes.clear();
  const real = canonicalizePath(p);
  realPrefixes.set(p, { at: now, real });
  return real;
}

/** The errors a denied place's resolution may meet and still deny by its literal spelling (`hostCodePathAllowed`). */
const UNRESOLVABLE_DENY_CODES: ReadonlySet<string> = new Set(["EPERM", "EACCES", "ENOTDIR", "ELOOP"]);
/* What the comparison by device and inode covers, and what it does not (a host reads these limits here):
 *  (a) it covers this function's lists: the sandbox settings' denyRead/denyWrite entries and the host's protection list, when they name a FILE; the permission evaluator's own literal deny rules and
 *      protected files (`Read(/x/secret)` in a settings rule) are still judged by name;
 *  (b) a deny given as a FOLDER is not matched this way (a hard link of a file inside it, made at another folder, is not the folder's);
 *  (c) `@`-file mentions and attachments the engine reads come from the person's prompt and do not pass through this function.
 *  Seatbelt on macOS denies a regular file by the NAME it is reached by (see `hardLinkedDenyNote`). */
export function hostCodePathAllowed(path: string, access: "read" | "write", settings?: SandboxSettings, cwd = "/", writeRoots?: readonly string[]): boolean {
  // Reads re-permitted inside a denied folder (`SandboxFilesystemSettings.allowRead`): their own check, below. None sent
  // (or a write): exactly the check as before.
  const allows = access === "read" ? (settings?.filesystem?.allowRead ?? []).filter((p) => typeof p === "string" && p.length > 0 && !/[*?[\]{}]/.test(p)).map((p) => (isAbsolute(p) ? p : resolve(cwd, p))) : [];
  if (allows.length > 0) return readAllowedWithAllows(path, settings, cwd, allows);
  // `allowWriteWithin`: a write inside a re-opened root is judged without the plain denies around that root (`writeReopens`, the one rule the sandbox uses); the denies inside it, the patterns and the host's protection stay.
  if (access === "write" && (settings?.filesystem?.allowWriteWithin ?? []).length > 0 && isAbsolute(path)) {
    const lifted = writeLiftedDenies(path, settings!, cwd, writeRoots);
    if (lifted !== undefined) return hostCodePathAllowed(path, "write", { ...settings, filesystem: { ...settings!.filesystem, allowWriteWithin: [], denyWrite: lifted } }, cwd, writeRoots);
  }
  const active = currentHostCodeProtectionPaths();
  const paths = [...active[access === "read" ? "denyReadPaths" : "denyWritePaths"], ...(settings?.filesystem?.[access === "read" ? "denyRead" : "denyWrite"] ?? []).map(path => isAbsolute(path) ? path : resolve(cwd, path))];
  if (!paths.length) return true;
  try {
    if (!isAbsolute(path) || /[\0\r\n]/.test(path)) return false;
    // `realpath`'s answers for this one check: the folders above many denied paths are resolved once. Dropped when the check returns (never kept across checks).
    const memo: RealpathMemo = new Map();
    const ends = resolveSymlinkEnds(normalize(path), memo);
    if (ends.chainTarget === undefined) return false;
    const candidates = [normalize(path), ends.target, ends.chainTarget];
    const split = splitDenyPathsByGlobShape(paths);
    const fold = (value: string) => process.platform === "darwin" ? value.toLowerCase() : comparedPlace(value);
    // Also match the original literal spelling. A reserved host directory may contain bracket
    // or wildcard characters; interpreting those as a glob must not lose its actual subtree.
    for (const denied of [...new Set([...paths, ...split.paths])]) {
      // Each denied place is resolved on its own. One the process can't resolve (a folder macOS keeps it out of
      // without Full Disk Access: EPERM; mode 000: EACCES; a name under a file: ENOTDIR; a link loop: ELOOP) still
      // denies itself and everything under it by its literal spelling; it never refuses every other path. Any other
      // error stays fail-closed. The target's own resolution above is unchanged: a target that can't be resolved
      // (a link into such a folder) is still refused.
      let roots: { target?: string; chainTarget?: string | undefined };
      try {
        roots = resolveSymlinkEnds(denied, memo);
      } catch (err) {
        if (!UNRESOLVABLE_DENY_CODES.has((err as { code?: unknown } | null)?.code as string)) return false;
        roots = {};
      }
      for (const root of [denied, roots.target, roots.chainTarget].filter((value): value is string => value !== undefined)) {
        const target = fold(root);
        if (candidates.some(value => fold(value) === target || target === "/" || fold(value).startsWith(target + "/"))) return false;
      }
    }
    // Each pattern as written and on its folder's real path (`withRealPrefixTwins`): every spelling of the path (as given, its link's target, the chain's end) is tested on both.
    for (const source of withRealPrefixTwins(split.regexes, realPrefixOf)) if (candidates.some(value => new RegExp(source, process.platform === "darwin" ? "i" : "").test(value))) return false;
    // Another NAME of a denied file: a regular file with more than one name is compared by device and inode with each literal denied file, so a hard link made at an ordinary name
    // (by anyone, before this check) is the denied file all the same. Costs one stat of the target, and the denied files' only when the target has several names.
    if (isOtherNameOfDeniedFile(ends.target ?? path, [...new Set([...paths, ...split.paths])])) return false;
    return true;
  } catch { return false; }
}
/** For a write under an `allowWriteWithin` root: the settings' plain `denyWrite` list without the entries around that root, or undefined when the path is under no re-opened root. */
function writeLiftedDenies(path: string, settings: SandboxSettings, cwd: string, writeRoots: readonly string[] = (settings.filesystem?.allowWrite ?? [])): string[] | undefined {
  try {
    const abs = (p: string) => (isAbsolute(p) ? p : resolve(cwd, p));
    const fs = settings.filesystem ?? {};
    const denies = (fs.denyWrite ?? []).map(abs);
    const fold = process.platform === "darwin";
    const split = splitDenyPathsByGlobShape([...currentHostCodeProtectionPaths().denyWritePaths, ...denies]);
    const re = writeReopens({ roots: [cwd, ...writeRoots.map(abs)], denyWrite: denies, within: (fs.allowWriteWithin ?? []).map(abs), firm: currentHostCodeProtectionPaths().denyWritePaths, regexes: split.regexes, floor: (personFloorOf(settings)?.denyWrite ?? []).map(abs), fold });
    const ends = resolveSymlinkEnds(normalize(path));
    const targets = [normalize(path), ends.target, ends.chainTarget].filter((v): v is string => v !== undefined).map((v) => (fold ? v.toLowerCase() : comparedPlace(v)));
    const hit = re.reopened.find(({ root }) => { const r = placeKey(root, fold); return targets.every((t) => t.startsWith(`${r}/`)); });
    if (hit === undefined) return undefined;
    const rk = placeKey(hit.root, fold);
    return denies.filter((d) => { const k = placeKey(d, fold); return !(rk === k || rk.startsWith(`${k}/`)); });
  } catch { return undefined; }
}
/** The device and inode of each literal denied file, read once and kept for a short time: a scan (Glob, Grep) asks about every file it meets, and in a pnpm `node_modules` every file has several names,
 *  so without this each one would stat every denied file again. Keyed by the denied list and the protection generation; short-lived (2 s), so a denied file created later is not missed for long. */
const DENIED_IDENTITY_TTL_MS = 2000;
let deniedIdentityCache: { key: string; at: number; ids: ReadonlySet<string> } | undefined;
function deniedIdentities(denied: readonly string[]): ReadonlySet<string> {
  const key = `${hostCodeProtectionGeneration()}\0${denied.join("\0")}`;
  const now = Date.now();
  if (deniedIdentityCache !== undefined && deniedIdentityCache.key === key && now - deniedIdentityCache.at < DENIED_IDENTITY_TTL_MS) return deniedIdentityCache.ids;
  const ids = new Set<string>();
  for (const d of denied) {
    if (/[*?[\]{}\0]/.test(d) || !isAbsolute(d)) continue;
    try { const s = statSync(d, { bigint: true }); if (s.isFile()) ids.add(`${s.dev}:${s.ino}`); } catch { /* not there: nothing to match */ }
  }
  deniedIdentityCache = { key, at: now, ids };
  return ids;
}

/** Whether `target` is a regular file with several names and one of `denied` (literal paths; any that don't exist or aren't regular files are skipped) is the same file (device and inode). The
 *  denied files' identities come from `deniedIdentities` (once per short window); the target costs one stat, and only a file with several names is looked up. */
function isOtherNameOfDeniedFile(target: string, denied: readonly string[]): boolean {
  try {
    const t = statSync(target, { bigint: true });
    if (!t.isFile() || t.nlink < 2n) return false;
    return deniedIdentities(denied).has(`${t.dev}:${t.ino}`);
  } catch { return false; /* the target is not a file we can stat: the name checks above stand */ }
}

/** The literal denied files that have other names (a regular file with a link count above one), for a host's notices. */
export function hardLinkedDeniedFiles(denied: readonly string[]): string[] {
  const several: string[] = [];
  for (const d of new Set(denied)) {
    if (!isAbsolute(d) || /[*?[\]{}\0\r\n]/.test(d)) continue;
    try { const s = lstatSync(d); if (s.isFile() && s.nlink > 1) several.push(d); } catch { /* not there */ }
  }
  return several;
}

/** Whether `command` names `path` as a whole path: the text after a match must END a path (end of text, whitespace, a quote, `;`, `|`, `&`, `)`, `>`, `<`), so `/a/b` is not named by `/a/bc` or `/a/b.bak`. */
function commandNamesPath(command: string, path: string): boolean {
  for (let at = command.indexOf(path); at >= 0; at = command.indexOf(path, at + 1)) {
    const next = command[at + path.length];
    if (next === undefined || /[\s'"`;|&)><]/.test(next)) return true;
  }
  return false;
}

/** The note a FAILED command is told (on its stderr) when its own text names a literal denied file that has other names: Seatbelt denies a regular file by the NAME a command reaches it by, so a hard
 *  link to it at an ordinary name is not denied by the profile (the file tools match it by device and inode). A file the command's text does not name is not mentioned (that would tell the model a
 *  denied file exists): the host reads those from `RunCommandResult.deniedFilesWithOtherNames`. Empty when none is named. */
export function hardLinkedDenyNote(denied: readonly string[], command: string, refused?: (path: string) => boolean): string {
  // `refused`: when given, only a file the run was actually REFUSED at counts (the macOS note: the tagged denial names it).
  const named = hardLinkedDeniedFiles(denied).filter((p) => commandNamesPath(command, p) && (refused === undefined || refused(p)));
  if (named.length === 0) return "";
  const shown = named.slice(0, 3).map((p) => p.replace(/[^\x20-\x7e]/g, "?").slice(0, 200)).join(", ");
  return `winter: ${shown}${named.length > 3 ? ` and ${named.length - 3} more` : ""} ${named.length === 1 ? "has" : "have"} other names (hard links); the sandbox keeps a command from the file by the name it reaches it by, so another name of it is not held back there.\n`;
}

/** The spellings a denied (or allowed) place is matched by: as written, and its resolved ends. Undefined: it can't be
 *  resolved for a reason other than the ones that still deny by spelling (fail closed). */
function placeSpellings(place: string): string[] | undefined {
  let roots: { target?: string; chainTarget?: string | undefined };
  try {
    roots = resolveSymlinkEnds(place);
  } catch (err) {
    if (!UNRESOLVABLE_DENY_CODES.has((err as { code?: unknown } | null)?.code as string)) return undefined;
    roots = {};
  }
  return [place, roots.target, roots.chainTarget].filter((value): value is string => value !== undefined);
}

/**
 * The read check with `allowRead` (the sandbox's precedence, profile.ts `SandboxFilesystemSettings.allowRead`): the host's
 * code protection and every pattern deny refuse as before, whatever is allowed; under the plain `denyRead` folders the
 * deepest rule wins: a path is readable there only when an allow that lies strictly inside one of them holds it deeper
 * than every plain deny that holds it (a deny at the allow's own depth, or inside it, wins). Every spelling of the path
 * (as given, its link's target, the chain's end) must pass.
 */
function readAllowedWithAllows(path: string, settings: SandboxSettings | undefined, cwd: string, allows: readonly string[]): boolean {
  const fold = (value: string) => process.platform === "darwin" ? value.toLowerCase() : comparedPlace(value);
  const under = (p: string, root: string) => p === root || root === "/" || p.startsWith(root + "/");
  const firm = currentHostCodeProtectionPaths().denyReadPaths;
  const user = (settings?.filesystem?.denyRead ?? []).map((p) => (isAbsolute(p) ? p : resolve(cwd, p)));
  // No deny at all: nothing to re-open, as the check without allows answers.
  if (firm.length === 0 && user.length === 0) return true;
  try {
    if (!isAbsolute(path) || /[\0\r\n]/.test(path)) return false;
    const ends = resolveSymlinkEnds(normalize(path));
    if (ends.chainTarget === undefined) return false;
    // Patterns are matched on the spellings as they are; places are compared folded.
    const spellings = [normalize(path), ends.target, ends.chainTarget];
    const candidates = spellings.map(fold);
    const firmSplit = splitDenyPathsByGlobShape(firm), userSplit = splitDenyPathsByGlobShape(user);
    // The firm denies and every pattern: as the check without allows.
    for (const denied of [...new Set([...firm, ...firmSplit.paths])]) {
      const spelled = placeSpellings(denied);
      if (spelled === undefined) return false;
      if (spelled.some((root) => candidates.some((c) => under(c, fold(root))))) return false;
    }
    // The host's OWN glob read denies (glob-shaped `allowReadWithin` entries) are judged below with the allows; every other pattern deny refuses always (an allow never wins over a non-host deny).
    // Both with their real-prefix twins (`hostAndOtherReadRegexes`), as the sandbox orders them: a regex both are is the person's.
    const hostSet = new Set(hostGlobReadRegexes(settings?.filesystem?.allowReadWithin, cwd, firm, personFloorOf(settings)?.denyRead ?? []));
    const ordered = hostAndOtherReadRegexes([...new Set([...hostSet, ...firmSplit.regexes, ...userSplit.regexes])], hostSet, realPrefixOf);
    const hostGlobs = new Set(ordered.host);
    const otherRegexes = ordered.other;
    const matches = (source: string, value: string): boolean => new RegExp(source, process.platform === "darwin" ? "i" : "").test(value);
    for (const source of otherRegexes) if (spellings.some((value) => matches(source, value))) return false;
    // The plain denies the HOST set (`allowReadWithin`), each by its spellings: an allow counts only strictly inside one
    // of them. Every other plain deny is the person's (a settings file, their rules): refused under it, as the firm ones,
    // whatever is allowed. A deny's literal spelling as written (a folder whose name holds brackets reads as a glob)
    // denies too, as in the check without allows, but is never a place an allow nests in.
    // Whose deny is decided as the sandbox decides it (`hostReadDenyKeys`): by canonical place, never by spelling.
    const darwin = process.platform === "darwin";
    const hostKeys = hostReadDenyKeys(userSplit.paths, (settings?.filesystem?.allowReadWithin ?? []).map((p) => (isAbsolute(p) ? p : resolve(cwd, p))), darwin);
    const denies: string[] = [];
    for (const denied of [...new Set(userSplit.paths)]) {
      const spelled = placeSpellings(denied);
      if (spelled === undefined) return false;
      if (!hostKeys.has(placeKey(denied, darwin))) {
        if (spelled.some((root) => candidates.some((c) => under(c, fold(root))))) return false;
        continue;
      }
      denies.push(...spelled.map(fold));
    }
    const literalOnly = [...new Set(user)].filter((p) => !userSplit.paths.includes(p)).map((p) => fold(normalize(p)));
    const allowed: string[] = [];
    const hostGlobAllowed: string[] = [];
    for (const allow of [...new Set(allows)]) {
      // Reached through a link inside a denied folder: re-opens nothing (`allowFreeOfLinksInDenies`), as in the sandbox.
      if (!allowFreeOfLinksInDenies(allow, [...firm, ...userSplit.paths], darwin)) continue;
      const spelled = placeSpellings(allow);
      if (spelled === undefined) continue; // an allow that can't be resolved re-opens nothing
      for (const a of spelled.map(fold)) {
        if (a !== "/" && denies.some((d) => a !== d && under(a, d))) allowed.push(a);
        // An allow inside (or equal to) a match of a host glob deny counts when no firm path and no other pattern deny holds it, as in the sandbox.
        else if (a !== "/" && allowFreeOfLinksInGlobDenies(allow, [...hostGlobs], darwin) && [...hostGlobs].some((r) => globHoldsAllow(r, allow, darwin)) && !otherRegexes.some((r) => matches(r, allow)) && !firm.some((x) => (placeSpellings(x) ?? [x]).some((root) => under(a, fold(root))))) { allowed.push(a); hostGlobAllowed.push(a); }
      }
    }
    for (const spelled of spellings) {
      const c = fold(spelled);
      // A host glob deny holds a candidate no counted allow covers.
      if ([...hostGlobs].some((r) => matches(r, spelled)) && !hostGlobAllowed.some((a) => under(c, a))) return false;
      if (literalOnly.some((d) => under(c, d))) return false;
      const deepestDeny = Math.max(-1, ...denies.filter((d) => under(c, d)).map((d) => d.length));
      if (deepestDeny < 0) continue;
      const deepestAllow = Math.max(-1, ...allowed.filter((a) => under(c, a)).map((a) => a.length));
      if (deepestAllow <= deepestDeny) return false;
    }
    return true;
  } catch { return false; }
}

/** Whether a read-allowed place lies strictly below `dir` (`SandboxFilesystemSettings.allowRead`): a folder walk (Glob,
 *  Grep) goes on into a denied folder that holds one, and asks the read check of each entry as ever. */
export function readAllowBelow(dir: string, settings?: SandboxSettings, cwd = "/"): boolean {
  const allows = (settings?.filesystem?.allowRead ?? []).filter((p) => typeof p === "string" && p.length > 0 && !/[*?[\]{}]/.test(p)).map((p) => (isAbsolute(p) ? p : resolve(cwd, p)));
  if (allows.length === 0 || !isAbsolute(dir)) return false;
  const fold = (value: string) => process.platform === "darwin" ? value.toLowerCase() : comparedPlace(value);
  const d = fold(normalize(dir));
  return allows.some((a) => (placeSpellings(a) ?? []).some((s) => { const f = fold(s); return f !== d && (d === "/" || f.startsWith(d + "/")); }));
}

export function assertHostCodePathAccess(path: string, access: "read" | "write", settings?: SandboxSettings, cwd?: string, writeRoots?: readonly string[]): void {
  if (!hostCodePathAllowed(path, access, settings, cwd, writeRoots)) throw new HostCodeProtectionError("protected host path access refused");
}
