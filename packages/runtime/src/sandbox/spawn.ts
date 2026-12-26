import { personFloorOf } from "./person-floor.ts";
import { DEFAULT_MAX_STREAMED_BYTES } from "./execution-limits.ts";
import type { HostOutputTransport } from "./host-output.ts";
// Task 3 (Lane C, WS-12 §3/§4): execution-path SELECTION and the actual OS-level spawn. Everything
// platform-specific lives here (never in profile.ts, which stays pure/linux-safe): resolving the
// real per-user temp dir via `getconf`, checking /usr/bin/sandbox-exec, and the real child_process
// spawn with process-group kill semantics (WS-12 §5.2, carried verbatim from Norma's
// agent/tools/bash.ts).
//
// This module is the single place tools/impl/bash.ts and tools/impl/monitor.ts both go through for
// "run a shell command under whatever fence the effective config selects" -- keeping the sandbox
// MECHANISM (this file + profile.ts) independent of either tool's own contract (output capping,
// background-task registration, WS message framing, ...).
import { accessSync, chmodSync, closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, statSync, mkdirSync, mkdtempSync, opendirSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { WINTER_BRAND } from "@waifucave/clover-agent-sdk";
import { anchorOf, beginLinuxRun, heldPathOf, lexists, recoverCrashedLinuxRuns, type HeldPath, type RunReport, type UnheldPath, type WriteRootLeftOut, type WriteRootReadOnly, putAwayOrNote, type LinuxRunRoots, type RecoveryCheck } from "./linux-runs.ts";
import { claimFolders, folderId, type FolderClaims, type MadeFolder } from "./folder-claims.ts";
export { quarantinePlanted, sweepLinuxRuns, type UnheldPath } from "./linux-runs.ts";
import { BWRAP_SYSTEM_PATHS, buildBwrapPlan, bwrapHasJsonStatus, linuxAllowBindMode, openAllowedNoFollow, openRootNoFollow, WriteRootChangedError, recheckAllowed, type LinuxAllowBindMode, bwrapHasDisableUserns, bwrapWorks, findBwrap, perCommandExpander, heldFolderNote, hostMountStops, mountTablePoints, PATTERN_WALK_PER_COMMAND, realBwrapFs, startsInWalkStop, unixSocketFilter, hostUnixSocketFilter, walkSizes, type WalkShortfall } from "./linux-bwrap.ts";
import { closeOwnedLauncherFds, composeLauncher, launcherDidNotStart, openBwrapArgs, perCommandEnded, type LauncherReport, type SandboxApplied } from "./launcher.ts";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  buildSeatbeltProfile,
  fitSeatbeltProfile,
  SEATBELT_PATH_FILTERS_BUDGET,
  plainReadAllows,
  hostGlobReadRegexes,
  linuxSandboxListsFor,
  writeReopens,
  type SeatbeltProfileInput,
  type SandboxBrand,
  canonicalizePath,
  resolveNetworkPosture,
  SandboxConfigError,
  type SandboxSettings,
  type WriteNotReopenedCode,
  type UnfinishedReadWalk,
} from "./profile.ts";
import { globDenyEntriesOf, splitDenyPathsByGlobShape, type GlobDenyEntry } from "../permissions/file-rules.ts";
import { currentHostCodeProtectionPaths, currentHostWalkStops, hardLinkedDeniedFiles, hardLinkedDenyNote } from "./host-code-protection.ts";
import { trackProcessGroup } from "../process-groups.ts";
import { buildMandatoryFloorProfile, hasMandatoryFloor, type HostExecutionFloor, type HostCodeProcessScope, type HostCodeProcessHandle } from "@waifucave/clover-agent-sdk";
import { currentHostCodeProcessClient, hostCodeProcessBrokerRequired, requireBoundHandle } from "./host-code-process.ts";
import { currentHostChildFloorProfile, prepareHostChildLaunch } from "./host-child-floor.ts";
import { basename, dirname } from "node:path";
import { findCaseVariantsOf, isOnCaseSensitiveVolume } from "./case-variants.ts";
import { newSandboxViolationTag, startViolationMonitor, stoppedWritesOnly, tagSeatbeltDenials, VIOLATION_STREAM_MARGIN_SECONDS, type SandboxViolationReport, type ViolationMonitor } from "./violations.ts";

// ---------------------------------------------------------------------------------------------
// §3: sandbox availability (darwin + /usr/bin/sandbox-exec present)
// ---------------------------------------------------------------------------------------------

const REAL_SANDBOX_EXEC_PATH = "/usr/bin/sandbox-exec";

/**
 * macOS: the folder this process writes each command's Seatbelt profile to (`sandbox-exec -f`; `-p` put the profile on the command line, where a
 * profile over the argument limit, about 1 MB, could not start at all). One folder per process, made like `mkdtemp` (a random name, mode 0700),
 * checked before every use (a real folder, not a link, owned by this user, mode 0700) and made afresh when a check fails or it is gone. Every profile drawn here write-denies it (and, as for every plain deny, renames of it and its ancestors), so a
 * sandboxed command can't replace a profile between its write and `sandbox-exec`'s read. Each file is mode 600 and removed after its spawn
 * on every path (`writeSeatbeltProfileFile`, and the run's end).
 */
let seatbeltProfileFolder: string | undefined;
export function seatbeltProfileDir(): string {
  if (seatbeltProfileFolder !== undefined) {
    try {
      const s = lstatSync(seatbeltProfileFolder);
      if (s.isDirectory() && (s.mode & 0o777) === 0o700 && (process.getuid === undefined || s.uid === process.getuid())) return seatbeltProfileFolder;
    } catch {
      /* gone: made again below */
    }
  }
  // macOS: under `/private/tmp`, never the per-user temp folder, where every profile lets a command make and remove the folder's own entries.
  const made = mkdtempSync(join(process.platform === "darwin" && existsSync("/private/tmp") ? "/private/tmp" : tmpdir(), "sandbox-profiles-"));
  chmodSync(made, 0o700);
  seatbeltProfileFolder = canonicalizePath(made);
  // The folder goes when the process ends (its files go after each spawn).
  const folder = seatbeltProfileFolder;
  process.once("exit", () => {
    try { rmSync(folder, { recursive: true, force: true }); } catch { /* best effort */ }
  });
  return seatbeltProfileFolder;
}

/** Tests only: the folder `seatbeltProfileDir` checks next (as if made earlier), or none. */
export function setSeatbeltProfileDirForTest(dir: string | undefined): void {
  seatbeltProfileFolder = dir;
}

/** Writes one command's profile to a new file (mode 600, created exclusively) in `seatbeltProfileDir`; returns its path. */
function writeSeatbeltProfileFile(dir: string, profile: string): string {
  // The folder is checked again right before the write (`seatbeltProfileDir`); one replaced since the profile was drawn (its deny names the folder) refuses.
  if (seatbeltProfileDir() !== dir) throw new SandboxUnavailableError("sandbox: the folder of the sandbox's profile changed while the command was being started: refused, nothing ran");
  const file = join(dir, `${randomUUID()}.sb`);
  // Created exclusively, never through a link, mode 600.
  const fd = openSync(file, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
  try {
    writeFileSync(fd, profile);
  } finally {
    closeSync(fd);
  }
  return file;
}

// `checkPath` is a TEST-ONLY injection seam (never used for the real spawn below, which always
// targets the real binary once this check passes) -- WS-12 §3's "typed unavailability error" path
// needs to be exercised on a machine that legitimately HAS sandbox-exec (this dev box does), so the
// unavailable branch must be reachable without uninstalling anything.
export function isSandboxAvailable(checkPath: string = REAL_SANDBOX_EXEC_PATH): boolean {
  if (process.platform === "darwin") return existsSync(checkPath);
  // Linux: bubblewrap at a system path that can start a sandbox here, and a seccomp filter for this architecture
  // (linux-bwrap.ts). A `checkPath` other than the default names the bwrap to check (the same test seam).
  if (process.platform === "linux") return linuxSandboxReady(checkPath === REAL_SANDBOX_EXEC_PATH ? undefined : checkPath);
  return false;
}

/** Linux: whether bubblewrap (at `bin`, or the first system path holding it) can sandbox a command here. */
export function linuxSandboxReady(bin: string | undefined = findBwrap()): boolean {
  return bin !== undefined && existsSync(bin) && unixSocketFilter() !== null && bwrapWorks(bin);
}

/** Whether a sandboxed command can run for a session with these settings: the platform's sandbox, or, on Linux, the
 *  host's own (`hostFenced`), once this process is verified to be confined (`linuxHostConfinement`). */
export function commandSandboxAvailable(settings: Pick<SandboxSettings, "hostFenced"> | undefined, checkPath?: string): boolean {
  if (process.platform === "linux" && settings?.hostFenced === true) return linuxHostConfinement().ok;
  return isSandboxAvailable(checkPath);
}

let hostConfinement: { ok: true } | { ok: false; reason: string } | undefined;
/**
 * Linux, `hostFenced`: is THIS process really confined, as a host that says so must have done? Verified, never
 * assumed: `/proc/self/status` says no new privileges (`NoNewPrivs: 1`) and a seccomp filter (`Seccomp: 2`), and
 * making a user namespace fails (`unshare -U` refused, as under bubblewrap's `--disable-userns`). Anything else, or
 * anything that can't be checked, is not confined. Once per process.
 *
 * A heuristic, not a proof: these say a sandbox of some kind holds the process, not that it fences what the host's
 * policy says. It is acceptable only because `hostFenced` is the host's alone now (`config.sandbox`; every settings
 * file drops it, `tightenOnlySandbox`): the check guards a host that says so by mistake, not a hostile caller.
 */
export function linuxHostConfinement(): { ok: true } | { ok: false; reason: string } {
  if (hostConfinement !== undefined) return hostConfinement;
  if (process.platform !== "linux") return { ok: false, reason: "hostFenced is Linux's" };
  let status: string | undefined;
  try {
    status = readFileSync("/proc/self/status", "utf8");
  } catch {
    status = undefined;
  }
  const unshareExists = existsSync("/usr/bin/unshare");
  hostConfinement = judgeHostConfinement({ status, unshareExists, unshareStatus: () => spawnSync("/usr/bin/unshare", ["-U", "/bin/true"], { stdio: "ignore", timeout: 5_000 }).status });
  return hostConfinement;
}

/** `linuxHostConfinement`'s verdict from what it read: the status file (undefined when unreadable), and whether
 *  `unshare -U /bin/true` exists and how it ended (0 = a user namespace was made). */
export function judgeHostConfinement(facts: { status: string | undefined; unshareExists: boolean; unshareStatus: () => number | null }): { ok: true } | { ok: false; reason: string } {
  if (facts.status === undefined) return { ok: false, reason: "/proc/self/status can't be read" };
  if (!/^NoNewPrivs:\s*1\s*$/m.test(facts.status)) return { ok: false, reason: "the process may still gain privileges (NoNewPrivs isn't 1)" };
  if (!/^Seccomp:\s*2\s*$/m.test(facts.status)) return { ok: false, reason: "no seccomp filter applies to the process (Seccomp isn't 2)" };
  if (!facts.unshareExists) return { ok: false, reason: "/usr/bin/unshare isn't there to check user namespaces" };
  if (facts.unshareStatus() === 0) return { ok: false, reason: "the process can still make a user namespace" };
  return { ok: true };
}

/** Test seam: forgets what `linuxHostConfinement` found. */
export function resetHostConfinementForTest(): void {
  hostConfinement = undefined;
}

/** What a sandboxed command is refused with when no sandbox can run here (WS-12 §3), per platform. */
export function sandboxUnavailableMessage(): string {
  return process.platform === "linux"
    ? `sandbox is required by the effective configuration but bubblewrap is unavailable on this host (bwrap at ${BWRAP_SYSTEM_PATHS.join(", ")}, able to start a sandbox, on x64 or arm64) (WS-12 §3) -- refusing to silently run unsandboxed`
    : "sandbox is required by the effective configuration but /usr/bin/sandbox-exec is unavailable on this host (WS-12 §3) -- refusing to silently run unsandboxed";
}

// WS-12 §3: "sandboxed execution MUST fail with a typed unavailability error -- never silently
// degrade to an unsandboxed spawn." A named class so a caller (tools/impl/bash.ts) can map it onto
// the `"unavailable"` posture in the tool result (§8) rather than a generic execution failure.
export class SandboxUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxUnavailableError";
  }
}

/**
 * A write root on a case-SENSITIVE volume has a case variant that already exists (`/v/proj` and a
 * distinct `/v/PROJ`), or a folder on the way to it could not be listed, so a variant cannot be ruled
 * out. Seatbelt matches paths ignoring case, so the sandbox would let the command write into a variant
 * too, and no profile rule can exclude it without also excluding the root (see profile.ts's
 * `buildCaseVariantRootFence`). The command is refused rather than run with that hole; a subclass of
 * `SandboxUnavailableError`, so every caller already reports it to the model as an error (Bash in its
 * result; Monitor and background Bash in their later "failed to start" notification).
 */
export class SandboxCaseVariantError extends SandboxUnavailableError {
  readonly unlistable: string | undefined;
  constructor(readonly root: string, readonly variants: readonly string[], unlistable?: string) {
    super(
      unlistable !== undefined
        ? `the sandbox cannot run this command: the writable folder ${JSON.stringify(root)} is on a case-sensitive volume, and the folder ` +
            `${JSON.stringify(unlistable)} on the way to it cannot be listed, so the sandbox cannot rule out a folder or file there that ` +
            "differs from it only in letter case. macOS's sandbox matches paths ignoring case, so it would let the command write into such a " +
            "variant too. Make that folder listable, or run the command outside the sandbox."
        : `the sandbox cannot run this command: the writable folder ${JSON.stringify(root)} is on a case-sensitive volume next to ` +
            `${variants.map((v) => JSON.stringify(v)).join(", ")}, which differs from it only in letter case. macOS's sandbox matches ` +
            "paths ignoring case, so it would let the command write there too. Rename one of them, or run the command outside the sandbox.",
    );
    this.name = "SandboxCaseVariantError";
    this.unlistable = unlistable;
  }
}

/**
 * Checks that no write root has an existing case variant (throws `SandboxCaseVariantError` when one does,
 * or when a folder on the way cannot be listed) and returns the canonical write roots that sit on a
 * case-sensitive volume, or whose parent folder does, for the profile's create fence. EVERY root is scanned, not only the ones on a
 * case-sensitive volume: a root on a case-insensitive volume mounted under a case-sensitive one has
 * case-sensitive ancestors, and the scan checks each level's volume as it walks. On the default volume
 * the scan lists nothing (one `pathconf` per path level) and the result is empty, which keeps the
 * profile byte-identical there.
 *
 * A snapshot, not a fence: a variant that appears after this check (made by the user, another session,
 * or an approved unsandboxed command) is writable by the sandboxed command for its whole lifetime.
 */
export function caseSensitiveWriteRootsOrRefuse(roots: readonly string[]): string[] {
  const canonical = [...new Set(roots.map(canonicalizePath))];
  for (const root of canonical) {
    const scan = findCaseVariantsOf(root, canonical.filter((r) => r !== root));
    if (scan.unlistable !== undefined || scan.variants.length > 0) throw new SandboxCaseVariantError(root, scan.variants, scan.unlistable);
  }
  // A variant of a root is created in the root's PARENT folder, so a root gets the create fence when the
  // root OR its parent is on a case-sensitive volume (a case-insensitive volume mounted at the root inside
  // a case-sensitive folder). Both are false on the default volume, which keeps the profile byte-identical.
  return canonical.filter((root) => isOnCaseSensitiveVolume(root) || isOnCaseSensitiveVolume(dirname(root)));
}

// ---------------------------------------------------------------------------------------------
// macOS per-user temp dir (WS-12 §5.2, verbatim carry from Norma's agent/sandbox.ts)
// ---------------------------------------------------------------------------------------------

// Resolved the SAME way the C library resolves it -- confstr(_CS_DARWIN_USER_TEMP_DIR), which
// `getconf DARWIN_USER_TEMP_DIR` exposes -- deliberately NOT os.tmpdir() (which reads $TMPDIR, and
// the bash tool overrides $TMPDIR for its own child to the per-session scratch dir; this needs the
// directory the child's libc will actually use no matter what the environment says). Cached for the
// process: fixed per user per boot, and this is on the path of every sandboxed call. A failure to
// resolve degrades to `null` (the mktemp convenience rule is simply omitted) rather than throwing.
let darwinTempDirCache: string | null | undefined;

export function resolveDarwinUserTempDir(): string | null {
  if (darwinTempDirCache !== undefined) return darwinTempDirCache;
  darwinTempDirCache = null;
  if (process.platform === "darwin") {
    try {
      const launch = prepareHostChildLaunch("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"]);
      const out = spawnSync(launch.command, launch.args, { encoding: "utf8" });
      const raw = out.stdout?.trim();
      if (raw) darwinTempDirCache = canonicalizePath(raw.replace(/\/+$/, ""));
    } catch {
      /* leave null */
    }
  }
  return darwinTempDirCache;
}

/** Test seam: forget the cached per-user temp dir so a test can observe resolution again. */
export function resetDarwinUserTempDirCacheForTest(): void {
  darwinTempDirCache = undefined;
}

// ---------------------------------------------------------------------------------------------
// §4.1: execution-path selection
// ---------------------------------------------------------------------------------------------

// §8's own vocabulary ("sandboxed / excluded / override-requested / unavailable"), plus
// "config-disabled" for the `enabled: false` row -- so a future auto-engine envelope integration
// maps 1:1 onto this type without a translation table. `resolveExecutionPath` below never itself
// produces "unavailable" (that is a FAILURE MODE of the "sandboxed" outcome once availability is
// actually checked, at spawn time -- see `runCommand`), but the union lives here because it is the
// one callers (tools/impl/*.ts) surface in a tool result.
export type SandboxPosture = "config-disabled" | "override-requested" | "excluded" | "sandboxed" | "unavailable";

export interface ResolveExecutionPathInput {
  settings: SandboxSettings;
  dangerouslyDisableSandbox?: boolean;
  command: string;
}

export interface ExecutionPathDecision {
  posture: Exclude<SandboxPosture, "unavailable">;
  /**
   * WS-12 §4: the call's OWN raw `dangerouslyDisableSandbox` flag, independent of which posture
   * actually won the first-match-wins table below -- so a result can show "the model asked for the
   * override" even on the rare path where `enabled: false` already made it moot (row 1 beats row 2).
   */
  sandboxOverrideRequested: boolean;
}

/**
 * WS-12 §4.1's own table, first-match-wins:
 *   1. `sandbox.enabled === false`                                  -> unsandboxed (config-disabled)
 *   2. `dangerouslyDisableSandbox: true` on the call, UNLESS `allowUnsandboxedCommands === false`
 *                                                                   -> unsandboxed (override-requested)
 *   3. command matches `excludedCommands` AND `allowUnsandboxedCommands` -> unsandboxed (excluded)
 *   4. otherwise                                                    -> sandboxed
 *
 * R3-6 (capture-pending, per this task's own brief): `excludedCommands` matching is EXACT-FULL-
 * COMMAND-STRING equality only -- no trimming, no argv[0] extraction, no prefix rule. WS-12 §12
 * open question 2 leaves the real matching semantics for a future WS-17 differential capture; this
 * is the deliberately narrow placeholder until that capture lands.
 */
export function resolveExecutionPath(input: ResolveExecutionPathInput): ExecutionPathDecision {
  const sandboxOverrideRequested = input.dangerouslyDisableSandbox === true;
  if (input.settings.enabled === false) return { posture: "config-disabled", sandboxOverrideRequested };
  // `allowUnsandboxedCommands: false` IGNORES the override (dist-session fixes, lane C C3): the
  // command runs sandboxed, as claude runs it when unsandboxed commands are disallowed by policy (the
  // override only takes a command out of the sandbox when the policy allows unsandboxed commands), and
  // the request is still recorded on the result. It used to honour the override whatever the policy
  // said.
  if (sandboxOverrideRequested && input.settings.allowUnsandboxedCommands !== false) return { posture: "override-requested", sandboxOverrideRequested };
  const isExcluded = input.settings.excludedCommands?.includes(input.command) === true;
  if (isExcluded && input.settings.allowUnsandboxedCommands === true) {
    return { posture: "excluded", sandboxOverrideRequested };
  }
  return { posture: "sandboxed", sandboxOverrideRequested };
}

