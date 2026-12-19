// Task 3 (Lane C, WS-12 "Sandbox & execution"): macOS Seatbelt (SBPL) profile GENERATION. Pure
// string-building only -- no fs stat, no child_process, no platform branching -- so this module
// stays exercisable on Linux CI (profile.test.ts is "pure generation, linux-safe" per the task
// brief). Everything platform-specific (resolving the real per-user temp dir via `getconf`,
// checking /usr/bin/sandbox-exec, actually spawning) lives in ./spawn.ts, which is this module's
// only intended production caller.
//
// PORT, NOT REWRITE (WS-12 §5.2: "MUST survive the port verbatim, Winter-renamed"). This is a
// direct port of Norma's `packages/core/src/agent/sandbox.ts` (report evidence cited by WS-12's own
// header) -- every carried rule below is copied for its BEHAVIOR, not reinvented: the mktemp
// direct-children allowance, the three control-plane filename denies (literal-per-root +
// any-depth case-folded regex), and the canonicalize-with-graceful-fallback discipline all reproduce
// Norma's hard-won fixes verbatim, renamed to the brand's own dot-dir per WS-01 §2.4. New at cutover
// (WS-12 §5.3, not present in Norma): `denyWrite`/`denyRead` layers driven by §2's `SandboxSettings`
// (Norma only ever took a fixed roots list), and the workflow-worker profile is exported from here
// too (WS-12 §5.2 "carries over for the workflow subprocess") even though no caller wires a real
// workflow worker to it yet in this phase -- WS-11 is a later phase; this ships the tested
// mechanism now, exactly as T1 shipped `buildAdvertisedSet` before anything called it.
import { lstatSync, readlinkSync } from "node:fs";
import { basename, dirname, join, normalize } from "node:path";
import { WINTER_BRAND, globalConfigFileName, type BrandProfile } from "@waifucave/clover-agent-sdk";

/**
 * P7a (D19): the two dot-dir names the seatbelt fences. `homeDirName` anchors the winter root under
 * the OS home (the run-dir read deny, the backups write deny, the provider-state read deny);
 * `projectDirName` anchors the per-writable-root control plane (WS-12 §5.2's carve-out).
 */
export type SandboxBrand = Pick<BrandProfile, "homeDirName" | "projectDirName">;
import { resolveRealTarget } from "../permissions/paths.ts";
import { ancestorDirectoriesOf, escapeRegexLiteralPath, recursiveGlobToSbplRegexSource, splitDenyPathsByGlobShape, type GlobDenyEntry } from "../permissions/file-rules.ts";

// ---------------------------------------------------------------------------------------------
// WS-12 §2: the CC-shaped configuration surface, verbatim.
// ---------------------------------------------------------------------------------------------

export interface SandboxFilesystemSettings {
  allowWrite?: string[];
  denyWrite?: string[];
  /**
   * Reads re-permitted INSIDE a denied folder (0.0.94): plain absolute paths (a relative one resolves against the
   * session's working folder; a glob-shaped one is ignored). The host's alone: a settings file's `allowRead` is dropped
   * (`tightenOnlySandbox`). Honoured by the shell's sandbox on both OSes (Seatbelt, bubblewrap) and by the file tools
   * (`hostCodePathAllowed`), with one precedence (`readAllowsInsideDenies`):
   *   - an allow counts only strictly inside a plain `denyRead` folder the host set itself (`allowReadWithin`); anywhere
   *     else, a deny the person set included, it does nothing (it never widens what was readable);
   *   - the deepest rule wins: a plain `denyRead` inside an allowed folder closes its part again (deny inside allow
   *     inside deny);
   *   - an allow never re-opens a pattern (glob-shaped) deny, the host's code protection, the run folder or the
   *     provider-state files, wherever they sit; the one exception is a glob deny the HOST names itself (a glob-shaped
   *     `allowReadWithin` entry, below): an allow counts inside a match of it, and every other deny (the person's, a rule's, the
   *     managed policy's, any other pattern, the protection) is applied after the allows and wins;
   *   - writes are untouched.
   * Linux: the denied folder is masked when the command starts and the allowed folders are bound back into it, so a
   * folder made there later (a sibling of an allowed one) stays unseen; an allowed folder that doesn't exist when the
   * command starts stays unseen for that command (the host makes it first).
   */
  allowRead?: string[];
  /**
   * The plain `denyRead` folders the HOST set itself, inside which `allowRead` counts (0.0.94, the ruling on #101):
   * an allow never re-opens a deny the person set (a settings file, their permission rules, the managed policy). Set by
   * the runtime's own wiring (`production-wiring.ts`: the host's config denies minus every one a settings source also
   * names); a settings file can't set it (`tightenOnlySandbox` drops it). Absent: no allow counts anywhere (fails
   * closed); a host calling `runCommand` itself passes the denies that are its own.
   *
   * A GLOB-shaped entry names one of the host's own pattern denies (the same string in `denyRead`; `hostGlobReadRegexes`): an `allowRead` entry inside (or equal to) a place it matches counts, so the host can deny
   * `<root>/**` and open its own subfolder. Host-only, with the same precedence in the sandbox's two forms and the file tools: the host's glob denies come first, its allows next, every other deny last (never
   * re-opened). An allow reached through a link whose folder is in a match is dropped; a link inside the allowed subpath that resolves into another match stays denied. Seatbelt matches a pattern at open time
   * (a sibling made after the command started is denied too, letter case folded as it matches); bubblewrap masks what the pattern matches when the command starts (its matches and the allow are decided ONCE, at spawn, by the walk's snapshot: a match made later is not masked: the
   * residual every glob deny has on Linux).
   */
  allowReadWithin?: string[];
  /**
   * Writes re-permitted inside a plain `denyWrite` folder (the mirror of `allowRead`/`allowReadWithin`): the plain `denyWrite` paths the HOST names here are the ones inside which an `allowWrite` entry counts. The
   * host's alone: a settings file's is dropped (`tightenOnlySandbox`), and one naming a path that is not itself in `denyWrite` is refused. With one precedence (`writeReopens`), on both OSes and in the file tools
   * (`hostCodePathAllowed`):
   *   - an `allowWrite` entry STRICTLY inside such a path is re-opened for what is inside it; the deepest rule wins, so a plain `denyWrite` nested in it closes its part again. An entry equal to the deny, one reached
   *     through a link inside the denied folder, one a pattern (glob) deny matches, or one inside a protected path counts for nothing, and the run's result says so (`RunCommandResult.writeNotReopened`);
   *   - the re-opened folder's CONTENTS are writable, never its own directory entry: it can't be renamed, removed or replaced, nor can its parents up to the denied path, nor any sibling, nor a new name beside it in
   *     the denied folder; a name made in the denied folder during the command stays refused (Linux: the denied folder is read-only and only the allowed folder is bound back writable);
   *   - an allow never re-opens a pattern deny, a protected path, a held name or the runtime's own carve-outs (settings, rules files); every plain deny around the root must be named, and one the person or the policy set (the session's floor) keeps it closed.
   *   - a root that stays closed is reported (`RunCommandResult.writeNotReopened`, `{ path, reason, code }`) with a `code` a host matches on: `denied-path-itself`, `floor`, `unnamed-deny`, `protected`, `pattern`, `link`, `missing` (`WriteNotReopenedCode`).
   *   - the runtime's default protections (`.git/config`, `.git/hooks`, shell start-up files, `.mcp.json`) are anchored at the working folder, so a re-opened root outside it has none of them, as for any write root outside the working folder: the machine that holds that folder judges changes to its own run-later places.
   */
  allowWriteWithin?: string[];
  denyRead?: string[];
  /**
   * Fix round 16, item 2: `sandbox.filesystem.allowGitConfig` in settings.json (default false) -- when
   * true, a sandboxed command may write `.git/config`. The ONE settings-facing door for
   * `SeatbeltProfileInput.allowGitConfigWrites`/`RunCommandOptions.allowGitConfigWrites`, which this
   * module and spawn.ts already had (round 15) but nothing set. Wired through
   * `tools/impl/{bash,monitor}.ts`'s own options-builders (each reads
   * `ctx.sandboxSettings.filesystem?.allowGitConfig` directly) -- `buildSeatbeltProfile` itself never
   * reads this field; it is CONSUMED at the caller boundary (spawn.ts's own `allowGitConfigWrites`
   * param), matching every other filesystem key's own "settings shape carries it, a caller resolves
   * it into the profile-builder's own dedicated param" pattern in this file.
   */
  allowGitConfig?: boolean;
  /**
   * The file tools (Write, Edit, NotebookEdit) write only inside the session's write roots -- the same set
   * its sandboxed commands may write (`computeWritableRoots`) -- unless the host's `canUseTool` allowed
   * this exact call and the approved name is the real file (no link on the way). Off by default; a
   * settings file may only turn it on. `tools/no-follow-write.ts` enforces it.
   */
  enforceWriteRootsInFileTools?: boolean;
  /**
   * While `enforceWriteRootsInFileTools` is on, a file with more than one hard link is refused (a hard link
   * is the one way to forge the roots check); `true` allows it. The host's alone: a settings file can't set it.
   */
  allowHardLinkWrites?: boolean;
}

// WS-12 §12 open question 1: v1 enforces a boolean network posture only (Seatbelt filters by
// socket class, not hostname) -- `allowedDomains`/`deniedDomains` are ACCEPTED by this type (the
// full CC-shaped schema, §2, MUST parse) but REJECTED at resolution time (resolveNetworkPosture,
// below) with a typed unsupported-capability error rather than silently flattened to a boolean.
// The index signature is what lets "local-binding policy, Unix socket policy, proxy ports" (§2's
// own parenthetical) parse without this type knowing their shapes; v1 does not enforce any of them
// (§12 open question 1's own "advertises boolean network control only").
export interface SandboxNetworkSettings {
  allowedDomains?: string[];
  deniedDomains?: string[];
  [key: string]: unknown;
}

import type { SandboxLauncher } from "./launcher.ts";
import { collapseUnwalked, UNWALKED_MASKS_PER_COMMAND, type WalkShortfall } from "./linux-bwrap.ts";
import { pruneSeatbeltProfile } from "./seatbelt-prune.ts";

export interface SandboxSettings {
  enabled?: boolean;
  autoAllowBashIfSandboxed?: boolean;
  excludedCommands?: string[];
  allowUnsandboxedCommands?: boolean;
  filesystem?: SandboxFilesystemSettings;
  network?: SandboxNetworkSettings;
  /** Close the paths to launchd for a sandboxed command (`LAUNCH_SERVICES_DENIES`); off by default. See
   *  `SeatbeltProfileInput.denyLaunchServices`. */
  denyLaunchServices?: boolean;
  /** Linux: the host already runs this process inside its own sandbox, so a sandboxed command runs as it is, under the
   *  host's (a sandbox of its own couldn't start inside it: no user namespaces there). Set only by a host that wraps
   *  (Clover's fence, lane C); never a way out, since the host's sandbox holds. Ignored on macOS. */
  hostFenced?: boolean;
  /** Linux: programs the HOST runs in front of bubblewrap (`outer`) and inside it before the shell (`inner`), and whether an
   *  inner one decides the command's Unix sockets (`unixSockets: "host"`). See `SandboxLauncher`. Set only by a host;
   *  never a way out: the sandbox still holds, and a stage that can't start refuses the run. Ignored on macOS. */
  launcher?: SandboxLauncher;
  /** macOS: folders inside which a sandboxed command may make and connect to Unix sockets (a browser's profile socket in its
   *  own scratch folder); the host passes them as data. Every other Unix socket stays refused. On Linux this is the host
   *  launcher's to decide (`launcher.unixSockets`) and the field is ignored. */
  unixSocketRoots?: string[];
  /** macOS: accept that `unixSocketRoots` only keeps a command from sockets it can't MOVE in. Seatbelt judges a socket by the current path of its file, so a command that can rename or link a socket
   *  from another folder it can write into a socket root reaches it there. Without this flag the run is refused unless every place the command can write outside the roots is on another disk than
   *  every socket root (a move across disks fails), and each socket root is the mount point of its own volume. The check runs at each spawn: if the volume is detached while a command runs, the mount point
   *  becomes a plain folder on the boot volume and a move-in works for the rest of that command, so the HOST must watch the volume and stop that session's commands that use socket roots. A run with this
   *  flag and socket roots says so in `RunCommandResult.unixSocketMovesInAccepted`. Ignored on Linux. */
  unixSocketRootsAllowMovesIn?: boolean;
}

/**
 * What `denyLaunchServices` closes (Clover F8, measured on macOS 26): a process the command has launchd start is
 * launchd's, not the command's, so nothing the host tracks stands for it. Denied: running `launchctl`, `open` and
 * `osascript`, and the LaunchServices, AppleEvents and job-submission services. git, bun, curl, python, clang and swift
 * run unchanged under it. A copied launchctl is killed by the system.
 *
 * THE RESIDUAL (accepted): a program speaking launchd's private protocol over the bootstrap port, which is how
 * launchctl itself talks to launchd. That connection has no service name for Seatbelt to deny. It needs no native
 * build: the calls are exported by libSystem, so Python ctypes or bun:ffi reach them as well.
 */
export const LAUNCH_SERVICES_DENIES = {
  exec: ["/bin/launchctl", "/usr/bin/open", "/usr/bin/osascript"],
  services: [
    "com.apple.coreservices.launchservicesd",
    "com.apple.lsd.mapdb",
    "com.apple.lsd.modifydb",
    "com.apple.xpc.smd",
    "com.apple.backgroundtaskmanagementagent",
    "com.apple.backgroundtaskmanagement.agent",
    "com.apple.coreservices.appleevents",
    "com.apple.coreservices.quarantine-resolver",
  ],
} as const;

// A reasonable, documented default for a session with no real configured SandboxSettings.
// N1 (fix wave, P3 close-out): STALE as of T8 -- "nothing upstream threads a real one through yet"
// was accurate when this module was first written; it no longer is. RuntimeConfig.sandbox
// (SandboxSettingsConfig, protocol/config.ts) and ToolExecutionContext.sandboxSettings
// (registry.ts) both exist, and engine.ts's own buildDefaultToolExecutor resolves
// `config.sandbox ?? DEFAULT_SANDBOX_SETTINGS` once per run -- this constant is now specifically
// the "session configured nothing" fallback, not a placeholder awaiting a real wire field. Sandbox
// ON, network denied, no exclusions -- the same safe posture Norma shipped as its own hardcoded
// default (`allowNetwork` defaulting false in agent/sandbox.ts).
export const DEFAULT_SANDBOX_SETTINGS: Readonly<SandboxSettings> = Object.freeze({ enabled: true });

// WS-12 §2/§12: "a config carrying domain lists is rejected with a typed unsupported-capability
// error rather than being flattened to a boolean." A named class (not a plain Error) so a caller
// can `instanceof` it specifically -- e.g. to map it onto a distinct tool-result posture rather
// than a generic execution failure.
/** What a typed `SandboxConfigError` refused, for a host to match on (the message is for people and may change): `unwalkable-read-pattern` a read deny regex that names no folder the Linux
 *  sandbox can walk (not `^/` and a literal path, or a top-level `|`) and that no `denyReadGlobEntries` entry pairs with one. */
export type SandboxConfigErrorCode = "unwalkable-read-pattern";
/** Where a Linux read pattern was searched only under writable roots, or why it could not be walked at all. */
export type DenyPatternWalkDetail =
  | { pattern: string; folder: null; why: "no-walkable-folder" }
  | { pattern: string; folder: string; why: "filesystem-root" | "unbounded-above-root" | "paired-folder-holds-root" };
export class SandboxConfigError extends Error {
  /** A refused read pattern has no walkable folder. */
  readonly denyPatternWalkDetails?: DenyPatternWalkDetail[];
  /** Set on the refusals a host can act on (`SandboxConfigErrorCode`); absent on the others. */
  readonly code?: SandboxConfigErrorCode;
  /** The patterns the refusal is about, as the caller passed them. */
  readonly patterns?: string[];
  constructor(message: string, detail?: { code: SandboxConfigErrorCode; patterns: string[] }) {
    super(message);
    this.name = "SandboxConfigError";
    if (detail !== undefined) {
      this.code = detail.code;
      this.patterns = [...detail.patterns];
      this.denyPatternWalkDetails = detail.patterns.map(pattern => ({ pattern, folder: null, why: "no-walkable-folder" }));
    }
  }
}

// Resolves §2's `network` config to the boolean posture the Seatbelt profile can actually enforce
// (§5.1: "network denied unless the effective config allows it"). Judgment call, flagged per this
// module's own header: the printed §2 sketch has no explicit "allow all" field on the `network`
// object (only domain lists, which are rejected, plus an open index signature for knobs v1 does not
// implement) -- with no real producer of SandboxSettings anywhere in this phase to observe, this
// resolves conservatively (fails CLOSED) for every shape except "no network config at all," which
// is also closed. The enforcement PROOF this spec actually requires ("network boolean posture...
// fully enforced," WS-12 §2 table) lives one level down, in `buildSeatbeltProfile`'s own
// `allowNetwork: boolean` parameter (tested directly against real sandbox-exec via a loopback probe
// in spawn.test.ts/deny.darwin.test.ts) -- this function is this module's own best-effort mapping
// from the pinned config shape to that boolean, not itself a pinned contract. A future WS-17
// differential capture that pins a real "allow" trigger on this object is a one-line change here.
export function resolveNetworkPosture(network: SandboxNetworkSettings | undefined): boolean {
  if (network === undefined) return false;
  if (network.allowedDomains !== undefined || network.deniedDomains !== undefined) {
    throw new SandboxConfigError(
      "sandbox.network.allowedDomains/deniedDomains are not supported in v1 (WS-12 §2, §12 open question 1): " +
        "Seatbelt filters by socket class, not hostname, and Winter has no filtering proxy yet. " +
        "Configure a plain allow-all/deny-all network posture instead of a domain list.",
    );
  }
  // Capture-pending (R3-6 precedent): an object with only unmodeled knobs (local-binding policy,
  // Unix socket policy, proxy ports) resolves to DENY rather than a guessed ALLOW -- see this
  // function's own header.
  return false;
}

// ---------------------------------------------------------------------------------------------
// SBPL escaping helpers (verbatim port of Norma's sbplString/sbplRegexLiteral)
// ---------------------------------------------------------------------------------------------