// ---------------------------------------------------------------------------------------------
// runCommand: the real spawn, process-group kill, and 5 GB stream-kill (WS-12 §5.2/§6.3)
// ---------------------------------------------------------------------------------------------


/** Linux: what the sandbox decided at a command's start, for a caller that reports before the end (`onSpawned`): the write roots it could not hold (`notWritable`), the
 *  folders it hid from reads (`unfinishedReadWalks`) and the write roots left out of the command's sandbox (`writeRootsLeftOut`). The same as the end result's fields of
 *  those names. */
export interface RunCommandStartReport { notWritable?: string[]; unfinishedReadWalks?: UnfinishedReadWalk[]; writeRootsLeftOut?: WriteRootLeftOut[]; writeRootsReadOnly?: WriteRootReadOnly[] }

/** The host Code broker's start report, kept only in the shape the runtime makes (strings and the walk entries' fields): anything else is dropped, never trusted as a field. */
function startReportOf(r: unknown): RunCommandStartReport | undefined {
  if (r === null || typeof r !== "object") return undefined;
  const strings = (v: unknown): string[] | undefined => (Array.isArray(v) && v.length <= 100_000 && v.every((x) => typeof x === "string") ? [...v] : undefined);
  const o = r as Record<string, unknown>;
  const notWritable = strings(o.notWritable);
  const walks = Array.isArray(o.unfinishedReadWalks) ? o.unfinishedReadWalks.flatMap((w): UnfinishedReadWalk[] => {
    if (w === null || typeof w !== "object") return [];
    const e = w as Record<string, unknown>;
    const patterns = strings(e.patterns), masked = strings(e.masked), collapsed = e.collapsed === undefined ? undefined : strings(e.collapsed);
    const by = e.by === undefined ? undefined : (Array.isArray(e.by) && e.by.every((x) => x === "entries" || x === "depth" || x === "time") ? [...e.by] as WalkShortfall[] : null);
    if (typeof e.folder !== "string" || patterns === undefined || masked === undefined || by === null || (e.collapsed !== undefined && collapsed === undefined)) return [];
    return [{ folder: e.folder, patterns, masked, ...(by !== undefined ? { by } : {}), ...(collapsed !== undefined ? { collapsed } : {}) }];
  }) : [];
  const leftOut = Array.isArray(o.writeRootsLeftOut) && o.writeRootsLeftOut.length <= 100_000 ? o.writeRootsLeftOut.flatMap((l): WriteRootLeftOut[] => {
    if (l === null || typeof l !== "object") return [];
    const e = l as Record<string, unknown>;
    return typeof e.path === "string" && (e.reason === "missing" || e.reason === "appeared" || e.reason === "not-a-folder" || e.reason === "too-many-mounts") ? [{ path: e.path, reason: e.reason }] : [];
  }) : [];
  const readOnly = Array.isArray(o.writeRootsReadOnly) && o.writeRootsReadOnly.length <= 100_000 ? o.writeRootsReadOnly.flatMap((l): WriteRootReadOnly[] => {
    if (l === null || typeof l !== "object") return [];
    const e = l as Record<string, unknown>;
    return typeof e.path === "string" && typeof e.deny === "string" ? [{ path: e.path, deny: e.deny }] : [];
  }) : [];
  const out: RunCommandStartReport = { ...(notWritable !== undefined && notWritable.length > 0 ? { notWritable } : {}), ...(walks.length > 0 ? { unfinishedReadWalks: walks } : {}), ...(leftOut.length > 0 ? { writeRootsLeftOut: leftOut } : {}), ...(readOnly.length > 0 ? { writeRootsReadOnly: readOnly } : {}) };
  return Object.keys(out).length > 0 ? out : undefined;
}

// The host Code broker never carries `unixSocketRoots`: its start request has no settings field (the broker builds its profile in the host's own process with ITS canonical settings), so a command run
// through it has no Unix socket roots at all, and the checks below (`checkSocketRootDevices`, `checkSocketRootsAreVolumes`) have nothing to guard there.
async function runBrokeredCommand(opts: RunCommandOptions, bound: NonNullable<ReturnType<typeof currentHostCodeProcessClient>>): Promise<RunCommandResult> {
  if (!opts.hostCodeScope?.toolUseId) throw new SandboxUnavailableError("host Code execution requires an authenticated active tool call");
  if (opts.signal?.aborted) throw new SandboxUnavailableError("host Code execution cancelled before admission");
  const scope = { ...opts.hostCodeScope, generationId: bound.generationId };
  let handle: HostCodeProcessHandle | undefined;
  let released = false;
  const onAbort = () => { if (handle) void bound.client.signal(handle, "SIGKILL").catch(() => {}); };
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const started = await bound.client.start({ version: 1, ...scope, kind: "command", command: opts.matchCommand ?? opts.command, ...(opts.pwdCapturePath !== undefined ? {pwdCapturePath:opts.pwdCapturePath} : {}), cwd: opts.cwd, timeoutMs: opts.timeoutMs, maxStreamedBytes: opts.maxStreamedBytes ?? DEFAULT_MAX_STREAMED_BYTES, sandboxIntent: opts.dangerouslyDisableSandbox ? "override-requested" : "ordinary" }, opts.signal);
    requireBoundHandle(started.handle, scope); handle = started.handle;
    if (!["sandboxed", "config-disabled", "excluded", "override-requested"].includes(started.posture)) throw new SandboxUnavailableError("host Code broker returned invalid posture");
    if (opts.signal?.aborted) onAbort();
    const ownedHandle = handle;
    const startReport = startReportOf(started.startReport);
    opts.onSpawned?.({ pid: ownedHandle.pid, ...(startReport !== undefined ? { startReport } : {}), stopOwnedProcess() {
      // The stable host handle, never the display PID, is signal authority. Completed/released
      // commands cannot re-signal even if their PID has since been reused.
      if (!released) void bound.client.signal(ownedHandle, "SIGKILL").catch(() => {});
    } });
    let sequence = 0;
    for (;;) {
      // Poll cancellation does not hide exit: the host must stop the process then provide exit evidence.
      const reply = await bound.client.poll(handle, sequence);
      requireBoundHandle(reply.handle, scope);
      if (reply.handle.id !== handle.id || reply.handle.pid !== handle.pid || !Array.isArray(reply.events)) throw new SandboxUnavailableError("host Code poll returned a foreign process");
      let bytes = 0;
      for (const event of reply.events) {
        if (event.sequence !== sequence + 1 || (event.stream !== "stdout" && event.stream !== "stderr") || typeof event.dataBase64 !== "string") throw new SandboxUnavailableError("host Code output sequence/schema invalid");
        const chunk = Buffer.from(event.dataBase64, "base64");
        if (chunk.toString("base64") !== event.dataBase64 || (bytes += chunk.length) > 65536) throw new SandboxUnavailableError("host Code output exceeds the admitted poll bound");
        sequence = event.sequence;
        (event.stream === "stdout" ? opts.onStdout : opts.onStderr)?.(chunk);
      }
      if (reply.exit) {
        if ((reply.exit.code !== null && (!Number.isInteger(reply.exit.code) || reply.exit.code < 0 || reply.exit.code > 255)) || [reply.exit.timedOut,reply.exit.aborted,reply.exit.streamKilled].some(value=>typeof value!=="boolean")) throw new SandboxUnavailableError("host Code exit schema invalid");
        await bound.client.release(handle,sequence);
        released = true;
        return { exitCode: reply.exit.code, timedOut: reply.exit.timedOut, aborted: reply.exit.aborted, streamKilled: reply.exit.streamKilled, posture: started.posture, sandboxOverrideRequested: opts.dangerouslyDisableSandbox === true };
      }
    }
  } catch (error) {
    if (handle) await bound.client.signal(handle, "SIGKILL").catch(() => {});
    throw new SandboxUnavailableError(`host Code broker unavailable; no local execution fallback (${error instanceof Error ? error.name : "error"})`);
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
    if (handle && !released) await bound.client.release(handle, 0, { abandon: true }).catch(() => {});
  }
}

export interface RunCommandOptions {
  /** Set by the shell tools when `opts.settings` is a per-command result of the host (`SandboxFor`): said on the result (`applied`). */
  sandboxApplied?: "per-command";
  /** With it: the host's answer for one more spawn of the same command, its inputs, or undefined when it gives none (`runCommandLocally`, Linux). */
  startAgain?: () => Promise<Partial<RunCommandOptions> | undefined>;
  /** Trusted host lifecycle owner; called only for the OS child close event. */
  onProcessClosed?: ()=>void;
  /** Trusted broker only: use parent-owned POSIX read fds instead of Bun eager buffers. */
  hostOwnedOutput?: HostOutputTransport;
  /** Trusted host parent only, separate from SandboxSettings; never a model input. */
  mandatoryFloor?: HostExecutionFloor;
  hostCodeScope?: Omit<HostCodeProcessScope, "generationId">;
  command: string;
  /**
   * Task 8 (P3 close-out, "excludedCommands raw-match" MUST): the command string `resolveExecutionPath`
   * matches against `settings.excludedCommands`, when it differs from `command` above (the string
   * that actually gets spawned). Defaults to `command` when omitted -- byte-identical to every caller
   * before this field existed (background execution, Monitor's command half, both of which already
   * spawn the model's raw command with no wrapper). bash.ts's own foreground path is the one caller
   * that needs this: it wraps the raw command in a pwd-capture script before spawning (see that
   * file's own `buildPwdCaptureScript`/`runForeground` header comment, "LATENT TRAP") but must match
   * `excludedCommands` against what the model/settings author actually wrote, never the wrapper.
   */
  matchCommand?: string;
  /** SDK-generated scratch path; broker parent independently validates it and renders the wrapper. */
  pwdCapturePath?: string;
  /** Real, existing, already-canonicalized directory to spawn the shell in. */
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Milliseconds. Zero means no deadline. Output limits and explicit stops still apply. */
  timeoutMs: number;
  signal?: AbortSignal;
  /**
   * Give the command a pipe for its standard input, written through `onSpawned`'s `writeStdin` and ended with its `closeStdin` (a background command
   * the `write_stdin` tool answers prompts of). Absent: its input is closed, as for every other command. Not carried
   * by a command run through the host Code broker (which has no input channel): it gets no `writeStdin`.
   */
  stdin?: boolean;
  onStdout?: (chunk: Buffer) => void;
  onStderr?: (chunk: Buffer) => void;
  /**
   * Fires synchronously once the child is spawned, before any output arrives -- the ONLY way a
   * caller can learn the process-group pid early enough to track/kill it while it is still
   * running (`RunCommandResult.exitCode` etc. only resolve once the process has already exited).
   * `run_in_background` callers (tools/impl/bash.ts) need this to register the task BEFORE
   * awaiting the eventual result; a foreground caller simply omits it.
   */
  onSpawned?: (info: { pid: number; /** With `stdin: true`: writes to the command's input; rejects once that input is closed. */ writeStdin?: (data: string) => Promise<void>; /** With `stdin: true`: closes the command's input, which it then reads as end-of-file. Once-only; later calls do nothing. */ closeStdin?: () => void; stopOwnedProcess?: () => void; pauseOutput?: () => void; resumeOutput?: () => void; /** Linux: what the sandbox decided at the start (`RunCommandStartReport`), for a caller that reports before the end (a background command's start note); a command run through the host Code broker gets the host's. */ startReport?: RunCommandStartReport }) => void;
  maxStreamedBytes?: number;
  settings: SandboxSettings;
  dangerouslyDisableSandbox?: boolean;
  /**
   * TEST-ONLY injection seam: overrides which path the internal `isSandboxAvailable` check probes
   * for existence, WITHOUT changing the real spawn target (`REAL_SANDBOX_EXEC_PATH` below is always
   * what actually runs once availability passes). WS-12 §3's typed-unavailability path is otherwise
   * unreachable on any dev/CI box that genuinely has /usr/bin/sandbox-exec -- which is every darwin
   * box this product ships on -- so without this seam the throw site below has zero live coverage.
   * Never read from model input (bash.ts's own BashInput has no such field): a model-controllable
   * override of its own sandbox-availability check would be a containment hole, not a test seam.
   */
  sandboxExecPath?: string;
  /**
   * Refuse, BEFORE anything is spawned, every posture but `"sandboxed"` (settings `enabled: false`, an excluded command,
   * a `dangerouslyDisableSandbox` override): a typed `SandboxUnavailableError`. A host that must never run a command plain
   * (another computer's command) sets it, so it never learns of a plain run only from the result. Omitted: as before.
   */
  requireSandboxed?: boolean;
  /**
   * Linux: the write roots to SWEEP at the command's end (default none): every match of the deny patterns in them that
   * wasn't there at the start is moved aside whole (`sweepNewMatches`), never deleted, and what couldn't be read through
   * or moved is said (`RunCommandResult.unswept`, `notMoved`). A sweep can't tell the command's new files from a person's,
   * so a host names only a folder it just handed a command (MOSS: another computer's command's folder and temp root),
   * never a home a long command shares with the person.
   */
  sweepRoots?: string[];
  /** Extra writable roots beyond cwd -- session scratch, configured filesystem.allowWrite, outputs dir. */
  writableRoots?: string[];
  denyWritePaths?: string[];
  denyReadPaths?: string[];
  /**
   * Fix round 11: glob-shaped `denyWritePaths`/
   * `denyReadPaths` entries, PRE-CONVERTED to SBPL regex source by the caller (`permissions/
   * file-rules.ts`'s `splitDenyPathsByGlobShape`) -- this module stays glob-grammar-free, exactly
   * like `denyWritePaths`/`denyReadPaths` themselves are already resolved, absolute paths by the
   * time they reach here.
   */
  denyWriteRegexes?: string[];
  denyReadRegexes?: string[];
  /**
   * Fix round 12: the ancestor-rename-bypass fix -- each
   * glob-shaped `denyWritePaths`/`denyReadPaths` entry's OWN canonicalized fixed-prefix directory
   * (see `SeatbeltProfileInput.denyWriteGlobFixedPrefixes`'s own header). Same "caller pre-resolves,
   * this module stays glob-grammar-free" posture as `denyWriteRegexes`/`denyReadRegexes` above.
   */
  denyWriteGlobFixedPrefixes?: string[];
  denyReadGlobFixedPrefixes?: string[];
  /**
   * Fix round 13: the read-deny-keep-in-place fix -- each glob-shaped `denyReadPaths` entry, PAIRED
   * with its own fixed prefix (see `SeatbeltProfileInput.denyReadGlobEntries`'s own header).
   * Read-side only -- keeping read-denied paths in place is a read-deny-specific concern.
   */
  denyReadGlobEntries?: GlobDenyEntry[];
  /**
   * WS-12 §2: the caller's `ctx.home`, threaded straight through to `buildSeatbeltProfile`'s own
   * `home` field for the baseline `<home>/<homeDirName>/run` read denial -- see that field's own header
   * for why this module (rather than profile.ts) is where a real `ctx.home` value gets plugged in.
   * Omitted -> no baseline deny is emitted, same graceful-degradation posture as every other
   * optional profile input here.
   */
  home?: string;
  /** Phase 5 fix wave, I1: the resolved winter root -- see `SeatbeltProfileInput.winterHome`. */
  winterHome?: string;
  /** WS-21 §3.7: the shared runtime home's durable-paths root -- see `SeatbeltProfileInput.storeHome`. */
  storeHome?: string;
  /** P7a (D19): the session's brand -- the dot-dir names the profile fences. Omitted = `WINTER_BRAND`. */
  brand?: SandboxBrand;
  /** Fix round 15: see `SeatbeltProfileInput.allowGitConfigWrites`'s own header. Omitted = `false`. */
  allowGitConfigWrites?: boolean;
  /**
   * Report this run's Seatbelt denials (`sandbox/violations.ts`), all of them if it FAILS and its refused writes if it ends well: only a `"sandboxed"`
   * posture on the local path, only the SDK's own profile (never a host floor composed onto it --
   * `dangerouslyDisableSandbox` cannot lift a floor, so its denials are no reason to retry). The
   * profile is tagged and the command spawned only once a `log stream` for the tag is confirmed live;
   * a success waits for the stream's end canary (~2 ms), a failure (not an interrupt) drains it briefly, and the
   * result carries `sandboxViolations`. Omitted = untagged, no stream, byte-identical to before; the
   * Bash tool asks, for foreground and background commands alike.
   */
  reportViolations?: boolean;
  /**
   * macOS: the host's process holder (`native/process-holder.c`, built and signed by the host under its own identity).
   * The command runs as its child: everything the command starts is the holder's responsibility, so what it leaves
   * running, setsid'd and double-forked processes included, is found when it ends and stopped with the holder.
   * Absent (or not there, or another OS): the command's process group stands for what it leaves.
   */
  processHolder?: string;
}

/** Processes a command left running when it ended: its caller adopts them as a background task. */
export interface LeftBehind {
  /** The pid that stands for them: the process holder, or the command's process group. */
  pid: number;
  /** Stops them all: the holder's SIGTERM (it stops everything it is responsible for, and the group gets SIGKILL only
   *  if the holder has not exited `HOLDER_STOP_GRACE_MS` later), or the group's SIGTERM and SIGKILL
   *  `GROUP_STOP_GRACE_MS` later. Nothing once `done` has settled; never a signal to a pid that has exited. */
  stop(): void;
  /** Settles once none of them is left (and, with a holder, nothing holds the command's output). */
  done: Promise<void>;
  /**
   * Something the command started got out from under the holder and still holds the command's output: a process that
   * disclaimed its responsibility (`responsibility_spawnattrs_setdisclaim`, a few lines of Python ctypes or bun:ffi)
   * and started a session of its own. It stays inside the command's Seatbelt sandbox and fence, but nothing here can
   * stop it; a stop lets go of its output. Set when the holder sees it: when the command ends, or once everything the
   * holder could stop has ended. The host should log it and tell the user.
   */
  escaped?: boolean;
  /** Their output from now on; what they wrote before is held (capped) and handed over first. */
  onOutput(fn: (chunk: Buffer) => void): void;
}

/** How long a holder has to stop everything itself (two seconds' SIGTERM wait, then up to 50 SIGKILL passes 100 ms
 *  apart) before the host's SIGKILL to its group. */
export const HOLDER_STOP_GRACE_MS = 10_000;
/** How long the output may stay open after a stopped holder exited before it is let go (what holds it escaped). */
const ESCAPED_OUTPUT_GRACE_MS = 500;
/** How long a stop of a process group a command left (no holder) waits before the group's SIGKILL. */
export const GROUP_STOP_GRACE_MS = 3_000;
/** How often a process group a command left is looked at, to know when it is gone (no holder). */
const LEFT_BEHIND_POLL_MS = 1_000;

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface RunCommandResult {
  /** Linux: the protected folders this command's sandbox couldn't hold (missing, and they couldn't be made). */
  unheldProtectedPaths?: string[];
  /** macOS: the host set `unixSocketRootsAllowMovesIn` on a run that has socket roots, so the roots only keep a command from sockets it can't MOVE in (told here, on every such run). */
  unixSocketMovesInAccepted?: true;
  /** macOS: literal denied files that have other names (hard links): the Seatbelt denies a regular file by the name used, so another name is not held back by the profile (the file tools match by device and inode). For a host's notices. */
  deniedFilesWithOtherNames?: string[];
  /** Linux: the protected paths the command made and that were moved aside at its end. */
  quarantined?: string[];
  /** Linux: where `quarantined` went. */
  quarantineRoot?: string;
  /** Linux: a path that should have been moved aside and is still there, and why (never deleted instead). */
  notMoved?: { path: string; why: string }[];
  /** Linux: the paths held for the command (a protected file or folder bound read-only) that were not there at its end. */
  heldGone?: string[];
  /** Linux: a root named in `sweepRoots` the end couldn't read through, and why: a new match there may have stayed. */
  unswept?: { root: string; why: string }[];
  /** Linux: the write roots this command could not write, their walk unfinished (`notWritableLine` words it). */
  notWritable?: string[];
  /** The write roots named inside a plain deny of `allowWriteWithin` that were NOT re-opened, each with the reason (`writeReopens`): the host is told, never left to assume they are writable. */
  writeNotReopened?: { path: string; reason: string; code: WriteNotReopenedCode }[];
  /** Linux: the caller's read deny patterns whose matches were found by a walk of the command's writable roots only (`linuxSandboxListsFor`): bubblewrap has no patterns,
   *  so a match elsewhere on the disk is NOT masked for this command (Seatbelt matches them everywhere; the file tools judge them at each call, everywhere). Three shapes
   *  land here: a pattern anchored at `/` (`/**` + `/.env`, a rule's `**` form); an UNBOUNDED pattern whose own folder holds a writable root (`~/**` + `/.env` with the
   *  project inside the home); and a `denyReadGlobEntries` entry paired with `/` (or with no folder), or with a folder that holds a writable root. A host can tell its person. */
  denyPatternsNotWalkedEverywhere?: string[];
  /** Linux: the write roots that named a host's walk stop but are NOT served from elsewhere (`servedWriteRootsChecked`): the stop is a symbolic link, or the root's real path
   *  does not lie under it. Each kept every protection of an ordinary root. */
  servedRootsRefused?: ServedRootRefused[];
  /** Linux: the write roots left out of this command's sandbox, each with why (`WriteRootLeftOut`): not bound, so read-only to the command like the rest of the disk;
   *  the command ran. A root missing when the sandbox was drawn is made by the runtime (its project folder's chain, as every release did) and bound as checked; one
   *  that can't be made (`missing`), that appeared from elsewhere in the meantime (`appeared`), or that is a file or a link (`not-a-folder`) lands here. */
  writeRootsLeftOut?: WriteRootLeftOut[];
  /** Linux: the write roots bound for the command that a write deny at or above them keeps read-only (the runtime's home floor on `<winterHome>/plugins`, a host's
   *  deny on the root or a folder above it inside another root), with nothing re-opening them (`allowWriteWithin`): read-only to the command; it ran. */
  writeRootsReadOnly?: WriteRootReadOnly[];
  /** Linux: the caller's own denies at or inside a served root (its plain paths, and the patterns whose folder lies there), which this command's sandbox did not apply
   *  there: the serving computer applies its own rules to what it serves; the file tools still judge these. Absent when there were none. */
  deniesInServedRoots?: { read: string[]; write: string[] };
  /** Linux: the folders whose walk for a read deny pattern could not finish within the command's allowance (`PATTERN_WALK_PER_COMMAND`), each with the read patterns asked
   *  there: the part each walk did not reach (`masked`: the folders it did not enter) was masked for reads in this command; what it walked stays readable (fails closed for
   *  the unreached part only; the run is not refused). A write root at or inside such a folder was not writable either (`notWritable`). Bash says so in its note
   *  (`maskedForReadsLine`). */
  unfinishedReadWalks?: UnfinishedReadWalk[];
  /** Linux, when an allowed path inside a read-denied folder was bound: how (`descriptor`, or `path-recheck` where this
   *  machine's bubblewrap can't bind a descriptor safely: see `LinuxAllowBindMode`). */
  allowReadBind?: LinuxAllowBindMode;
  /** Linux: how this command's write roots were bound (`descriptor`: each by a descriptor opened when the plan was drawn; `path-recheck`: by path, re-checked
   *  right before the spawn, on a bubblewrap that can't bind a descriptor safely or a file system where a root's place can't be read back; `mixed`). */
  writeRootBind?: "descriptor" | "path-recheck" | "mixed";
  /** Linux, `path-recheck` only: the allowed paths this shell did NOT mount, because the command could write their
   *  parent (a swap before the mount); they stay unreadable to this command, while the file tools still read them. */
  allowReadLeftOut?: string[];
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  streamKilled: boolean;
  posture: Exclude<SandboxPosture, "unavailable">;
  sandboxOverrideRequested: boolean;
  /** The generated SBPL profile text, only present when posture === "sandboxed" (debug/test aid). Never carries the per-run violation tag. */
  profile?: string;
  /** Set when the child never actually launched (Node's "error" event) -- distinct from a signal-killed exit (exitCode null, this unset). */
  spawnError?: string;
  /** Present when `reportViolations` was honoured and the run has denials of its own: a failed run's all, a successful one's refused writes (`sandboxViolationsNote` renders it). */
  sandboxViolations?: SandboxViolationReport;
  /** Which settings applied to this run: the session's or the host's per-command ones, the launcher stages that ran, and who decided Unix sockets. */
  applied?: SandboxApplied;
  /** Linux, a host launcher chain ran: how many stages, and who decided the Unix sockets (never silent). */
  launcher?: LauncherReport;
  /** Linux: a `ready` stage of the launcher chain ended without writing its byte (whatever its exit code): the SANDBOX could not start (nothing
   *  of the command ran), `reason` being the stage's first line on stderr. The run's `exitCode` is then the stage's and is not the command's. */
  launcherFailed?: { stage: string; reason: string };
  /** Linux: how many times the sandbox was set up again before the command ran (`runCommandLocally`); absent when the first time did it. */
  startedAgain?: number;
  /** Present when the command ended but left processes running (`(cmd) &`, `nohup … &`, and with a holder also setsid
   *  and double forks): the run ends now, and they are the caller's to adopt (a background task). */
  leftBehind?: LeftBehind;
}

// `async` is deliberate, not decorative: resolveNetworkPosture (below) throws SYNCHRONOUSLY on a
// domain-list config, and this function's own SandboxUnavailableError construction is a plain
// `throw` too -- wrapping the whole body in an async function is what turns BOTH into a rejected
// promise (`.rejects.toBeInstanceOf(...)`-shaped) instead of a synchronous throw at the call site,
// which a plain non-async function returning `new Promise(...)` would NOT do for a throw that
// happens before that `return` statement is ever reached.
export async function runCommand(opts: RunCommandOptions): Promise<RunCommandResult> {
  const bound = currentHostCodeProcessClient();
  if (bound || hostCodeProcessBrokerRequired()) {
    // The broker runs with ITS canonical settings: a per-command launcher (descriptors the runtime owns) cannot reach it, so it is refused, not dropped.
    if (opts.settings.launcher?.fdsOwned === true) { closeOwnedLauncherFds(opts.settings.launcher); perCommandEnded(opts.settings); throw new SandboxUnavailableError("a per-command sandbox cannot run through the host Code broker: refused"); }
  }
  if (bound) { try { return await runBrokeredCommand(opts, bound); } finally { perCommandEnded(opts.settings); } }
  if (hostCodeProcessBrokerRequired()) { perCommandEnded(opts.settings); throw new SandboxUnavailableError("required host Code broker unavailable; no local execution fallback"); }
  return runCommandLocally(opts);
}

/** Trusted parent entry; bypasses the child's RPC client, never its mandatory kernel floor. */
/** Linux: the command under bubblewrap, with the Seatbelt profile's policy (profile.ts's `linuxSandboxListsFor`,
 *  linux-bwrap.ts's plan) and the seccomp filter on the child's fd 3, written to a private file that is gone before the
 *  command starts. */
/**
 * Linux: the write roots (canonical) whose content a host serves from elsewhere: each root that is, or lies under, a host-named walk stop (`HostCodeProtection.walkStops`, a
 * live mount of another computer's files) or a mount point in this process's mount table. A host's stop that the table does not list may still serve (the mount may exist
 * only where the command runs: a launcher stage mounts it in front of bubblewrap or inside it), but only under the conditions of `servedWriteRootsChecked`. The runtime
 * creates nothing in such a root and draws no hold, bind, mask or walk inside it (`SeatbeltProfileInput.servedRoots`); the serving computer guards what it serves.
 */
export function servedWriteRoots(roots: readonly string[], stops?: ReadonlySet<string>, o: ServedStopOptions = {}): string[] {
  return servedWriteRootsChecked(roots, stops, o).served;
}

/** A write root that named a stop but is NOT served (`servedWriteRootsChecked`): it keeps every protection of an ordinary root. `why`: the stop is a symbolic link
 *  (`stop-is-a-link`); a folder on the stop's path is reached through a link (`stop-through-a-link`: the stop as named is not its own real path); the stop is not an empty
 *  folder on this computer (`stop-not-empty`; `stop-not-a-folder` when it is missing or not a folder); or the root's real path does not lie at or under the stop
 *  (`real-path-outside-the-stop`: a link below the stop points elsewhere); or the stop is a mount point of any type but a host's own (`stop-is-another-mount`: a separate
 *  `/home`, a subvolume, an in-memory folder, a network share). */
export interface ServedRootRefused { root: string; stop: string; why: "stop-is-a-link" | "stop-through-a-link" | "stop-not-empty" | "stop-not-a-folder" | "stop-is-another-mount" | "stop-holds-a-home" | "real-path-outside-the-stop" }

/** What `servedWriteRootsChecked` reads: `table`, this process's mount table as text (default `/proc/self/mountinfo`, read once per call); `checks`, the verdicts on the
 *  host's stops already drawn in this spawn (the call runs up to three times per spawn: one map for them all). */
export interface ServedStopOptions { table?: string; checks?: Map<string, ServedRootRefused["why"] | "ok">; /** The homes no stop may hold (the person's, the runtime's own): a stop at or above one serves nothing (`stop-holds-a-home`). */ homes?: readonly (string | undefined)[] }

let mountTableForTest: string | undefined;
/** @internal Test seam, not for hosts: the mount table `servedWriteRootsChecked` reads when its caller passes none (undefined: `/proc/self/mountinfo`), so a real spawn can
 *  see a stop as a host's own mount without one. Not exported from the package's entry points. */
export function setMountTableForTest(table: string | undefined): void {
  mountTableForTest = table;
}

/** `servedWriteRoots`, and the roots that named a stop but are not served, with why. A stop this process's mount table lists as a host's own mount (`fuse.host-mount`)
 *  serves, and nothing of it is looked at (a stalled server never holds the spawn). A host-named stop the table lists with ANY OTHER type serves nothing and is not looked
 *  at either (`stop-is-another-mount`). A stop a host NAMED that the table does not list serves only when
 *  NO part of its path is a symbolic link (it is its own real path, every folder above it included, and it is not a link) and it is an EMPTY folder here: a point a launcher
 *  mounts over inside the command's namespace is empty on this computer, and a home, a project or `/home` never is. Each such stop costs, once per spawn (`checks`), one
 *  realpath of the stop, one lstat and one directory read of at most one entry. A root is served only when its real path (and its spelling, or its real path again) lies
 *  at or under a stop that serves. A stop refused here serves NOTHING: every root at or under it, by its spelling, its real path or the stop's own real path, keeps every
 *  protection and is named. Refused or not, a stop keeps its other meaning: no deny walk enters it where the mount table shows a mount (`denyWalkStops`). */
export function servedWriteRootsChecked(roots: readonly string[], stops?: ReadonlySet<string>, o: ServedStopOptions = {}): { served: string[]; refused: ServedRootRefused[] } {
  const named = stops ?? currentHostWalkStops();
  let table = o.table ?? mountTableForTest;
  if (table === undefined && (named.size > 0 || stops === undefined)) {
    try { table = readFileSync("/proc/self/mountinfo", "utf8"); } catch { table = ""; }
  }
  const points = mountTablePoints(table ?? "");
  const hostMounts = hostMountStops(table ?? "");
  const mounted = stops === undefined ? hostMounts : new Set<string>();
  if (named.size === 0 && mounted.size === 0) return { served: [], refused: [] };
  const checks = o.checks ?? new Map<string, ServedRootRefused["why"] | "ok">();
  const verdict = (s: string): ServedRootRefused["why"] | "ok" => {
    const known = checks.get(s);
    if (known !== undefined) return known;
    let v: ServedRootRefused["why"] | "ok";
    let st: ReturnType<typeof lstatSync> | undefined;
    try { st = lstatSync(s); } catch { st = undefined; }
    if (st?.isSymbolicLink() === true) v = "stop-is-a-link";
    else if (canonicalizePath(s) !== s) v = "stop-through-a-link";
    else if (st === undefined || !st.isDirectory()) v = "stop-not-a-folder";
    else {
      let empty = false;
      try { const d = opendirSync(s); try { empty = d.readSync() === null; } finally { d.closeSync(); } } catch { empty = false; }
      v = empty ? "ok" : "stop-not-empty";
    }
    checks.set(s, v);
    return v;
  };
  const at = (p: string, s: string): boolean => p === s || p.startsWith(s === "/" ? "/" : `${s}/`);
  // The homes, by their spelling and their real path: a stop at or above one serves nothing, whatever it is (no stat of the stop).
  const homes = [...new Set((o.homes ?? []).filter((h): h is string => h !== undefined && h.length > 0).flatMap((h) => [h, canonicalizePath(h)]))];
  const holdsAHome = (s: string): boolean => homes.some((h) => at(h, s));
  // Under a host's own mount: a mount point already serves what lies under it, nothing of it is looked at.
  const underHostMount = (s: string): boolean => [...hostMounts].some((m) => at(s, m));
  // Each stop: a mount point (no checks), or a host's stop with its verdict; a refused one also by its own real path, so a root it would have served is named.
  const candidates = [
    ...[...named].map((s) => (holdsAHome(s) ? { s, why: "stop-holds-a-home" as const, forms: [s] } : underHostMount(s) ? { s, why: "ok" as const, forms: [s] } : points.has(s) ? { s, why: "stop-is-another-mount" as const, forms: [s] } : (() => { const why = verdict(s); return { s, why, forms: why === "ok" ? [s] : [...new Set([s, canonicalizePath(s)])] }; })())),
    ...[...mounted].filter((s) => !named.has(s)).map((s) => ({ s, why: "ok" as const, forms: [s] })),
  ];
  const served = new Set<string>();
  const refused: ServedRootRefused[] = [];
  // Each root once (the working folder is often a write root too): one entry per root on the result.
  for (const r of new Set(roots)) {
    const real = canonicalizePath(r);
    let first: ServedRootRefused | undefined;
    let ok = false;
    for (const { s, why, forms } of candidates) {
      if (!forms.some((f) => at(r, f) || at(real, f))) continue;
      if (why !== "ok") { first ??= { root: r, stop: s, why }; continue; }
      if (at(real, s)) { ok = true; continue; }
      first ??= { root: r, stop: s, why: "real-path-outside-the-stop" };
    }
    // Any stop that names this root and serves nothing makes it an ordinary root: a refusal wins over a match.
    if (first !== undefined) refused.push(first);
    else if (ok) served.add(real);
  }
  return { served: [...served], refused };
}

/** The Seatbelt profile's input from a command's options, as `linuxSandboxListsFor` takes it. */
function linuxListsInput(opts: Pick<RunCommandOptions, "cwd" | "writableRoots" | "denyWritePaths" | "denyReadPaths" | "denyWriteRegexes" | "denyReadRegexes" | "denyWriteGlobFixedPrefixes" | "denyReadGlobFixedPrefixes" | "denyReadGlobEntries" | "home" | "winterHome" | "storeHome" | "brand" | "allowGitConfigWrites"> & Partial<Pick<RunCommandOptions, "settings">>, allowNetwork: boolean, refusedOut?: ServedRootRefused[], stopChecks?: ServedStopOptions["checks"]): SeatbeltProfileInput {
  const protection = currentHostCodeProtectionPaths();
  const read = splitDenyPathsByGlobShape(protection.denyReadPaths), write = splitDenyPathsByGlobShape(protection.denyWritePaths);
  const checked = servedWriteRootsChecked([opts.cwd, ...(opts.writableRoots ?? [])], undefined, { ...(stopChecks !== undefined ? { checks: stopChecks } : {}), homes: [opts.home ?? homedir(), opts.winterHome, opts.storeHome] });
  const served = checked.served;
  if (refusedOut !== undefined) refusedOut.push(...checked.refused);
  return {
    ...(served.length > 0 ? { servedRoots: served } : {}),
    ...readAllowInput(opts, [...protection.denyReadPaths, ...read.paths], protection.denyReadPaths),
    ...writeReopenInput(opts, [...protection.denyWritePaths, ...write.paths]),
    cwd: opts.cwd,
    ...(opts.writableRoots !== undefined ? { writableRoots: opts.writableRoots } : {}),
    denyWritePaths: [...(opts.denyWritePaths ?? []), ...new Set([...protection.denyWritePaths, ...write.paths])],
    denyReadPaths: [...(opts.denyReadPaths ?? []), ...new Set([...protection.denyReadPaths, ...read.paths])],
    denyWriteRegexes: [...(opts.denyWriteRegexes ?? []), ...write.regexes],
    denyReadRegexes: [...(opts.denyReadRegexes ?? []), ...read.regexes],
    denyWriteGlobFixedPrefixes: [...(opts.denyWriteGlobFixedPrefixes ?? []), ...write.globFixedPrefixes],
    denyReadGlobFixedPrefixes: [...(opts.denyReadGlobFixedPrefixes ?? []), ...read.globFixedPrefixes],
    denyReadGlobEntries: [...(opts.denyReadGlobEntries ?? []), ...globDenyEntriesOf(protection.denyReadPaths)],
    allowNetwork,
    ...(opts.home !== undefined ? { home: opts.home } : {}),
    ...(opts.winterHome !== undefined ? { winterHome: opts.winterHome } : {}),
    ...(opts.storeHome !== undefined ? { storeHome: opts.storeHome } : {}),
    ...(opts.brand !== undefined ? { brand: opts.brand } : {}),
    ...(opts.allowGitConfigWrites !== undefined ? { allowGitConfigWrites: opts.allowGitConfigWrites } : {}),
  };
}


/** `allowRead` for the profile's input (`SeatbeltProfileInput.allowReadPaths`), with the host's code-protection read denies
 *  as the firm ones no allow re-opens. Nothing when the host sent no allow: the input, and so the sandbox, is as before. */
function readAllowInput(opts: Pick<RunCommandOptions, "cwd"> & Partial<Pick<RunCommandOptions, "settings">>, protectionReadPaths: readonly string[], protectionReadRegexes: readonly string[] = []): Pick<SeatbeltProfileInput, "allowReadPaths" | "firmDenyReadPaths" | "allowReadWithin" | "hostGlobDenyRegexes"> {
  const allows = plainReadAllows(opts.settings?.filesystem?.allowRead, opts.cwd);
  if (allows.length === 0) return {};
  // The host's own denies only (`allowReadWithin`); none: no allow counts (fails closed). Its glob-shaped entries name its own pattern denies (`hostGlobReadRegexes`).
  const hostGlobDenyRegexes = hostGlobReadRegexes(opts.settings?.filesystem?.allowReadWithin, opts.cwd, protectionReadRegexes, personFloorOf(opts.settings)?.denyRead ?? []);
  return { allowReadPaths: allows, firmDenyReadPaths: [...protectionReadPaths], allowReadWithin: plainReadAllows(opts.settings?.filesystem?.allowReadWithin, opts.cwd), ...(hostGlobDenyRegexes.length > 0 ? { hostGlobDenyRegexes } : {}) };
}

/** `allowWriteWithin` for the profile's input (`SeatbeltProfileInput.allowWriteWithin`), the host's code-protection write denies as the firm ones. Nothing when the host named none: the sandbox is as before. */
function writeReopenInput(opts: Pick<RunCommandOptions, "cwd"> & Partial<Pick<RunCommandOptions, "settings">>, protectionWritePaths: readonly string[]): Pick<SeatbeltProfileInput, "allowWriteWithin" | "firmDenyWritePaths"> {
  const within = plainReadAllows(opts.settings?.filesystem?.allowWriteWithin, opts.cwd);
  if (within.length === 0) return {};
  const floor = (personFloorOf(opts.settings)?.denyWrite ?? []).map((d) => (d.startsWith("/") ? d : join(opts.cwd, d)));
  return { allowWriteWithin: within, firmDenyWritePaths: [...protectionWritePaths], ...(floor.length > 0 ? { floorDenyWritePaths: floor } : {}) };
}