/** Escape a path for embedding inside an SBPL double-quoted string literal. */
function sbplString(p: string): string {
  return p.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * Escape a literal path as regex SOURCE text (every regex metacharacter backslashed), for splicing into
 * a hand-built regex. It does nothing about the SBPL string delimiter: that is `regexClause`'s job, the
 * one place regex source becomes SBPL text.
 */
function sbplRegexLiteral(p: string): string {
  return p.replace(/[\\^$.|?*+()[\]{}]/g, "\\$&");
}

/**
 * Render regex SOURCE as an SBPL `(regex ...)` filter that hands Seatbelt's regex engine exactly that
 * source. Every regex this module emits goes through here.
 *
 * Two spellings, chosen per source:
 *   - `(regex #"<source>")` -- the raw literal, used whenever it can hold the source. Seatbelt reads
 *     `#"..."` RAW: no escape is processed and the literal ends at the FIRST `"`. So it can never hold
 *     a `"`, and `\"` inside it is not an escaped quote (the old spelling; measured with real
 *     `sandbox-exec`: the literal ends at that quote and the whole profile fails to load, exit 65 --
 *     every sandboxed command in a working directory whose path holds a `"` failed that way).
 *   - `(regex "<sbplString(source)>")` -- the plain string, used when the source holds a `"` or ends
 *     with a backslash. Seatbelt unescapes a plain string (`\\` -> `\`, `\"` -> `"`) before compiling
 *     it, so doubling every backslash and escaping every quote delivers the source unchanged (measured:
 *     `(regex "^/x/a\"b\\.c$")` denies `/x/a"b.c` and not `/x/a"bxc`). A trailing backslash takes this
 *     form too, so no raw literal ever ends in `\"`, which the violations tagger
 *     (`tagSeatbeltDenials`) refuses to read.
 * Not used, also measured: Seatbelt's regex dialect has no `\x22` or `\042` escape (each matches its
 * letters and digits literally), and `[\x22]` is the class of `\`, `x` and `2` -- it never matches `"`.
 *
 * A source with neither character keeps the raw spelling, so every such profile is byte-identical to
 * what this module emitted before.
 */
function regexClause(source: string): string {
  return /"|\\$/.test(source) ? `(regex "${sbplString(source)}")` : `(regex #"${source}")`;
}

// realpath a path if it exists (canonicalizes macOS /tmp and /var symlinks); fall through to the
// raw path otherwise -- WS-12 §5.2 "graceful fall-through" is a MUST, so this catches EVERY error
// (not just ENOENT: `resolveRealTarget` itself re-throws a non-ENOENT failure encountered mid-walk,
// e.g. EACCES on an intermediate ancestor -- see that function's own header) rather than letting one
// odd root crash profile generation for an entire session. `resolveRealTarget` (permissions/paths.ts,
// Task 4/WS-07) is REUSED rather than re-implemented: it is strictly better than Norma's own
// `canon()` for a not-yet-existing path (it walks up to the nearest existing ancestor and
// canonicalizes THAT, instead of giving up the moment the full path doesn't exist outright) --
// exactly the "macOS /tmp and /var are symlinks; un-canonicalized rules silently miss" case WS-12
// §5.2 calls out.
export function canonicalizePath(p: string): string {
  try {
    return resolveRealTarget(p);
  } catch {
    return p;
  }
}
// Local alias -- keeps every call site below exactly as short as Norma's original `canon(...)`
// while the export above gives spawn.ts (the darwin-temp-dir resolver) the SAME graceful-fallback
// canonicalization, rather than a second, independently-maintained copy.
const canon = canonicalizePath;

// Clause renderers shared by the blocks below.
const subpathClause = (p: string): string => `(subpath "${sbplString(p)}")`;
const literalClause = (p: string): string => `(literal "${sbplString(p)}")`;

/**
 * Collects clauses for one multi-line block, keeping each distinct clause once at the position it was
 * first added, and renders them under a header: two-space indented lines, the closing `)` on the last
 * one. An empty collection renders as "" so the caller's slot is left blank.
 */
/** The most filters one rule of a drawn profile holds (`ClauseBlock.render`): Seatbelt's compiler refuses one rule of about 16,000 ("profile compilation failed"). */
export const SEATBELT_RULE_FILTERS_MAX = 1000;
/**
 * The most path filters (`subpath`, `literal`, `regex`) a drawn profile holds (`fitSeatbeltProfile`). Seatbelt's compiler has limits of its own past this order of
 * size (measured on macOS 15: 8,000 literal filters fail with "data object length ... exceeds maximum (65535)"; a rule of 16,000 with "profile compilation
 * failed"), and the compile time grows faster than the filter count (about 2 s at 2,000 filters, many more past it), paid by every command.
 */
export const SEATBELT_PATH_FILTERS_BUDGET = 6000;

/** How many path filters a profile holds (`SEATBELT_PATH_FILTERS_BUDGET`). */
export function seatbeltPathFilterCount(profile: string): number {
  return (profile.match(/\((subpath|literal|regex|path) /g) ?? []).length;
}

class ClauseBlock {
  private readonly seen = new Set<string>();
  private readonly clauses: string[] = [];

  add(clause: string): void {
    if (this.seen.has(clause)) return;
    this.seen.add(clause);
    this.clauses.push(clause);
  }

  render(header: string): string {
    if (this.clauses.length === 0) return "";
    // Past `SEATBELT_RULE_FILTERS_MAX` filters, several rules with the same header, one after another: the union of their filters, as one rule
    // would be (no rule between them), and each small enough for Seatbelt's compiler, which refuses a rule of many thousands of filters.
    const rules: string[] = [];
    for (let at = 0; at < this.clauses.length; at += SEATBELT_RULE_FILTERS_MAX) {
      const lines = this.clauses.slice(at, at + SEATBELT_RULE_FILTERS_MAX).map((c) => `  ${c}`);
      lines[lines.length - 1] += ")";
      rules.push([header, ...lines].join("\n"));
    }
    return rules.join("\n");
  }
}

/** Every symbolic link met while resolving `path` (each hop of each chain, a middle hop included), each spelled as Seatbelt judges a link's own entry: its parent folder resolved, its
 *  own name as it is. A missing component is taken as written; at most 40 hops (a loop ends there). */
export function linkHopsOf(path: string): string[] {
  const hops: string[] = [];
  let rest = normalize(path).split("/").filter((c) => c !== "");
  let at = "/";
  for (let n = 0; rest.length > 0;) {
    const name = rest.shift()!;
    if (name === ".") continue;
    if (name === "..") { at = dirname(at); continue; }
    const next = at === "/" ? `/${name}` : `${at}/${name}`;
    let target: string | undefined;
    try { if (lstatSync(next).isSymbolicLink()) target = readlinkSync(next); } catch { /* missing or unreadable: as written */ }
    if (target === undefined) { at = next; continue; }
    hops.push(next);
    if (++n > 40) break;
    rest = [...target.split("/").filter((c) => c !== ""), ...rest];
    if (target.startsWith("/")) at = "/";
  }
  return hops;
}

/** A deny written through a link: the places a command must not remove or replace so the deny stays where it is: each level of the written path (the path and every folder above it), each
 *  spelled with its parent resolved as Seatbelt judges an entry, every link met resolving it (`linkHopsOf`: each hop of a chain), and every folder above each of those up to `/`, as
 *  Seatbelt sees it (the real folder that holds a hop: renamed away, the chain would resolve elsewhere at the next spawn). Nothing when the path is its own real path (`canonical`). */
function writtenSpellingPins(entry: string, canonical: string): string[] {
  const written = normalize(entry).replace(/\/+$/, "") || "/";
  if (written === canonical || !written.startsWith("/")) return [];
  const levels = [written, ...ancestorDirectoriesOf(written)].map((x) => { const parent = canon(dirname(x)); return parent === "/" ? `/${basename(x)}` : `${parent}/${basename(x)}`; });
  const places = [...levels, ...linkHopsOf(written)];
  return [...new Set([...places, ...places.flatMap((p) => ancestorDirectoriesOf(p))])];
}

/** The written folder of each pattern deny that is reached through a link (`realPrefixTwin`), and every folder above it: the places a link on the way sits, which the profile keeps in place. */
function linkedAnchorPins(regexes: readonly string[]): string[] {
  const out = new Set<string>();
  for (const r of regexes) {
    const literal = regexLiteralPath(r)?.path;
    if (literal === undefined || literal === "") continue;
    for (const p of writtenSpellingPins(literal, canon(literal))) out.add(p);
  }
  return [...out];
}

/** Fix round 12: the ancestor-rename fence -- denies create/unlink of each denied path and of every directory above it. `pins`: further
 *  places kept in place the same way (`linkedAnchorPins`). */
function buildAncestorRenameBypassBlock(plainDenyPaths: readonly string[], globFixedPrefixes: readonly string[], pins: readonly string[] = [], compact?: { roots: readonly string[]; tempDir?: string; read?: true }): string {
  const block = new ClauseBlock();
  // `compact.read` (the read side's block, `fitSeatbeltProfile`): the same rule, with what differs on that side. This block comes BEFORE the write
  // roots' re-permit (`buildReadDenyWritePermitBlock`: create and remove allowed in every write root, the same two operations named, so a later rule
  // of the same class), which decides every path inside a root whatever this block says there; it is kept there all the same. No earlier rule
  // holds a read-denied path's own create and remove, so its own subpath is kept wherever it can decide: inside a root, on an entry of the
  // per-user temp folder or under `/dev`, or holding a root, the temp folder or `/dev`. Paths are compared without letter case, which only keeps more
  // (a filter on another case's spelling of a root's path stays). Outside all of these the read side's filters decide nothing either: `(deny default)` refuses creating and removing.
  // `compact` (the write side of a profile past `SEATBELT_PATH_FILTERS_BUDGET`, `fitSeatbeltProfile`): the filters that decide nothing are left out. Seatbelt
  // takes the LAST rule that matches; a deny filter here decides only where no later rule matches, and then, without it, the last EARLIER rule that matches
  // decides instead. So, with the same verdict for every path:
  //  - a plain denied path's own subpath: its own rule earlier (`denyWriteRules`, `file-write*` and both of this rule's operations, the same path) is
  //    followed by deny rules only up to here, so it denies the same;
  //  - an enclosing directory outside every write root that no allow names at all: not a write root's, not the per-user temp folder's own entries
  //    (`allowDarwinTempFiles`, a later rule, which Seatbelt's guard against renaming a folder that holds a denied path does not override), and not
  //    under `/dev` (`file-write-data` on a few devices): `(deny default)` and the earlier denies decide the same.
  // The written spellings' pins are kept whole.
  const fold = compact?.read === true ? (p: string): string => p.toLowerCase() : (p: string): string => p;
  const temp = compact?.tempDir !== undefined ? fold(canon(compact.tempDir).replace(/\/+$/, "")) : undefined;
  const roots = (compact?.roots ?? []).map(fold);
  const insideARoot = (written: string): boolean => {
    if (compact === undefined) return true;
    const p = fold(written);
    return roots.some((r) => p === r || p.startsWith(r === "/" ? "/" : `${r}/`)) || (temp !== undefined && dirname(p) === temp) || p === "/dev" || p.startsWith("/dev/");
  };
  // The read side: a path that holds a root (the Unix socket roots among them), the per-user temp folder or `/dev` (its subpath matches what
  // they allow, and a rename of a folder holding it is checked against it).
  const holdsAllowed = (written: string): boolean => {
    const p = fold(written);
    const holds = (place: string): boolean => p === "/" || place === p || place.startsWith(`${p}/`);
    return roots.some(holds) || (temp !== undefined && holds(temp)) || holds("/dev");
  };
  // A plain denied path: the path itself (and everything below it), then each enclosing directory.
  for (const entry of plainDenyPaths) {
    const path = canon(entry);
    if (compact === undefined || (compact.read === true && (insideARoot(path) || holdsAllowed(path)))) block.add(subpathClause(path));
    for (const dir of ancestorDirectoriesOf(path)) if (insideARoot(dir)) block.add(literalClause(dir));
    // Written through a link: the written spelling's own entries too (a link on it is pinned: it can't be removed or replaced, so
    // the deny, resolved again at the next spawn, stays where it is).
    for (const dir of writtenSpellingPins(entry, path)) block.add(literalClause(dir));
  }
  // A glob's fixed prefix arrives as the caller resolved it (a link other than macOS's `/tmp` and `/var` kept as written,
  // `canonicalizeGlobFixedPrefix`): the prefix directory itself, then each enclosing directory, on that spelling and on the real one.
  for (const prefix of globFixedPrefixes) {
    const real = canon(prefix);
    for (const spelled of real === (normalize(prefix).replace(/\/+$/, "") || "/") ? [prefix] : [prefix, real]) {
      if (insideARoot(spelled)) block.add(literalClause(spelled));
      for (const dir of ancestorDirectoriesOf(spelled)) if (insideARoot(dir)) block.add(literalClause(dir));
    }
    for (const pin of writtenSpellingPins(prefix, real)) block.add(literalClause(pin));
  }
  for (const p of pins) block.add(literalClause(p));
  return block.render("(deny file-write-unlink file-write-create");
}

/**
 * The plain write denies a profile needs to hold (`kept`), and the folders to keep in place for the ones it doesn't (`pins`). A write deny decides
 * only where some rule allows a write: inside or above a write root (the roots' allows; `places` also takes the Unix socket roots), at or above
 * `/dev` (`file-write-data` on a few devices), and the per-user temp folder's own entries (a later rule allows them). Every other write deny names
 * a place `(deny default)` already refuses, so it is left out of the profile: Seatbelt compiles each filter on every command. A deny left out
 * that lies below an entry of the per-user temp folder pins that entry instead (create and remove denied), so the entry stays in place as the
 * deny kept it (Seatbelt refuses to rename a folder that holds a denied path). Compared without case (macOS volumes are case-insensitive): a
 * spelling that only might be inside a root is kept.
 */
export function writeDeniesThatDecide(denies: readonly string[], places: readonly string[], darwinUserTempDir?: string): { kept: string[]; pins: string[] } {
  const fold = (p: string): string => p.toLowerCase();
  const within = (p: string, r: string): boolean => p === r || r === "/" || p.startsWith(`${r}/`);
  const at = places.map((r) => fold(r.replace(/\/+$/, "") || "/"));
  const temp = darwinUserTempDir !== undefined ? fold(canon(darwinUserTempDir).replace(/\/+$/, "") || "/") : undefined;
  const kept: string[] = [];
  const pins = new Set<string>();
  for (const d of denies) {
    const real = canon(d);
    const c = fold(real);
    const decides = at.some((r) => within(c, r) || within(r, c))
      || within(c, "/dev") || within("/dev", c)
      || (temp !== undefined && (within(temp, c) || dirname(c) === temp));
    if (decides) {
      kept.push(d);
      continue;
    }
    // Written through a link: the written spelling's links stay pinned, as the deny's own block entries pinned them.
    for (const pin of writtenSpellingPins(d, real)) pins.add(pin);
    // Below an entry of the per-user temp folder: that entry is kept in place instead.
    if (temp !== undefined && c.startsWith(`${temp}/`)) pins.add(real.slice(0, temp.length + 1 + c.slice(temp.length + 1).split("/")[0]!.length));
  }
  return { kept, pins: [...pins] };
}

/** Fix round 14: re-allows create/unlink inside every write root, after the read-side fence. */
function buildReadDenyWritePermitBlock(writableRoots: readonly string[]): string {
  const block = new ClauseBlock();
  for (const root of writableRoots) block.add(subpathClause(root));
  return block.render("(allow file-write-unlink file-write-create");
}

// Not emitted, deliberately: a blanket `(allow file-read-metadata (vnode-type DIRECTORY))` for sessions
// with read denies. It would not close any gap this profile has (the `touch`/`cp` case
// `WRITE_OPS_SURVIVING_READ_DENY_REPERMIT`'s header discusses concerns a denied FILE's own metadata),
// and widening what metadata reads reach on a read-denied session is a security-relevant change that
// needs its own ruling.

/** The runtime's image working directory under the winter/store home (tools/image-prep.ts) -- write-denied to the shell. */
export const IMAGE_PREP_DIRNAME = "image-prep";

/**
 * Fix round 14 (Winter hardening, found with real `sandbox-exec` runs while adding
 * `buildReadDenyWritePermitBlock`): that block is a blanket
 * `(allow file-write-unlink file-write-create (subpath <every write root>))`. Seatbelt gives a clause
 * that names `file-write-unlink`/`file-write-create` EXPLICITLY priority over one that reaches those
 * operations only through the `file-write*` wildcard, whichever comes first or last in the file -- so an
 * EARLIER explicit allow is not overridden by a LATER `(deny file-write* ...)` for the same target.
 *
 * Every Winter write-protection floor that used only the `file-write*` wildcard was therefore punched
 * through for CREATE and UNLINK/RENAME (never for `file-write-data`, `file-write-mode`, etc., which the
 * re-permit does not name): the control-plane carve-outs (WS-12 §5.2's "the seatbelt is the only
 * enforcement point left" floor -- measured: `mkdir -p .winter && echo '{}' > .winter/permissions.local.json`
 * and `rm .winter/settings.json` both SUCCEEDED against the unpatched profile), the checkpoint/backup
 * store write-deny (T8 rider 25), and a GLOB-shaped `denyWrite` entry (a plain `denyWritePaths` entry
 * was already safe: the write-side ancestor-rename fence names it explicitly; the fence's glob half only
 * names the fixed-prefix DIRECTORY, never the glob-matched files).
 *
 * The fix, verified against real `sandbox-exec` (a `(deny file-write* file-write-unlink
 * file-write-create (regex ...))` clause DOES win back the CREATE it needs): every one of those floors
 * names `file-write-unlink`/`file-write-create` EXPLICITLY alongside the `file-write*` wildcard -- this
 * constant is that shared operation list. The keep-in-place block (`buildReadDenyKeepInPlaceBlock`)
 * already names `file-write-unlink` explicitly and never `create` (it must allow creating a read-denied
 * path's name, only not removing an existing one), so it is not in the affected set.
 */
const WRITE_OPS_SURVIVING_READ_DENY_REPERMIT = "file-write* file-write-unlink file-write-create";

/**
 * Fix round 15: the default write protections. A sandboxed Bash command must not be able to plant
 * something that runs again OUTSIDE the sandbox on a later turn -- a git hook, `core.fsmonitor` in
 * `.git/config`, an `.mcp.json` server, a shell rc file -- so these entries are denied unconditionally,
 * with no opt-in flag to forget (`.git/config` alone can be exempted, `allowGitConfigWrites`).
 *
 * Nine bare shell/git/MCP config filenames. Spelled in one case here, but Seatbelt matches every path
 * filter case-insensitively ("SEATBELT PATH MATCHING IGNORES CASE", below), so `.ZSHRC` is denied too -- on
 * a case-sensitive volume that over-denies a distinct file of that spelling, the safe direction.
 */
const DEFAULT_PROTECTED_FILES = [".gitconfig", ".gitmodules", ".bashrc", ".bash_profile", ".zshrc", ".zprofile", ".profile", ".ripgreprc", ".mcp.json"] as const;

/**
 * Editor and agent folders protected recursively. `.claude/commands`/`.claude/agents` keep claude's
 * literal spelling (blocking writes into a repo's `.claude/` is harmless, and WS-21 wants that dir
 * untouched anyway); the brand's own `<projectDir>` equivalents are covered separately
 * (`PROJECT_DIR_PROTECTED_KINDS`), never substituted for this spelling, so a rebranded product's dot-dir
 * is covered too.
 */
const DEFAULT_PROTECTED_DIRS = [".vscode", ".idea", ".claude/commands", ".claude/agents"] as const;

/**
 * The directories under the brand's own `projectDirName` that are protected the same way:
 * `commands`/`agents` (round 15, the counterpart of `.claude/commands`/`.claude/agents`) and, fix round
 * 17 (R.3 C-1 part 2b, spec §7.2), `skills`/`rules`/`output-styles` -- the trusted project's
 * `<projectDir>/{skills,commands,rules,output-styles}/**` load into every future session.
 */
const PROJECT_DIR_PROTECTED_KINDS = ["commands", "agents", "skills", "rules", "output-styles"] as const;

/** Fix rounds 15-17: the default write protections, anchored at cwd (plain and any-depth forms, plus their ancestor-rename fence). */
function buildDefaultWriteProtectionBlock(cwd: string, brand: SandboxBrand, allowGitConfigWrites: boolean): string {
  const proj = brand.projectDirName;
  // Each protected entry is a path relative to cwd; a directory entry also covers everything below it.
  const entries: { rel: string; isDir: boolean }[] = [
    ...DEFAULT_PROTECTED_FILES.map((rel) => ({ rel, isDir: false })),
    { rel: `${proj}/mcp.json`, isDir: false },
    ...DEFAULT_PROTECTED_DIRS.map((rel) => ({ rel, isDir: true })),
    ...PROJECT_DIR_PROTECTED_KINDS.map((kind) => ({ rel: `${proj}/${kind}`, isDir: true })),
    { rel: ".git/hooks", isDir: true },
    ...(allowGitConfigWrites ? [] : [{ rel: ".git/config", isDir: false }]),
  ];

  const plainPaths = entries.map((e) => join(cwd, e.rel));
  // The any-depth form: the same name anywhere under cwd (a nested repository, a sub-project).
  // A working folder spelled through a link: each also on its real path (`withRealPrefixTwins`), as every pattern deny is.
  const regexSources = withRealPrefixTwins(entries.map((e) => {
    const anyDepth = join(cwd, "**", e.rel);
    return recursiveGlobToSbplRegexSource(e.isDir ? `${anyDepth}/**` : anyDepth);
  }));

  const lines = [
    ...plainPaths.map((p) => `(deny ${WRITE_OPS_SURVIVING_READ_DENY_REPERMIT} ${subpathClause(canon(p))})`),
    ...regexSources.map((r) => `(deny ${WRITE_OPS_SURVIVING_READ_DENY_REPERMIT} ${regexClause(r)})`),
    buildAncestorRenameBypassBlock(plainPaths, []),
  ];
  return lines.join("\n");
}

/** True when `candidate` lies strictly inside `root` (equality excluded). */
function isProperDescendantOf(candidate: string, root: string): boolean {
  if (root === "/") return candidate !== "/" && candidate.startsWith("/");
  return candidate !== root && candidate.startsWith(`${root}/`);
}

/**
 * Wraps a base clause so it does not apply inside any of the carve-out directories (write roots nested
 * inside a denied path stay fully usable). No carve-outs leaves the base clause unchanged.
 */
function withCarveOuts(base: string, carveOuts: readonly string[]): string {
  if (carveOuts.length === 0) return base;
  const exclusions = carveOuts.map((x) => `(require-not ${subpathClause(x)})`).join(" ");
  return `(require-all ${base} ${exclusions})`;
}

/** Fix round 13: denies unlinking (and so renaming away) read-denied paths that sit inside a write root. `pins`: further places kept in
 *  place the same way when inside a root (`linkedAnchorPins`; an unlink-only deny also refuses a rename over the place, measured). */
function buildReadDenyKeepInPlaceBlock(plainDenyReadPaths: readonly string[], globDenyReadEntries: readonly GlobDenyEntry[], writableRoots: readonly string[], pins: readonly string[] = [], caseSensitiveRoots: readonly string[] = []): string {
  if (writableRoots.length === 0) return "";
  // On the default case-insensitive volume, case folded, as the file system and Seatbelt both match a path: a deny written in another case than the folder's own
  // (`.../APP/secrets` for `.../app`) names the same place and keeps its pins inside the root. On a case-sensitive volume (`caseSensitiveWriteRoots`) such a spelling
  // names a different path: compared as written, never folded onto the root.
  const sensitive = new Set(caseSensitiveRoots);
  const insideSomeRoot = (p: string): boolean => writableRoots.some((root) => (sensitive.has(root) ? isProperDescendantOf(p, root) : isProperDescendantOf(p.toLowerCase(), root.toLowerCase())));
  const block = new ClauseBlock();
  for (const p of pins) if (insideSomeRoot(p)) block.add(literalClause(p));

  for (const entry of plainDenyReadPaths) {
    const path = canon(entry);
    // Written through a link inside a root: that spelling's own entries are kept in place too (the link can't be removed or replaced
    // by a command, so the deny, resolved again at the next spawn, can't be moved elsewhere), whether or not the real path is in a root.
    for (const dir of writtenSpellingPins(entry, path)) if (insideSomeRoot(dir)) block.add(literalClause(dir));
    if (!insideSomeRoot(path)) continue;
    const nestedRoots = writableRoots.filter((root) => isProperDescendantOf(root, path));
    block.add(withCarveOuts(subpathClause(path), nestedRoots));
    for (const dir of ancestorDirectoriesOf(path)) {
      if (insideSomeRoot(dir)) block.add(literalClause(dir));
    }
  }

  // Each glob entry, then its twin on the real path of its folder (`realPrefixTwin`), with that real folder as its prefix: the written one keeps its link in place, the twin its real matches.
  const entries = globDenyReadEntries.flatMap((e) => {
    const twin = realPrefixTwin(e.regex);
    return twin === undefined ? [e] : [e, { regex: twin, fixedPrefix: e.fixedPrefix === "/" ? "/" : canon(e.fixedPrefix) }];
  });
  for (const { regex, fixedPrefix } of entries) {
    const prefix = fixedPrefix;
    // Its prefix written through a link (an outer link above the root as well): each link on it inside a root, and each level there, spelled as Seatbelt judges it, stays in place.
    if (prefix !== "/") for (const pin of writtenSpellingPins(prefix, canon(prefix))) if (insideSomeRoot(pin)) block.add(literalClause(pin));
    const relates = writableRoots.some((root) => prefix === root || isProperDescendantOf(prefix, root) || isProperDescendantOf(root, prefix));
    if (!relates) continue;
    // Only compiled for an entry that relates to a root; an invalid pattern propagates its SyntaxError.
    const compiled = new RegExp(regex);
    const matchedRoots = writableRoots.filter((root) => compiled.test(root));
    block.add(withCarveOuts(regexClause(regex), matchedRoots));
    if (prefix !== "/") {
      for (const dir of [prefix, ...ancestorDirectoriesOf(prefix)]) {
        if (insideSomeRoot(dir)) block.add(literalClause(dir));
      }
    }
  }

  return block.render("(deny file-write-unlink");
}

// ---------------------------------------------------------------------------------------------
// Control-plane file denies (WS-12 §5.2, carried verbatim, Winter-renamed)
// ---------------------------------------------------------------------------------------------

const CONTROL_PLANE_FILES = ["permissions.local.json", "settings.json", "settings.local.json"] as const;

// SEATBELT PATH MATCHING IGNORES CASE -- measured with real `sandbox-exec` on macOS 26 (2026-10-20):
//
// EVERY path filter -- `(regex ...)`, `(literal ...)` and `(subpath ...)` -- matches IGNORING CASE, on a
// case-insensitive volume AND on a case-sensitive one. A deny on `.../ab` refuses a write to `.../AB`;
// on a case-sensitive APFS volume holding two DISTINCT directories `dd` and `DD`, a `(subpath ".../dd")`
// deny refuses a write into `DD` too. So a deny written in one case already covers every case variant:
// it over-matches on a case-sensitive volume, which for a deny is the safe direction. (The ALLOW side
// over-matches the same way -- a write root also admits its case-variant siblings on a case-sensitive
// volume; that is a separate, open issue.) `(?i)` is not supported at all: a regex starting with it
// makes the whole profile fail to load (exit 65).
//
// The per-character case-folding classes below (`[Ww][Ii]...`) are therefore redundant for matching --
// they predate this measurement (the Norma original concluded a case-exact regex would miss
// `.WINTER/Settings.json`) -- but harmless, and kept so the profile text stays unchanged and does not
// depend on Seatbelt keeping this behaviour. Three SEPARATE regexes, never merged by alternation (WS-12
// §5.2: "never merged by alternation -- only the per-character-class form is verified").

/**
 * P7a fix r1 (Important-1): render ONE brand token as a case-insensitive, regex-escaped SBPL literal.
 *
 * The three any-depth control-plane regexes below used to hard-code `[Ww][Ii][Nn][Tt][Ee][Rr]` while
 * the per-root LITERAL denies beside them already derived from `brand.projectDirName`. WS-12 §5.2
 * names those regexes as the closure for the nested-store hole -- a broad writable parent makes
 * `<parent>/proj/<dot-dir>/settings.json` writable with no literal deny for it -- and §5.2 also
 * records that the seatbelt is the ONLY enforcement point left for a bash-invoked write to the
 * permission control plane. Hard-coded, they fenced a directory a reuser's product never reads while
 * leaving the reuser's own control plane open to `echo x > <root>/<nested>/.acme/settings.json`.
 *
 * ESCAPE FIRST, FOLD SECOND, per character: a letter becomes `[Xx]`, and everything else is escaped
 * exactly as `sbplRegexLiteral` escapes it (the brand grammar admits `-` and, for a dot-dir, the
 * leading `.` -- which MUST be escaped or it matches any character). Applied to Winter's own dot-dir
 * it renders `\.[Ww][Ii][Nn][Tt][Ee][Rr]`, exactly what the constant it replaces spelled, so
 * the rendered profile is unchanged under `WINTER_BRAND` (a test diffs the whole profile text).
 *
 * Exported so the deny suite can assert the rendering directly rather than by reading the profile.
 */
export function caseFoldSegment(segment: string): string {
  let out = "";
  for (const ch of segment) {
    if (/[A-Za-z]/.test(ch)) out += `[${ch.toUpperCase()}${ch.toLowerCase()}]`;
    else out += sbplRegexLiteral(ch);
  }
  return out;
}

const PERMISSIONS_CF = "[Pp][Ee][Rr][Mm][Ii][Ss][Ss][Ii][Oo][Nn][Ss]";
const SETTINGS_CF = "[Ss][Ee][Tt][Tt][Ii][Nn][Gg][Ss]";
const LOCAL_CF = "[Ll][Oo][Cc][Aa][Ll]";
const JSON_CF = "[Jj][Ss][Oo][Nn]";

/**
 * The three control-plane regexes for ONE dot-dir name (P7a fix r1). A function, not a constant,
 * because the segment is `brand.projectDirName` / `brand.homeDirName` and both arrive per session.
 *
 * STILL THREE SEPARATE REGEXES, never merged by alternation -- WS-12 §5.2 is categorical about that
 * and only the per-character-class form is verified against real `sandbox-exec`.
 */
function controlPlaneRegexes(dotDir: string): { rules: string; settings: string; settingsLocal: string } {
  const dir = caseFoldSegment(dotDir);
  return {
    rules: String.raw`/${dir}/${PERMISSIONS_CF}\.${LOCAL_CF}\.${JSON_CF}$`,
    settings: String.raw`/${dir}/${SETTINGS_CF}\.${JSON_CF}$`,
    settingsLocal: String.raw`/${dir}/${SETTINGS_CF}\.${LOCAL_CF}\.${JSON_CF}$`,
  };
}
// Phase 6 Task 3 (R6-7's P4-M MUST): the provider-state sidecar filename, case-folded per character
// like the control-plane regexes above -- redundant for matching (Seatbelt ignores case in every path
// filter, "SEATBELT PATH MATCHING IGNORES CASE" above), kept so `Sess-1.Provider-State.JSONL` stays covered
// even if that ever changes.
const PROVIDER_CF = "[Pp][Rr][Oo][Vv][Ii][Dd][Ee][Rr]";
const STATE_CF = "[Ss][Tt][Aa][Tt][Ee]";
const JSONL_CF = "[Jj][Ss][Oo][Nn][Ll]";
const PROJECTS_CF = "[Pp][Rr][Oo][Jj][Ee][Cc][Tt][Ss]";
// ANCHORED AT THE PROJECTS ROOT, never at the filename globally: a user's own
// `~/notes/foo.provider-state.jsonl` is their file, and a bare-suffix regex would deny reading it.
// `<projectsRoot>` is interpolated per call because it depends on the resolved winter root.
// The `projects` SEGMENT is case-folded too, for the same reason the filename is: this rule owns
// that segment in both anchors. The root prefix above it is left exactly as resolved -- identical
// posture to the run-dir and backups denies in this file, which anchor on the resolved path verbatim
// (Seatbelt matches that prefix ignoring case anyway).
const providerStateReadDenyRegex = (winterRootRegexSafe: string): string =>
  String.raw`^${winterRootRegexSafe}/${PROJECTS_CF}/.*\.${PROVIDER_CF}-${STATE_CF}\.${JSONL_CF}$`;

/**
 * Fix round 17 (R.3 I-2, a WS-21 regression): the SDK's own write floor on its OWN homes.
 *
 * `00717d9` moved the default home to `~/<homeDirName>/sdk` (`resolveWinterHome`, WS-21 §6.3 item 8),
 * and under the router `winterHome` is the per-run folder and `storeHome` the shared home. Neither is
 * a folder NAMED `<homeDirName>`, so the per-root control-plane literals (`<root>/<projectDir>/<file>`)
 * and the any-depth control-plane regexes (`/<dot-dir>/settings.json$`) never reach a settings file
 * directly under them, and nothing named the global config file at all. Measured by the R.3 reviewer
 * with cwd = home and no host deny list: `<home>/<homeDirName>/settings.json` blocked, but
 * `<home>/<homeDirName>/sdk/settings.json` and `<home>/<homeDirName>/sdk/<globalConfigFile>` WRITTEN
 * by a sandboxed command. Under the daemon both are already in its `sandboxConfigFor` deny list; this
 * is the floor for a standalone run or a third-party host, which have no such list.
 *
 * For each of `winterHome` and `storeHome` (canonicalized, deduped when they are the same directory):
 * `(literal …)` denies on `settings.json`, `settings.local.json` and the global config file
 * (`globalConfigFileName(brand)`, `<homeDirName>.json`: claude's `.claude.json` in shape, spec §6.3
 * item 3), and `(subpath …)` denies on `agents/` and `plugins/` -- the self-grant surface spec §7.1's
 * write table lists for the home. Every clause uses `WRITE_OPS_SURVIVING_READ_DENY_REPERMIT`, so round
 * 14's read-deny re-permit cannot punch through it (that constant's own header). Winter's own floor:
 * claude's config dir is outside its sandbox's write roots unless a user makes it one; this is
 * Winter's standing "the seatbelt is the only enforcement point left for a shell-invoked write to the
 * control plane" floor (WS-12 §5.2), carried onto the homes WS-21 introduced.
 */
function buildHomeSelfGrantFloor(anchors: readonly (string | undefined)[], brand: SandboxBrand): string {
  const roots = [...new Set(anchors.filter((a): a is string => a !== undefined && a.length > 0).map(canon))];
  const files = ["settings.json", "settings.local.json", globalConfigFileName(brand)];
  const dirs = ["agents", "plugins"];
  const denies = roots.flatMap((root) => [
    ...files.map((f) => `(deny ${WRITE_OPS_SURVIVING_READ_DENY_REPERMIT} (literal "${sbplString(join(root, f))}"))`),
    ...dirs.map((d) => `(deny ${WRITE_OPS_SURVIVING_READ_DENY_REPERMIT} (subpath "${sbplString(join(root, d))}"))`),
  ]);
  // Fix round 18 (the R.3 re-review of round 17): every floor path ALSO feeds the ancestor-rename
  // fence (`buildAncestorRenameBypassBlock`), like every other deny list in this profile: each path's
  // own subpath, plus every ancestor as a `(literal …)`, denied `file-write-unlink`/`file-write-create`.
  // Without it the floor named the files but not the home folder holding them, so `mv <home> <home>2 &&
  // echo … > <home>2/settings.json && mv <home>2 <home>` rewrote the settings file (measured, the
  // reviewer's `sdkhome-rename.ts`: exit 0). The consequence, as for any fenced path: a sandboxed command
  // cannot create, remove or rename `winterHome`/`storeHome` or any of their ancestors; files inside them
  // are unaffected.
  const fence = buildAncestorRenameBypassBlock(roots.flatMap((root) => [...files, ...dirs].map((name) => join(root, name))), []);
  return [...denies, fence].filter((s) => s.length > 0).join("\n");
}

/**
 * Case-variant write roots (a case-SENSITIVE volume only).
 *
 * Seatbelt matches every path filter IGNORING case (measured on macOS 26, on a case-sensitive APFS disk
 * image as well as on the default volume). So on a case-sensitive volume the write-root allow
 * `(subpath "/v/proj")` also admits a DISTINCT sibling `/v/PROJ` -- measured: from cwd `/v/proj`,
 * `echo x > ../PROJ/escape.txt` landed. No SBPL filter can tell the two apart: a deny of `/v/PROJ` in
 * any form (`subpath`, `literal`, an exact-case regex) also denies `/v/proj` (measured). Two halves:
 *   - a variant that ALREADY exists cannot be fenced here at all; spawn.ts refuses to run the command
 *     sandboxed (`SandboxCaseVariantError`) before this profile is ever built;
 *   - a variant that does not exist yet must not be CREATED by the sandboxed command (`mkdir /v/PROJ`
 *     matched the root's allow, measured). This block denies `file-write-create` on each such root as a
 *     `(literal ...)`, which -- matching ignoring case -- names exactly the root and its case variants and
 *     nothing inside the root. Named explicitly (not `file-write*`) so it beats the earlier explicit
 *     create re-permit (`buildReadDenyWritePermitBlock`); emitted after it, so it wins that tie by order.
 *     Measured: `mkdir /v/SCRATCH` and `ln -s ... /v/SCRATCH` refused; creating, moving and removing
 *     files and folders INSIDE the root unaffected. cwd already had this through the default
 *     protections' ancestor fence (its `(literal cwd)`); other write roots did not.
 * The cost, on a case-sensitive volume only: a write root that does not exist yet cannot be created by
 * the sandboxed command itself, and a non-cwd root the command deletes cannot be recreated in the same
 * command (`rm -rf "$OUTDIR" && mkdir "$OUTDIR"` fails at the mkdir).
 * Not covered: spawn.ts's variant scan is a snapshot taken before the command starts, so a variant made
 * by someone else (the user, another session, an approved unsandboxed command) while the command runs is
 * writable by it for the rest of its lifetime.
 */
function buildCaseVariantRootFence(caseSensitiveRoots: readonly string[]): string {
  const block = new ClauseBlock();
  for (const root of caseSensitiveRoots) block.add(literalClause(canon(root)));
  return block.render("(deny file-write-create");
}

// ---------------------------------------------------------------------------------------------
// Reads re-permitted inside a denied folder (`SandboxFilesystemSettings.allowRead`)
// ---------------------------------------------------------------------------------------------

const underPath = (p: string, root: string): boolean => p === root || p.startsWith(root === "/" ? "/" : `${root}/`);

/**
 * The allows that count (canonical paths in, the same out): each strictly inside one of `userDenies` (the plain
 * `denyRead` folders) and inside none of `firm` (denies no allow re-opens). `fold`: compare ignoring case (Seatbelt
 * matches that way). The deepest rule wins beyond that: what to deny again inside each is the caller's
 * (`buildSeatbeltProfile`, `buildBwrapPlan`).
 */
export function readAllowsInsideDenies(allows: readonly string[], userDenies: readonly string[], firm: readonly string[], fold = false): string[] {
  const f = (s: string) => (fold ? s.toLowerCase() : s);
  return [...new Set(allows)].filter((a) => a !== "/"
    && userDenies.some((d) => f(a) !== f(d) && underPath(f(a), f(d)))
    && !firm.some((x) => underPath(f(a), f(x))));
}

/** The one key two spellings of a place share when deciding whose deny it is (the review of #101): canonical (links
 *  resolved, a trailing separator dropped), and case folded when `fold` (macOS, where the disk and Seatbelt fold it). */
export function placeKey(p: string, fold: boolean): string {
  const c = canon(p).replace(/\/+$/, "") || "/";
  return fold ? c.toLowerCase() : c;
}

/**
 * The keys (`placeKey`) of the read denies that are the HOST's own: on `within` (`allowReadWithin`), and spelled by no
 * entry of `denyRead` that is not on it. One rule for the wiring, both sandboxes and the file tools, so a person's deny
 * written another way (a trailing slash, a linked parent, another letter case) is the person's everywhere.
 */
export function hostReadDenyKeys(denyRead: readonly string[], within: readonly string[], fold: boolean): Set<string> {
  const onWithin = new Set(within);
  const persons = new Set(denyRead.filter((d) => !onWithin.has(d)).map((d) => placeKey(d, fold)));
  return new Set(within.map((w) => placeKey(w, fold)).filter((k) => !persons.has(k)));
}

/**
 * Whether an allow, as spelled, reaches its place through no link that sits inside a read-denied folder (`denied`: the
 * read denies, any spelling; `fold` as `placeKey`). An allow is canonicalised (its links followed) before it is used, so
 * a link planted at the allowed path, or between the denied folder and it, would re-open whatever it points to: such an
 * allow is dropped and re-opens nothing (fails closed). A link above the denied folder (`/tmp`, `/var` on macOS) is the
 * host's own spelling and is followed as before. One rule for both sandboxes and the file tools.
 */
export function allowFreeOfLinksInDenies(allow: string, denied: readonly string[], fold: boolean): boolean {
  const keys = denied.map((d) => placeKey(d, fold));
  for (let x = normalize(allow).replace(/\/+$/, "") || "/"; x !== "/" && x !== "."; x = dirname(x)) {
    let link: boolean;
    try {
      link = lstatSync(x).isSymbolicLink();
    } catch {
      continue; // not there: nothing to follow
    }
    if (!link) continue;
    const parent = placeKey(dirname(x), fold);
    if (keys.some((k) => parent === k || k === "/" || parent.startsWith(`${k}/`))) return false;
  }
  return true;
}

/** Why a root `allowWriteWithin` named stayed closed, for a host to match on (the text beside it is for people and may change):
 *  `denied-path-itself` the root is the denied path; `floor` a deny the person, a rule or the policy set also holds it; `unnamed-deny` a deny around it is not named in `allowWriteWithin`;
 *  `protected` it is inside a protected path; `pattern` a pattern deny matches it; `link` it is reached through a link inside the denied folder; `missing` it does not exist when the command starts. */
export type WriteNotReopenedCode = "denied-path-itself" | "floor" | "unnamed-deny" | "protected" | "pattern" | "link" | "missing";

export interface WriteReopenResult {
  /** The write roots re-opened, each with the plain deny it sits in (canonical). */
  reopened: { root: string; within: string }[];
  /** The roots that sit inside a plain write deny and were NOT re-opened, with why: the host is told, never left to assume they are writable. */
  notReopened: { path: string; reason: string; code: WriteNotReopenedCode }[];
}

/**
 * The write roots re-opened inside a plain `denyWrite` (`allowWriteWithin`), one rule for both sandboxes and the file tools. A root counts when it lies STRICTLY inside a plain deny the host named in `within`
 * (by canonical place, as `hostReadDenyKeys`), inside no `firm` path and no pattern deny (`regexes`, tested on the root's path), and is reached through no link inside a denied folder
 * (`allowFreeOfLinksInDenies`). A root equal to its deny counts for nothing. Every root that sits inside a plain deny and does not count is named with the reason.
 */
export function writeReopens(i: { roots: readonly string[]; denyWrite: readonly string[]; within: readonly string[]; firm?: readonly string[]; regexes?: readonly string[]; floor?: readonly string[]; fold: boolean }): WriteReopenResult {
  const reopened: WriteReopenResult["reopened"] = [];
  const notReopened: WriteReopenResult["notReopened"] = [];
  const f = (x: string) => (i.fold ? x.toLowerCase() : x);
  const denies = [...new Set(i.denyWrite.map(canon))];
  // What the host asked for, and what counts: an entry equal to a deny the person or the policy set (`floor`) is theirs and names nothing.
  const asked = new Set(i.within.map((w) => placeKey(w, i.fold)));
  const floorKeys = new Set((i.floor ?? []).map((d) => placeKey(d, i.fold)));
  const named = new Set([...asked].filter((k) => !floorKeys.has(k)));
  const firm = (i.firm ?? []).map(canon);
  // The pattern denies with their real-prefix twins (`withRealPrefixTwins`): a pattern spelled through a link holds a root by its real path too, the same answer for every caller.
  const patterns = withRealPrefixTwins(i.regexes ?? []);
  // The link check looks at each root AS GIVEN (a canonical path has no link left to find), keyed by its canonical form.
  const given = new Map<string, string>();
  for (const r of i.roots) if (!given.has(canon(r))) given.set(canon(r), r);
  for (const [raw, asGiven] of given) {
    const holding = denies.filter((d) => underPath(f(raw), f(d)));
    if (holding.length === 0) continue; // not under a plain deny: an ordinary write root
    if (!holding.some((d) => asked.has(placeKey(d, i.fold)))) continue; // the host did not ask: the root is as it was before this field (no report)
    const deepest = holding.reduce((a, b) => (b.length > a.length ? b : a));
    if (f(deepest) === f(raw)) { notReopened.push({ path: raw, reason: "it is the denied path itself", code: "denied-path-itself" }); continue; }
    // EVERY deny around it must be named by the host and not be the person's or the policy's: any other keeps the root closed, and the host is told which.
    const unnamed = holding.filter((d) => !named.has(placeKey(d, i.fold)));
    if (unnamed.length > 0) {
      const theirs = unnamed.find((d) => floorKeys.has(placeKey(d, i.fold)));
      notReopened.push({ path: raw, reason: theirs !== undefined ? `the person's or the policy's settings also deny ${theirs}` : `a deny around it is not named in allowWriteWithin (${unnamed[0]})`, code: theirs !== undefined ? "floor" : "unnamed-deny" });
      continue;
    }
    if (firm.some((x) => underPath(f(raw), f(x)))) { notReopened.push({ path: raw, reason: "it is inside a protected path", code: "protected" }); continue; }
    if (patterns.some((r) => { try { return new RegExp(r, i.fold ? "is" : "s").test(raw); } catch { return true; } })) { notReopened.push({ path: raw, reason: "a pattern deny matches it", code: "pattern" }); continue; }
    if (!allowFreeOfLinksInDenies(asGiven, holding, i.fold)) { notReopened.push({ path: raw, reason: "it is reached through a link inside the denied folder", code: "link" }); continue; }
    if (!existsAsDirectory(raw)) { notReopened.push({ path: raw, reason: "it does not exist when the command starts", code: "missing" }); continue; }
    reopened.push({ root: raw, within: deepest });
  }
  return { reopened, notReopened };
}

function existsAsDirectory(p: string): boolean {
  try { return lstatSync(p).isDirectory(); } catch { return false; }
}

/** Whether `place` is equal to or inside one of `denies` (by canonical place): the structural test for "this entry sits in a deny the person set". */
export function insideOrEqualAny(place: string, denies: readonly string[], fold: boolean): boolean {
  const k = placeKey(place, fold);
  return denies.some((d) => { const dk = placeKey(d, fold); return k === dk || dk === "/" || k.startsWith(`${dk}/`); });
}

/**
 * The host's own glob read denies (the glob-shaped `allowReadWithin` entries, relative ones against `cwd`) as the regex sources the deny side renders them to (`splitDenyPathsByGlobShape`), so a deny and its host entry
 * are the same string. The deny's host-ness is the caller's (`hostOwnReadDenies` drops one a person also names). `firm`: regexes of the host's code protection, never host's.
 */
export function hostGlobReadRegexes(allowReadWithin: readonly string[] | undefined, cwd: string, firm: readonly string[] = [], floorDenyRead: readonly string[] = []): string[] {
  if (allowReadWithin === undefined || allowReadWithin.length === 0) return [];
  const globs = allowReadWithin.filter((p) => typeof p === "string" && p.length > 0 && /[*?[\]{}]/.test(p)).map((p) => (p.startsWith("/") ? p : join(cwd, p)));
  const not = new Set(splitDenyPathsByGlobShape(firm).regexes);
  // STRUCTURAL floor guard: a regex the person's own read denies (`floorDenyRead`, the session's floor) also render is the person's, however either spelling was written (`/./`, `..`, another relative base,
  // a folder reached through a link on either side: compared by the place each names, its folder's real path, `regexPlaceKey`, case folded on macOS as Seatbelt matches).
  const fold = process.platform === "darwin";
  const floorRegexes = splitDenyPathsByGlobShape(floorDenyRead.map((p) => (p.startsWith("/") ? p : join(cwd, p)))).regexes;
  for (const r of floorRegexes) not.add(r);
  const notPlaces = new Set([...not].map((r) => regexPlaceKey(r, fold)));
  return splitDenyPathsByGlobShape(globs).regexes.filter((r) => !not.has(r) && !notPlaces.has(regexPlaceKey(r, fold)));
}

/** Whether an allow, as spelled, reaches its place through no link whose folder lies in a match of one of `regexes` (the host's glob read denies): as `allowFreeOfLinksInDenies`, for patterns. A link there could
 *  point the allow at another place the pattern covers; such an allow re-opens nothing. A folder is "in a match" when the pattern matches it or a name made under it. */
export function allowFreeOfLinksInGlobDenies(allow: string, regexes: readonly string[], fold: boolean): boolean {
  if (regexes.length === 0) return true;
  for (let x = normalize(allow).replace(/\/+$/, "") || "/"; x !== "/" && x !== "."; x = dirname(x)) {
    let link: boolean;
    try { link = lstatSync(x).isSymbolicLink(); } catch { continue; }
    if (!link) continue;
    const parent = dirname(x);
    if (regexes.some((r) => regexMatchesPath(r, parent, fold) || regexMatchesPath(r, `${parent === "/" ? "" : parent}/x`, fold))) return false;
  }
  return true;
}

/** Whether a host glob deny (`regex`) holds an allow at `path`: it matches the place itself, or a name made under it (a pattern for everything under `home` holds the allow of that `home`, whose contents it covers). */
export function globHoldsAllow(regex: string, path: string, fold: boolean): boolean {
  return regexMatchesPath(regex, path, fold) || regexMatchesPath(regex, `${path === "/" ? "" : path}/x`, fold);
}

/** Whether `regex` (a deny's source) matches `path`; one that does not compile matches everything (a deny is never dropped). */
export function regexMatchesPath(regex: string, path: string, fold: boolean): boolean {
  try { return new RegExp(regex, fold ? "is" : "s").test(path); } catch { return true; }
}

/** `allowRead` as the sandbox takes it: plain absolute paths (a relative one against `cwd`), a glob-shaped one left out. */
export function plainReadAllows(allowRead: readonly string[] | undefined, cwd: string): string[] {
  if (allowRead === undefined || allowRead.length === 0) return [];
  return allowRead.filter((p) => typeof p === "string" && p.length > 0 && !/[*?[\]{}]/.test(p)).map((p) => (p.startsWith("/") ? p : join(cwd, p)));
}

// ---------------------------------------------------------------------------------------------
// buildSeatbeltProfile
// ---------------------------------------------------------------------------------------------

export interface SeatbeltProfileInput {
  /** The session's own working directory -- always a writable root. */
  cwd: string;
  /** Extra writable subpaths: session scratch (ctx.tempDir), configured filesystem.allowWrite, outputs dir, etc. */
  writableRoots?: string[];
  /** WS-12 §5.3: filesystem.denyWrite, layered AFTER the write-allow block (last-match-wins). */
  denyWritePaths?: string[];
  /** WS-12 §5.3: filesystem.denyRead, layered AFTER the read-allow block (last-match-wins). */
  denyReadPaths?: string[];
  /** `SandboxFilesystemSettings.allowRead`, canonical or not (canonicalized here): reads re-permitted inside a plain
   *  `denyReadPaths` folder the host set (`allowReadWithin`; `readAllowsInsideDenies`). Omitted or empty: the profile is
   *  byte-identical to before. */
  allowReadPaths?: string[];
  /** `SandboxFilesystemSettings.allowReadWithin`: the `denyReadPaths` entries an allow may sit in. Every other read deny
   *  is the person's (or firm): no allow counts inside it, and it is denied again after the allows. */
  allowReadWithin?: string[];
  /** The host's OWN glob read denies (`allowReadWithin` entries that are glob-shaped), as the regex sources `denyReadRegexes` carries for them (`hostGlobReadRegexes`): an allow counts inside a match of one, and
   *  they are emitted before the allows; every other pattern deny comes after them. Omitted: no glob deny takes an allow. */
  hostGlobDenyRegexes?: string[];
  /** `SandboxFilesystemSettings.allowWriteWithin`: the `denyWritePaths` entries an `allowWrite` root may be re-opened inside (see `writeReopens`). */
  allowWriteWithin?: string[];
  /** Write denies no allow re-opens (the host's code protection): never a place inside which a root is re-opened. */
  firmDenyWritePaths?: string[];
  /** Plain write denies the person or the policy set (the session's floor): an `allowWriteWithin` entry equal to one names nothing, and a root inside one stays closed (reported). */
  floorDenyWritePaths?: string[];
  /** The `denyReadPaths` entries no allow ever re-opens (the host's code protection): an allow inside one is dropped,
   *  and each is denied again after the allows. */
  firmDenyReadPaths?: string[];
  /**
   * Fix round 11: glob-shaped deny entries, PRE-CONVERTED by the caller to SBPL regex SOURCE TEXT
   * (`permissions/file-rules.ts`'s `globToSbplRegexSource`/`recursiveGlobToSbplRegexSource`/
   * `splitDenyPathsByGlobShape`) -- this module has no glob grammar of its own (mirrors
   * `denyWritePaths`/`denyReadPaths`'s own "already resolved by the caller" posture) and only
   * quotes/renders. A glob-shaped deny renders as `(regex ...)` and a plain one as `(subpath ...)`, as
   * claude's macOS sandbox does; a `subpath` deny alone -- Winter's pre-round-11 posture -- silently
   * dropped a glob-shaped Edit deny (e.g. a globstar-anchored `.env` pattern) or `denyWrite` entry from
   * the sandbox layer entirely (the PERMISSION-RULE layer still enforced it for a recognized tool call;
   * a bash-invoked `tee`/`cp` bypassing that layer did not).
   *
   * A regex whose folder is reached through a symbolic link is written again on that folder's real path
   * (`realPrefixTwin`, at each build), beside the written one: Seatbelt judges the resolved path. Only the
   * path the regex names is resolved, not a link below it (the stated limit, `realPrefixTwin`).
   */
  denyWriteRegexes?: string[];
  denyReadRegexes?: string[];
  /**
   * Fix round 12: the ancestor-rename fence. `denyWriteGlobFixedPrefixes`/`denyReadGlobFixedPrefixes`
   * are the CANONICALIZED fixed-prefix directory of each glob-shaped denyWrite/denyRead entry
   * (`permissions/file-rules.ts`'s `splitDenyPathsByGlobShape`, its own `globFixedPrefixes` output) --
   * this module has no glob grammar of its own, mirrors the other caller-pre-resolved fields above.
   * Combined with `denyWritePaths`/`denyReadPaths` (the PLAIN entries, reused directly),
   * `buildAncestorRenameBypassBlock` builds a `(deny file-write-unlink file-write-create ...)` clause
   * naming every ANCESTOR of each denied path/glob-fixed-prefix, PLUS the fixed prefix itself, so a
   * sandboxed `mv <ancestor> <elsewhere> && <write inside where it used to be> && mv <elsewhere>
   * <ancestor>` cannot rename an ancestor of a denied path out of the way (and back) to slip a write
   * past the deny.
   */
  denyWriteGlobFixedPrefixes?: string[];
  denyReadGlobFixedPrefixes?: string[];
  /**
   * Fix round 13: "keep read-denied paths inside write roots in place." The write-allow block
   * (`(allow file-write* (subpath <root>))`) is emitted AFTER the read-deny section and, last match
   * winning, overrode a read-deny's implicit protection against being UNLINKED (renamed away): with
   * `Read(.env)` denied and cwd writable, a sandboxed `mv .env x && cat x` renamed the read-denied file
   * to a new, non-denied name and read the secret through it. claude closes this too. A third section,
   * emitted AFTER the write-allow block (`buildReadDenyKeepInPlaceBlock`), denies `file-write-unlink`
   * for each read-denied path (or glob-shaped entry, this field) that sits inside a write root -- minus
   * any write root nested INSIDE it, carved back out -- and for each of its ancestor directories that is
   * ALSO inside a write root. Each entry pairs the glob's regex with its own fixed prefix.
   */
  denyReadGlobEntries?: GlobDenyEntry[];
  /** Resolved network posture -- see resolveNetworkPosture's own header for why this is a plain boolean here. */
  allowNetwork: boolean;
  /** Folders inside which a command may make and connect to Unix sockets (`SandboxSettings.unixSocketRoots`); everything else
   *  stays refused by `(deny network*)`. Absolute, real paths; matched on the resolved path, so a link out of one is refused. */
  unixSocketRoots?: string[];
  /**
   * The real per-user temp dir (`confstr(_CS_DARWIN_USER_TEMP_DIR)`, exposed by `getconf
   * DARWIN_USER_TEMP_DIR` -- resolved by spawn.ts, never by this module, to keep profile.ts
   * platform-free). Omitted entirely -> the mktemp convenience rule is simply not emitted, which is
   * still a CORRECT (if less ergonomic) profile -- mirrors Norma's own "a profile without this
   * convenience rule is still a correct profile" comment.
   */
  darwinUserTempDir?: string;
  /**
   * WS-12 §2: "the sole baseline read denial is `<home>/<homeDirName>/run`, enforced via profile
   * deny rules layered over allow-read." The daemon's own runtime dir (control socket, PID/lock
   * files) -- a bash-invoked `cat ~/<homeDirName>/run/core.sock` never passes through a read-tool's own
   * permission fence at all (reads are otherwise deliberately unrestricted, per this product's own
   * tool-surface design), so the seatbelt profile is the only enforcement point left. Omitted
   * entirely -> no baseline deny is emitted, still a correct (if less defended) profile -- mirrors
   * `darwinUserTempDir`'s own "omitted is still correct" posture; there is no ToolExecutionContext
   * seam this module can reach into itself (profile.ts stays platform/context-free by design, per
   * this file's own header), so every caller (spawn.ts -> tools/impl/{bash,monitor}.ts) is
   * responsible for threading its own `ctx.home` through.
   */
  home?: string;
  /**
   * Phase 5 fix wave, I1: the RESOLVED winter root (`<PREFIX>HOME` when set), when it differs
   * from `<home>/<homeDirName>`.
   *
   * `home` above is the OS home and this module appends `brand.homeDirName` to it -- correct only
   * when the resolved root is literally named that. Under a `<PREFIX>HOME` pointing anywhere
   * else, the run read-deny and the backups write-deny both landed on a directory that does not
   * exist while the real one stayed open.
   *
   * ADDED, NEVER SWAPPED: both anchors are emitted, because the carried WS-12 §5.2 deny corpus and
   * every default-home session still assume the literal default, and two denies of overlapping scope
   * cost nothing.
   */
  winterHome?: string;
  /**
   * WS-21 §3.7/§6.3 item 11: the shared runtime home's durable-paths root (`config.storeHome`),
   * preferred over `winterHome` for the two DURABLE denies below -- the checkpoint (backups) write
   * deny and the provider-state read deny, both of which protect `projects/`-rooted content that
   * lives under the store home once the router links `buildRunHome`, a directory now DISTINCT from
   * the per-run folder `winterHome` names. The run-dir read deny is left anchored on `winterHome`
   * unchanged: it protects the daemon's own `run/` (sockets, pidfiles), which is neither the
   * per-run folder nor the store home in the WS-21 layout, so this module has no better anchor for
   * it than it already had -- a disclosed, unchanged limitation, not a regression.
   */
  storeHome?: string;
  /**
   * P7a (D19): the brand whose dot-dir and project dot-dir this profile fences.
   *
   * Every winter-owned path segment below is `brand.homeDirName` (the root under the OS home) or
   * `brand.projectDirName` (the per-writable-root control plane). Omitted = `WINTER_BRAND`, so a
   * caller that threads none emits byte-identical SBPL -- which is what the carried WS-12 §5.2 deny
   * corpus and the darwin deny suite assert.
   */
  brand?: SandboxBrand;
  /**
   * Fix round 15: when true, `.git/config` is NOT among the default write-protected entries
   * (`buildDefaultWriteProtectionBlock`) -- every OTHER default protection (shell/tool config files,
   * editor/agent dot-dirs, `.git/hooks`) is unaffected; this flag only ever gates `.git/config`.
   * Omitted = `false` = protected, claude's default too. Set from `sandbox.filesystem.allowGitConfig`
   * (round 16).
   */
  allowGitConfigWrites?: boolean;
  /**
   * Linux: the write roots whose content is served from elsewhere (`servedWriteRoots` in spawn.ts: a root that is, or lies under, a host's live mount, which may appear only
   * inside the sandbox). The runtime creates nothing in such a root and draws no hold, bind, mask or walk inside it; the root itself stays bound writable. Inside it the
   * protections are the serving computer's job (its own holder refuses its control folder and run-later places). Set by spawn from the host's `walkStops`, never by a caller.
   */
  servedRoots?: string[];
  /**
   * The write roots (cwd and `writableRoots`, canonical) that sit on a CASE-SENSITIVE volume -- resolved
   * by spawn.ts (`pathconf(_PC_CASE_SENSITIVE)`), never by this module. See `buildCaseVariantRootFence`.
   * Omitted or empty (every root on the default case-insensitive volume) -> nothing is emitted and the
   * profile is byte-identical to one built without this field.
   */
  caseSensitiveWriteRoots?: string[];
  /** The write side's ancestor-rename block without the filters that decide nothing (`buildAncestorRenameBypassBlock`'s `compact`), the same verdict for every path.
   *  Set by `fitSeatbeltProfile` for every command's profile; omitted: the profile is byte-identical to before. */
  compact?: boolean;
  /** Folders kept in place on the write side (create and remove denied, as the ancestor-rename block does for a denied path's folders): `fitSeatbeltProfile`
   *  pins each left-out write root and its folders that are the per-user temp folder's own entries. Omitted: the profile is byte-identical to before. */
  writePins?: string[];
  /**
   * `SandboxSettings.denyLaunchServices`: denies the paths to launchd (`LAUNCH_SERVICES_DENIES`), last, so no allow
   * above re-opens them. The profile's mach-lookup is already allow-listed, so the service denies only hold that line
   * should the list grow; the exec denies are new. Omitted = off, and the profile is byte-identical to before.
   */
  denyLaunchServices?: boolean;
}

/**
 * Build a macOS Seatbelt (SBPL) profile: deny-by-default, read anywhere (minus configured
 * denyRead layers and, when `home` is given, the WS-12 §2 baseline `<home>/<homeDirName>/run` denial --
 * see `SeatbeltProfileInput.home`'s own header), write only under the given roots (minus configured
 * denyWrite layers), network denied unless explicitly allowed.
 *
 * WS-12 §5.2 (verbatim carry, Winter-renamed): EVERY writable root (cwd + each of `writableRoots`)
 * additionally gets an explicit `(deny <ops> (literal "<root>/<projectDir>/<file>"))` line, for
 * each of `permissions.local.json`/`settings.json`/`settings.local.json`, unconditionally, with no
 * opt-in flag to forget -- a bash-invoked `echo x > <projectDir>/permissions.local.json` never passes
 * through a write/edit TOOL's own permission fence at all, so the seatbelt is the only enforcement
 * point left for a shell-invoked write to the permission/settings control plane. SBPL evaluates a
 * profile's rules for a given operation in FILE ORDER, last-match-wins, WITH ONE EMPIRICALLY-VERIFIED
 * EXCEPTION (fix round 14, `WRITE_OPS_SURVIVING_READ_DENY_REPERMIT`'s own header): a clause naming
 * `file-write-unlink`/`file-write-create` EXPLICITLY beats one that only reaches them via the
 * `file-write*` wildcard, independent of file order -- which is why `<ops>` here is
 * `WRITE_OPS_SURVIVING_READ_DENY_REPERMIT` (`file-write* file-write-unlink file-write-create`), not a
 * bare `file-write*`, since round 14 added an EARLIER, blanket, explicit-named re-permit
 * (`buildReadDenyWritePermitBlock`) that a bare-wildcard deny here would no longer survive. Ordinary
 * last-match-wins still governs every OTHER write operation (`file-write-data`, etc.) and governs
 * `<ops>` vs. `<ops>` ties among explicit-named clauses -- placing these denies AFTER the
 * `(allow file-write* (subpath ...))` block carves out exactly these files from an otherwise-writable
 * subpath, without touching a sibling file or an entire OTHER subdirectory like the MEMDIR.
 *
 * A companion `(deny <ops> (regex ...))` per filename, placed after the per-root literals, closes
 * the NESTED-store hole a literal-only deny misses: a broad `writableRoots` entry makes a nested
 * `<root>/projB/<projectDir>/settings.json` writable too, with no literal deny naming that exact
 * path. Case-folded per character (see the module-level regex constants' own comment).
 */
export function buildSeatbeltProfile(input: SeatbeltProfileInput): string {
  const brand = input.brand ?? WINTER_BRAND;
  // WS-21 §3.7: the two DURABLE denies (backups/checkpoint write, provider-state read) prefer the
  // shared store home -- see `SeatbeltProfileInput.storeHome`'s own header. The run-dir read deny
  // stays on `input.winterHome`, unchanged.
  const durableRoot = input.storeHome ?? input.winterHome;
  const roots = [input.cwd, ...(input.writableRoots ?? [])].map(canon);
  const writeRules = roots.map((r) => `  (subpath "${sbplString(r)}")`).join("\n");

  const denyRulesFileRules = roots
    .flatMap((r) => CONTROL_PLANE_FILES.map((f) => `(deny ${WRITE_OPS_SURVIVING_READ_DENY_REPERMIT} (literal "${sbplString(canon(join(r, brand.projectDirName, f)))}"))`))
    .join("\n");
  // P7a fix r1 (Important-1): the any-depth companions to the per-root literals above, now derived.
  //
  // BOTH dot-dir names, deduped, and for the same reason `isInsideProtectedDirectory` checks both
  // (permissions/protected.ts): `homeDirName` and `projectDirName` are independently configurable
  // and a control-plane file exists under each -- the user tier's `settings.json` under the winter
  // root, the project tier's under the repository's dot-dir. Winter's own profile makes them the
  // same string, so exactly one set is emitted and the default profile is byte-identical.
  const controlPlaneDirs = [...new Set([brand.projectDirName, brand.homeDirName])];
  const controlPlane = controlPlaneDirs.map(controlPlaneRegexes);
  const denyRulesFileRegex = controlPlane.map((r) => `(deny ${WRITE_OPS_SURVIVING_READ_DENY_REPERMIT} ${regexClause(r.rules)})`).join("\n");
  const denySettingsFileRegex = controlPlane.map((r) => `(deny ${WRITE_OPS_SURVIVING_READ_DENY_REPERMIT} ${regexClause(r.settings)})`).join("\n");
  const denySettingsLocalFileRegex = controlPlane.map((r) => `(deny ${WRITE_OPS_SURVIVING_READ_DENY_REPERMIT} ${regexClause(r.settingsLocal)})`).join("\n");

  // WS-12 §5.3 (new at cutover): user-configured filesystem.denyWrite/denyRead, rendered as
  // (subpath ...) denies -- UNLIKE the control-plane carve-outs above (filename-literal/regex
  // only), a user-supplied entry is an arbitrary path the user intends to protect wholesale
  // (typically a directory), so it gets the SAME subpath shape the write-allow block itself uses.
  // Placed after the allow blocks (last-match-wins) but BEFORE the mktemp allowance and the
  // control-plane denies, so neither carried protection can be defeated by a user's own denyWrite
  // entry happening to shadow them.
  // Only the write denies that can decide are written (`writeDeniesThatDecide`): one where nothing is writable is refused by `(deny default)`.
  const decidingWrites = writeDeniesThatDecide(input.denyWritePaths ?? [], [...roots, ...(input.unixSocketRoots ?? []).map(canon)], input.darwinUserTempDir);
  const denyWriteRules = decidingWrites.kept.map((p) => `(deny ${WRITE_OPS_SURVIVING_READ_DENY_REPERMIT} (subpath "${sbplString(canon(p))}"))`).join("\n");
  const denyReadRules = (input.denyReadPaths ?? []).map((p) => `(deny file-read* (subpath "${sbplString(canon(p))}"))`).join("\n");

  // Fix round 11: the GLOB-shaped siblings of the two rules just above -- `(regex #"...")` rather than
  // `(subpath ...)`, since SBPL's `subpath` operator has no glob grammar of its own and would otherwise
  // treat e.g. `**/.env` as a LITERAL directory name (matching nothing real). The caller has already
  // converted these to regex SOURCE TEXT (`permissions/file-rules.ts`'s `splitDenyPathsByGlobShape`, the
  // recursive form -- "and everything under it," matching `subpath`'s own implicit recursive semantics).
  //
  // Deliberately NOT `sbplString()`-quoted -- discovered empirically (a real darwin sandbox-exec
  // test went GREEN for the `subpath` siblings but silently failed to block for these until this was
  // fixed): `sbplString` doubles every backslash for a PLAIN `"..."` string literal's own escaping
  // rules, but an SBPL `(regex #"...")` literal's content is NOT run through that same unescaping --
  // doubling turns this regex's own `\.` (an escaped literal dot) into `\\.` (a literal backslash
  // followed by "any character"), which no longer means what the regex intends. This module's OWN
  // pre-existing regex clauses (`controlPlaneRegexes`/`providerStateReadDenyRegex`, above) already
  // establish the real convention: a `(regex #"...")` clause's content is embedded WITH NO
  // backslash-doubling at all. A raw literal cannot hold a `"` at all, so a source holding one is
  // rendered as a plain string instead -- `regexClause` (above) makes that choice and owns all of it.
  //
  // Deliberately NOT `canon()`-ed HERE -- there is no real filesystem path in the REGEX TEXT ITSELF to
  // canonicalize (it is already a compiled regex pattern, wildcards included). The glob's own fixed
  // PREFIX IS canonicalized, through a real symlink and guarded against suspicious resolutions, one
  // level upstream before conversion (`permissions/file-rules.ts`'s `canonicalizeGlobFixedPrefix`/
  // `isSuspiciousRealpathResolution`).
  // `allowWriteWithin`: a write root inside a plain deny the host named is re-opened (its contents), the deny nested inside it re-applied, its own entry kept (no unlink, no rename). The regex denies below come
  // after (and the ancestor-rename fence, which also denies creating anywhere under a plain deny, goes first), so a pattern deny always wins: they are written again after the block; one rule for both sandboxes (`writeReopens`).
  const reopens = writeReopens({ roots: [input.cwd, ...(input.writableRoots ?? [])], denyWrite: input.denyWritePaths ?? [], within: input.allowWriteWithin ?? [], firm: input.firmDenyWritePaths ?? [], regexes: input.denyWriteRegexes ?? [], floor: input.floorDenyWritePaths ?? [], fold: true });
  const writeReopenBlock = [...reopens.reopened].sort((x, y) => x.root.split("/").length - y.root.split("/").length || (x.root < y.root ? -1 : 1)).map(({ root }) => {
    const inside = (p: string): boolean => p.toLowerCase().startsWith(`${root.toLowerCase()}/`);
    const nested = (input.denyWritePaths ?? []).map(canon).filter((d) => d !== root && inside(d));
    // The re-allow above covers the folders between the root and each deny nested in it too, which the ancestor-rename fence (written before) had closed against rename: closed again here, for every plain deny and for
    // every glob deny's fixed prefix inside the root, each with its ancestors inside it.
    const prefixes = (input.denyWriteGlobFixedPrefixes ?? []).map(canon).filter(inside);
    // And the places that keep a deny written through a link where it is (`writtenSpellingPins`: each level of the written path, each link hop, the folders that hold them), for the
    // plain write denies, the glob prefixes and the write regexes: the re-allow would let a command re-point a hop inside the root, which the ancestor-rename fence had closed.
    const pins = [
      ...(input.denyWritePaths ?? []).flatMap((d) => writtenSpellingPins(d, canon(d))),
      ...(input.denyWriteGlobFixedPrefixes ?? []).flatMap((d) => writtenSpellingPins(d, canon(d))),
      ...linkedAnchorPins(input.denyWriteRegexes ?? []),
    ].filter(inside);
    const fenced = [...new Set([...[...nested, ...prefixes].flatMap((d) => [...(prefixes.includes(d) ? [d] : []), ...ancestorDirectoriesOf(d).filter(inside)]), ...pins])];
    return [
      `(allow ${WRITE_OPS_SURVIVING_READ_DENY_REPERMIT} (subpath "${sbplString(root)}"))`,
      ...nested.map((d) => `(deny ${WRITE_OPS_SURVIVING_READ_DENY_REPERMIT} (subpath "${sbplString(d)}"))`),
      ...fenced.map((a) => `(deny file-write-unlink file-write-create (literal "${sbplString(a)}"))`),
      `(deny file-write-unlink file-write-create (literal "${sbplString(root)}"))`,
    ].join("\n");
  }).join("\n");
  // Every pattern deny, read and write, is written twice when the folder it names is reached through a link: as written and on that folder's real path (`withRealPrefixTwins`, resolved here, so at each
  // spawn). Seatbelt judges an open by the resolved path, so the written spelling alone matched nothing there. Neither spelling replaces the other: denies only grow.
  const denyWriteRegexRules = withRealPrefixTwins(input.denyWriteRegexes ?? []).map((r) => `(deny ${WRITE_OPS_SURVIVING_READ_DENY_REPERMIT} ${regexClause(r)})`).join("\n");
  const denyReadRegexRules = withRealPrefixTwins(input.denyReadRegexes ?? []).map((r) => `(deny file-read* ${regexClause(r)})`).join("\n");

  // `allowRead`: reads re-permitted inside a denied folder (`readAllowsInsideDenies`), emitted right after the read
  // denies (last match wins), the allows and the plain denies inside them interleaved by depth (the deepest rule wins
  // at every level: a deeper allow beats a shallower nested deny), then every firm deny (the host's code protection)
  // and every pattern deny, last. The run folder and
  // the provider-state denies come after this block anyway. Case is folded for these tests, as Seatbelt matches: an
  // allow is dropped, or a deny re-emitted, on any case match, which only ever denies more. No allow: nothing here.
  // Only the host's own denies (`hostReadDenyKeys`, case folded as Seatbelt matches) take an allow; every other read
  // deny is firm here (the person's), however it is spelled.
  const hostKeys = hostReadDenyKeys(input.denyReadPaths ?? [], input.allowReadWithin ?? [], true);
  const firm = [...new Set([...(input.firmDenyReadPaths ?? []).map(canon), ...(input.denyReadPaths ?? []).filter((d) => !hostKeys.has(placeKey(d, true))).map(canon)])];
  const firmSet = new Set(firm);
  const userReadDenies = (input.denyReadPaths ?? []).map(canon).filter((d) => !firmSet.has(d));
  // An allow reached through a link inside a denied folder counts for nothing (`allowFreeOfLinksInDenies`).
  // The host's own glob read denies (their allows count inside a match, and they are emitted before the allows); every other pattern deny, the protection's too, is last (`otherRegexes`).
  // Both with their real-prefix twins, so a host's allow is judged against the person's pattern by its real path as well (a regex both are, after the twins, is the person's: `hostAndOtherReadRegexes`).
  const { host: hostRegexes, other: otherRegexes } = hostAndOtherReadRegexes(input.denyReadRegexes ?? [], new Set(input.hostGlobDenyRegexes ?? []));
  const plainAllows = readAllowsInsideDenies((input.allowReadPaths ?? []).filter((a) => allowFreeOfLinksInDenies(a, [...(input.denyReadPaths ?? []), ...firm], true)).map(canon), userReadDenies, firm, true);
  // An allow inside a match of a host glob deny counts when no firm path and no other pattern deny holds it.
  const globAllows = hostRegexes.length === 0 ? [] : [...new Set((input.allowReadPaths ?? []).filter((a) => allowFreeOfLinksInDenies(a, [...(input.denyReadPaths ?? []), ...firm], true) && allowFreeOfLinksInGlobDenies(a, hostRegexes, true)).map(canon))]
    .filter((a) => a !== "/" && hostRegexes.some((r) => globHoldsAllow(r, a, true)) && !firm.some((x) => underPath(a.toLowerCase(), x.toLowerCase())) && !otherRegexes.some((r) => regexMatchesPath(r, a, true)));
  const readAllows = [...new Set([...plainAllows, ...globAllows])];
  const lower = (s: string) => s.toLowerCase();
  // The allows and the plain denies inside them, interleaved shallowest first (last match wins, so the deepest rule
  // wins at every level): a deny inside an allow inside a deny inside an allow (`sdk` allowed, `sdk/projects` denied,
  // the session's own key allowed) keeps its deepest allow, as the Linux plan and the file tools' check decide it. At
  // one depth, the allow first: a deny at the allow's own depth wins. Then every firm and pattern deny, last.
  const depth = (p: string) => p.split("/").length;
  const nestedDenies = [...new Set(userReadDenies.filter((d) => readAllows.some((a) => underPath(lower(d), lower(a)))))];
  const layered = [...readAllows.map((p) => ({ p, allow: true })), ...nestedDenies.map((p) => ({ p, allow: false }))]
    .sort((x, y) => depth(x.p) - depth(y.p) || (x.allow === y.allow ? 0 : x.allow ? -1 : 1));
  const readAllowBlock = readAllows.length === 0 ? "" : [
    ...layered.map(({ p, allow }) => `(${allow ? "allow" : "deny"} file-read* (subpath "${sbplString(p)}"))`),
    ...[...new Set(firm)].map((d) => `(deny file-read* (subpath "${sbplString(d)}"))`),
    ...otherRegexes.map((r) => `(deny file-read* ${regexClause(r)})`),
  ].join("\n");

  // Fix round 12: the ancestor-rename fence. For EVERY write-denied path (plain OR glob-shaped) and
  // EVERY read-denied path, additionally deny `file-write-unlink`/`file-write-create` on the denied path
  // itself (or a glob's own fixed prefix) and on every ANCESTOR directory of it -- so a sandboxed
  // `mv <ancestor> <elsewhere> && echo x > <where the ancestor used to be>/... && mv <elsewhere>
  // <ancestor>` cannot rename an ancestor out of the way (and back) to slip a write past the deny. The
  // write side and the read side each get their own block, built from their own deny lists.
  // Each written through a link keeps that link in place (`linkedAnchorPins`, the plain denies' and glob prefixes' written spellings in the block itself): a command can't re-point it, so the deny's real
  // spelling, drawn again at the next spawn, stays where it is.
  const denyWriteAncestorRenameBlock = buildAncestorRenameBypassBlock(decidingWrites.kept, input.denyWriteGlobFixedPrefixes ?? [], [...linkedAnchorPins(input.denyWriteRegexes ?? []), ...(input.writePins ?? []).map(canon), ...decidingWrites.pins], input.compact === true ? { roots, ...(input.darwinUserTempDir !== undefined ? { tempDir: input.darwinUserTempDir } : {}) } : undefined);
  // Compact too (`fitSeatbeltProfile`), by the read side's rule (`buildAncestorRenameBypassBlock`'s `compact.read`); the Unix socket roots count as write roots there.
  const denyReadAncestorRenameBlock = buildAncestorRenameBypassBlock(input.denyReadPaths ?? [], input.denyReadGlobFixedPrefixes ?? [], [], input.compact === true ? { roots: [...roots, ...(input.unixSocketRoots ?? []).map(canon)], ...(input.darwinUserTempDir !== undefined ? { tempDir: input.darwinUserTempDir } : {}), read: true } : undefined);

  // Fix round 14: the write-root create/unlink re-permit -- see `WRITE_OPS_SURVIVING_READ_DENY_REPERMIT`'s
  // header. Reuses the SAME canonicalized `roots` array the write-allow block below builds.
  const denyReadWritePermitBlock = buildReadDenyWritePermitBlock(roots);
  // A case-sensitive volume only -- see `buildCaseVariantRootFence`. Emitted right after the write-root
  // allow block (below), only when non-empty, so a default-volume profile is byte-identical.
  const caseVariantRootFence = buildCaseVariantRootFence(input.caseSensitiveWriteRoots ?? []);

  // Fix round 15: the default write protections -- see `DEFAULT_PROTECTED_FILES`'s header.
  const defaultWriteProtectionBlock = buildDefaultWriteProtectionBlock(input.cwd, brand, input.allowGitConfigWrites ?? false);

  // Fix round 13: emitted AFTER the write-allow block (`roots`/`writeRules`, above) -- see
  // `SeatbeltProfileInput.denyReadGlobEntries`'s header for the rationale.
  const denyReadKeepInPlaceBlock = buildReadDenyKeepInPlaceBlock(input.denyReadPaths ?? [], input.denyReadGlobEntries ?? [], roots, linkedAnchorPins(input.denyReadRegexes ?? []), input.caseSensitiveWriteRoots ?? []);

  // WS-12 §2: "the sole baseline read denial is <home>/<homeDirName>/run" -- a subpath deny (not a
  // filename literal/regex like the control-plane carve-outs above): the WHOLE directory tree is
  // off-limits, not one specific filename within it. Placed AFTER the user-configured denyReadRules
  // (this file's own placement convention: a carried/baseline protection sits after user config, so
  // a user's own denyRead entries can never accidentally reorder around it) -- though for two
  // DENY rules of possibly-overlapping scope, unlike an allow/deny pair, relative order does not
  // change which paths end up denied; this ordering is for readability/convention, not correctness.
  const denyRunDirRule = [
    input.home ? `(deny file-read* (subpath "${sbplString(canon(join(input.home, brand.homeDirName, "run")))}"))` : "",
    // I1: the resolved root's own run directory, when it is not `<home>/<homeDirName>`.
    input.winterHome && canon(input.winterHome) !== canon(join(input.home ?? "", brand.homeDirName)) ? `(deny file-read* (subpath "${sbplString(canon(join(input.winterHome, "run")))}"))` : "",
  ]
    .filter((r) => r.length > 0)
    .join("\n");

  // T8 rider 25 (SECURITY): the checkpoint BACKUP STORE, write-side. `<home>/<homeDirName>/file-history/`
  // (renamed from `backups/`, WS-21 §6.3 item 6 fix round 1 -- see this rule's own header below)
  // holds the pre-image bytes a `rewind_files` writes back over the user's own files, plus the
  // `index.jsonl` that says which files those bytes go to. The managed permission floor
  // (engine.ts's buildBaselineDenyRules) binds a Write/Edit/NotebookEdit TOOL call -- but a
  // bash-invoked `echo x >> ~/<homeDirName>/file-history/<s>/index.jsonl` never passes through a
  // write tool's fence at all, so the seatbelt is the only enforcement point left. Exactly the reasoning WS-12
  // §5.2's control-plane carve-out already records for the project `permissions.local.json`, applied to
  // a store whose whole purpose is to be replayed over the user's files later.
  //
  // A `(subpath ...)` deny, like the run-dir read deny above and unlike the control-plane
  // filename literals: the WHOLE tree is off-limits, not one filename within it. Only load-bearing
  // when `home` is itself inside a writable root (cwd == home, or a writableRoots entry above it) --
  // otherwise `(deny default)` already covers it, and an unconditional deny costs nothing.
  // Phase 6 Task 3 (R6-7's P4-M MUST): the provider-state sidecars, READ-side.
  //
  // A bash-invoked `cat ~/<homeDirName>/projects/<key>/sess-1.provider-state.jsonl` never passes through a
  // read TOOL's permission fence at all -- reads are otherwise deliberately unrestricted in this
  // product -- so the seatbelt is the only enforcement point left for a shell-invoked read of the one
  // file that holds opaque provider state. Exactly the reasoning WS-12 §2 already records for
  // the run directory, applied to a file whose whole purpose is to hold what the model must not see.
  //
  // A REGEX ON THE FILENAME UNDER THE PROJECTS ROOT, never a `(subpath ...)` deny of the projects tree
  // -- a subpath deny would also block `cat`-ing a transcript, regressing the model-facing `.output`
  // stub contract that M13's own read-side scoping decision exists to preserve.
  const denyProviderStateReadRule = [
    input.home ? `(deny file-read* ${regexClause(providerStateReadDenyRegex(sbplRegexLiteral(canon(join(input.home, brand.homeDirName)))))})` : "",
    // The RESOLVED root's own projects directory, when it is not `<home>/<homeDirName>` (Phase 5 fix
    // wave I1). WS-21 §3.7: `durableRoot` prefers `storeHome` -- see this function's own header.
    durableRoot && canon(durableRoot) !== canon(join(input.home ?? "", brand.homeDirName)) ? `(deny file-read* ${regexClause(providerStateReadDenyRegex(sbplRegexLiteral(canon(durableRoot))))})` : "",
  ]
    .filter((r) => r.length > 0)
    .join("\n");

  // WS-21 §6.3 item 6, fix round 1: renamed from "backups" here. The checkpoint store's own on-disk
  // dirname (`checkpoint/file-history.ts`'s `CHECKPOINT_BACKUPS_DIRNAME`) is a separate constant,
  // owned by lane L1b, which renames it to match -- until both land the two are momentarily out of
  // step; see this fix round's report.
  // Code-mode images: the runtime's own image working directory, `<root>/image-prep/` (tools/image-prep.ts's
  // `IMAGE_PREP_DIRNAME`). The runtime writes a copy of an image there and runs `sips` on it, reading the
  // result back; a sandboxed shell that could plant a link there (a symlink named like `sips`'s output)
  // would make `sips` write through it. So the whole tree is off-limits to the shell -- the same subpath
  // deny, anchors and precedence as `file-history/` below -- and the runtime never works under the
  // session temp dir, which the shell CAN write.
  const denyImagePrepDirRule = [
    input.home ? `(deny ${WRITE_OPS_SURVIVING_READ_DENY_REPERMIT} (subpath "${sbplString(canon(join(input.home, brand.homeDirName, IMAGE_PREP_DIRNAME)))}"))` : "",
    durableRoot && canon(durableRoot) !== canon(join(input.home ?? "", brand.homeDirName)) ? `(deny ${WRITE_OPS_SURVIVING_READ_DENY_REPERMIT} (subpath "${sbplString(canon(join(durableRoot, IMAGE_PREP_DIRNAME)))}"))` : "",
    input.winterHome && canon(input.winterHome) !== canon(join(input.home ?? "", brand.homeDirName)) && canon(input.winterHome) !== (durableRoot ? canon(durableRoot) : "")
      ? `(deny ${WRITE_OPS_SURVIVING_READ_DENY_REPERMIT} (subpath "${sbplString(canon(join(input.winterHome, IMAGE_PREP_DIRNAME)))}"))`
      : "",
  ]
    .filter((r) => r.length > 0)
    .join("\n");

  const denyBackupsDirRule = [
    input.home ? `(deny ${WRITE_OPS_SURVIVING_READ_DENY_REPERMIT} (subpath "${sbplString(canon(join(input.home, brand.homeDirName, "file-history")))}"))` : "",
    // I1: same reasoning as the run deny above -- the store the sink actually writes to is the
    // RESOLVED root's `file-history/`, which is what `checkpoint/sink.ts` has always used. WS-21
    // §3.7: `durableRoot` prefers `storeHome`.
    durableRoot && canon(durableRoot) !== canon(join(input.home ?? "", brand.homeDirName)) ? `(deny ${WRITE_OPS_SURVIVING_READ_DENY_REPERMIT} (subpath "${sbplString(canon(join(durableRoot, "file-history")))}"))` : "",
  ]
    .filter((r) => r.length > 0)
    .join("\n");

  // Fix round 17 (R.3 I-2): see `buildHomeSelfGrantFloor`'s own header.
  const denyHomeSelfGrantRules = buildHomeSelfGrantFloor([input.winterHome, input.storeHome], brand);

  // WS-12 §5.2 (verbatim carry): macOS `mktemp(1)` (and anything else calling
  // confstr(_CS_DARWIN_USER_TEMP_DIR)) writes to the PER-USER temp dir and ignores $TMPDIR
  // entirely -- without this rule bare `mktemp` dies "Operation not permitted," which is enough to
  // fail an ordinary `git commit` whenever a hook shells out to it. DIRECT CHILDREN ONLY
  // (`[^/]+$`): a `(subpath ...)` here would be a real fence regression, and it is also the exact
  // shape the deny suite's own "outside the fence" assertions build two levels down in this same
  // directory. Placed BEFORE the control-plane denies so SBPL's last-match-wins keeps those denies
  // structurally overriding (no control-plane file can be a direct child of this dir anyway --
  // they all sit under the project dot-dir -- but the ordering makes that structural rather than
  // incidental).
  const allowDarwinTempFiles = input.darwinUserTempDir ? `(allow file-write* ${regexClause(`^${sbplRegexLiteral(input.darwinUserTempDir)}/[^/]+$`)})` : "";

  // Unix sockets by PATH: after `(deny network*)` the last match wins, so only these folders open. Seatbelt matches the resolved
  // path of the socket file, so a link to a socket outside is not reached through one inside.
  const socketRoots = input.allowNetwork ? [] : [...new Set((input.unixSocketRoots ?? []).filter((r) => r.startsWith("/") && r !== "/" && !r.includes("\0")))];
  const unixSocketRules = socketRoots.length === 0 ? "" : `\n${socketRoots.map((r) => `(allow network-bind (local unix-socket (subpath "${sbplString(r)}")))\n(allow network-inbound (local unix-socket (subpath "${sbplString(r)}")))\n(allow network-outbound (remote unix-socket (subpath "${sbplString(r)}")))`).join("\n")}`;
  const network = input.allowNetwork ? "(allow network*)" : `(deny network*)${unixSocketRules}`;

  // Minimal mach services: deny blanket lookup so open/launchctl/osascript can't ask a privileged,
  // unsandboxed service to act out-of-band on our behalf.
  const launchServicesDenies = input.denyLaunchServices === true
    ? `(deny process-exec ${LAUNCH_SERVICES_DENIES.exec.map((p) => `(literal "${sbplString(p)}")`).join(" ")})
(deny mach-lookup ${LAUNCH_SERVICES_DENIES.services.map((s) => `(global-name "${sbplString(s)}")`).join(" ")})
`
    : "";
  const machRules = [
    "com.apple.system.notification_center",
    "com.apple.system.logger",
    "com.apple.CoreServices.coreservicesd",
    // Resolves per-user temp/cache dir paths for confstr(_CS_DARWIN_USER_TEMP_DIR/_CACHE_DIR),
    // which xcrun/git-CLT-stubs (and swift, xcodebuild) call into on every invocation. Without
    // this, those tools still exit 0 but spam stderr with confstr()/DVT FSEvents noise that reads
    // like a real failure. Grants no spawning -- safe, defense-in-depth stays intact.
    "com.apple.bsd.dirhelper",
  ]
    .map((s) => `  (global-name "${sbplString(s)}")`)
    .join("\n");

  return `(version 1)
(deny default)
(allow process-exec)
(allow process-fork)
(allow signal (target self))
(allow sysctl-read)
(allow mach-lookup
${machRules})
(allow file-read*)
${denyReadRules}
${denyReadRegexRules}${readAllowBlock === "" ? "" : `\n${readAllowBlock}`}
${denyReadAncestorRenameBlock}
${denyReadWritePermitBlock}
${denyRunDirRule}
${denyProviderStateReadRule}
(allow file-write*
${writeRules})${caseVariantRootFence === "" ? "" : `\n${caseVariantRootFence}`}
${denyWriteRules}
${denyWriteRegexRules}
${denyWriteAncestorRenameBlock}${writeReopenBlock === "" ? "" : `\n${writeReopenBlock}${denyWriteRegexRules === "" ? "" : `\n${denyWriteRegexRules}`}`}
${defaultWriteProtectionBlock}
${denyReadKeepInPlaceBlock}
(allow file-write-data (path "/dev/null") (path "/dev/stdout") (path "/dev/stderr") (path "/dev/dtracehelper"))
${allowDarwinTempFiles}
${network}
${denyBackupsDirRule}
${denyImagePrepDirRule}
${denyHomeSelfGrantRules}
${denyRulesFileRules}
${denyRulesFileRegex}
${denySettingsFileRegex}
${denySettingsLocalFileRegex}
${launchServicesDenies}`;
}

/**
 * The profile for a command, kept within `SEATBELT_PATH_FILTERS_BUDGET` so Seatbelt compiles it: drawn `compact` (the same verdict for every path)
 * and without the filters that decide nothing (`pruneSeatbeltProfile`: each filter once, none a later subpath of its rule's kind holds), so
 * `sandbox-exec` applies it faster (its apply time grows faster than the filter count); and if that is still past the budget, the write roots
 * holding the most filters are left out of this command's sandbox (`leftOut`, canonical: not writable to it, like the rest of the disk), each with
 * the plain write denies only it held, until it fits. Never the working directory: when it alone is past the budget, `filters` says so and the
 * caller refuses.
 */
export function fitSeatbeltProfile(input: SeatbeltProfileInput, budget = SEATBELT_PATH_FILTERS_BUDGET): { profile: string; filters: number; leftOut: string[] } {
  const draw = (i: SeatbeltProfileInput): string => pruneSeatbeltProfile(buildSeatbeltProfile(i));
  const inside = (p: string, r: string): boolean => p === r || p.startsWith(r === "/" ? "/" : `${r}/`);
  const cwd = canon(input.cwd);
  let current: SeatbeltProfileInput = { ...input, compact: true };
  const leftOut: string[] = [];
  for (;;) {
    const profile = draw(current);
    const filters = seatbeltPathFilterCount(profile);
    if (filters <= budget) return { profile, filters, leftOut };
    const roots = (current.writableRoots ?? []).map((r) => ({ written: r, real: canon(r) })).filter((r) => r.real !== cwd);
    if (roots.length === 0) return { profile, filters, leftOut };
    // Each filter's path counted for the deepest root that holds it (the working directory's are never left out).
    const all = [cwd, ...roots.map((r) => r.real)].sort((a, b) => b.length - a.length);
    const count = new Map<string, number>();
    for (const m of profile.matchAll(/\((?:subpath|literal) "((?:[^"\\]|\\.)*)"\)/g)) {
      const path = m[1]!.replace(/\\(.)/g, "$1");
      const r = all.find((x) => inside(path, x));
      if (r !== undefined) count.set(r, (count.get(r) ?? 0) + 1);
    }
    let over = filters - budget;
    const drop = new Set<string>();
    for (const r of [...roots].sort((a, b) => (count.get(b.real) ?? 0) - (count.get(a.real) ?? 0) || (a.real < b.real ? -1 : a.real > b.real ? 1 : 0))) {
      drop.add(r.real);
      over -= Math.max(1, count.get(r.real) ?? 0);
      if (over <= 0) break;
    }
    leftOut.push(...drop);
    const kept = [cwd, ...roots.filter((r) => !drop.has(r.real)).map((r) => r.real)];
    // A plain write deny inside a left-out root and in or above no kept root decides nothing any more: no rule allows writing there. (The per-user
    // temp folder's own entries are allowed by a rule AFTER every deny here, so a deny's filters on them never decided them either.) One in or
    // above a kept root stays.
    const decides = (d: string): boolean => {
      const c = canon(d);
      if (![...drop].some((r) => inside(c, r))) return true;
      return kept.some((r) => inside(c, r) || inside(r, c));
    };
    // Each left-out root is itself a write deny now (a few filters, where its own held many): nothing under it was writable once it left, and Seatbelt
    // refuses to rename or remove a folder that holds a denied path, as it did while the root's own denies were there (the per-user temp folder's
    // entries can be renamed otherwise). Not one that holds a kept root: that root's own denies are under it, and the root stays writable.
    const asDenies = [...drop].filter((r) => !kept.some((k) => k !== r && inside(k, r)));
    // And each left-out root, with its folders that are the per-user temp folder's own entries, is pinned (create and remove denied), as its
    // own denies' enclosing folders were: the one that holds a kept root too.
    const temp = current.darwinUserTempDir !== undefined ? canon(current.darwinUserTempDir).replace(/\/+$/, "") : undefined;
    // And every deny dropped with it: each of its enclosing folders that is an entry of the per-user temp folder (that folder's entries are allowed by
    // a later rule, so only such a pin keeps them in place, as the dropped deny's own enclosing folders did).
    const tempEntries = (p: string): string[] => (temp === undefined ? [] : [p, ...ancestorDirectoriesOf(p)].filter((a) => dirname(a) === temp));
    const dropped = (current.denyWritePaths ?? []).filter((d) => !decides(d)).map(canon);
    const pins = [...[...drop].flatMap((r) => [r, ...tempEntries(r)]), ...dropped.flatMap(tempEntries)];
    current = { ...current, writableRoots: roots.filter((r) => !drop.has(r.real)).map((r) => r.written), denyWritePaths: [...(current.denyWritePaths ?? []).filter(decides), ...asDenies], writePins: [...new Set([...(current.writePins ?? []), ...pins])] };
  }
}

// ---------------------------------------------------------------------------------------------
// buildWorkflowWorkerSeatbeltProfile (WS-12 §5.2 "carries over for the workflow subprocess")
// ---------------------------------------------------------------------------------------------

/**
 * Tight Seatbelt profile for a workflow-worker subprocess (WS-11 §1.7's own consumer -- that phase
 * has not shipped a real worker yet; this ships the tested mechanism now, verbatim-ported from
 * Norma's `workflows/sandbox.ts`). Strictly tighter than the ordinary Bash profile:
 *   - deny file-write* EVERYWHERE (the worker writes nothing; the journal is appended parent-side),
 *   - deny network*,
 *   - deny process-fork AND allow process-exec ONLY for the self binary.
 *
 * Part B item 2 (fix wave, P3 close-out) -- THE READ-AXIS CARRY IS NOW CLOSED (Phase 5 Task 3,
 * R5-5: "the P3 worker seatbelt profile PLUS the ledgered run-directory deny"). `opts.home`, when
 * supplied, emits the same baseline `<home>/<homeDirName>/run` read-deny rule the ordinary Bash profile
 * carries (buildSeatbeltProfile's own `home` field), making this profile a strict superset of that
 * one's denials on every axis.
 *
 * `opts` is REQUIRED and `opts.home` is `string | undefined` -- NOT an optional property (fix round
 * 1): "Lane W's spawner must remember to pass it" is exactly the obligation that gets forgotten, and
 * an optional parameter makes forgetting compile. Making the argument mandatory while allowing an
 * explicit `undefined` turns the silent gap into a compile error at every call site, and leaves the
 * genuinely home-less callers (profile.test.ts, the string-shape half of the darwin suite) able to
 * state that they mean it. A profile built with `{ home: undefined }` is still correct, just less
 * defended -- exactly as buildSeatbeltProfile documents for its own `home`.
 *
 * THE #1 RISK (verified empirically by the Norma original): a blanket `(deny process-exec*)` makes
 * sandbox-exec's own execvp() of the target fail ("Operation not permitted"), because the
 * sandbox->target transition is itself an exec checked against the profile. So this allows exec of
 * EXACTLY `selfExecPath` (canonicalized) and nothing else -- enough for the runtime binary to boot
 * (it dyld-loads its libs via the allowed file-read*), while a workflow script still cannot exec
 * /bin/sh etc. Note the operation is `process-fork` (no star) -- `process-fork*` is an unbound
 * variable that fails to load.
 */
export function buildWorkflowWorkerSeatbeltProfile(selfExecPath: string, opts: { home: string | undefined; winterHome?: string; brand?: SandboxBrand }): string {
  const brand = opts.brand ?? WINTER_BRAND;
  const self = canon(selfExecPath);
  // Placed with the other denies (below), after `(allow file-read*)`, so SBPL's last-match-wins makes
  // it actually bind -- emitted before the blanket read-allow it would be dead text.
  // Phase 5 fix wave, I1: BOTH anchors. `opts.home` is the OS home and this appends
  // `brand.homeDirName`; `opts.winterHome` is the RESOLVED root, which is where a real session's run
  // directory actually is when `<PREFIX>HOME` points anywhere else. Emitted together for the reason
  // `SeatbeltProfileInput.winterHome` states: two denies of overlapping scope cost nothing, and
  // swapping would unprotect every default-home session.
  const denyRunDirRule = [
    opts.home !== undefined ? `\n(deny file-read* (subpath "${sbplString(canon(join(opts.home, brand.homeDirName, "run")))}"))` : "",
    opts.winterHome !== undefined && canon(opts.winterHome) !== canon(join(opts.home ?? "", brand.homeDirName))
      ? `\n(deny file-read* (subpath "${sbplString(canon(join(opts.winterHome, "run")))}"))`
      : "",
  ].join("");
  const machRules = [
    "com.apple.system.notification_center",
    "com.apple.system.logger",
    "com.apple.CoreServices.coreservicesd",
    "com.apple.bsd.dirhelper",
  ]
    .map((s) => `  (global-name "${sbplString(s)}")`)
    .join("\n");
  return `(version 1)
(deny default)
(allow process-exec (literal "${sbplString(self)}"))
(deny process-fork)
(allow signal (target self))
(allow sysctl-read)
(allow mach-lookup
${machRules})
(allow file-read*)${denyRunDirRule}
(deny file-write*)
(deny network*)
(allow file-write-data (path "/dev/null") (path "/dev/stdout") (path "/dev/stderr"))
`;
}

// ---------------------------------------------------------------------------------------------
// linuxSandboxListsFor: the same policy as `buildSeatbeltProfile`, as paths for bubblewrap (linux-bwrap.ts)
// ---------------------------------------------------------------------------------------------

/** The folder a regex's matches all lie in: the literal path after its `^`, up to its last `/` before the first
 *  unescaped metacharacter (the regex of `/h/a/` + `**` + `/.git` gives `/h/a/`). Undefined when it doesn't start that way (then
 *  it is tried under every prefix, as before). A literal escaped as `\x` is the character `x`. */
export function regexAnchorDir(source: string): string | undefined {
  return regexAnchorSplit(source)?.dir;
}

/** `regexAnchorDir`, with where its folder ends in the regex's text (`source.slice(end)` is what the regex says below that folder), and its whole literal
 *  (`literal`, up to `literalEnd`: the folder and any literal text after it). */
function regexAnchorSplit(source: string): { dir: string; end: number; literal: string; literalEnd: number } | undefined {
  if (!source.startsWith("^/")) return undefined;
  if (hasTopLevelAlternation(source)) return undefined; // `^/a/x|^/b/y`: a second branch the anchor doesn't cover
  let literal = "";
  // For each character of `literal`, the index just past its spelling in `source` (an escape is two characters there).
  const after: number[] = [];
  for (let i = 1; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === "\\") {
      const next = source[i + 1];
      if (next === undefined || /[A-Za-z0-9]/.test(next)) break; // \d, \w and the like are classes, not literals
      literal += next;
      after.push(i + 2);
      i++;
      continue;
    }
    // A quantifier makes the character before it optional (that one may be a `/`): it isn't part of the anchor.
    if ("*+?{".includes(ch)) { literal = literal.slice(0, -1); after.pop(); break; }
    if ("()[].|$^".includes(ch)) break;
    literal += ch;
    after.push(i + 1);
  }
  const cut = literal.lastIndexOf("/");
  return cut < 0 ? undefined : { dir: literal.slice(0, cut + 1), end: after[cut]!, literal, literalEnd: after.length > 0 ? after[after.length - 1]! : 1 };
}

/** The path a regex names whose real spelling it can be rewritten on: its WHOLE literal when the regex ends right after it at a path boundary (`$`, `(/|$)`, `(/.*)?$`: the
 *  literal is a whole path, its last name included, as `^/a/linked(/.*)?$`), else its folder (`regexAnchorDir`, without its last `/`). `end`: where that path ends in `source`. */
function regexLiteralPath(source: string): { path: string; end: number } | undefined {
  const split = regexAnchorSplit(source);
  if (split === undefined) return undefined;
  const rest = source.slice(split.literalEnd);
  if ((rest === "$" || rest === "(/|$)" || rest === "(/.*)?$") && !split.literal.endsWith("/")) return { path: split.literal, end: split.literalEnd };
  return { path: split.dir.replace(/\/+$/, ""), end: split.end - 1 };
}

/**
 * A deny regex's REAL-PREFIX twin: when the path it names (`regexLiteralPath`: its folder, or its whole literal when it ends there at a path boundary) is reached through a symbolic link anywhere on
 * its path (macOS's own `/tmp`, `/var`, `/etc` -> `/private/...` included), the same regex written on that path's real spelling; undefined when the folder is its own real path (or the regex names none). Seatbelt judges an open by the RESOLVED path, so a regex spelled through
 * a link matches nothing there; the twin is what holds. The written regex is always kept beside it (`withRealPrefixTwins`): denies only grow, and the clauses a profile writes on the written spelling
 * (the ancestor-rename fence, the keep-in-place block) are what keep a link inside a writable root from being re-pointed, so a link a command can write never moves a deny elsewhere.
 * Resolved when called: a caller builds it at each spawn, since links change between commands. LIMIT: only the path the regex names is resolved; a link BELOW it (a folder its pattern matches,
 * `/a/<any>/x` where `<any>` is a link) is not, on either OS: such a match is denied by the path written through it, and by its real path only when another deny names that.
 */