/** How many moved-aside paths the note names one by one; the rest are counted. */
export const MOVED_ASIDE_NOTE_CAP = 20;

/** The line for the write roots a command's sandbox couldn't hold this run (its walk couldn't finish): not writable. */
export function notWritableLine(roots: readonly string[]): string {
  return roots.length === 0 ? "" : `[sandbox] not writable this run, too large to check for protected paths (over 200,000 entries or 16 folders deep, or past the 400,000 entries or 3 s one command reads, node_modules included): ${roots.map(notePath).join(", ")}`;
}

/** How many hidden folders the note names one by one; the rest are counted. */
export const MASKED_FOR_READS_NOTE_CAP = 10;

/** The line for the folders a command's sandbox hid from its reads this run (a read deny's walk couldn't reach them: what lies there is unknown): each folder the walk did not
 *  enter (`masked`; the walk's folder itself for a walk that names none), the first `MASKED_FOR_READS_NOTE_CAP` by name, the rest counted, and whether the clock stopped a walk.
 *  The folders only, never the patterns (a person's deny rules are not the command's to read). */
export function maskedForReadsLine(walks: readonly { folder: string; masked?: readonly string[]; by?: readonly string[] }[]): string {
  const hidden = [...new Set(walks.flatMap((w) => w.masked ?? [w.folder]))];
  if (hidden.length === 0) return "";
  const named = hidden.slice(0, MASKED_FOR_READS_NOTE_CAP).map(notePath).join(", ");
  const more = hidden.length > MASKED_FOR_READS_NOTE_CAP ? ` and ${hidden.length - MASKED_FOR_READS_NOTE_CAP} more` : "";
  const clock = walks.some((w) => (w.by ?? []).includes("time")) ? "; a walk was stopped by the 3 s time limit" : "";
  return `[sandbox] hidden from reads this run, not reached by the walk that checks for denied paths (it reads at most 400,000 entries in 3 s per command, 16 folders deep${clock}): ${named}${more}`;
}

/** A path as one line of a note: a control character (a newline in a folder's name) written as an escape, so a name
 *  can never start a line of its own. */
const NOTE_PATH_ESCAPED = new RegExp("[\\x00-\\x1f\\x7f\\u2028\\u2029\\\\]", "g");
export function notePath(p: string): string {
  return p.replace(NOTE_PATH_ESCAPED, (c) => (c === "\\" ? "\\\\" : `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`));
}

/** What the command is told about the paths moved aside at its end, about the ones that couldn't be, and about a swept
 *  root it couldn't read through: one plain line each (the moved ones capped), with why and where, so a command that
 *  wrote one doesn't try again unaware. Said OUTSIDE the command's own output (bash.ts `protectedPathsNote`), so a
 *  chatty command can't push it out. Empty when there is nothing to say. */
export function movedAsideNote(paths: readonly string[], quarantineRoot: string | undefined, report: Partial<RunReport> = {}): string {
  const why = (p: string) => /\.git$/.test(p) ? "a repository there runs its hooks and config outside the sandbox"
    : "it runs later, outside the sandbox";
  const where = quarantineRoot === undefined ? "moved aside" : `moved to ${notePath(quarantineRoot)}`;
  const lines = paths.slice(0, MOVED_ASIDE_NOTE_CAP).map((p) => `[sandbox] ${notePath(p)}: ${where} at the command's end (${why(p)}); writing it again is moved aside again`);
  if (paths.length > MOVED_ASIDE_NOTE_CAP) lines.push(`[sandbox] and ${paths.length - MOVED_ASIDE_NOTE_CAP} more moved aside the same way`);
  for (const n of (report.notMoved ?? []).slice(0, MOVED_ASIDE_NOTE_CAP)) lines.push(`[sandbox] ${notePath(n.path)}: could not move aside (${n.why}); it is still there`);
  if ((report.notMoved?.length ?? 0) > MOVED_ASIDE_NOTE_CAP) lines.push(`[sandbox] and ${report.notMoved!.length - MOVED_ASIDE_NOTE_CAP} more that could not be moved aside`);
  for (const u of report.unswept ?? []) lines.push(`[sandbox] ${notePath(u.root)}: could not be fully checked at the command's end (${u.why}); something it made there may have stayed`);
  const gone = report.heldGone ?? [];
  if (gone.length > 0) lines.push(`[sandbox] held read-only for this command and not there at its end: ${gone.slice(0, MOVED_ASIDE_NOTE_CAP).map(notePath).join(", ")}${gone.length > MOVED_ASIDE_NOTE_CAP ? ` and ${gone.length - MOVED_ASIDE_NOTE_CAP} more` : ""}`);
  return lines.length === 0 ? "" : lines.join("\n");
}

/**
 * The end-of-run sweep's expander, for the roots a caller named (`sweepRoots`): honest about what it couldn't read.
 * Unlike the start's walk, one deep folder never abandons its siblings (the depth is bounded by the budget alone, a
 * folder past the budget is what's left unread), a folder that can't be read is retried once with u+rx when the user
 * owns it (`chmod 111 sub` after `git init sub`) and else counted unread, and every root with something unread is said in
 * `unswept` (the root and why). Links are never followed (`kind` is by lstat).
 */
export function sweepExpander(roots: readonly string[], unswept: { root: string; why: string }[], o: { budget?: { maxVisited: number; maxMs: number }; now?: () => number; writeRoots?: readonly string[]; stops?: ReadonlySet<string> } = {}): ((prefix: string, regexes: readonly RegExp[]) => { found: string[][]; complete: boolean }) & { restore: () => void } {
  const b = o.budget ?? PATTERN_WALK_PER_COMMAND;
  // A host's live mount (the mount table's `fuse.host-mount`, the host's `walkStops`) is never swept, as the start walk
  // never enters it: nothing there was held at the start, so nothing there is the command's to move, and no folder
  // there is opened or chmodded. Read once per sweep; checked by path before any lstat, read or push.
  const stops = o.stops ?? realBwrapFs.mountStops?.() ?? new Set<string>();
  const writeRoots = o.writeRoots ?? roots;
  const now = o.now ?? Date.now;
  let until: number | undefined;
  let left = b.maxVisited;
  const said = new Set<string>();
  const uid = typeof process.getuid === "function" ? process.getuid() : -1;
  const rootOf = (p: string) => roots.filter((r) => p === r || p.startsWith(r.endsWith("/") ? r : `${r}/`)).sort((x, y) => y.length - x.length)[0] ?? p;
  const miss = (dir: string, why: string) => {
    const root = rootOf(dir);
    if (said.has(root)) return;
    said.add(root);
    unswept.push({ root, why });
  };
  // A folder the user owns that the command left without rwx for its owner (`chmod 111`, `chmod 400`: listed but not
  // entered) is opened BEFORE it is read, by an O_PATH handle that doesn't follow a link, and given u+rwx through that
  // handle (`/proc/self/fd/<n>` names the very folder opened, never what a link swapped in later points at): read and
  // entered, and its matches movable. Its old mode is put back after the end's moves (`restore`).
  const opened: { fd: number; mode: number }[] = [];
  const openToRead = (dir: string): boolean => {
    if (process.platform !== "linux" || uid < 0) return false;
    // Past its cap a sweep opens no more (a command making 100,000 folders at 0500 can't drive the engine out of
    // descriptors): the folder is left unread, and its root said unswept.
    if (opened.length >= SWEEP_OPENED_MAX) return false;
    let fd: number | undefined;
    try {
      fd = openSync(dir, O_PATH | fsConstants.O_NOFOLLOW | fsConstants.O_DIRECTORY);
      const st = fstatSync(fd);
      if (!st.isDirectory() || st.uid !== uid) { closeSync(fd); return false; }
      const mode = st.mode & 0o7777;
      if ((mode & 0o700) === 0o700) { closeSync(fd); return true; }
      chmodSync(`/proc/self/fd/${fd}`, mode | 0o700);
      opened.push({ fd, mode });
      return true;
    } catch {
      if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ }
      return false;
    }
  };
  const list = (dir: string): string[] | undefined => {
    let st: ReturnType<typeof lstatSync>;
    try { st = lstatSync(dir); } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return [];
      miss(dir, `a folder in it can't be read: ${notePath(dir)}`);
      return undefined;
    }
    if (!st.isDirectory()) return [];
    if ((st.mode & 0o700) !== 0o700 && st.uid === uid && !openToRead(dir) && opened.length >= SWEEP_OPENED_MAX) {
      miss(dir, `more folders in it were closed to their owner than one command's end opens (${SWEEP_OPENED_MAX})`);
    }
    try { return readdirSync(dir); } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return [];
      miss(dir, `a folder in it can't be read: ${notePath(dir)}`);
      return undefined;
    }
  };
  const expand = (prefix: string, regexes: readonly RegExp[]): { found: string[][]; complete: boolean } => {
    until ??= now() + b.maxMs;
    const out: string[][] = regexes.map(() => []);
    // Only what lies in a swept root: a prefix inside one is walked; for a prefix above some (a write root holding a
    // swept folder), those roots are walked from themselves. A glob's own fixed prefix above every write root (`/` for
    // `/**/x`) is skipped: every pattern is also asked under each write root (`linuxSandboxListsFor`), which finds it.
    const under = (p: string, r: string) => p === r || p.startsWith(r.endsWith("/") ? r : `${r}/`);
    const inside = (p: string) => roots.some((r) => under(p, r));
    const stack: string[] = (inside(prefix) ? [prefix] : writeRoots.some((w) => under(prefix, w)) ? roots.filter((r) => under(r, prefix)) : [])
      .filter((d) => !startsInWalkStop(d, stops));
    while (stack.length > 0) {
      const dir = stack.pop()!;
      if (left <= 0 || now() > until) {
        miss(dir, "it holds more than one command's end can check");
        for (const d of stack) if (inside(d)) miss(d, "it holds more than one command's end can check");
        break;
      }
      const names = list(dir);
      if (names === undefined) continue;
      for (const name of names) {
        left--;
        const p = join(dir, name);
        if (stops.has(p)) continue;
        let matched = false;
        regexes.forEach((re, i) => { if (re.test(p)) { out[i]!.push(p); matched = true; } });
        if (matched) continue;
        try { if (lstatSync(p).isDirectory()) stack.push(p); } catch (err) {
          // Gone meanwhile is nothing; any other failure (EACCES: listed but not entered) left it unread.
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") miss(dir, `a folder in it can't be read: ${notePath(dir)}`);
        }
      }
    }
    return { found: out, complete: true };
  };
  /** Puts each folder's old mode back, by the handle it was opened with (after the end's moves). */
  const restore = (): void => {
    for (const { fd, mode } of opened.splice(0)) {
      try { chmodSync(`/proc/self/fd/${fd}`, mode); } catch { /* gone with its folder */ }
      try { closeSync(fd); } catch { /* closed */ }
    }
  };
  return Object.assign(expand, { restore });
}

/** Linux's O_PATH (the same on x64 and arm64): a handle to a folder without reading it, so one can be had for a folder
 *  without read permission. */
const O_PATH = 0o10000000;
/** How many folders one sweep opens (and holds until its restore) at most. */
export const SWEEP_OPENED_MAX = 256;