export function realPrefixTwin(source: string, real: (p: string) => string = canon): string | undefined {
  const at = regexLiteralPath(source);
  if (at === undefined) return undefined;
  const literal = at.path;
  if (literal === "") return undefined; // the regex names `/` itself: nothing above it to resolve
  const resolved = real(literal).replace(/\/+$/, "");
  // Its own real path, or only spelled another way (`/./`, `..`, `//`: no link on it): no twin, and the profile is as before.
  if (resolved === literal || resolved === (normalize(literal).replace(/\/+$/, "") || "/")) return undefined;
  const rest = source.slice(at.end);
  // A real path of `/` itself: the root's own `/` when what follows doesn't start with one.
  return `^${resolved === "" ? (rest.startsWith("/") ? "" : "/") : escapeRegexLiteralPath(resolved)}${rest}`;
}

/** Each regex as given (in its order, repeats kept), each followed by its real-prefix twin when it has one that is not already there (`realPrefixTwin`): what a sandbox or the file tools test, so a
 *  deny holds by the link's path and by the real path. No regex with a twin: the list as given. */
export function withRealPrefixTwins(regexes: readonly string[], real: (p: string) => string = canon): string[] {
  const out: string[] = [];
  const given = new Set(regexes);
  const added = new Set<string>();
  for (const r of regexes) {
    out.push(r);
    const twin = realPrefixTwin(r, real);
    if (twin !== undefined && !given.has(twin) && !added.has(twin)) { added.add(twin); out.push(twin); }
  }
  return out;
}

/** The place a regex names, whatever spelling its folder was written in: its folder's real path and what it says below it, case folded when `fold` (macOS: Seatbelt matches that way). Two regexes with
 *  one key deny the same paths. A regex that names no folder is its own key. */
export function regexPlaceKey(source: string, fold: boolean, real: (p: string) => string = canon): string {
  const at = regexLiteralPath(source);
  if (at === undefined) return fold ? foldRegexText(source) : source;
  const path = real(at.path || "/").replace(/\/+$/, "");
  return fold ? `${path.toLowerCase()}\0${foldRegexText(source.slice(at.end))}` : `${path}\0${source.slice(at.end)}`;
}

/** A regex's text with its literal letters lower-cased and every escape left as it is (`\W` and `\w` stay apart). */
function foldRegexText(text: string): string {
  return text.replace(/\\[\s\S]|[A-Z]/g, (m) => (m.length === 2 ? m : m.toLowerCase()));
}

/**
 * The host's glob read denies and every other pattern deny, each with its real-prefix twins (`withRealPrefixTwins`), split as the sandbox and the file tools order them: a regex that is also the
 * person's (another pattern deny, or another's twin, of the same text) is the person's, never the host's, so an allow never re-opens it.
 */
export function hostAndOtherReadRegexes(all: readonly string[], host: ReadonlySet<string>, real: (p: string) => string = canon): { host: string[]; other: string[] } {
  const other = withRealPrefixTwins(all.filter((r) => !host.has(r)), real);
  const otherSet = new Set(other);
  return { host: withRealPrefixTwins(all.filter((r) => host.has(r)), real).filter((r) => !otherSet.has(r)), other };
}