/** Whether `path` is a real folder (not a link to one). */
function isRealDir(path: string): boolean {
  try {
    const st = lstatSync(path);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/** The protected folders to make before a run (`linuxSandboxListsFor`'s `ensureFolders`), so a mount covers them:
 *  each made link-free (a link on the way refuses that folder), and `.git/hooks` only inside an existing real `.git`
 *  (never a `.git` of our own). Returns the folders that should exist and don't (they stay unheld, reported); with
 *  `make` false nothing is made and the answer is whether each could be (its nearest folder is a writable real one). */
function ensureProtectedFolders(
  folders: readonly string[],
  cwd: string,
  make = true,
  /** The write roots that had no identity before the lists (`unrecorded`): each gets one when the make reaches it, made by this make or there already (made by
   *  someone else in the meantime: a sibling spawn's `mkdir` won), through `recordRootNow` (a real folder at its own path, read back). One that fails that check
   *  gets nothing made inside it (it is left out). `blocked`: a path a root's name now leads to through a link: nothing is made under it either, unless inside a
   *  root that has an identity (`held`: another root of the command's that lies there is made for and reported like any). */
  roots: { unrecorded: ReadonlySet<string>; blocked: ReadonlySet<string>; held: (p: string) => boolean; onRootRecorded: (root: string, id: { dev: number; ino: number }) => void } = { unrecorded: new Set(), blocked: new Set(), held: () => false, onRootRecorded: () => {} },
): { failed: string[]; made: string[]; there: string[] } {
  const failed: string[] = [];
  const made: string[] = [];
  /** The folders there now: made by this make, or before it. */
  const there: string[] = [];
  const decided = new Map<string, boolean>();
  /** `madeHere`: this make's own `mkdir` created it (the runtime's by construction, whatever owner the file system reports); otherwise it must be this user's. */
  const claim = (r: string, madeHere = false): boolean => {
    let d = decided.get(r);
    if (d === undefined) {
      const id = recordRootNow(r, !madeHere);
      if (id !== undefined) roots.onRootRecorded(r, id);
      d = id !== undefined;
      decided.set(r, d);
    }
    return d;
  };
  const gitHooks = join(cwd, ".git", "hooks");
  const under = (p: string, r: string): boolean => p === r || p.startsWith(r.endsWith("/") ? r : `${r}/`);
  const queue = [...folders], tries = new Map<string, number>();
  for (let f = queue.shift(); f !== undefined; f = queue.shift()) {
    if (lexists(f)) { there.push(f); continue; }
    if (f === gitHooks && !isRealDir(join(cwd, ".git"))) continue; // no repo: what `git init` makes is moved aside
    // The missing chain, top first, inside the nearest existing folder; a link anywhere on it refuses the folder.
    const chain: string[] = [];
    let at = f;
    while (at !== dirname(at) && !lexists(at)) {
      chain.unshift(at);
      at = dirname(at);
    }
    // Where a root's name leads through a link now: nothing is made there (unless inside another root of the command's, with its identity).
    if ([...roots.blocked].some((b) => under(at, b)) && !roots.held(at)) continue;
    // A root without an identity that is there now (at or above the nearest existing folder): recorded now if it is a real folder at its own path, else
    // nothing is made inside it.
    if ([...roots.unrecorded].filter((r) => under(at, r)).some((r) => !claim(r))) continue;
    if (!isRealDir(at)) {
      failed.push(f);
      continue;
    }
    if (!make) {
      try {
        accessSync(at, fsConstants.W_OK);
      } catch {
        failed.push(f);
      }
      continue;
    }
    try {
      for (const c of chain) {
        let madeHere = false;
        try {
          mkdirSync(c, { mode: 0o755 });
          made.push(c);
          madeHere = true;
        } catch (err) {
          // There now, made by someone else since the chain was read (a sibling spawn's make): judged below like a folder this make created, and its owner too.
          if ((err as { code?: unknown } | null)?.code !== "EEXIST") throw err;
        }
        // A write root: recorded from the folder itself (`recordRootNow`), or nothing is made inside it. Any other level: a real folder, never a link.
        if (roots.unrecorded.has(c)) { if (!claim(c, madeHere)) throw new Error("left out"); }
        else if (!isRealDir(c)) throw new Error("not a real folder");
        linuxSpawnStepForTest?.("mkdir", c);
      }
      there.push(f);
    } catch (err) {
      // A level above it that another command's end just took away (it had made it): looked at again.
      const n = tries.get(f) ?? 0;
      if ((err as { code?: unknown } | null)?.code === "ENOENT" && n < 3) { tries.set(f, n + 1); queue.unshift(f); }
      else failed.push(f);
    }
  }
  return { failed, made, there };
}

/** A write root's identity taken now, for a root that had none before the lists (made by the runtime a moment ago, or there already): opened without following a
 *  link, a directory, and its descriptor's real place (`/proc/self/fd/<n>`) read back as exactly this path (no link anywhere on the way). `owned`: one this spawn
 *  did not make must also be this user's own (a folder another account made in that moment is left out; it is recorded like any root the next time, when it is
 *  there before the lists). Undefined otherwise. */
function recordRootNow(root: string, owned: boolean): { dev: number; ino: number } | undefined {
  const o = openRootNoFollow(root);
  if (o === undefined) return undefined;
  try {
    if (!o.confirmed) return undefined;
    const st = fstatSync(o.fd);
    if (owned && process.getuid !== undefined && st.uid !== process.getuid()) return undefined;
    return { dev: st.dev, ino: st.ino };
  } finally {
    closeSync(o.fd);
  }
}

/**
 * Linux: the protected folders a command's sandbox can't hold (they don't exist and can't be made, so no mount covers
 * them). While any is, the command doesn't count as sandboxed for `autoAllowBashIfSandboxed` (#74's review B1). The
 * missing protected FILES are covered at the command's end instead (`quarantinePlanted`). Empty off Linux.
 */
export function linuxUnheldProtectedPaths(opts: Pick<RunCommandOptions, "cwd" | "writableRoots" | "home" | "winterHome" | "storeHome" | "brand" | "allowGitConfigWrites">): string[] {
  if (process.platform !== "linux") return [];
  const lists = linuxSandboxListsFor(linuxListsInput(opts, false), (_p, regexes) => regexes.map(() => []));
  return ensureProtectedFolders(lists.ensureFolders, canonicalizePath(opts.cwd), false).failed;
}

/**
 * Whether a Bash command counts as sandboxed for `autoAllowBashIfSandboxed`: the sandbox can run here and, on Linux
 * under bubblewrap, no protected folder stays unheld (`linuxUnheldProtectedPaths`). The ONE check the engine and the
 * host-code broker both ask (#74's review, check 2).
 */
export function bashCountsAsSandboxed(settings: SandboxSettings, where: Pick<RunCommandOptions, "cwd" | "writableRoots" | "home" | "winterHome" | "storeHome" | "brand">): boolean {
  if (!commandSandboxAvailable(settings)) return false;
  if (process.platform === "linux" && settings.hostFenced !== true && linuxUnheldProtectedPaths(where).length > 0) return false;
  return true;
}

/** The engine's own network namespace, as `/proc/self/ns/net` names it (`net:[4026531840]`); a joined run is refused when its command is in this one. */
function engineNetworkNamespace(): string {
  try { return readlinkSync("/proc/self/ns/net"); } catch { throw new SandboxUnavailableError("sandbox.launcher.networkNamespace \"joined\": this process's network namespace can't be read, so a joined one can't be told from the host's: refused, nothing ran"); }
}

/** The check a joined run makes first, as plain POSIX shell text (it runs in `/bin/sh`, never in the command's bash): the shell is not in `own` (the
 *  engine's network namespace) and sees no interface but `lo`, or the run ends with 125 before the command's first word. */
export function joinedNetworkCheck(own: string): string {
  const q = `'${own.replace(/'/g, "'\\''")}'`;
  return [
    // `readlink` is the one program the check runs, called by absolute path (PATH is the command's: a folder in it the command can write must not
    // decide the verdict); none of the two places has it, and the check fails closed.
    `__rl=; for __p in /usr/bin/readlink /bin/readlink; do if [ -x "$__p" ]; then __rl=$__p; break; fi; done`,
    `__ns=; if [ -n "$__rl" ]; then __ns=$("$__rl" /proc/self/ns/net 2>/dev/null); fi; __bad=`,
    `{ read -r _; read -r _; while IFS=: read -r __d _; do __d=\${__d##* }; [ "$__d" = lo ] || __bad=1; done; } < /proc/net/dev 2>/dev/null || __bad=1`,
    `if [ -z "$__ns" ] || [ "$__ns" = ${q} ] || [ -n "$__bad" ]; then echo "[sandbox] this command is not in a private network namespace of the host's (it is in the engine's own, or sees an interface but lo): it was not run" >&2; exit 125; fi`,
  ].join("\n");
}

/** The variables a joined run's stages (the host's own, bubblewrap) and the check still see: ONLY these. Everything else of the command's environment is held
 *  (below), so nothing the environment can make a program read before the command's first word (`LD_*`, `GCONV_PATH`, `LOCPATH`, `BASH_ENV`, `ENV`, `SHELLOPTS`,
 *  `PS4`, exported functions, whatever a host's stage or a later glibc reads) reaches any process before the verdict: an ALLOW-list, not a list of the known bad. What
 *  a host's stages lose: every variable but these (a `TMPDIR`, a proxy, `XDG_*`, a socket path such as `SSH_AUTH_SOCK`, a data folder the host names in the environment);
 *  a stage needing one takes it as an argument. `PATH` is replaced by system folders (`STAGE_PATH`) for them; the command's own `PATH` is held and restored. */
const STAGE_ENV_KEPT = new Set(["HOME", "LANG", "TERM"]);
const STAGE_PATH = "/usr/sbin:/usr/bin:/sbin:/bin";
const HELD_PREFIX = "__CLOVER_HELD_";

/** A joined run's environment: every variable but `STAGE_ENV_KEPT` is renamed to a plain holder (and `PATH` is system folders), so no process before the check (the
 *  host's stages, bubblewrap, the check's own shell) reads anything of the command's environment; the shell puts every held variable back right before it
 *  starts the command's bash, so the command sees the environment it was given. */
export function holdStartupEnv(env: NodeJS.ProcessEnv): { env: NodeJS.ProcessEnv; held: string[] } {
  const out: NodeJS.ProcessEnv = { PATH: STAGE_PATH };
  const held: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (k.startsWith(HELD_PREFIX)) continue; // a name of ours is never taken from outside
    if (STAGE_ENV_KEPT.has(k)) out[k] = v;
    else { out[`${HELD_PREFIX}${held.length}`] = v; held.push(k); }
  }
  return { env: out, held };
}

/** The argv a joined run ends with: `/bin/sh` runs the check with nothing of the startup environment loaded, then `exec`s the command's bash with
 *  the held variables restored (so the command sees the environment it was given). The command is `$1`. */
export function joinedShell(command: string, own: string, held: string[]): string[] {
  const q = (t: string): string => `'${t.replace(/'/g, "'\\''")}'`;
  const restore = held.map((name, i) => `${q(`${name}=`)}"$${HELD_PREFIX}${i}"`);
  const unset = held.map((_, i) => `-u ${HELD_PREFIX}${i}`);
  const script = `${joinedNetworkCheck(own)}\nexec /usr/bin/env ${[...unset, ...restore].join(" ")} /bin/bash -c "$1"`;
  return ["/bin/sh", "-c", script, "sh", command];
}

/** Why a launcher's `networkNamespace` is refused, or undefined: only "joined" is known; it needs an outer stage to join the namespace; and it is not
 *  asked for together with an open network (a host chooses loopback only or the whole network, never one chosen for it). */
export function joinedNetworkRefusal(launcher: SandboxSettings["launcher"], allowNetwork: boolean): string | undefined {
  const v = launcher?.networkNamespace;
  if (v === undefined) return undefined;
  if (v !== "joined") return `sandbox.launcher.networkNamespace: only "joined" is known`;
  if ((launcher?.outer ?? []).length === 0) return `sandbox.launcher.networkNamespace "joined" needs an outer stage to join the namespace: refused, nothing ran`;
  if (allowNetwork) return `sandbox.launcher.networkNamespace "joined" with the network allowed: refused (a host chooses loopback only or the whole network), nothing ran`;
  return undefined;
}

/** @internal Test seam: called at steps of a Linux spawn, after the write roots' identities are recorded (`recorded`), after each level the make reaches
 *  (`mkdir`), after the make (`made`) and once the plan is drawn, right before the spawn (`planned`), so a row can change the disk in each window. */
type LinuxSpawnStep = "recorded" | "mkdir" | "made" | "planned";
/** @internal Test seam (a row's mutation check): the held identities taken only from the write denies that are there, not from the plan's look. */
let heldFromDeniesOnlyForTest = false;
export function setHeldFromDeniesOnlyForTest(on: boolean): void { heldFromDeniesOnlyForTest = on; }
let linuxSpawnStepForTest: ((step: LinuxSpawnStep, path?: string) => void) | undefined;
export function setLinuxSpawnStepForTest(hook: ((step: LinuxSpawnStep, path?: string) => void) | undefined): void { linuxSpawnStepForTest = hook; }

/** bubblewrap's own limit on the arguments it reads (`MAX_ARGS` in bubblewrap.c): every one it parses counts, those read through `--args` too, so a
 *  file of arguments can't lift it. Past it bubblewrap refuses to start ("Exceeded maximum number of arguments"). */
export const BWRAP_MAX_ARGS = 9000;
/** The plan's share of it: the rest is kept for what follows the plan's head (`--`, the shell and its command, a launcher's own). */
const BWRAP_ARGS_BUDGET = BWRAP_MAX_ARGS - 100;

function bwrapArgLimitMessage(count: number): string {
  return `sandbox: this command's sandbox needs ${count} bubblewrap arguments for its working directory alone (its protected paths), past bubblewrap's limit of ${BWRAP_MAX_ARGS}: refused, nothing ran (fewer protected paths in the working directory, or a smaller working directory, lets it run)`;
}

/**
 * The write roots to leave out of one command's sandbox so its bubblewrap arguments fit (`BWRAP_ARGS_BUDGET`): the roots holding the most of the
 * plan's paths first (each path counted for the deepest root it lies in), never the working directory. `argsOf` draws the plan's arguments for a
 * set of lists (by path: the count is the same as by descriptor). Throws the limit's refusal when even the working directory alone is too many.
 */
export function rootsOverArgLimit<L extends { writableRoots: string[]; reopened?: string[] }>(lists: L, cwdRoot: string, argsOf: (l: L) => readonly string[]): string[] {
  const dropped: string[] = [];
  const keep = (r: string): boolean => !dropped.includes(r);
  for (;;) {
    const roots = lists.writableRoots.filter(keep);
    const args = argsOf({ ...lists, writableRoots: roots, ...(lists.reopened !== undefined ? { reopened: lists.reopened.filter(keep) } : {}) });
    if (args.length <= BWRAP_ARGS_BUDGET) return dropped;
    const candidates = roots.filter((r) => r !== cwdRoot);
    if (candidates.length === 0) throw new SandboxUnavailableError(bwrapArgLimitMessage(args.length));
    // Each absolute path in the arguments, counted for the deepest root that holds it.
    const bySize = [...roots].sort((a, b) => b.length - a.length);
    const count = new Map<string, number>();
    for (const a of args) {
      if (!a.startsWith("/")) continue;
      const r = bySize.find((x) => a === x || a.startsWith(x === "/" ? "/" : `${x}/`));
      if (r !== undefined) count.set(r, (count.get(r) ?? 0) + 1);
    }
    // The biggest first, until the estimate fits; then drawn again to check (a root's mounts are not exactly its paths).
    let over = args.length - BWRAP_ARGS_BUDGET;
    for (const r of candidates.sort((a, b) => (count.get(b) ?? 0) - (count.get(a) ?? 0) || (a < b ? -1 : a > b ? 1 : 0))) {
      dropped.push(r);
      over -= Math.max(1, Math.ceil(1.5 * (count.get(r) ?? 0)));
      if (over <= 0) break;
    }
  }
}

function linuxBwrapSpawn(opts: RunCommandOptions, allowNetwork: boolean, report: RunReport): ReturnType<typeof drawLinuxSpawn> {
  // The folders made and claimed for this start, over all its tries. A folder another command's end took away while this start was drawn (`claimFolders`): drawn
  // anew, so what is held is what the lists were drawn for.
  const start: LinuxStartFolders = { made: [], folders: [], claims: undefined, rootIds: new Map(), last: false };
  try {
    for (let turn = 1; ; turn++) {
      start.last = turn === LINUX_START_TURNS;
      try {
        return drawLinuxSpawn(opts, allowNetwork, report, start);
      } catch (err) {
        if (err !== DRAW_AGAIN) throw err;
        start.claims?.release();
      }
    }
  } catch (err) {
    // Nothing runs: what was made for it goes now.
    start.claims?.release();
    putAwayOrNote(start.folders, start.quarantineRoot, start.roots);
    throw err;
  }
}
/** One start's folders, kept over its tries. */
interface LinuxStartFolders { made: string[]; folders: MadeFolder[]; claims: FolderClaims | undefined; /** Each write root as this start first saw or made it. */ rootIds: Map<string, { dev: number; ino: number }>; quarantineRoot?: string | undefined; roots?: LinuxRunRoots; last: boolean }
/** More tries than commands can end inside one start. The last one goes on with what is there: a folder gone then is checked at the end (`unheld`). */
const LINUX_START_TURNS = 8;
const DRAW_AGAIN = new Error("a protected folder was put away while the sandbox was drawn");

function drawLinuxSpawn(opts: RunCommandOptions, allowNetwork: boolean, report: RunReport, start: LinuxStartFolders): { file: string; args: string[]; profile: string; childFds: number[]; recheck: { path: string; fd: number; root?: boolean; identityOnly?: boolean }[]; heldNote: string; unheld: UnheldPath[]; held: HeldPath[]; rescan: (() => UnheldPath[]) | undefined; failed: string[]; start: LinuxStartFolders; check: (roots: LinuxRunRoots) => RecoveryCheck; recordRoots: { cwd: string; writableRoots: string[] }; quarantineRoot: string | undefined; launcher?: { stdio: (number | "pipe")[]; ready: { stdioIndex: number; stage: string }[]; report: LauncherReport }; env?: NodeJS.ProcessEnv; jsonStatus: boolean } {
  const bin = findBwrap();
  const launcherSetting = opts.settings.launcher;
  const hasStages = launcherSetting !== undefined && ((launcherSetting.outer ?? []).length > 0 || (launcherSetting.inner ?? []).length > 0);
  if (launcherSetting !== undefined && hasStages === false && launcherSetting.unixSockets !== undefined) throw new SandboxConfigError(`sandbox.launcher.unixSockets ${JSON.stringify(launcherSetting.unixSockets)} needs an inner stage to decide the sockets: refused`);
  // A private network namespace the host's outer stage joined (`launcher.networkNamespace`): bubblewrap makes none of its own, and the check runs
  // first (`joinedShell`). Never the computer's network: "joined" without a stage that joins one is refused here, a stage that joined nothing is
  // caught by the check, and "joined" with the network open is refused (a host chooses: loopback only, or everything).
  const joinedRefusal = joinedNetworkRefusal(launcherSetting, allowNetwork);
  if (joinedRefusal !== undefined) throw new SandboxConfigError(joinedRefusal);
  const joined = launcherSetting?.networkNamespace === "joined";
  const heldEnv = joined ? holdStartupEnv(opts.env) : undefined;
  const filter = launcherSetting?.unixSockets === "host" ? hostUnixSocketFilter() : unixSocketFilter();
  if (bin === undefined || filter === null) throw new SandboxUnavailableError(sandboxUnavailableMessage());
  const brand = opts.brand ?? WINTER_BRAND;
  const quarantineRoot = opts.winterHome !== undefined ? join(opts.winterHome, "quarantine") : opts.home !== undefined ? join(opts.home, brand.homeDirName, "quarantine") : undefined;
  // A run whose process died before its end left its record: finish it first (`linux-runs.ts`), acting only on what
  // recomputes as protected under that run's roots, with this run's homes and brand.
  // The verdicts on the host's stops, drawn once for this spawn (`servedWriteRootsChecked`): the end's sweep sees the same served roots as the start.
  const stopChecks: NonNullable<ServedStopOptions["checks"]> = new Map();
  const check = (roots: LinuxRunRoots): RecoveryCheck => {
    const l = linuxSandboxListsFor(linuxListsInput({
      cwd: roots.cwd, writableRoots: roots.writableRoots, allowGitConfigWrites: roots.allowGitConfigWrites === true,
      ...(opts.home !== undefined ? { home: opts.home } : {}), ...(opts.winterHome !== undefined ? { winterHome: opts.winterHome } : {}),
      ...(opts.storeHome !== undefined ? { storeHome: opts.storeHome } : {}), ...(opts.brand !== undefined ? { brand: opts.brand } : {}),
    }, false, undefined, stopChecks), (_p, regexes) => regexes.map(() => []));
    return { protectedPaths: new Set([...l.denyWrite, ...l.ensureFolders]), folders: new Set(l.ensureFolders), roots: l.writableRoots };
  };
  recoverCrashedLinuxRuns(quarantineRoot, check, (line) => console.error(`winter: ${line}`));
  // Smallest remembered prefixes first, unknown ones on a fair share (`walkSizes`, this process's last walks).
  const servedRefused: ServedRootRefused[] = [];
  const listsInput = linuxListsInput(opts, allowNetwork, servedRefused, stopChecks);
  // A root that named a stop but is not served keeps every protection: said on the result.
  if (servedRefused.length > 0) report.servedRootsRefused = servedRefused;
  // A root served from elsewhere is a stop for every walk too (one from a folder above it never enters it).
  const servedStops = new Set(listsInput.servedRoots ?? []);
  // Each write root's device and inode as the lists are drawn for it: the folder bound later must be this one (`WriteRootChangedError`). A root that is not
  // there (or not a folder) now has none yet: it gets one when the make below reaches it (`ensureProtectedFolders`: made there, as every release did, or there
  // by then), or it is left out.
  const rootIds = new Map<string, { dev: number; ino: number }>();
  const unrecorded = new Set<string>();
  const named: [string, string][] = [];
  const cwdRoot = canonicalizePath(opts.cwd);
  for (const r of [opts.cwd, ...(opts.writableRoots ?? [])]) {
    const c = canonicalizePath(r);
    named.push([r, c]);
    try { const st = lstatSync(c); if (st.isDirectory()) rootIds.set(c, { dev: st.dev, ino: st.ino }); else unrecorded.add(c); } catch { unrecorded.add(c); }
  }
  linuxSpawnStepForTest?.("recorded");
  // What the patterns matched is there now: one that is gone when it is claimed was another command's own folder, put away.
  const matched = new Set<string>();
  const expandNow = perCommandExpander({ extraStops: servedStops });
  const lists = linuxSandboxListsFor(listsInput, (prefix, regexes, hint) => {
    const r = expandNow(prefix, regexes, hint);
    for (const found of Array.isArray(r) ? r : r.found) for (const p of found) matched.add(p);
    return r;
  }, { sizeOf: (p) => walkSizes.get(p) });
  // A root whose walk couldn't finish isn't writable this run (fails closed). Said on the result (`notWritable`) for every
  // command, whatever its exit, and by Bash in its note outside the output cap (`notWritableLine`): a command that wrote
  // there and exited 0 anyway would otherwise lose the write unseen.
  report.notWritable = (lists.notHeld ?? []).map((n) => n.root);
  if ((lists.writeNotReopened ?? []).length > 0) report.writeNotReopened = lists.writeNotReopened!;
  if ((lists.denyPatternsNotWalkedEverywhere ?? []).length > 0) report.denyPatternsNotWalkedEverywhere = lists.denyPatternsNotWalkedEverywhere!;
  if ((lists.unfinishedReadWalks ?? []).length > 0) report.unfinishedReadWalks = lists.unfinishedReadWalks!;
  if (lists.deniesInServedRoots !== undefined) report.deniesInServedRoots = lists.deniesInServedRoots;
  // A root judged by the path the host named, never by where a link at that path leads: one whose name leads elsewhere now (a link at it or above it since the
  // record) is a changed root if it had an identity (refused), and left out if it had none; where it leads (`blocked`) is neither made in nor bound.
  const blocked = new Set<string>();
  const movedRecorded: string[] = [];
  for (const [r, c0] of named) {
    const c1 = canonicalizePath(r);
    if (c1 === c0) continue;
    if (rootIds.has(c0)) movedRecorded.push(c0);
    else if (!rootIds.has(c1) && !unrecorded.has(c1)) blocked.add(c1);
  }
  if (movedRecorded.length > 0) throw new WriteRootChangedError(movedRecorded);
  // The protected folders a mount covers, made now (each root's project folder, the cwd's protected folders). A root without an identity gets one when the make
  // reaches it, made by this make or there by then (another spawn made it), from the folder itself (`recordRootNow`: a real folder at its own path).
  const heldByRoot = (p: string): boolean => [...rootIds.keys()].some((r) => p === r || p.startsWith(`${r}/`));
  const made0 = ensureProtectedFolders(lists.ensureFolders, cwdRoot, true, { unrecorded, blocked, held: heldByRoot, onRootRecorded: (root, id) => rootIds.set(root, id) });
  // A root the make never reached that is there now: recorded the same way.
  for (const c of unrecorded) {
    if (rootIds.has(c)) continue;
    const id = lexists(c) ? recordRootNow(c, true) : undefined;
    if (id !== undefined) rootIds.set(c, id);
  }
  // A root still without an identity: not there (it could not be made: a parent the runtime can't write, a link on the way), a link or a folder whose real
  // place is not its path (`appeared`), or not a folder. Left out of this command's sandbox (never bound: read-only like the rest of the disk), the command
  // runs, and the result names it. The working directory can't be left out: the command is refused, as a changed root.
  const leftOutRoots: WriteRootLeftOut[] = [];
  for (const c of unrecorded) {
    if (rootIds.has(c)) continue;
    if (c === cwdRoot) throw new WriteRootChangedError([c]);
    let reason: WriteRootLeftOut["reason"] = "missing";
    try { const st = lstatSync(c); reason = st.isSymbolicLink() || st.isDirectory() ? "appeared" : "not-a-folder"; } catch { /* not there */ }
    leftOutRoots.push({ path: c, reason });
  }
  const leftOutSet = new Set(leftOutRoots.map((l) => l.path));
  const insideLeftOut = (p: string): boolean => [...leftOutSet].some((r) => p === r || p.startsWith(`${r}/`));
  if (leftOutRoots.length > 0) report.writeRootsLeftOut = leftOutRoots;
  // Neither a left-out root nor where a root's name leads now is bound: out of the write roots and of the re-opened ones (`allowWriteWithin`).
  if (leftOutSet.size > 0 || blocked.size > 0) {
    const keep = (r: string): boolean => !leftOutSet.has(r) && !blocked.has(r);
    lists.writableRoots.splice(0, lists.writableRoots.length, ...lists.writableRoots.filter(keep));
    if (lists.reopened !== undefined) lists.reopened.splice(0, lists.reopened.length, ...lists.reopened.filter(keep));
  }
  // A protected folder that could not be made is reported (it stays unheld), unless it lies in a left-out root or where a root's name leads now outside every
  // root with an identity (neither is bound: nothing there needs holding).
  const failed = made0.failed.filter((f) => !insideLeftOut(f) && !([...blocked].some((b) => f === b || f.startsWith(`${b}/`)) && !heldByRoot(f)));
  // The write roots made for this command (and the levels above them) are kept at its end; the protected folders made inside its roots are put away while they are
  // still empty (`linux-runs.ts` `finishRun`), the runtime's own bookkeeping in the home left out.
  start.made.push(...made0.made);
  const isOrHolds = (p: string, x: string): boolean => x === p || x.startsWith(`${p}/`);
  const ownPlaces = [cwdRoot, ...named.map(([, c0]) => c0), ...(quarantineRoot !== undefined ? [canonicalizePath(quarantineRoot), join(dirname(canonicalizePath(quarantineRoot)), "sandbox-runs")] : [])];
  for (const path of made0.made) {
    const id = ownPlaces.some((x) => isOrHolds(path, x)) || !heldByRoot(path) ? undefined : folderId(path);
    if (id !== undefined) start.folders.push({ path, ...id });
  }
  // The roots a crash recovery recomputes this run's protected paths from: each as it was named at the start (its canonical form then), the left-out ones out.
  const recordRoots = { cwd: cwdRoot, writableRoots: named.slice(1).map(([, c0]) => c0).filter((c0) => !leftOutSet.has(c0)) };
  start.quarantineRoot = quarantineRoot;
  start.roots = { ...recordRoots, ...(opts.allowGitConfigWrites === true ? { allowGitConfigWrites: true } : {}) };
  linuxSpawnStepForTest?.("made");
  // The empty folders this command holds are claimed from here to its end, so no other command's end takes one away under it.
  const claimable = [...lists.ensureFolders, ...lists.denyWrite].filter((p) => lists.writableRoots.some((r) => p !== r && p.startsWith(r === "/" ? "/" : `${r}/`)));
  start.claims = claimFolders(claimable, new Set([...made0.there, ...matched]));
  // A write root that is another folder now (or a link) than when this start first saw it is refused, never drawn again as if it had always been there. (Not a
  // served one: what serves it may be mounted over it meanwhile.)
  for (const [root, id] of rootIds) if (!start.rootIds.has(root)) start.rootIds.set(root, id);
  const swapped = [...start.rootIds].filter(([root, id]) => { if (servedStops.has(root)) return false; const now = folderId(root); return now?.dev !== id.dev || now.ino !== id.ino; }).map(([root]) => root);
  if (swapped.length > 0) throw new WriteRootChangedError(swapped);
  if (!start.claims.steady && !start.last) throw DRAW_AGAIN;
  // Each allowed path inside a read-denied folder is opened now and bound by its descriptor (`openAllowedNoFollow`), or,
  // where this machine can't (`linuxAllowBindMode`), by path and re-checked right before the spawn. The mode is said on
  // the result when an allow is bound.
  // The mode is this bubblewrap's, probed once per binary (`linuxAllowBindMode`: `--bind-fd` known, and a descriptor handed over for a bind stays out of the
  // command), for the write roots as for the allows: every command binds its roots.
  const bindMode = linuxAllowBindMode(bin);
  const planInput = { ...((listsInput.servedRoots ?? []).length > 0 ? { servedRoots: listsInput.servedRoots! } : {}), cwd: opts.cwd, allowNetwork: allowNetwork || joined, disableUserns: bwrapHasDisableUserns(bin), ...(joined && process.getuid !== undefined && process.getgid !== undefined ? { showIds: { uid: process.getuid(), gid: process.getgid() } } : {}), seccomp: true };
  let plan = buildBwrapPlan({ ...lists, ...planInput, openAllowed: openAllowedNoFollow, openRoot: openRootNoFollow, rootIds, bindFd: bindMode === "descriptor" });
  // Past bubblewrap's argument limit (`BWRAP_MAX_ARGS`) it would refuse to start at all. The write roots with the most mounts in them are left out
  // of this command's sandbox (read-only to it, like the rest of the disk; said on the result, `too-many-mounts`) until the arguments fit, and the
  // plan is drawn again. The working directory is never left out: when it alone is too many, the command is refused, naming the limit.
  if (plan.args.length > BWRAP_ARGS_BUDGET) {
    for (const f of new Set([...plan.fds, ...plan.recheck.map((e) => e.fd)])) closeSync(f);
    const tooMany = rootsOverArgLimit(lists, cwdRoot, (l) => buildBwrapPlan({ ...l, ...planInput }).args);
    const dropped = new Set(tooMany);
    lists.writableRoots.splice(0, lists.writableRoots.length, ...lists.writableRoots.filter((r) => !dropped.has(r)));
    if (lists.reopened !== undefined) lists.reopened.splice(0, lists.reopened.length, ...lists.reopened.filter((r) => !dropped.has(r)));
    recordRoots.writableRoots = recordRoots.writableRoots.filter((r) => !dropped.has(r));
    report.writeRootsLeftOut = [...(report.writeRootsLeftOut ?? []), ...tooMany.map((path) => ({ path, reason: "too-many-mounts" as const }))];
    plan = buildBwrapPlan({ ...lists, ...planInput, openAllowed: openAllowedNoFollow, openRoot: openRootNoFollow, rootIds, bindFd: bindMode === "descriptor" });
    if (plan.args.length > BWRAP_ARGS_BUDGET) {
      for (const f of new Set([...plan.fds, ...plan.recheck.map((e) => e.fd)])) closeSync(f);
      throw new SandboxUnavailableError(bwrapArgLimitMessage(plan.args.length));
    }
  }
  // The plan's descriptors (and the seccomp one) are this process's until the spawn takes them: a throw anywhere before
  // the return closes them all, so none is left open in the engine.
  let fd: number | undefined;
  try {
    const dir = mkdtempSync(join(tmpdir(), "clover-seccomp-"));
    try {
      const file = join(dir, "filter");
      writeFileSync(file, filter, { mode: 0o600 });
      fd = openSync(file, "r");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    let file = bin;
    // The descriptor bubblewrap says its end on (`JsonStatus`): the child's next one after the filter's and the allowed paths', before a launcher's.
    const jsonStatus = bwrapHasJsonStatus(bin);
    const statusFd = 3 + 1 + plan.fds.length;
    const head = jsonStatus ? [...plan.args, "--json-status-fd", String(statusFd)] : plan.args;
    let args = [...head, "--", "/bin/bash", "-c", opts.command];
    let launcher: { stdio: (number | "pipe")[]; ready: { stdioIndex: number; stage: string }[]; report: LauncherReport } | undefined;
    if (launcherSetting !== undefined && hasStages) {
      // The host's stages around bubblewrap (`launcher.ts`): the runtime's argv goes through unchanged, and the host's
      // descriptors follow the runtime's own (the filter's, then the allowed paths').
      const composed = composeLauncher({ launcher: launcherSetting, bwrap: bin, bwrapArgsHead: head, shell: joined ? joinedShell(opts.command, engineNetworkNamespace(), heldEnv!.held) : ["/bin/bash", "-c", opts.command], firstFd: statusFd + (jsonStatus ? 1 : 0), writableRoots: lists.writableRoots });
      file = composed.file;
      args = composed.args;
      launcher = { stdio: composed.stdio, ready: composed.ready, report: composed.report };
    }
    // Every path the plan holds inside a write root (a write deny there, a folder held for a denied name missing in it), by its identity (device, inode) and its
    // parent's, read in the same look that decided its read-only bind (`BwrapPlan.heldIds`): at the command's end an entry at one of these paths under another
    // parent (the rename: a new folder at the old path), or another folder in the same parent, is moved aside, whatever the mounts held; one that is gone is
    // said (`heldGone`); a person's atomic save of a held file is left alone (`linux-runs.ts` `swappedHeld`).
    const inRoot = (p: string) => lists.writableRoots.some((r) => p === r || p.startsWith(r.endsWith("/") ? r : `${r}/`));
    const held: HeldPath[] = heldFromDeniesOnlyForTest
      ? lists.denyWrite.filter(inRoot).flatMap((d) => { const h = heldPathOf(d); return h !== undefined ? [h] : []; })
      : plan.heldIds.filter((h) => inRoot(h.path));
    // A match the command made itself (a new repository's `.git`, a `.husky` in a new folder): a pattern is expanded against
    // the disk at the start, so no mount covers it. OPT-IN PER CALL (`sweepRoots`, default none: a post-hoc sweep can't
    // tell the command's new files from the person's, so it is asked for only where the scope is a folder a command was
    // just handed): at the end those roots are swept for the same patterns (`sweepNewMatches`) and every match that wasn't
    // there at the start is moved aside whole, walked down from its root (never through a link), never deleted.
    const startHeld = new Set(held.map((h) => h.path));
    // What is swept: each asked root that lies in a writable root, and each KEPT writable root that lies inside an asked
    // one (an asked folder whose own walk didn't finish is dropped this run, read-only, but a root inside it the command
    // could still write is swept). An asked root that is neither writable nor holds a kept root needs no sweep: nothing
    // in it was writable, and it is on the result as not writable already.
    const under = (p: string, r: string) => p === r || p.startsWith(r.endsWith("/") ? r : `${r}/`);
    const asked = (opts.sweepRoots ?? []).map((r) => canonicalizePath(r));
    const sweep = [...new Set([
      ...asked.filter((r) => lists.writableRoots.some((w) => under(r, w))),
      ...lists.writableRoots.filter((w) => asked.some((r) => under(w, r))),
    ])].filter((r) => ![...servedStops].some((x) => under(r, x)));
    const rescan = sweep.length === 0 ? undefined : (): UnheldPath[] => {
      const found = new Set<string>();
      const expand = sweepExpander(sweep, report.unswept, { writeRoots: lists.writableRoots, stops: new Set([...(realBwrapFs.mountStops?.() ?? []), ...servedStops]) });
      // The folders opened for the sweep get their old modes back after the end's moves (linux-runs.ts finishRun).
      report.afterMoves = expand.restore;
      const again = linuxSandboxListsFor(linuxListsInput(opts, allowNetwork, undefined, stopChecks), (prefix, regexes) => expand(prefix, regexes));
      const rootOf = (p: string) => sweep.filter((r) => p !== r && p.startsWith(r.endsWith("/") ? r : `${r}/`)).sort((x, y) => y.length - x.length)[0];
      const out: UnheldPath[] = [];
      for (const d of again.denyWrite) {
        if (startHeld.has(d) || found.has(d) || !lexists(d)) continue;
        const root = rootOf(d);
        if (root === undefined) continue;
        // Exactly what the host's deny patterns match, whole: a host that denies every `.git` gets a new repository moved
        // aside (as its macOS sandbox refuses making one), a host that denies only `.git/hooks` gets only the hooks.
        found.add(d);
        out.push({ path: d, anchor: root });
      }
      return out;
    };
    if (plan.allowBinds > 0) report.allowReadBind = bindMode;
    if (plan.rootBind !== undefined) report.writeRootBind = plan.rootBind;
    if (plan.readOnlyRoots.length > 0) report.writeRootsReadOnly = plan.readOnlyRoots;
    if (plan.leftOut.length > 0) report.allowReadLeftOut = [...plan.leftOut];
    linuxSpawnStepForTest?.("planned");
    return { file, args, ...(launcher !== undefined ? { launcher } : {}), ...(heldEnv !== undefined ? { env: heldEnv.env } : {}), profile: `${launcher !== undefined ? `[launcher ${[...(launcherSetting?.outer ?? []).map((x) => `outer:${x.argv[0]}`), ...(launcherSetting?.inner ?? []).map((x) => `inner:${x.argv[0]}`)].join(" ")}] ` : ""}${bin} ${plan.args.join(" ")}`, childFds: [fd!, ...plan.fds], recheck: plan.recheck, heldNote: heldFolderNote(plan.held), unheld: plan.unheld.map((path) => ({ path, anchor: anchorOf(path) })), held, rescan, failed, start, check, recordRoots, quarantineRoot, jsonStatus };
  } catch (error) {
    for (const a of new Set([...(fd !== undefined ? [fd] : []), ...plan.fds, ...plan.recheck.map((e) => e.fd)])) {
      try { closeSync(a); } catch { /* already closed */ }
    }
    throw error;
  }
}

/**
 * The Unix socket roots a macOS run may use (`SandboxSettings.unixSocketRoots`), canonicalized, or a refusal: each must lie INSIDE one of the command's own write roots (a socket folder
 * the command could not write is a socket folder a host got wrong), and never the home folder, a folder above it, or `/` (a host that passes `~` would open every agent socket in the
 * home: gpg's, an ssh agent's).
 */
export function checkedUnixSocketRoots(roots: readonly string[], writableRoots: readonly string[], homes: readonly (string | undefined)[]): string[] {
  const under = (p: string, root: string): boolean => p === root || p.startsWith(root.endsWith("/") ? root : `${root}/`);
  const writable = writableRoots.map((w) => canonicalizePath(w));
  const home = homes.filter((h): h is string => h !== undefined && h !== "").map((h) => canonicalizePath(h));
  return roots.map((r) => {
    if (!r.startsWith("/") || r.includes("\0")) throw new SandboxConfigError(`sandbox.unixSocketRoots: ${JSON.stringify(r)} is not an absolute path: refused`);
    const c = canonicalizePath(r);
    if (c === "/") throw new SandboxConfigError(`sandbox.unixSocketRoots: "/" would open every Unix socket on the computer: refused`);
    for (const h of home) if (under(h, c)) throw new SandboxConfigError(`sandbox.unixSocketRoots: ${c} is the home folder or a folder above it, which would open every agent socket in the home: refused`);
    if (!writable.some((w) => under(c, w))) throw new SandboxConfigError(`sandbox.unixSocketRoots: ${c} is not inside one of the command's own write roots: refused`);
    return c;
  });
}

/**
 * macOS: where a socket root's protection ends. Seatbelt judges a socket by the CURRENT path of its file, so a command that can RENAME or LINK a socket from anywhere it can write into a
 * socket root makes it reachable there (measured: 300 of 300). The rule therefore holds only when no such move is possible: every place the profile lets the command write (the cwd, each write
 * root, and the per-user temp folder's direct children; the `/dev` entries allow data writes only, no create or unlink) that lies OUTSIDE the socket roots is on ANOTHER device than every
 * socket root (`rename` and `link` fail across devices: EXDEV). Otherwise the run is refused, unless the host says `unixSocketRootsAllowMovesIn: true` and so accepts the limit (the rule then
 * only keeps a command from sockets it can't move in). A place that does not exist yet is judged by its nearest existing folder.
 */
export function checkSocketRootDevices(roots: readonly string[], places: readonly (string | null | undefined)[], allowMovesIn: boolean): void {
  if (allowMovesIn || roots.length === 0) return;
  const under = (p: string, root: string): boolean => p === root || p.startsWith(root.endsWith("/") ? root : `${root}/`);
  const deviceOf = (path: string): bigint => {
    let p = path;
    for (let i = 0; i < 64; i++) {
      try { return statSync(p, { bigint: true }).dev; } catch { const up = dirname(p); if (up === p) break; p = up; }
    }
    return -1n;
  };
  const rootDevices = new Set(roots.map(deviceOf));
  for (const raw of places) {
    if (raw === null || raw === undefined || raw === "") continue;
    const place = canonicalizePath(raw);
    if (roots.some((r) => under(place, r))) continue;
    const d = deviceOf(place);
    if (d === -1n || rootDevices.has(d) || rootDevices.has(-1n)) {
      throw new SandboxConfigError(`sandbox.unixSocketRoots: ${place} is writable by the command and lies on the same disk as a socket folder, so a command could move or link a socket of another place into the folder: refused (a host that accepts that limit says unixSocketRootsAllowMovesIn: true)`);
    }
  }
}

/**
 * macOS: each socket root must be the ROOT OF ITS OWN VOLUME (`dev(root) !== dev(dirname(root))`, i.e. the mount point itself), unless the host accepts moves in. A root nested in a volume
 * (`W/img/socks` with the disk image mounted at `W/img`) passes the place check when `W` is on another disk, yet `W/img/other` is writable on the root's own device and a socket bound
 * there could be renamed into `socks` without crossing a device. With the root as the mount point everything writable on its device is inside the root.
 *
 * The check runs at each spawn. If the volume is detached while a command runs, the mount point becomes a plain folder on the boot volume and a move-in works for the rest of that command:
 * the HOST must watch the volume and stop that session's commands that use socket roots (Seatbelt has no device filter to pin it).
 */
export function checkSocketRootsAreVolumes(roots: readonly string[], allowMovesIn: boolean): void {
  if (allowMovesIn) return;
  for (const r of roots) {
    let own = false;
    try { own = statSync(r, { bigint: true }).dev !== statSync(dirname(r), { bigint: true }).dev; } catch { own = false; }
    if (!own) throw new SandboxConfigError(`sandbox.unixSocketRoots: ${r} is not the root of its own volume (the mount point itself): a socket bound elsewhere on its disk could be moved into it: refused (a host that accepts that limit says unixSocketRootsAllowMovesIn: true)`);
  }
}

async function runCommandOnce(opts: RunCommandOptions, start: LinuxStart): Promise<RunCommandResult> {
  // A launcher whose descriptors the runtime owns (a per-command result): closed once the child has them (`closeOwned`, called right after the
  // spawn) and, whatever else happens, when this ends (a refusal before the spawn included). Closing is once-only (`closeOwnedLauncherFds`).
  const closeOwned = (): void => closeOwnedLauncherFds(opts.settings.launcher);
  try {
    return await runCommandLocallyBody(opts, closeOwned, start);
  } finally {
    closeOwned();
    // A per-command answer's spawn is over (a background command's too: this resolves when its child ends).
    perCommandEnded(opts.settings);
  }
}

/** How long the end of a command waits for the rest of bubblewrap's report, when bubblewrap may have said why it stopped. */
const BWRAP_REPORT_WAIT_MS = 1_000;
/** How often a command's sandbox is set up at most. */
const LINUX_STARTS_MAX = 5;
/** One start: whether another may follow, and (set at its end) what bubblewrap said when it stopped before the command. */
interface LinuxStart { again: boolean; lost?: Buffer }

/**
 * Whether bubblewrap stopped while it was mounting, before the command: Linux drops a mount when the file it covers is saved by replacing it, and bubblewrap,
 * met between a mount and its next step, gives up. The proof is bubblewrap's own: with `--json-status-fd` it writes the command's exit code only when its
 * setup had finished, so none, with its own exit code for a failed setup, is a command that never ran. Its words only say which failure it was.
 */
export function linuxStartLost(o: { exitCode: number | null; status: string; stdout: boolean; stderr: string }): boolean {
  return o.exitCode === 1 && !o.stdout && o.status.includes('"child-pid"') && !o.status.includes('"exit-code"') && /^bwrap: Can't (?:bind mount|remount) /.test(o.stderr);
}

/** How much input written before the command ran is kept for its next start; past it there is none. */
const KEPT_INPUT_MAX = 1024 * 1024;

/**
 * Runs a command. On Linux a sandbox that stopped before the command ran (`linuxStartLost`) is set up again, `LINUX_STARTS_MAX` times at most; a command that
 * started is never run twice. The caller sees one run: nothing of the lost start's output, its input handed on, `onSpawned` once more with the new pid.
 */
export async function runCommandLocally(opts: RunCommandOptions): Promise<RunCommandResult> {
  if (process.platform !== "linux" || opts.hostOwnedOutput !== undefined) return runCommandOnce(opts, { again: false });
  type Spawned = Parameters<NonNullable<RunCommandOptions["onSpawned"]>>[0];
  let now: Spawned | undefined, stopped = false, closed = false, keptBytes = 0;
  const kept: string[] = [];
  const onSpawned = opts.onSpawned === undefined ? undefined : (info: Spawned): void => {
    now = info;
    for (const d of kept) void info.writeStdin?.(d).catch(() => {});
    if (closed) info.closeStdin?.();
    opts.onSpawned!({
      ...info,
      ...(info.writeStdin === undefined ? {} : { writeStdin: (d: string) => { keptBytes += d.length; if (keptBytes <= KEPT_INPUT_MAX) kept.push(d); return now!.writeStdin!(d); } }),
      ...(info.closeStdin === undefined ? {} : { closeStdin: () => { closed = true; now!.closeStdin!(); } }),
      ...(info.stopOwnedProcess === undefined ? {} : { stopOwnedProcess: () => { stopped = true; now!.stopOwnedProcess!(); } }),
    });
  };
  let run: RunCommandOptions = { ...opts, ...(onSpawned === undefined ? {} : { onSpawned }) };
  const perCommand = opts.sandboxApplied === "per-command";
  for (let n = 1; ; n++) {
    const start: LinuxStart = { again: n < LINUX_STARTS_MAX && (perCommand ? opts.startAgain !== undefined : opts.settings.launcher?.fdsOwned !== true) };
    const result = await runCommandOnce(run, start);
    const said = (r: RunCommandResult): RunCommandResult => (n === 1 ? r : { ...r, startedAgain: n - 1 });
    if (start.lost === undefined) return said(result);
    // The host's per-command answer was for that one spawn: the next one gets its own.
    const over = stopped || keptBytes > KEPT_INPUT_MAX || opts.signal?.aborted === true;
    const next = over ? undefined : perCommand ? await opts.startAgain!().catch(() => undefined) : {};
    if (next === undefined) { opts.onStderr?.(start.lost); return said(result); }
    run = { ...run, ...next };
  }
}

async function runCommandLocallyBody(opts: RunCommandOptions, closeOwned: () => void, start: LinuxStart): Promise<RunCommandResult> {
  const { posture, sandboxOverrideRequested } = resolveExecutionPath({
    settings: opts.settings,
    command: opts.matchCommand ?? opts.command,
    ...(opts.dangerouslyDisableSandbox !== undefined ? { dangerouslyDisableSandbox: opts.dangerouslyDisableSandbox } : {}),
  });
  if (opts.requireSandboxed === true && posture !== "sandboxed") {
    throw new SandboxUnavailableError(`this command would run outside the sandbox (${posture}), and the caller requires the sandbox: refused before it started`);
  }

  let spawnFile: string;
  let spawnArgs: string[];
  let profile: string | undefined;
  // What sandbox-exec actually loads: `profile`, plus the per-run violation tag when one was asked
  // for (`reportViolations`). `profile` itself stays untagged -- it is what the result reports.
  let spawnProfile: string | undefined;
  /** macOS: the folder the profile file is written to (`seatbeltProfileDir`, the one the drawn profile denies), and the file once written. */
  let profileDir: string | undefined;
  let profileFile: string | undefined;
  const dropProfileFile = (): void => {
    if (profileFile === undefined) return;
    try { rmSync(profileFile, { force: true }); } catch { /* best effort: the folder is the process's own */ }
    profileFile = undefined;
  };
  let violationTag: string | undefined;
  // Linux: the seccomp filter's fd (the child's fd 3) and the note for a write refused in a held folder.
  // ...then the allowed paths' descriptors, the child's fds 4 on (`FIRST_ALLOW_FD`).
  let childFds: number[] | undefined;
  // ...then the pipe bubblewrap says its end on, where it can (`linuxStartLost`).
  let statusPipe = false;
  // Linux, a bubblewrap without `--bind-fd`: the allowed paths bound by path, re-checked right before the spawn.
  let allowRecheck: { path: string; fd: number; root?: boolean; identityOnly?: boolean }[] = [];
  let heldNote = "";
  let refusedNote: ((violationLines: readonly string[]) => string) | undefined;
  // The run's network is open: socket roots are moot then (told nothing about moves in).
  let networkOpen = false;
  // macOS: the literal denied files that have other names (a host's notice; the command is told only of one its own text names).
  let deniedWithOtherNames: string[] = [];
  // Linux, a host launcher chain (`SandboxSettings.launcher`): its extra descriptors, its ready pipes, what it reports.
  let spawnEnv: NodeJS.ProcessEnv = opts.env; // a joined run's has everything but a short list held (`holdStartupEnv`)
  let launcherRun: { stdio: (number | "pipe")[]; ready: { stdioIndex: number; stage: string }[]; report: LauncherReport } | undefined;
  // Linux: the protected paths the sandbox couldn't hold, checked at the command's end (B1), and where to move them.
  let unheld: UnheldPath[] = [];
  // Linux: the held matches inside the write roots by their identity at the start (`swappedHeld` at the end).
  let heldPaths: HeldPath[] = [];
  // Linux: the end-of-run walk for the matches the command made (`linuxBwrapSpawn`'s `rescan`).
  let rescanHeld: (() => UnheldPath[]) | undefined;
  // Linux: what the end couldn't do (a swept root it couldn't read through, a path it couldn't move), for the result.
  const runReport: RunReport = { notMoved: [], unswept: [] };
  let failedFolders: string[] = [];
  let linuxStart: LinuxStartFolders | undefined;
  let linuxCheck: ((roots: LinuxRunRoots) => RecoveryCheck) | undefined;
  let recordRoots: { cwd: string; writableRoots: string[] } | undefined;
  let quarantineRoot: string | undefined;

  if (posture === "sandboxed") {
    // §3: never silently degrade to an unsandboxed spawn -- a typed error, before any process
    // starts, is the only outcome when the sandbox is required but unavailable.
    if (process.platform === "linux" && opts.settings.hostFenced === true) {
      const confined = linuxHostConfinement();
      if (!confined.ok) throw new SandboxUnavailableError(`the host says this process is already sandboxed (hostFenced), but it isn't: ${confined.reason} -- refusing to run unsandboxed`);
    } else if (!commandSandboxAvailable(opts.settings, opts.sandboxExecPath)) throw new SandboxUnavailableError(sandboxUnavailableMessage());
    const allowNetwork = resolveNetworkPosture(opts.settings.network); // throws SandboxConfigError on a domain-list config -- propagates to the caller uncaught, by design (§2/§12)
    networkOpen = allowNetwork;
    if (process.platform === "linux") {
      if (opts.settings.hostFenced === true) {
        if (opts.settings.launcher !== undefined && ((opts.settings.launcher.outer ?? []).length > 0 || (opts.settings.launcher.inner ?? []).length > 0 || opts.settings.launcher.unixSockets !== undefined || opts.settings.launcher.networkNamespace !== undefined)) throw new SandboxConfigError("sandbox.launcher: not with hostFenced, which runs the command as it is under the host's own sandbox and never reaches bubblewrap: refused");
        // The host's own sandbox holds this process (verified above, `linuxHostConfinement`): the command runs under it
        // as it is (`SandboxSettings.hostFenced`).
        spawnFile = "/bin/bash";
        spawnArgs = ["-c", opts.command];
        profile = "host-fenced";
      } else {
        const linux = linuxBwrapSpawn(opts, allowNetwork, runReport);
        spawnFile = linux.file;
        spawnArgs = linux.args;
        profile = linux.profile;
        childFds = linux.childFds;
        statusPipe = linux.jsonStatus;
        launcherRun = linux.launcher;
        if (linux.env !== undefined) spawnEnv = linux.env;
        allowRecheck = linux.recheck;
        heldNote = linux.heldNote;
        unheld = linux.unheld;
        heldPaths = linux.held;
        rescanHeld = linux.rescan;
        failedFolders = linux.failed;
        linuxStart = linux.start;
        linuxCheck = linux.check;
        recordRoots = linux.recordRoots;
        quarantineRoot = linux.quarantineRoot;
      }
    } else {
      const darwinUserTempDir = resolveDarwinUserTempDir();
      // Before any process starts: refuses when a write root has an existing case variant. A snapshot --
      // a variant made by someone else while the command runs is not caught (see the function's header).
      const caseSensitiveWriteRoots = caseSensitiveWriteRootsOrRefuse([opts.cwd, ...(opts.writableRoots ?? [])]);
      const protection = currentHostCodeProtectionPaths();
      const read = splitDenyPathsByGlobShape(protection.denyReadPaths), write = splitDenyPathsByGlobShape(protection.denyWritePaths);
      {
        const within = plainReadAllows(opts.settings?.filesystem?.allowWriteWithin, opts.cwd);
        if (within.length > 0) {
          const nr = writeReopens({ roots: [opts.cwd, ...(opts.writableRoots ?? [])], denyWrite: [...(opts.denyWritePaths ?? []), ...protection.denyWritePaths, ...write.paths], within, firm: [...protection.denyWritePaths, ...write.paths], regexes: [...(opts.denyWriteRegexes ?? []), ...write.regexes], floor: (personFloorOf(opts.settings)?.denyWrite ?? []).map((d) => (d.startsWith("/") ? d : join(opts.cwd, d))), fold: true }).notReopened;
          if (nr.length > 0) runReport.writeNotReopened = nr;
        }
      }
      profileDir = seatbeltProfileDir();
      const profileInput: SeatbeltProfileInput = {
        ...readAllowInput(opts, [...protection.denyReadPaths, ...read.paths], protection.denyReadPaths),
        ...writeReopenInput(opts, [...protection.denyWritePaths, ...write.paths]),
        cwd: opts.cwd,
        ...(opts.writableRoots !== undefined ? { writableRoots: opts.writableRoots } : {}),
        // The profile files' folder (`seatbeltProfileDir`): no sandboxed command writes, renames or replaces it.
        denyWritePaths: [...(opts.denyWritePaths ?? []), ...new Set([...protection.denyWritePaths, ...write.paths]), profileDir],
        denyReadPaths: [...(opts.denyReadPaths ?? []), ...new Set([...protection.denyReadPaths, ...read.paths])],
        denyWriteRegexes: [...(opts.denyWriteRegexes ?? []), ...write.regexes],
        denyReadRegexes: [...(opts.denyReadRegexes ?? []), ...read.regexes],
        denyWriteGlobFixedPrefixes: [...(opts.denyWriteGlobFixedPrefixes ?? []), ...write.globFixedPrefixes],
        denyReadGlobFixedPrefixes: [...(opts.denyReadGlobFixedPrefixes ?? []), ...read.globFixedPrefixes],
        denyReadGlobEntries: [...(opts.denyReadGlobEntries ?? []), ...globDenyEntriesOf(protection.denyReadPaths)],
        allowNetwork,
        ...(opts.settings.unixSocketRoots !== undefined && opts.settings.unixSocketRoots.length > 0 ? { unixSocketRoots: ((c) => { checkSocketRootDevices(c, [opts.cwd, ...(opts.writableRoots ?? []), darwinUserTempDir], opts.settings.unixSocketRootsAllowMovesIn === true); checkSocketRootsAreVolumes(c, opts.settings.unixSocketRootsAllowMovesIn === true); return c; })(checkedUnixSocketRoots(opts.settings.unixSocketRoots, opts.writableRoots ?? [], [opts.home, homedir()])) } : {}),
        ...(darwinUserTempDir !== null ? { darwinUserTempDir } : {}),
        ...(opts.home !== undefined ? { home: opts.home } : {}),
        // Phase 5 fix wave, I1: the RESOLVED winter root, so the run/backups denies land where a
        // session's own storage actually is under a custom `<PREFIX>HOME`.
        ...(opts.winterHome !== undefined ? { winterHome: opts.winterHome } : {}),
        // WS-21 §3.7: the shared store home, when the router supplied one -- see `SeatbeltProfileInput.storeHome`.
        ...(opts.storeHome !== undefined ? { storeHome: opts.storeHome } : {}),
        ...(opts.brand !== undefined ? { brand: opts.brand } : {}),
        ...(opts.allowGitConfigWrites !== undefined ? { allowGitConfigWrites: opts.allowGitConfigWrites } : {}),
        ...(caseSensitiveWriteRoots.length > 0 ? { caseSensitiveWriteRoots } : {}),
        ...(opts.settings.denyLaunchServices === true ? { denyLaunchServices: true } : {}),
      };
      // Kept within what Seatbelt compiles (`fitSeatbeltProfile`): drawn compact, then without the write roots holding the most filters (said on the
      // result, `too-many-mounts`); when the working directory alone is past it, refused naming the limit, never a command that can't start.
      const fit = fitSeatbeltProfile(profileInput);
      if (fit.filters > SEATBELT_PATH_FILTERS_BUDGET) throw new SandboxUnavailableError(`sandbox: this command's sandbox needs ${fit.filters} path rules for its working directory alone (its protected paths), past the ${SEATBELT_PATH_FILTERS_BUDGET} the macOS sandbox is given (its compiler refuses much larger profiles): refused, nothing ran (fewer protected paths in the working directory, or a smaller working directory, lets it run)`);
      if (fit.leftOut.length > 0) runReport.writeRootsLeftOut = [...(runReport.writeRootsLeftOut ?? []), ...fit.leftOut.map((path) => ({ path, reason: "too-many-mounts" as const }))];
      profile = fit.profile;
      spawnProfile = profile;
      const literalDenied = [...(opts.denyReadPaths ?? []), ...(opts.denyWritePaths ?? []), ...protection.denyReadPaths, ...protection.denyWritePaths];
      // The macOS note is told only when THIS run was refused at the file: the tagged denials (`reportViolations`) name it, so it is built when they have drained (`refusedNote`, below). A run with no
      // denial tag can't show it was refused there, so it says nothing.
      refusedNote = (lines) => hardLinkedDenyNote(literalDenied, opts.command, (p) => lines.some((l) => l.toLowerCase().includes(p.toLowerCase())));
      deniedWithOtherNames = hardLinkedDeniedFiles(literalDenied);
      if (opts.reportViolations === true) {
        const tag = newSandboxViolationTag();
        const tagged = tagSeatbeltDenials(profile, tag);
        // An untaggable profile (never produced by buildSeatbeltProfile) runs untagged, and reports nothing.
        if (tagged !== undefined) {
          spawnProfile = tagged;
          violationTag = tag;
        }
      }
      spawnFile = REAL_SANDBOX_EXEC_PATH;
      spawnArgs = ["/bin/bash", "-c", opts.command];
    }
  } else {
    // config-disabled / override-requested / excluded: no seatbelt wrapper at all (§4.1 table).
    spawnFile = "/bin/bash";
    spawnArgs = ["-c", opts.command];
    // Linux, a session with no sandbox whose host put its own stages in front of this very command (`openAnswerProblem`): they hand on to a bubblewrap that
    // holds nothing back (`openBwrapArgs`), so the command sees what the stages made and everything else as it is.
    const l = posture === "config-disabled" && opts.sandboxApplied === "per-command" && process.platform === "linux" ? opts.settings.launcher : undefined;
    if (l !== undefined && (l.outer ?? []).length > 0) {
      const bin = findBwrap();
      if (bin === undefined) throw new SandboxUnavailableError("the host's launcher stages need bubblewrap, and there is none on this system: the command was not run");
      const composed = composeLauncher({ launcher: l, bwrap: bin, bwrapArgsHead: openBwrapArgs(opts.cwd), shell: ["/bin/bash", "-c", opts.command], firstFd: 3 });
      spawnFile = composed.file;
      spawnArgs = composed.args;
      childFds = [];
      launcherRun = { stdio: composed.stdio, ready: composed.ready, report: composed.report };
    }
  }
  const hostFloor = currentHostChildFloorProfile();
  if (hostFloor || (opts.mandatoryFloor && hasMandatoryFloor(opts.mandatoryFloor))) {
    // The host floors are Seatbelt profiles: macOS only.
    if (process.platform !== "darwin" || !isSandboxAvailable()) {
      // Nothing started: the Linux plan's seccomp descriptor is let go (held entries keep no handle).
      for (const f of new Set([...(childFds ?? []), ...allowRecheck.map((e) => e.fd)])) closeSync(f);
      throw new SandboxUnavailableError("mandatory host control floor unavailable");
    }
    const profiles = [hostFloor, opts.mandatoryFloor && hasMandatoryFloor(opts.mandatoryFloor) ? buildMandatoryFloorProfile(opts.mandatoryFloor) : undefined].filter((value): value is string => value !== undefined);
    const floor = profiles[0]! + profiles.slice(1).map(value => `\n${value.split("\n").slice(2).join("\n")}`).join("");
    profile = profile === undefined ? floor : `${profile}\n${floor.split("\n").slice(2).join("\n")}`;
    spawnProfile = spawnProfile === undefined ? floor : `${spawnProfile}\n${floor.split("\n").slice(2).join("\n")}`;
    spawnFile = REAL_SANDBOX_EXEC_PATH;
    spawnArgs = ["/bin/bash", "-c", opts.command];
  }

  const maxStreamedBytes = opts.maxStreamedBytes ?? DEFAULT_MAX_STREAMED_BYTES;

  const hostOutput = opts.hostOwnedOutput;
  // The violations stream must be SUBSCRIBED before the command starts, or a fast failure's denials
  // are gone before anyone listens. A stream that cannot confirm in time leaves the run unreported.
  let violationMonitor: ViolationMonitor | undefined;
  if (violationTag !== undefined) {
    violationMonitor = await startViolationMonitor(violationTag, {
      lifetimeSeconds: opts.timeoutMs === 0 ? 0 : Math.ceil(opts.timeoutMs / 1000) + VIOLATION_STREAM_MARGIN_SECONDS,
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    });
  }
  // The process holder (macOS, `native/process-holder.c`): the command runs as its child, so everything the command
  // starts, setsid'd and double-forked processes included, is found by the holder and stopped with it. Without one, the
  // command's process group stands for what it leaves (`(cmd) &`, `nohup … &`).
  const holder = process.platform === "darwin" && opts.processHolder !== undefined && opts.processHolder !== "" && existsSync(opts.processHolder) ? opts.processHolder : undefined;
  // Linux: the run is live from here (and on disk) until its end, so a sweep or the next start finishes it if its end
  // never comes (`linux-runs.ts`).
  const endLinuxRun = linuxStart !== undefined ? beginLinuxRun({ unheld, held: heldPaths, ...(rescanHeld !== undefined ? { rescan: rescanHeld } : {}), report: runReport, quarantineRoot, made: linuxStart.made, folders: linuxStart.folders, ...(linuxStart.claims !== undefined ? { claims: linuxStart.claims } : {}), ...(linuxCheck !== undefined ? { check: linuxCheck } : {}), roots: { ...(recordRoots ?? { cwd: canonicalizePath(opts.cwd), writableRoots: [...(opts.writableRoots ?? [])] }), ...(opts.allowGitConfigWrites === true ? { allowGitConfigWrites: true } : {}) } }) : () => [];
  return new Promise<RunCommandResult>((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      // A bubblewrap without `--bind-fd`: each allowed path must still be what the plan opened, right now (`recheckAllowed`).
      // A changed write root is the one refusal every path gives (`WriteRootChangedError`); a changed allowed path keeps its own.
      const rootsRecheck = allowRecheck.filter((e) => e.root === true), allowsRecheck = allowRecheck.filter((e) => e.root !== true);
      const changedRoots = rootsRecheck.filter((e) => !recheckAllowed([e])).map((e) => e.path);
      if (changedRoots.length > 0) throw new WriteRootChangedError(changedRoots);
      if (allowsRecheck.length > 0 && !recheckAllowed(allowsRecheck)) throw new SandboxUnavailableError("an allowed folder changed before the sandbox started (it is a link now, or another folder): refused, nothing ran");
      // Seatbelt: the profile goes to `sandbox-exec` as a file (`-f`), written now and removed when the run ends or fails to start.
      if (spawnFile === REAL_SANDBOX_EXEC_PATH && spawnProfile !== undefined) {
        profileFile = writeSeatbeltProfileFile(profileDir ?? seatbeltProfileDir(), spawnProfile);
        spawnArgs = ["-f", profileFile, ...spawnArgs];
      }
      const out = hostOutput?.stdoutFd ?? "pipe";
      const err = hostOutput?.stderrFd ?? "pipe";
      child = holder !== undefined
        ? spawn(holder, ["3", spawnFile, ...spawnArgs], { cwd: opts.cwd, stdio: [opts.stdin === true ? "pipe" : "ignore", out, err, "pipe"], detached: true, env: opts.env })
        : spawn(spawnFile, spawnArgs, {
          cwd: opts.cwd,
          stdio: childFds !== undefined ? [opts.stdin === true ? "pipe" : "ignore", out, err, ...childFds, ...(statusPipe ? ["pipe" as const] : []), ...(launcherRun?.stdio ?? [])] : [opts.stdin === true ? "pipe" : "ignore", out, err],
          // Process-group kill (WS-12 §5.2, carried): `detached: true` makes this child its own group
          // leader (setsid), so a negative-pid signal below reaps sandbox-exec + bash + any forked or
          // backgrounded grandchildren -- closing every pipe fd so stream collection unblocks promptly.
          detached: true,
          env: spawnEnv,
        });
    } catch (error) {
      dropProfileFile();
      violationMonitor?.stop(); // never leave a stream behind a command that did not start
      for (const f of new Set([...(childFds ?? []), ...allowRecheck.map((e) => e.fd)])) closeSync(f);
      endLinuxRun();
      throw error;
    }
    // The child holds its own copy of the seccomp filter's fd now (and of the launcher's descriptors the runtime owns).
    for (const f of new Set([...(childFds ?? []), ...allowRecheck.map((e) => e.fd)])) closeSync(f);
    closeOwned();
    // WS-24: the group is live from here until its leader closes -- mirrored to an embedded session's
    // host, which reaps it if the Worker dies without running the kill doors below (process-groups.ts).
    // Recorded BEFORE `onSpawned`, so no caller can learn the pid ahead of the ledger.
    hostOutput?.closeWriters();
    const releaseGroup = child.pid !== undefined ? trackProcessGroup(child.pid, "command") : () => {};

    let streamedBytes = 0;
    let streamKilled = false;
    // Set once the command ended and left processes behind: from then on the output is theirs (`LeftBehind`).
    let leftBehind: (LeftBehind & { feed(chunk: Buffer): void; escaped?: boolean }) | undefined;
    // Set on the child's `exit`: it (the holder, or the group's leader) is reaped, so its pid can belong to another
    // process from here on. Nothing signals that pid or its group after this; a stop only lets go of the output.
    let exited = false;
    let detached = false;
    // A stop of the holder was asked for: once it has exited, what still holds the output (an escaped process) is let go.
    let stopping = false;
    let fallback: ReturnType<typeof setTimeout> | undefined;
    /** Lets go of the output (the read ends): the run, or what it left, ends without signalling anyone. */
    const detach = (): void => {
      if (detached) return;
      detached = true;
      if (hostOutput) hostOutput.dispose();
      else {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
      (child.stdio[3] as { destroy?: () => void } | null | undefined)?.destroy?.();
    };
    const signalGroup = (signal: NodeJS.Signals): void => {
      if (exited || child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        /* group already gone */
      }
    };
    // Stops the run, or with a holder everything it is responsible for. The holder stops them itself on SIGTERM (its
    // SIGTERM wait, then SIGKILL passes) and exits; only if it has not exited `HOLDER_STOP_GRACE_MS` later does the
    // group get SIGKILL. After the child's exit nothing is signalled: the output is let go instead.
    const stopAll = (): void => {
      if (child.pid === undefined) return;
      if (exited) return detach();
      if (holder === undefined) return signalGroup("SIGKILL");
      stopping = true;
      try {
        process.kill(child.pid, "SIGTERM");
      } catch {
        /* already gone */
      }
      if (fallback !== undefined) return;
      fallback = setTimeout(() => signalGroup("SIGKILL"), HOLDER_STOP_GRACE_MS);
      (fallback as { unref?: () => void }).unref?.();
    };
    const killGroup = () => {
      // Output may remain paused after the actual process closed. Its former
      // PID/group is no longer authority to signal anything during that drain.
      stopAll();
    };
    const stdinPipe = opts.stdin === true ? child.stdin : null;
    stdinPipe?.on("error", () => { /* the command closed its input: the next write says so */ });
    if (child.pid !== undefined) opts.onSpawned?.({ pid: child.pid, ...(stdinPipe ? { writeStdin: (data: string) => new Promise<void>((done, fail) => { if (stdinPipe.destroyed || stdinPipe.writableEnded) fail(new Error("the command's input is closed")); else stdinPipe.write(data, (e) => (e ? fail(e) : done())); }), closeStdin: () => { if (!stdinPipe.destroyed && !stdinPipe.writableEnded) stdinPipe.end(); } } : {}), startReport: { ...((runReport.notWritable ?? []).length > 0 ? { notWritable: [...runReport.notWritable!] } : {}), ...((runReport.unfinishedReadWalks ?? []).length > 0 ? { unfinishedReadWalks: [...runReport.unfinishedReadWalks!] } : {}), ...((runReport.writeRootsLeftOut ?? []).length > 0 ? { writeRootsLeftOut: runReport.writeRootsLeftOut!.map((l) => ({ ...l })) } : {}), ...((runReport.writeRootsReadOnly ?? []).length > 0 ? { writeRootsReadOnly: runReport.writeRootsReadOnly!.map((l) => ({ ...l })) } : {}) }, stopOwnedProcess: () => stopAll(), pauseOutput() { if(hostOutput)hostOutput.pause();else{child.stdout!.pause(); child.stderr!.pause();} }, resumeOutput() { if(hostOutput)hostOutput.resume();else{child.stdout!.resume(); child.stderr!.resume();} } });
    // A write into a folder held read-only was refused, in the system's own words: a command can say so and still end with 0.
    let saidReadOnly = false;
    const onChunk = (chunk: Buffer, forward: ((c: Buffer) => void) | undefined) => {
      if (leftBehind !== undefined) return leftBehind.feed(chunk);
      if (streamKilled) return;
      if (heldNote !== "" && !saidReadOnly && chunk.includes("Read-only file system")) saidReadOnly = true;
      forward?.(chunk);
      streamedBytes += chunk.length;
      if (streamedBytes > maxStreamedBytes) {
        streamKilled = true;
        killGroup();
      }
    };
    // What bubblewrap says about its own end, and what it may be saying about a mount: its words are held back until it is clear whose they are, so that a
    // start that is made again leaves nothing on the command's output. Anything else goes straight through.
    let bwrapStatus = "", sawStdout = false;
    // Its report read to its end: the child's `close` can come before that, and half a report doesn't say yet that the command ran.
    let bwrapReportRead = false;
    let bwrapReport: Promise<void> | undefined;
    let heldStderr: Buffer | undefined = statusPipe && start.again && hostOutput === undefined ? Buffer.alloc(0) : undefined;
    const letGoStderr = (): void => { const h = heldStderr; heldStderr = undefined; if (h !== undefined && h.length > 0) onChunk(h, opts.onStderr); };
    const BWRAP_SAYS = "bwrap: ";
    if (statusPipe) {
      const pipe = child.stdio[3 + (childFds?.length ?? 0)] as NodeJS.ReadableStream | null | undefined;
      pipe?.on("data", (d: Buffer) => { if (bwrapStatus.length < 4096) bwrapStatus += d.toString("utf8"); });
      pipe?.on("error", () => {});
      bwrapReport = new Promise((r) => pipe?.once("end", () => { bwrapReportRead = true; r(); }));
    }
    let outputDone: Promise<unknown> | undefined;
    try { outputDone = hostOutput?.start(chunk => onChunk(chunk, opts.onStdout), chunk => onChunk(chunk, opts.onStderr)); }
    catch (error) { outputDone = Promise.reject(error); }
    // A failed output stops the run; once the process is gone there is nothing to stop (and nothing to let go).
    void outputDone?.catch(() => { if (detached) return; streamKilled = true; hostOutput?.dispose(); if (!exited) killGroup(); });
    if (!hostOutput) {
      child.stdout!.on("data", (d: Buffer) => { sawStdout = true; letGoStderr(); onChunk(d, opts.onStdout); });
      child.stderr!.on("data", (d: Buffer) => {
        if (heldStderr === undefined) return onChunk(d, opts.onStderr);
        heldStderr = Buffer.concat([heldStderr, d]);
        const said = heldStderr.toString("latin1", 0, BWRAP_SAYS.length);
        if (heldStderr.length > 64 * 1024 || !BWRAP_SAYS.startsWith(said)) letGoStderr();
      });
      // A let-go stream reports nothing more.
      child.stdout!.on("error", () => {});
      child.stderr!.on("error", () => {});
    }

    let timedOut = false;
    const timer = opts.timeoutMs === 0 ? undefined : setTimeout(() => {
      timedOut = true;
      killGroup();
    }, opts.timeoutMs);

    let aborted = false;
    const onAbort = () => {
      aborted = true;
      killGroup();
    };
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    let spawnError: string | undefined;
    // A host launcher stage with `ready`: its byte seen on its pipe, and the first line it said on stderr.
    const readySeen = new Set<string>();
    let launcherFirstLine = "";
    for (const r of launcherRun?.ready ?? []) {
      const pipe = child.stdio[3 + (childFds?.length ?? 0) + (statusPipe ? 1 : 0) + r.stdioIndex] as NodeJS.ReadableStream | null | undefined;
      pipe?.on("data", () => readySeen.add(r.stage));
      pipe?.on("error", () => {});
    }
    if (launcherRun !== undefined && launcherRun.ready.length > 0) child.stderr?.on("data", (d: Buffer) => { if (launcherFirstLine.length < 400) launcherFirstLine += d.toString("utf8", 0, 400); });
    let settled = false;
    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (heldStderr !== undefined && bwrapReportRead && !timedOut && !aborted && !streamKilled && linuxStartLost({ exitCode, status: bwrapStatus, stdout: sawStdout, stderr: heldStderr.toString("utf8") })) { start.lost = heldStderr; heldStderr = undefined; }
      else letGoStderr();
      // Linux: a command that failed, or was refused a write as read-only, whose sandbox held folders for missing protected paths says which, as lane C's fence
      // does (a write there fails as a read-only file system, which alone doesn't say why).
      if (heldNote !== "" && start.lost === undefined && (exitCode !== 0 || saidReadOnly) && !aborted && !streamKilled) opts.onStderr?.(Buffer.from(heldNote));
      // B1: what the command made at a protected path the sandbox couldn't hold is moved aside now, at ITS end (a
      // background command's too), and said.
      // What was moved aside, what couldn't be and what couldn't be swept: data on the result, never on the command's own
      // stderr (a chatty command would push it past the output cap); bash.ts says it in a note outside the cap.
      const quarantined = endLinuxRun();
      const notStarted = launcherRun === undefined ? undefined : launcherDidNotStart(exitCode, launcherRun.ready.map((r) => r.stage), readySeen);
      const result: RunCommandResult = {
        exitCode,
        timedOut,
        aborted,
        streamKilled,
        posture,
        sandboxOverrideRequested,
        ...(profile !== undefined ? { profile } : {}),
        ...(spawnError !== undefined ? { spawnError } : {}),
        ...(leftBehind !== undefined ? { leftBehind } : {}),
        ...(launcherRun !== undefined ? { launcher: launcherRun.report } : {}),
        applied: { source: opts.sandboxApplied ?? "session", stages: { outer: launcherRun?.report.outer ?? 0, inner: launcherRun?.report.inner ?? 0 }, unixSockets: launcherRun?.report.unixSockets ?? (process.platform === "darwin" && (opts.settings.unixSocketRoots ?? []).length > 0 ? "roots" : "blanket") },
        ...(notStarted !== undefined ? { launcherFailed: { stage: notStarted, reason: (launcherFirstLine.split("\n").find((l) => l.trim() !== "") ?? "a launcher stage ended before the sandbox started").trim().slice(0, 300) } } : {}),
        ...(failedFolders.length > 0 ? { unheldProtectedPaths: failedFolders } : {}),
        ...(process.platform === "darwin" && opts.settings.unixSocketRootsAllowMovesIn === true && (opts.settings.unixSocketRoots?.length ?? 0) > 0 && !networkOpen ? { unixSocketMovesInAccepted: true as const } : {}),
        ...(deniedWithOtherNames.length > 0 ? { deniedFilesWithOtherNames: deniedWithOtherNames } : {}),
        ...(quarantined.length > 0 ? { quarantined } : {}),
        ...(quarantineRoot !== undefined && quarantined.length > 0 ? { quarantineRoot } : {}),
        ...(runReport.notMoved.length > 0 ? { notMoved: runReport.notMoved } : {}),
        ...((runReport.heldGone ?? []).length > 0 ? { heldGone: runReport.heldGone } : {}),
        ...(runReport.unswept.length > 0 ? { unswept: runReport.unswept } : {}),
        ...((runReport.notWritable ?? []).length > 0 ? { notWritable: runReport.notWritable } : {}),
        ...((runReport.writeNotReopened ?? []).length > 0 ? { writeNotReopened: runReport.writeNotReopened } : {}),
        ...((runReport.servedRootsRefused ?? []).length > 0 ? { servedRootsRefused: runReport.servedRootsRefused } : {}),
        ...((runReport.writeRootsLeftOut ?? []).length > 0 ? { writeRootsLeftOut: runReport.writeRootsLeftOut } : {}),
        ...((runReport.writeRootsReadOnly ?? []).length > 0 ? { writeRootsReadOnly: runReport.writeRootsReadOnly } : {}),
        ...(runReport.deniesInServedRoots !== undefined ? { deniesInServedRoots: runReport.deniesInServedRoots } : {}),
        ...((runReport.denyPatternsNotWalkedEverywhere ?? []).length > 0 ? { denyPatternsNotWalkedEverywhere: runReport.denyPatternsNotWalkedEverywhere } : {}),
        ...((runReport.unfinishedReadWalks ?? []).length > 0 ? { unfinishedReadWalks: runReport.unfinishedReadWalks } : {}),
        ...(runReport.allowReadBind !== undefined ? { allowReadBind: runReport.allowReadBind } : {}),
        ...(runReport.writeRootBind !== undefined ? { writeRootBind: runReport.writeRootBind } : {}),
        ...((runReport.allowReadLeftOut ?? []).length > 0 ? { allowReadLeftOut: runReport.allowReadLeftOut } : {}),
      };
      const monitor = violationMonitor;
      violationMonitor = undefined;
      if (monitor === undefined) return resolve(result);
      // An interrupt (nobody reads its result) or a launch failure: the stream goes now, without waiting.
      if (aborted || spawnError !== undefined) {
        monitor.stop();
        return resolve(result);
      }
      // A success is told of the writes it was refused; its stderr stays its own (`refusedNote` is a failure's).
      if (exitCode === 0 && !timedOut) {
        void monitor.settle().then((report) => {
          const writes = stoppedWritesOnly(report);
          resolve(writes.lines.length > 0 ? { ...result, sandboxViolations: writes } : result);
        });
        return;
      }
      // A real failure waits a bounded moment for its trailing denials.
      void monitor.drain().then((report) => {
        const note = refusedNote?.(report.lines) ?? "";
        if (note !== "" && !streamKilled) opts.onStderr?.(Buffer.from(note));
        resolve(report.lines.length > 0 ? { ...result, sandboxViolations: report } : result);
      });
    };

    /** The command ended and left processes running: the call ends now, and they become the caller's to adopt. */
    const handOver = (exitCode: number | null, done: Promise<void>, stop: () => void, escaped: boolean): void => {
      if (settled || leftBehind !== undefined || child.pid === undefined) return;
      let sink: ((chunk: Buffer) => void) | undefined;
      const held: Buffer[] = [];
      let over = false;
      let settleDone!: () => void;
      const whenDone = new Promise<void>((r) => { settleDone = r; });
      void done.then(() => { over = true; settleDone(); });
      leftBehind = {
        pid: child.pid,
        // Once they are all gone, a stop is nothing: their pids and group may be someone else's.
        stop() { if (!over) stop(); },
        done: whenDone,
        ...(escaped ? { escaped: true } : {}),
        onOutput(fn) {
          sink = fn;
          for (const chunk of held.splice(0)) fn(chunk);
        },
        feed(chunk) {
          if (sink !== undefined) sink(chunk);
          else if (held.reduce((n, c) => n + c.length, 0) < maxStreamedBytes) held.push(chunk);
        },
      };
      finish(exitCode);
    };

    const closed = new Promise<void>((r) => child.once("close", () => r()));
    // The child is gone (its `exit`, or its `close`, which can come first): its pid is no longer ours to signal.
    const gone = (): void => {
      if (exited) return;
      exited = true;
      releaseGroup();
      if (fallback !== undefined) clearTimeout(fallback);
      // A stopped holder is gone: what still holds the output a moment later (once what was written is read) escaped
      // it, and is let go.
      if (stopping) {
        const letGo = setTimeout(detach, ESCAPED_OUTPUT_GRACE_MS);
        (letGo as { unref?: () => void }).unref?.();
        child.once("close", () => clearTimeout(letGo));
      }
    };
    child.once("exit", gone);

    // How the command itself ended, from the holder's status line: the holder's own exit code is 0 whatever the
    // command did, so a normal end reports this instead (a signal reads as null, as it does without a holder).
    let commandEnd: { code: number | null } | undefined;
    if (holder !== undefined) {
      // The holder's reports on fd 3: `exit <code> <left> <escaped>` (or `signal …`) when the command ends, and
      // `escaped <n>` if, once nothing it holds is left, something that got out from under it still has the output.
      let buffered = "";
      const status = child.stdio[3] as NodeJS.ReadableStream | null | undefined;
      status?.on("data", (d: Buffer) => {
        buffered += d.toString("utf8");
        let nl: number;
        while ((nl = buffered.indexOf("\n")) >= 0) {
          const line = buffered.slice(0, nl);
          buffered = buffered.slice(nl + 1);
          const end = /^(exit|signal) (-?\d+) (\d+)(?: (\d+))?$/.exec(line);
          if (end !== null) {
            const left = Number(end[3]);
            const escaped = Number(end[4] ?? 0) > 0;
            const exitCode = end[1] === "exit" ? Number(end[2]) : null;
            commandEnd = { code: exitCode };
            if ((left > 0 || escaped) && !timedOut && !aborted && !streamKilled) {
              // Nothing the holder can stop is left when only an escaped process is: a stop lets go of its output.
              handOver(exitCode, closed, left > 0 ? stopAll : detach, escaped);
            }
            continue;
          }
          if (/^escaped \d+$/.test(line) && leftBehind !== undefined) leftBehind.escaped = true;
        }
      });
      status?.on("error", () => {});
    } else {
      // Without a holder: the leader exits while its group lives on, so the command left processes in it.
      // A leader a signal ended (a stop, a kill) left nothing it meant to: only a command that ended by itself is looked at.
      child.once("exit", (code, signal) => {
        if (signal !== null || child.pid === undefined || timedOut || aborted || streamKilled || !groupAlive(child.pid)) return;
        const pgid = child.pid;
        // The group outlives its leader while any member lives, and its id cannot be taken while it does; once a look
        // finds it empty it is never signalled again, and a pending SIGKILL is dropped.
        let gone = false;
        let kill: ReturnType<typeof setTimeout> | undefined;
        const done = new Promise<void>((r) => {
          const look = setInterval(() => {
            if (groupAlive(pgid)) return;
            gone = true;
            clearInterval(look);
            if (kill !== undefined) clearTimeout(kill);
            r();
          }, LEFT_BEHIND_POLL_MS);
          (look as { unref?: () => void }).unref?.();
        });
        const stop = () => {
          if (gone || kill !== undefined) return;
          try { process.kill(-pgid, "SIGTERM"); } catch { /* gone */ }
          kill = setTimeout(() => {
            if (gone || !groupAlive(pgid)) return;
            try { process.kill(-pgid, "SIGKILL"); } catch { /* gone */ }
          }, GROUP_STOP_GRACE_MS);
          (kill as { unref?: () => void }).unref?.();
        };
        handOver(code, done, stop, false);
      });
    }

    // `sandbox-exec` read its profile before it ran the command: the file goes when the child (or the holder) exits, or fails to start.
    child.once("exit", dropProfileFile);
    child.on("close", (code) => {
      dropProfileFile();
      gone();
      clearTimeout(timer); opts.signal?.removeEventListener("abort", onAbort); releaseGroup();
      opts.onProcessClosed?.();
      // What was left is the caller's now: its `done` is the holder's close, or its group being gone (the pipes can
      // close long before that, when the processes left write elsewhere).
      if (leftBehind !== undefined) return;
      // A normal end under the holder is the command's own code; no status line (the holder failed or crashed), or a
      // timeout, abort, stream kill or stop, keeps the child's own.
      const reported = commandEnd !== undefined && !timedOut && !aborted && !streamKilled && !stopping ? commandEnd.code : code;
      if(outputDone)void outputDone.then(()=>finish(reported),()=>finish(detached ? reported : null));
      else if (bwrapReport !== undefined && !bwrapReportRead && heldStderr !== undefined && heldStderr.length > 0) {
        const late = setTimeout(() => finish(reported), BWRAP_REPORT_WAIT_MS);
        void bwrapReport.then(() => { clearTimeout(late); finish(reported); });
      } else finish(reported);
    });
    child.on("error", (err) => {
      dropProfileFile();
      spawnError = (err as Error).message;
      hostOutput?.dispose();
      finish(null);
    });
  });
}