/** Whether `source` holds a `|` outside every group and class (escapes skipped): then the regex is several patterns,
 *  and its first literal anchors only the first. */
function hasTopLevelAlternation(source: string): boolean {
  let depth = 0;
  let inClass = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === "\\") { i++; continue; }
    if (inClass) { if (ch === "]") inClass = false; continue; }
    if (ch === "[") inClass = true;
    else if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "|" && depth === 0) return true;
  }
  return false;
}

/** A deny regex written on a folder's LITERAL path, tested on paths a walk of its REAL folder (the link resolved) lists: each is put back in its literal form first
 *  (`<real>/x` is tested as `<literal>/x`), and the real path is what is masked. */
class LiteralFormRegExp extends RegExp {
  constructor(source: string, private readonly real: string, private readonly literal: string) { super(source, "s"); }
  override test(path: string): boolean {
    const r = this.real;
    const p = path === r ? this.literal : path.startsWith(r === "/" ? "/" : `${r}/`) ? `${this.literal}${path.slice(r.length)}` : path;
    return super.test(p);
  }
}

/**
 * How many levels below its own folder (`regexAnchorDir`) a regex's FIRST match along any path lies, when that is exact; undefined (unbounded: walked as deep as
 * the walk goes) whenever it is not certain. Recognised: after `^`, literal characters and escapes of a non-alphanumeric (`\.`, `\ `, `\[`, `\/`), `/`, a class that
 * cannot match `/` (a negated one listing `/`, as `[^/]`, or one whose members are plain characters and ranges that leave `/` out), a quantifier (`*`, `+`, `?`, `{m,n}`,
 * lazy or not) on one of those that is not a `/`; then the end, `$`, `(/|$)` or `(/.*)?$`. A match then ends in the component after the regex's last `/`, so it lies
 * exactly as many levels down as there are `/` after the folder's. Anything else declines: `.`, a group of any other shape (an optional `(b/)?`, a repeated `(b/)+`),
 * a quantified `/`, a class that can match `/` or holds an escape, `\d` and the like, a top-level `|`. MOSS's storage fence `^<base>/[^/]+/<entry>(/|$)` is 2.
 */
export function regexMatchDepth(source: string): number | undefined {
  const anchor = regexAnchorDir(source);
  if (anchor === undefined) return undefined;
  let slashes = 0;
  let prev: "slash" | "char" | undefined;
  for (let i = 1; i < source.length;) {
    const ch = source[i]!;
    if (ch === "\\") {
      const next = source[i + 1];
      if (next === undefined || /[A-Za-z0-9]/.test(next)) return undefined;
      if (next === "/") { slashes++; prev = "slash"; } else prev = "char";
      i += 2;
      continue;
    }
    if (ch === "/") { slashes++; prev = "slash"; i++; continue; }
    if (ch === "[") {
      const close = source.indexOf("]", i + 1);
      if (close < 0) return undefined;
      const body = source.slice(i + 1, close);
      // An empty class, a `]` as a member, an escape or a nested `[`: not a shape we read exactly.
      if (body === "" || body === "^" || body.includes("\\") || body.includes("[")) return undefined;
      const negated = body.startsWith("^");
      const members = negated ? body.slice(1) : body;
      if (negated) {
        if (!members.includes("/")) return undefined;
      } else {
        for (let j = 0; j < members.length; j++) {
          const lo = members[j]!;
          if (members[j + 1] === "-" && j + 2 < members.length) {
            const hi = members[j + 2]!;
            if (lo <= "/" && "/" <= hi) return undefined;
            j += 2;
            continue;
          }
          if (lo === "/") return undefined;
        }
      }
      prev = "char";
      i = close + 1;
      continue;
    }
    if (ch === "*" || ch === "+" || ch === "?" || ch === "{") {
      if (prev !== "char") return undefined; // a quantified `/` (`/+`, `/?`), or a quantifier on nothing read
      if (ch === "{") {
        const close = source.indexOf("}", i);
        if (close < 0 || !/^\{\d+(,\d*)?\}$/.test(source.slice(i, close + 1))) return undefined;
        i = close + 1;
      } else i++;
      if (source[i] === "?") i++; // lazy
      prev = undefined; // a second quantifier in a row is not a shape read here
      continue;
    }
    const rest = source.slice(i);
    if (rest === "$" || rest === "(/|$)" || rest === "(/.*)?$") break;
    if ("$()|.^]}".includes(ch)) return undefined;
    prev = "char";
    i++;
  }
  const own = anchor.split("/").length - 1;
  return slashes - own + 1;
}

/** The Seatbelt profile's input as the Linux sandbox's paths: what may be written, and what may not be written or read.
 *  A pattern (an SBPL regex: a glob-shaped deny, a control-plane or default-protection name at any depth, the
 *  provider-state files) can only name what is on disk, so `expand(prefix, regex)` lists the existing paths under
 *  `prefix` it matches (linux-bwrap.ts's `expandPattern`, bounded); see that file's header for the residuals. A regex
 *  that doesn't compile refuses the command (thrown `SyntaxError`): a deny is never dropped. */
export function linuxSandboxListsFor(
  input: SeatbeltProfileInput,
  expand: (prefix: string, regexes: readonly RegExp[], hint?: { first?: boolean; remaining?: number; levels?: number }) => string[][] | { found: string[][]; complete: boolean; unwalked?: string[]; short?: WalkShortfall[]; collapsed?: string[] },
  /** `sizeOf`: an earlier walk's entry count for a prefix (linux-bwrap.ts `walkSizes`), to walk the small ones first. */
  o: { sizeOf?: (prefix: string) => number | undefined; /** Include host diagnostics only for the command report, keeping the mount plan unchanged. */ includeWalkDetails?: boolean } = {},
): { deniesInServedRoots?: { read: string[]; write: string[] }; writableRoots: string[]; denyWrite: string[]; denyRead: string[]; ensureFolders: string[]; notHeld?: { root: string; prefix: string }[]; allowRead?: string[]; reopened?: string[]; writeNotReopened?: { path: string; reason: string; code: WriteNotReopenedCode }[]; denyPatternsNotWalkedEverywhere?: string[]; denyPatternWalkDetails?: DenyPatternWalkDetail[]; unfinishedReadWalks?: UnfinishedReadWalk[] } {
  const brand = input.brand ?? WINTER_BRAND;
  const durableRoot = input.storeHome ?? input.winterHome;
  const allRoots = [...new Set([input.cwd, ...(input.writableRoots ?? [])].map(canon))];
  // `allowWriteWithin` (`writeReopens`): a root the host named a deny for and that does not count is not writable (the same answer as the Seatbelt profile's).
  const reopening = (input.allowWriteWithin ?? []).length > 0
    ? writeReopens({ roots: allRoots, denyWrite: input.denyWritePaths ?? [], within: input.allowWriteWithin ?? [], firm: input.firmDenyWritePaths ?? [], regexes: input.denyWriteRegexes ?? [], floor: input.floorDenyWritePaths ?? [], fold: false })
    : undefined;
  const refusedRoots = new Set((reopening?.notReopened ?? []).map((n) => n.path));
  const roots = allRoots.filter((r) => !refusedRoots.has(r) || r === canon(input.cwd));
  // A root served from elsewhere (`servedRoots`): nothing at or inside it is walked, created, held or masked (filtered at the end); it stays a bound write root.
  const served = [...new Set((input.servedRoots ?? []).map(canon))];
  const isServed = (p: string): boolean => served.some((s) => p === s || p.startsWith(s === "/" ? "/" : `${s}/`));
  const winterRoot = input.home !== undefined ? canon(join(input.home, brand.homeDirName)) : undefined;
  const anchors = [...new Set([winterRoot, durableRoot !== undefined ? canon(durableRoot) : undefined, input.winterHome !== undefined ? canon(input.winterHome) : undefined].filter((a): a is string => a !== undefined))];
  const denyWrite = new Set<string>();
  const denyRead = new Set<string>();
  // The sets a READ pattern's matches go to (`denyRead`, and the host-glob split's two below): a read walk that can't finish is judged by them.
  const hostGlobMatches = new Set<string>(), otherGlobMatches = new Set<string>();
  const readSets = new Set<Set<string>>([denyRead]);
  // Every pattern is gathered first and each prefix walked once for all of its patterns (`expand`), below.
  // `levels`: under the pattern's own folder, how deep its first match can lie (`regexMatchDepth`); absent: as deep as the walk goes.
  const wanted = new Map<string, { re: RegExp; source: string; into: Set<string>; levels?: number }[]>();
  // Each prefix canonicalized once per command (a realpath each): a host handing thousands of patterns over a hundred
  // roots had every pattern canonicalize every prefix again (6,000 × 6,000 realpaths, about a minute, before any walk;
  // the clover-sdk probe on MOSS's lists, probe/linux-spawn-timing).
  const canonical = new Map<string, string>();
  const canonOnce = (p: string): string => {
    let c = canonical.get(p);
    if (c === undefined) { c = canon(p); canonical.set(p, c); }
    return c;
  };
  const distinct = (prefixes: readonly string[]): string[] => [...new Set(prefixes.map(canonOnce))];
  // The prefix lists every pattern of one kind is asked under (`distinct(roots)`, and the given prefixes with the roots), drawn once (the same
  // list each time), each with an index of its prefixes, so a pattern finds the prefixes it may match under (`mayMatchUnder`) without a scan.
  const indexed = new WeakMap<readonly string[], { keys: Map<string, number[]>; sorted: string[]; at: Map<string, number[]> }>();
  const once = new Map<readonly string[], string[]>();
  const distinctOnce = (key: readonly string[], prefixes: () => readonly string[]): string[] => {
    let d = once.get(key);
    if (d === undefined) {
      d = distinct(prefixes());
      once.set(key, d);
      const keys = new Map<string, number[]>();
      d.forEach((p, i) => { const k = p.endsWith("/") ? p : `${p}/`; keys.set(k, [...(keys.get(k) ?? []), i]); });
      indexed.set(d, { keys, sorted: [...keys.keys()].sort(), at: keys });
    }
    return d;
  };
  /** The indexes (ascending) of the prefixes in an indexed list that `mayMatchUnder(anchorDir, prefix)` holds for. */
  const prefixesUnder = (ix: { keys: Map<string, number[]>; sorted: string[] }, anchorDir: string): number[] => {
    const hit = new Set<number>();
    // A prefix at or above the anchor's folder: its key ("<prefix>/") is the anchor's text up to one of its "/".
    for (let i = anchorDir.indexOf("/"); i !== -1; i = anchorDir.indexOf("/", i + 1)) for (const n of ix.keys.get(anchorDir.slice(0, i + 1)) ?? []) hit.add(n);
    // A prefix below it: its key starts with the anchor's text (a range of the sorted keys).
    let lo = 0, hi = ix.sorted.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (ix.sorted[mid]! < anchorDir) lo = mid + 1; else hi = mid; }
    for (let j = lo; j < ix.sorted.length && ix.sorted[j]!.startsWith(anchorDir); j++) for (const n of ix.keys.get(ix.sorted[j]!)!) hit.add(n);
    return [...hit].sort((a, b) => a - b);
  };
  // Only under a prefix the pattern can match there: a regex is `^` and a literal path first (`regexAnchorDir`), so a
  // match is a path under that literal, and a prefix beside it holds none (`/a/x/(.*/)?\.git` never matches under `/a/y`).
  // The walk tested every pattern on every entry under every prefix; now each prefix gets its own patterns only.
  const mayMatchUnder = (anchorDir: string | undefined, prefix: string): boolean => {
    if (anchorDir === undefined) return true;
    const p = prefix.endsWith("/") ? prefix : `${prefix}/`;
    return anchorDir.startsWith(p) || p.startsWith(anchorDir);
  };
  // One pattern is asked once per prefix and list, however many inputs name it (a regex and its paired entry, a given prefix equal to its own folder).
  const asked = new Map<string, Set<string>>();
  const expandUnder = (prefixes: readonly string[], source: string, into: Set<string>, own?: { prefix: string; levels: number }, linked?: { real: string; literal: string }): void => {
    // dotAll: a `.` in a pattern matches a newline too, so a folder whose name holds one (`a\nb/.husky`) is matched
    // like any other (the walk tests whole paths; without it `(.*/)?` stops at the newline and the entry is never held).
    const re = linked === undefined ? new RegExp(source, "s") : new LiteralFormRegExp(source, linked.real, linked.literal);
    const anchorDir = regexAnchorDir(source);
    const key = `${readSets.has(into) ? "r" : "w"}\0${source}`;
    const ix = linked === undefined && anchorDir !== undefined ? indexed.get(prefixes) : undefined;
    for (const prefix of ix !== undefined ? prefixesUnder(ix, anchorDir!).map((i) => prefixes[i]!) : prefixes) {
      if (isServed(prefix)) continue;
      if (linked === undefined && !mayMatchUnder(anchorDir, prefix)) continue;
      const seen = asked.get(prefix) ?? new Set<string>();
      if (seen.has(key)) continue;
      seen.add(key);
      asked.set(prefix, seen);
      const list = wanted.get(prefix) ?? [];
      list.push({ re, source, into, ...(own !== undefined && own.prefix === prefix ? { levels: own.levels } : {}) });
      wanted.set(prefix, list);
    }
  };
  const insideARoot = (p: string): boolean => roots.some((r) => p === r || p.startsWith(r === "/" ? "/" : `${r}/`));
  const holdsARoot = (p: string): boolean => roots.some((r) => r === p || r.startsWith(p === "/" ? "/" : `${p}/`));
  // A CALLER's pattern (filesystem.denyWrite/denyRead's glob-shaped entries as `computeDenyPaths` splits them, or a host's own regexes): bubblewrap has no
  // patterns, so it is walked, under the folder its regex names (`regexAnchorDir`, unescaped: `^/a\ b/\.moss/[^/]+/x` is walked under `/a b/.moss`) whether or not the
  // caller passed that folder, under the prefixes the caller gave, and under every writable root. Before this a regex was walked only under the given prefixes and the
  // roots: a caller that passed the regex alone had it enforced by Seatbelt (which matches at open time) and silently unmasked by bubblewrap outside the roots.
  // A regex that names no folder (not `^/` and a literal path, or several top-level branches) can't be walked: refused, unless a `denyReadGlobEntries` entry pairs it
  // with a folder. One anchored at `/` (`/**/.env`) is walked under the roots only, the residual this file states; the run says so (`denyPatternsNotWalkedEverywhere`).
  const notWalkedEverywhere = new Set<string>();
  const walkDetails = new Map<string, DenyPatternWalkDetail>();
  const rootsOnly = (pattern: string, folder: string, why: Exclude<DenyPatternWalkDetail["why"], "no-walkable-folder">) => {
    notWalkedEverywhere.add(pattern);
    if (o.includeWalkDetails) walkDetails.set(JSON.stringify([pattern, folder, why]), { pattern, folder, why });
  };
  const paired = new Set((input.denyReadGlobEntries ?? []).filter((e) => e.fixedPrefix !== "/" && e.fixedPrefix !== "").map((e) => e.regex));
  const callerPattern = (source: string, given: readonly string[], into: Set<string>, kind: "read" | "write"): void => {
    const anchorDir = regexAnchorDir(source);
    // A WRITE pattern needs no walk outside the writable roots (nothing else is writable: the whole disk is mounted read-only), and every pattern is walked under
    // every root it can match in: so a write pattern's walk is whole whatever its shape, and it is never refused nor reported.
    if (kind === "write") {
      const literal = anchorDir === undefined || anchorDir === "/" ? undefined : anchorDir.replace(/\/+$/, "") || "/";
      const own = literal === undefined ? undefined : canonOnce(literal);
      const levels = own === undefined ? undefined : regexMatchDepth(source);
      const at = own === undefined || levels === undefined ? undefined : { prefix: own, levels };
      // Its folder reached through a link, inside a root: walked there by the literal form (below, for reads), first, so the root's literal-only ask is not the one kept.
      if (literal !== undefined && own !== undefined && own !== literal && insideARoot(own)) expandUnder([own], source, into, at, { real: own, literal });
      expandUnder(distinctOnce(given, () => [...given, ...roots]), source, into, at);
      return;
    }
    // READ only (the write side above needs no walk outside the roots, so it never refuses: the asymmetry is deliberate): a regex that names no folder can't be
    // walked outside the roots, so it is refused rather than applied as if it held.
    if (anchorDir === undefined) {
      if (paired.has(source)) return; // walked under its entry's folder, below
      throw new SandboxConfigError(`sandbox: the read deny pattern ${JSON.stringify(source)} names no folder the Linux sandbox can walk to find its matches (it does not start with ^/ and a literal path, or it has a top-level |), and no denyReadGlobEntries entry pairs it with its folder: refused (a deny that would mask nothing outside the writable roots is never applied as if it held; split a glob with computeDenyPaths)`, { code: "unwalkable-read-pattern", patterns: [source] });
    }
    if (anchorDir === "/") {
      rootsOnly(source, "/", "filesystem-root");
      expandUnder(distinctOnce(roots, () => roots), source, into);
      return;
    }
    const literal = anchorDir.replace(/\/+$/, "") || "/";
    const own = canonOnce(literal);
    // Walked at its own folder (the given prefixes are not needed: each pattern names its own; asking every pattern under every given prefix it could match made a
    // bounded pattern walk a home unbounded because another pattern's prefix was the home), only as deep as its first match can lie (`regexMatchDepth`), and under
    // the roots. Under a root its folder is walked with the root.
    const levels = regexMatchDepth(source);
    const at = levels === undefined ? undefined : { prefix: own, levels };
    // Its folder reached through a link (`/home/u` -> `/var/home/u`): the walk lists the REAL paths, which a regex written on the literal path never matches, so nothing
    // was masked. It is walked at the real folder (inside a root too: the root's walk can't match it either), each path tested in its literal form and the REAL path
    // masked. Asked first, so the same pattern asked there again (a root, its paired entry) is not kept in the literal-only form.
    const linked = own !== literal ? { real: own, literal } : undefined;
    // An UNBOUNDED pattern whose folder holds a writable root (`~/**/x`, a folder above the project): the same residual as one anchored at `/`. Walked under the roots
    // only and reported: the home itself is never walked, so a large home never hides itself from every command. The file tools still judge such a rule at each call, everywhere.
    if (levels === undefined && holdsARoot(own)) {
      rootsOnly(source, own, "unbounded-above-root");
      if (linked !== undefined) expandUnder(roots.filter((r) => r === own || r.startsWith(`${own}/`)), source, into, undefined, linked);
      expandUnder(distinctOnce(roots, () => roots), source, into);
      return;
    }
    // Every other read pattern (bounded, or at a folder that holds no root) is walked whole; if that walk can't finish, its folder is masked whole for reads (below).
    if (linked !== undefined) expandUnder([own], source, into, at, linked);
    expandUnder(distinct([...roots, ...(insideARoot(own) ? [] : [own])]), source, into, at);
  };

  // filesystem.denyWrite and denyRead: plain paths, and the glob-shaped ones as what they match now (under the folder each names, the fixed prefixes the caller
  // gave, and every writable root).
  for (const p of input.denyWritePaths ?? []) denyWrite.add(canon(p));
  const writeGiven = input.denyWriteGlobFixedPrefixes ?? [];
  for (const r of input.denyWriteRegexes ?? []) callerPattern(r, writeGiven, denyWrite, "write");
  for (const p of input.denyReadPaths ?? []) denyRead.add(canon(p));
  // What the HOST's own glob read denies match now (`hostGlobDenyRegexes`) is kept apart: an allow counts inside it, as in the profile; what every other pattern matches is firm (no allow re-opens it).
  // Which set a match goes to is the only thing this split decides; WHERE each pattern is walked is `callerPattern`'s rule, the same for both sets.
  const hostGlobSet = new Set(input.hostGlobDenyRegexes ?? []);
  readSets.add(hostGlobMatches);
  readSets.add(otherGlobMatches);
  const readInto = (r: string): Set<string> => (hostGlobSet.has(r) ? hostGlobMatches : otherGlobMatches);
  const readGiven = input.denyReadGlobFixedPrefixes ?? [];
  for (const r of input.denyReadRegexes ?? []) callerPattern(r, readGiven, readInto(r), "read");
  for (const e of input.denyReadGlobEntries ?? []) {
    // An entry whose folder is `/` (`/**/.env`: `globDenyEntriesOf` pairs it with "/") is the residual: walked under the roots, never from `/` (before this its walk
    // started at `/` and read the whole disk until its share of the command's allowance ran out, masking whatever it had reached by then).
    if (e.fixedPrefix === "/" || e.fixedPrefix === "" || regexAnchorDir(e.regex) === "/") {
      rootsOnly(e.regex, "/", "filesystem-root");
      expandUnder(distinctOnce(roots, () => roots), e.regex, readInto(e.regex));
      continue;
    }
    // A regex that names its folder: the same rules as above (its own folder, its depth, the residual for an unbounded one above a root, a link).
    if (regexAnchorDir(e.regex) !== undefined) { callerPattern(e.regex, [], readInto(e.regex), "read"); continue; }
    // One that names none, paired with a folder: walked there; an entry folder that holds a writable root is the residual (roots only, reported).
    const f = canonOnce(e.fixedPrefix);
    if (holdsARoot(f)) { rootsOnly(e.regex, f, "paired-folder-holds-root"); expandUnder(distinctOnce(roots, () => roots), e.regex, readInto(e.regex)); continue; }
    expandUnder([f], e.regex, readInto(e.regex));
  }
  // `allowRead`: the user's plain read denies (not the firm ones), for the allows that count (below, once every deny is in).
  // Only the host's own denies (`hostReadDenyKeys`) take an allow; every other read deny is firm here (the person's),
  // however it is spelled.
  const hostReadKeys = hostReadDenyKeys(input.denyReadPaths ?? [], input.allowReadWithin ?? [], false);
  const firmRead = new Set([...(input.firmDenyReadPaths ?? []).map(canon), ...(input.denyReadPaths ?? []).filter((d) => !hostReadKeys.has(placeKey(d, false))).map(canon)]);
  const userReadDenies = (input.denyReadPaths ?? []).map(canon).filter((d) => !firmRead.has(d));

  // The default write protections at cwd (`buildDefaultWriteProtectionBlock`): plain, and at any depth under cwd.
  const proj = brand.projectDirName;
  const entries: { rel: string; isDir: boolean }[] = [
    ...DEFAULT_PROTECTED_FILES.map((rel) => ({ rel, isDir: false })),
    { rel: `${proj}/mcp.json`, isDir: false },
    ...DEFAULT_PROTECTED_DIRS.map((rel) => ({ rel, isDir: true })),
    ...PROJECT_DIR_PROTECTED_KINDS.map((kind) => ({ rel: `${proj}/${kind}`, isDir: true })),
    { rel: ".git/hooks", isDir: true },
    ...(input.allowGitConfigWrites === true ? [] : [{ rel: ".git/config", isDir: false }]),
  ];
  const cwd = canon(input.cwd);
  for (const e of entries) {
    denyWrite.add(join(cwd, e.rel));
    expandUnder([cwd], recursiveGlobToSbplRegexSource(join(cwd, "**", e.rel)), denyWrite);
  }
  // The control plane under every writable root, and at any depth (case-folded, as the Seatbelt regexes are).
  const controlPlaneDirs = [...new Set([brand.projectDirName, brand.homeDirName])];
  for (const r of roots) for (const f of CONTROL_PLANE_FILES) denyWrite.add(join(r, proj, f));
  for (const dir of controlPlaneDirs) {
    const cp = controlPlaneRegexes(dir);
    for (const source of [cp.rules, cp.settings, cp.settingsLocal]) expandUnder(roots, source, denyWrite);
  }
  // The home floor (`buildHomeSelfGrantFloor`), the checkpoint store and the image working folder.
  for (const root of [...new Set([input.winterHome, input.storeHome].filter((a): a is string => a !== undefined && a.length > 0).map(canon))]) {
    for (const name of ["settings.json", "settings.local.json", globalConfigFileName(brand), "agents", "plugins"]) denyWrite.add(join(root, name));
  }
  for (const a of anchors) {
    denyWrite.add(join(a, "file-history"));
    denyWrite.add(join(a, IMAGE_PREP_DIRNAME));
  }
  // The run folders and the provider-state files, read-denied.
  if (winterRoot !== undefined) denyRead.add(join(winterRoot, "run"));
  if (input.winterHome !== undefined) denyRead.add(join(canon(input.winterHome), "run"));
  for (const a of anchors) expandUnder(distinct([join(a, "projects")]), providerStateReadDenyRegex(sbplRegexLiteral(a)), denyRead);
  // A walk that couldn't finish (`expandPatternsChecked`) left what lies past it unmatched: no writable root that
  // holds that prefix, or lies inside it, is kept, so nothing past the walk is writable (fails closed).
  const unfinished: string[] = [];
  // What each unfinished walk did not reach (`WalkResult`): the folders it did not enter, why, and the parents put in place of too many of them. An expander that names none
  // leaves the prefix whole as what it did not reach.
  const gaps = new Map<string, { unwalked?: string[]; short?: WalkShortfall[]; collapsed?: string[] }>();
  // The working folder's walk first: a command's budget (`perCommandExpander`) goes to where it runs before the rest.
  // Then the prefixes whose size an earlier walk remembers, smallest first (so a giant folder is what drops, not sixty
  // small ones), then the ones never walked, in their order, each on a fair share of what's left (`WalkHint`).
  const inCwd = (p: string) => p === cwd || p.startsWith(`${cwd}/`);
  const sizeOf = (p: string): number | undefined => o.sizeOf?.(p);
  const rank = (p: string): [number, number] => {
    if (inCwd(p)) return [0, 0];
    const s = sizeOf(p);
    return s === undefined ? [2, 0] : [1, s];
  };
  const ordered = [...wanted].map((e, i) => ({ e, i, r: rank(e[0]) }))
    .sort((a, b) => a.r[0] - b.r[0] || a.r[1] - b.r[1] || a.i - b.i).map((x) => x.e);
  for (const [n, [prefix, list]] of ordered.entries()) {
    // Only as deep as every pattern asked here needs (each one's own folder and exact depth); one unbounded pattern makes the walk unbounded.
    const levels = list.every((w) => w.levels !== undefined) ? Math.max(...list.map((w) => w.levels!)) : undefined;
    const got = expand(prefix, list.map((w) => w.re), { first: inCwd(prefix), remaining: ordered.length - n, ...(levels !== undefined ? { levels } : {}) });
    const found = Array.isArray(got) ? got : got.found;
    if (!Array.isArray(got) && !got.complete) {
      unfinished.push(prefix);
      gaps.set(prefix, { ...(got.unwalked !== undefined ? { unwalked: got.unwalked } : {}), ...(got.short !== undefined ? { short: got.short } : {}), ...(got.collapsed !== undefined ? { collapsed: got.collapsed } : {}) });
    }
    list.forEach((w, i) => { for (const p of found[i] ?? []) w.into.add(p); });
  }
  // A root is dropped when a walk that couldn't finish lies AT it or INSIDE it: something in it went unread. A root that
  // lies INSIDE an unfinished walk (the working folder inside a home's big top folder, both write roots) is kept when its
  // own walk finished and asked every pattern of that outer walk that can match in it: what it holds is then known whole
  // (`expandUnder` queues a pattern under each write root it can match in). Else it is dropped too (a pattern asked only
  // at the outer prefix, like the working folder's own protections asked under the working folder alone, left it unread).
  // The outer root is dropped (read-only); the inner one is bound writable inside it.
  const within = (p: string, r: string) => p === r || p.startsWith(r.endsWith("/") ? r : `${r}/`);
  const walkedWhole =(root: string, outer: string): boolean => {
    if (unfinished.includes(root)) return false;
    const mine = new Set((wanted.get(root) ?? []).map((w) => w.re));
    return (wanted.get(outer) ?? []).every((w) => !mayMatchUnder(regexAnchorDir(w.re.source), root) || mine.has(w.re));
  };
  // A READ pattern's walk that couldn't finish, anywhere (outside the roots or in one): what it did not reach is unknown, so EACH FOLDER IT DID NOT ENTER is masked for reads
  // in this command (fails closed for those folders only: what it walked stays readable, the matches it found are masked as any match) and the run says so
  // (`unfinishedReadWalks`). Never refused (a command that fills its own folder must not be able to refuse other sessions' commands), never applied in part. A folder inside
  // a write root whose own walk finished whole for every pattern asked here is not masked (that walk reached it). Inside a root the root is also dropped below, as for a write
  // pattern (the write side's rule). An expander that names no folder leaves the whole prefix as the one masked.
  const unfinishedReads: UnfinishedReadWalk[] = [];
  // The folders masked here that no other deny had named (only those may be left to a deny around them, below), and how many masks this command has drawn: past
  // `UNWALKED_MASKS_PER_COMMAND`, a walk's folders are put under their nearest common parents (each a mount on bubblewrap's argument list), in the walks' order (the working
  // folder's first), at the least the walk's own folder whole.
  const maskOnly = new Set<string>();
  let masksLeft = UNWALKED_MASKS_PER_COMMAND;
  for (const u of unfinished) {
    const readItems = (wanted.get(u) ?? []).filter((w) => readSets.has(w.into));
    const reads = [...new Set(readItems.map((w) => w.source))];
    if (reads.length === 0) continue;
    const gap = gaps.get(u) ?? {};
    const reachedElsewhere = (m: string): boolean => roots.some((r) => r !== u && within(r, u) && within(m, r) && walkedWhole(r, u));
    // Every read pattern here bounded (`regexMatchDepth`): a folder at or below their deepest first match holds none of their matches (the walk went deeper for a write
    // pattern asked at the same folder), so it is not masked for reads.
    const readDepth = readItems.every((w) => w.levels !== undefined) ? Math.max(...readItems.map((w) => w.levels!)) : undefined;
    const levelOf = (m: string): number => (m === u ? 0 : m.slice(u.length).split("/").filter((c) => c !== "").length);
    let masked = (gap.unwalked ?? [u]).filter((m) => !reachedElsewhere(m) && (readDepth === undefined || levelOf(m) < readDepth));
    let climbed: string[] = [];
    if (masked.length > masksLeft) {
      if (masksLeft >= 1) {
        const c = collapseUnwalked(u, masked, masksLeft);
        masked = c.unwalked;
        climbed = c.collapsed;
      } else {
        masked = [u];
        climbed = [u];
      }
    }
    masksLeft -= masked.length;
    for (const m of masked) {
      if (!denyRead.has(m)) maskOnly.add(m);
      denyRead.add(m);
    }
    const collapsed = [...new Set([...(gap.collapsed ?? []), ...climbed])].filter((c) => masked.includes(c));
    unfinishedReads.push({ folder: u, patterns: reads, masked, ...(gap.short !== undefined ? { by: gap.short } : {}), ...(collapsed.length > 0 ? { collapsed } : {}) });
  }
  const inUnfinishedRead = (p: string): boolean => unfinishedReads.some((f) => f.masked.some((m) => underPath(p, m)));
  const notHeld = roots.flatMap((root) => {
    // A served root holds nothing of the runtime's (no hold, mask or walk there; its protections are the serving computer's): an unfinished walk of a folder around it,
    // which never entered it, leaves it writable.
    if (isServed(root)) return [];
    const prefix = unfinished.find((u) => within(u, root)) ?? unfinished.find((u) => within(root, u) && !walkedWhole(root, u));
    return prefix === undefined ? [] : [{ root, prefix }];
  });
  if (notHeld.length > 0) {
    const out = new Set(notHeld.map((n) => n.root));
    roots.splice(0, roots.length, ...roots.filter((r) => !out.has(r)));
  }
  // The protected folders a mount can only cover once they exist (#74's review B1): each root's project dot-dir (so its
  // control-plane files are held by it), the cwd's protected folders, and the cwd's `.git/hooks` (the caller makes that
  // one only inside an existing `.git`). Empty folders: git doesn't see them. Not the editors' and claude's folders in
  // the home itself (a session there doesn't make another tool's config folder): there the end-of-run move covers them.
  const inHome = input.home !== undefined && canon(input.home) === cwd;
  // The sandbox's own bookkeeping (`linux-runs.ts`), read by the host's unsandboxed recovery: write-denied, and made
  // before the run so a mount holds them (#74's review, check 3).
  const runsBase = input.winterHome !== undefined ? canon(input.winterHome) : winterRoot;
  const bookkeeping = runsBase === undefined ? [] : [join(runsBase, "quarantine"), join(runsBase, "sandbox-runs")];
  for (const b of bookkeeping) denyWrite.add(b);
  const ensureFolders = [...new Set([...roots.map((r) => join(r, proj)), ...(inHome ? [] : DEFAULT_PROTECTED_DIRS.map((rel) => join(cwd, rel))), join(cwd, ".git", "hooks"), ...bookkeeping])];
  // The allows that count (`readAllowsInsideDenies`): strictly inside a user's plain read deny, and inside no other read
  // deny of any kind (a pattern's match, the run folder, a provider-state file, the host's protection), nor equal to one.
  // A plain user deny inside an allowed folder is masked again after it (`buildBwrapPlan`): the deepest wins.
  const userSet = new Set(userReadDenies);
  // Every pattern deny's matches are masked, the host's own (`hostGlobDenyRegexes`) and the rest, except what a host glob allow below re-opens.
  for (const m of otherGlobMatches) {
    if (!denyRead.has(m)) maskOnly.add(m);
    denyRead.add(m);
  }
  const plainAllowRead = readAllowsInsideDenies((input.allowReadPaths ?? []).filter((a) => allowFreeOfLinksInDenies(a, [...denyRead, ...hostGlobMatches], false)).map(canon), userReadDenies, [...firmRead])
    .filter((a) => [...denyRead].every((e) => !underPath(a, e) || (userSet.has(e) && e !== a)) && !inUnfinishedRead(a));
  // An allow inside (or equal to) a match of a host glob read deny counts when no firm path, no other pattern deny and none of its matches holds it (an allow never wins over a non-host deny).
  // Judged with the real-prefix twins (`hostAndOtherReadRegexes`), as the profile does: an allow is tested on its real path, so a pattern spelled through a link is tested on its real folder too.
  const { host: hostRegexList, other: otherRegexList } = hostAndOtherReadRegexes([...new Set([...hostGlobSet, ...(input.denyReadRegexes ?? [])])], hostGlobSet);
  const globAllowRead = hostRegexList.length === 0 ? [] : [...new Set((input.allowReadPaths ?? []).filter((a) => allowFreeOfLinksInDenies(a, [...denyRead, ...hostGlobMatches], false) && allowFreeOfLinksInGlobDenies(a, hostRegexList, false)).map(canon))]
    .filter((a) => a !== "/" && hostRegexList.some((r) => globHoldsAllow(r, a, false)) && !otherRegexList.some((r) => regexMatchesPath(r, a, false))
      && ![...firmRead].some((x) => underPath(a, x)) && ![...otherGlobMatches].some((x) => underPath(a, x)) && !inUnfinishedRead(a));
  // The host's matches at or inside such an allow are not masked (the allow is the host's own word); every other one is.
  for (const m of hostGlobMatches) {
    if (globAllowRead.some((a) => underPath(m, a))) continue;
    if (!denyRead.has(m)) maskOnly.add(m);
    denyRead.add(m);
  }
  const allowRead = [...new Set([...plainAllowRead, ...globAllowRead])].filter((p) => !isServed(p));
  // Nothing at or inside a served root reaches bubblewrap or the disk: no hold, mask or bind there, and no folder made there.
  for (const set of [denyWrite, denyRead]) for (const p of [...set]) if (isServed(p)) set.delete(p);
  // The caller's own denies at or inside a served root (its plain paths, and the patterns whose folder lies there), which this sandbox does not apply there: named on the
  // run's result (`deniesInServedRoots`), the runtime's own protections left out (they are dropped in every served root alike).
  const servedDenies = served.length === 0 ? undefined : (() => {
    const pick = (paths: readonly string[] | undefined, regexes: readonly string[] | undefined): string[] => [...new Set([
      ...(paths ?? []).filter((d) => isServed(canon(d))),
      ...(regexes ?? []).filter((r) => { const at = regexAnchorDir(r); return at !== undefined && at !== "/" && isServed(canon(at.replace(/\/+$/, ""))); }),
    ])];
    const read = pick(input.denyReadPaths, input.denyReadRegexes), write = pick(input.denyWritePaths, input.denyWriteRegexes);
    return read.length + write.length === 0 ? undefined : { read, write };
  })();
  ensureFolders.splice(0, ensureFolders.length, ...ensureFolders.filter((p) => !isServed(p)));
  // A pattern's match, or a folder masked only for an unfinished walk, that lies inside another read deny (a person's plain deny, a match, another masked folder), with no
  // allowed path around it there, is hidden by that deny already: it is not mounted on its own, so its NAME never shows as a mount point inside a folder the command may not
  // read. A path some deny names itself (`maskOnly` leaves it out) stays: the allows' layering masks it again inside an allowed folder. Nothing in a served root is masked
  // (no walk enters one: the report stays true to what was mounted).
  const coveredByAnother = (m: string): boolean => [...denyRead].some((d) => d !== m && underPath(m, d)) && !allowRead.some((a) => underPath(m, a));
  for (const m of [...maskOnly].sort((x, y) => y.length - x.length)) if (coveredByAnother(m)) denyRead.delete(m);
  for (const f of unfinishedReads) {
    f.masked = f.masked.filter((m) => !isServed(m) && (!maskOnly.has(m) || denyRead.has(m)));
    if (f.collapsed !== undefined) { f.collapsed = f.collapsed.filter((c) => f.masked.includes(c)); if (f.collapsed.length === 0) delete f.collapsed; }
  }
  return { ...(servedDenies !== undefined ? { deniesInServedRoots: servedDenies } : {}), writableRoots: roots, denyWrite: [...denyWrite], denyRead: [...denyRead], ensureFolders, ...((reopening?.reopened.length ?? 0) > 0 ? { reopened: reopening!.reopened.map((r) => r.root) } : {}), ...((reopening?.notReopened.length ?? 0) > 0 ? { writeNotReopened: reopening!.notReopened } : {}), ...(notHeld.length > 0 ? { notHeld } : {}), ...(allowRead.length > 0 ? { allowRead } : {}), ...(notWalkedEverywhere.size > 0 ? { denyPatternsNotWalkedEverywhere: [...notWalkedEverywhere] } : {}), ...(walkDetails.size > 0 ? { denyPatternWalkDetails: [...walkDetails.values()] } : {}), ...(unfinishedReads.length > 0 ? { unfinishedReadWalks: unfinishedReads } : {}) };
}

/** Linux: a folder whose walk for a read deny pattern could not finish within one command's allowance (`PATTERN_WALK_PER_COMMAND`): the part the walk did not reach was masked
 *  for reads in that command (what lies there is unknown, so nothing in it is shown); what it walked stays readable and the matches it found are masked as any match.
 *  `patterns`: the read patterns asked there. `masked`: the folders masked, each one the walk did not enter (at most `UNWALKED_MASKS_PER_WALK`, and
 *  `UNWALKED_MASKS_PER_COMMAND` for all walks together; `folder` itself when it entered nothing). A host reads `masked`, never the entry's presence: `masked: []` means
 *  NOTHING was hidden for reads, though the walk did not finish (what it had not reached held no folder, or every such folder lies inside another read deny, which hides it). `by`: why the walk stopped (`entries`, `depth`, or `time`: the clock, a backstop). `collapsed`: the folders among
 *  `masked` put in place of their unwalked children because there were too many to mask one by one (each hides what the walk did read inside it). */
export interface UnfinishedReadWalk { folder: string; patterns: string[]; masked: string[]; by?: WalkShortfall[]; collapsed?: string[] }
