import { timeLimitWords } from "../../duration-words.ts";
import { BASH_CEILING_TIMEOUT_MS as CEILING_TIMEOUT_MS, resolveBashTimeout as resolveTimeout, resolveBackgroundBashTimeout } from "../../sandbox/execution-limits.ts";
import { guestBash } from "../../guest/process-tools.ts";
// Task 3 (Lane C): the Bash tool executor (WS-06 §3.2, WS-12 §6). Wires the sandbox mechanism
// (../../sandbox/{profile,spawn}.ts) behind the pinned Bash contract: fresh shell per call, env
// non-persistence, cwd-carry within allowed dirs only, TMPDIR export, timeout defaults/ceiling,
// run_in_background -> a real background task + frames, the ~30k inline cap with persisted
// overflow, a smaller failure excerpt, and the 5 GB stream kill.
//
// Task 8 (P3 close-out, "Settings threading" MUST) closed the gaps this header used to document:
//   - `ctx.sandboxSettings` (registry.ts) now carries the session's EFFECTIVE sandbox configuration
//     (RuntimeConfig.sandbox, resolved once per run against DEFAULT_SANDBOX_SETTINGS by engine.ts)
//     -- every `settings: DEFAULT_SANDBOX_SETTINGS` call site below became `settings:
//     ctx.sandboxSettings`. A session that configures nothing behaves byte-identically to before
//     this task (engine.ts's own fallback IS DEFAULT_SANDBOX_SETTINGS).
//   - `computeWritableRoots` now unions `ctx.session.getBoundedRoots()` (the SAME "cwd or
//     additionalDirectories" notion the standing evaluator computes for acceptEdits/critical-
//     removal -- rule-derived addDirectories grants + RuntimeConfig.additionalDirectories +
//     EnterWorktree's own addBoundedRoot calls) and `ctx.outDir` (WS-12 §5.3's OUTDIR extension,
//     when the session configured one) alongside `ctx.tempDir`. "Allowed working directories" for
//     the cwd-carry policy (WS-06 §6.1) is this SAME set, no longer a documented approximation.
//   - `$OUTDIR` is now exported into the spawned shell's env alongside `$TMPDIR`, when `ctx.outDir`
//     is configured (WS-12 §5.3: "The OUTDIR export remains a Winter extension").
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { readFileSync, statSync, unlinkSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import "../descriptors/bash.ts";
import { replaceExecutor, type ToolExecutor, type ToolExecutionContext, type ToolResultPayload } from "../registry.ts";
import { createBackgroundTask, openTaskOutputStream } from "../background-tasks.ts";
import { writeNewFileUnder } from "../no-follow-write.ts";
import { splitCompound, extractRedirectTargets, leadingWord, dequoteShellWord } from "../../permissions/grammar.ts";
import { type GlobDenyEntry } from "../../permissions/file-rules.ts";
import { buildSandboxChildEnv, computeDenyPaths as sharedComputeDenyPaths, computeWritableRoots as sharedComputeWritableRoots, sandboxRunInputs, withPerCommandSandbox } from "../sandbox-run-inputs.ts";
import { emptyPathSet, type ExtractedPaths } from "../paths-seam.ts";
import { buildPwdCaptureScript } from "../bash-pwd-capture.ts";
import { workingFolderGone } from "../working-folder.ts";
import {
  runCommand,
  SandboxUnavailableError,
  resolveExecutionPath,
  commandSandboxAvailable,
  linuxUnheldProtectedPaths,
  sandboxUnavailableMessage,
  movedAsideNote,
  notePath,
  notWritableLine,
  maskedForReadsLine,
  type RunCommandResult,
  type RunCommandStartReport,
} from "../../sandbox/spawn.ts";
import { adoptLeftBehind, leftBehindNote } from "./left-behind.ts";
import { SandboxConfigError, canonicalizePath, resolveNetworkPosture, type SandboxBrand } from "../../sandbox/profile.ts";
import { WriteRootChangedError } from "../../sandbox/linux-bwrap.ts";
import { sandboxViolationsNote } from "../../sandbox/violations.ts";
import { ENDS_WITH_YOUR_REPLY_NOTE, startTracking, updateTask, removeTask, emitTaskNotification, getTask, listRunningTasks, toBackgroundTasksChangedEntry, killedTaskSummary, resolveBackgroundOutcome, killOrphanedSpawn } from "./background-task-runtime.ts";

// ---------------------------------------------------------------------------------------------
// Input validation (no zod/validation library is a dependency of this package -- verified before
// writing this module; every tools/impl/*.ts file hand-validates its own `unknown` input).
// ---------------------------------------------------------------------------------------------

interface BashInput {
  command: string;
  timeout?: number;
  description?: string;
  run_in_background?: boolean;
  dangerouslyDisableSandbox?: boolean;
  /**
   * NESTED CALLERS ONLY (the descriptor's advertised schema does not carry it; `exec`'s `exec_command` passes it, as
   * Codex's does): the folder this one command runs in, relative to the session's folder. It is judged as a `cd` into
   * it is, and it never moves the session's remembered folder.
   */
  workdir?: string;
  /**
   * NESTED CALLERS ONLY, with `run_in_background`: give the command a pipe for its input, for `write_stdin` to write to.
   * Without it the command's input is closed (a read gets end-of-file at once), as it always was.
   */
  interactive?: boolean;
}

function parseBashInput(input: unknown): BashInput | { error: string } {
  if (typeof input !== "object" || input === null) return { error: 'Bash: input must be an object' };
  const obj = input as Record<string, unknown>;
  if (typeof obj.command !== "string" || obj.command.length === 0) {
    return { error: 'Bash: "command" is required and must be a non-empty string' };
  }
  if (obj.timeout !== undefined && (typeof obj.timeout !== "number" || !Number.isFinite(obj.timeout) || obj.timeout <= 0)) {
    return { error: 'Bash: "timeout" must be a positive number of milliseconds' };
  }
  if (obj.description !== undefined && typeof obj.description !== "string") {
    return { error: 'Bash: "description" must be a string' };
  }
  if (obj.run_in_background !== undefined && typeof obj.run_in_background !== "boolean") {
    return { error: 'Bash: "run_in_background" must be a boolean' };
  }
  if (obj.dangerouslyDisableSandbox !== undefined && typeof obj.dangerouslyDisableSandbox !== "boolean") {
    return { error: 'Bash: "dangerouslyDisableSandbox" must be a boolean' };
  }
  if (obj.interactive !== undefined && typeof obj.interactive !== "boolean") {
    return { error: 'Bash: "interactive" must be a boolean' };
  }
  if (obj.workdir !== undefined && (typeof obj.workdir !== "string" || obj.workdir.trim().length === 0)) {
    return { error: 'Bash: "workdir" must be a non-empty string' };
  }
  return {
    command: obj.command,
    ...(obj.workdir !== undefined ? { workdir: obj.workdir as string } : {}),
    ...(obj.interactive !== undefined ? { interactive: obj.interactive as boolean } : {}),
    ...(obj.timeout !== undefined ? { timeout: obj.timeout as number } : {}),
    ...(obj.description !== undefined ? { description: obj.description as string } : {}),
    ...(obj.run_in_background !== undefined ? { run_in_background: obj.run_in_background as boolean } : {}),
    ...(obj.dangerouslyDisableSandbox !== undefined ? { dangerouslyDisableSandbox: obj.dangerouslyDisableSandbox as boolean } : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// WS-12 §6.2: foreground timeouts. Default 2 min; ordinary ceiling AND the input declaration cap are the SAME
// number, 600000ms (WS-06 §3.2/WS-12 §6.2) -- the descriptor's own JSON Schema (tools/descriptors/
// bash.ts, not this lane's file) does not encode a numeric `maximum` today, so this executor
// enforces the ceiling defensively regardless of what the declaration says. Effective-bounds env
// overrides are WS-17 capture-pending (WS-12 §12 open question 3, unbranded names uncaptured) --
// not implemented here.
//
// RULING R3-6: timeout PROMOTION ("a timed-out eligible command can be moved to the background
// instead of killed," WS-12 §6.2) is explicitly NOT implemented -- a timeout always kills (spawn.ts's
// own process-group SIGKILL), full stop, regardless of the command's shape. WS-12 §12 open question
// 3 leaves "eligibility" uncaptured by any pinned behavior; this is a marker for a future WS-17
// differential capture to replace, not a guessed heuristic.
// ---------------------------------------------------------------------------------------------

// Task-frames parity (contract §3): a FOREGROUND command running past this mark is registered in
// the shared task registry (task_started, is_backgrounded:false) -- so it becomes reachable by
// TaskStop, exactly as the pin's own engine makes it. A command that finishes before this fires
// emits no task frames at all.
const FOREGROUND_REGISTER_MS = 2_000;

// WS-12 §6.3: inline caps. FAILURE_EXCERPT_CHARS is a documented placeholder -- WS-12 §6.3 pins
// only "a smaller head/tail excerpt," not an exact size; a future WS-17 capture may pin the real
// number, same "capture-pending" posture as PARSE_LIMIT/DANGEROUS_ASSIGNMENT_NAMES in grammar.ts.
const INLINE_CAP = 30_000;
const FAILURE_EXCERPT_CHARS = 2_000;

// ---------------------------------------------------------------------------------------------
// Writable roots (Task 8, "Settings threading" MUST) -- see this file's own header.
// ---------------------------------------------------------------------------------------------
function computeWritableRoots(ctx: ToolExecutionContext): string[] {
  // Code-mode images (third review): ONE builder for every shell-running tool -- tools/sandbox-run-inputs.ts.
  return sharedComputeWritableRoots(ctx);
}

// C1 (fix wave, P3 close-out): the OTHER missing half of the same gap -- `filesystem.denyWrite`/
// `denyRead` were accepted (SandboxFilesystemSettings), threaded onto ctx.sandboxSettings (T8), and
// even built into a real SBPL layer by `buildSeatbeltProfile` (profile.ts:228-236) -- but no
// production caller ever read them off `ctx.sandboxSettings.filesystem` and passed them to
// `runCommand`. Plain field reads, no matching/resolution -- `buildSeatbeltProfile` does its own
// `canonicalizePath`/SBPL-escaping downstream; this function's only job is "don't drop the fields
// on the floor between ctx and runCommand," mirroring `computeWritableRoots`'s own scope.
interface DenyPaths {
  denyWritePaths?: string[];
  denyReadPaths?: string[];
  denyWriteRegexes?: string[];
  denyReadRegexes?: string[];
  denyWriteGlobFixedPrefixes?: string[];
  denyReadGlobFixedPrefixes?: string[];
  denyReadGlobEntries?: GlobDenyEntry[];
}
// Fix round 11: `fs?.denyWrite`/`denyRead` may now contain glob-shaped text too (a user-typed
// settings.json entry, or a rule-derived deny that `deriveSandboxPathsFromRules`, production-
// wiring.ts, no longer drops -- see `resolveFileRuleAbsoluteGlobText`'s own header) --
// `splitDenyPathsByGlobShape` (file-rules.ts) routes each to a `(subpath ...)` or `(regex ...)`
// clause. A caller with no glob-shaped entries at all sees byte-identical `denyWritePaths`/
// `denyReadPaths` output to before this fix; `denyWriteRegexes`/`denyReadRegexes` are simply absent.
// Fix round 12: `splitDenyPathsByGlobShape`'s own `globFixedPrefixes` (each glob entry's own
// canonicalized fixed-prefix directory) threads through too, feeding the ancestor-rename-bypass fix.
// Fix round 13: `globDenyEntriesOf` (file-rules.ts) -- the PAIRED regex+fixedPrefix form the
// read-deny-keep-in-place fix needs (`GlobDenyEntry`'s own header explains why the unpaired
// `regexes`/`globFixedPrefixes` arrays above cannot answer this) -- read-side only, keeping
// read-denied paths in place is a read-deny-specific concern.
function computeDenyPaths(ctx: ToolExecutionContext): DenyPaths {
  return sharedComputeDenyPaths(ctx);
}

// C1 (fix wave, P3 close-out): the common `runCommand` OPTIONS both `runForeground` and
// `runBackground` build -- factored out so the deny/writable-roots wiring above lives in exactly
// ONE place, and so a test can assert on the OPTIONS a call would build without needing to
// intercept `RunCommandResult.profile` (which never leaves `runForeground`/`runBackground` at all --
// see this function's own test file header). Deliberately does NOT include `command`/`matchCommand`/
// `timeoutMs`/`onStdout`/`onStderr`/`onSpawned` -- those differ between the foreground (pwd-capture
// wrapper + matchCommand override) and background (register-before-spawn) call sites, which each
// still build their own literal for those fields, spreading this function's return underneath.
function buildRunCommandOptions(
  input: BashInput,
  ctx: ToolExecutionContext,
): {
  cwd: string;
  env: NodeJS.ProcessEnv;
  settings: typeof ctx.sandboxSettings;
  writableRoots: string[];
  denyWritePaths?: string[];
  denyReadPaths?: string[];
  /** Fix round 11: glob-shaped denyWrite/denyRead entries, pre-converted to SBPL regex source -- see `splitDenyPathsByGlobShape`'s own header. */
  denyWriteRegexes?: string[];
  denyReadRegexes?: string[];
  /** Fix round 12: each glob-shaped denyWrite/denyRead entry's own canonicalized fixed-prefix directory -- feeds the ancestor-rename-bypass fix. */
  denyWriteGlobFixedPrefixes?: string[];
  denyReadGlobFixedPrefixes?: string[];
  /** Fix round 13: each glob-shaped denyRead entry, its regex PAIRED with its own fixed prefix -- feeds the read-deny-keep-in-place fix. */
  denyReadGlobEntries?: GlobDenyEntry[];
  home: string;
  /** Phase 5 fix wave, I1: the resolved winter root, distinct from the OS home above. */
  winterHome?: string;
  /** WS-21 fix round 1, item 4: the shared store home -- see `ToolExecutionContext.storeHome`. */
  storeHome?: string;
  /** P7a (D19): the session's brand -- the dot-dir names the seatbelt fences. */
  brand?: SandboxBrand;
  /** Fix round 16, item 2: `sandbox.filesystem.allowGitConfig` -- see `SandboxFilesystemSettings.allowGitConfig`'s own header. */
  allowGitConfigWrites?: boolean;
  dangerouslyDisableSandbox?: boolean;
  /**
   * Phase 6 Task 3 (R6-6, P4 carry): the engine's per-turn abort.
   *
   * `runCommand` ALREADY had the machinery -- `detached: true` makes the child its own group leader
   * and an abort triggers the negative-pid SIGKILL that reaps sandbox-exec, bash and every forked
   * grandchild. What was missing was the CHANNEL: nothing upstream of this function had an
   * `AbortSignal` to give it, so an interrupted turn abandoned the await and the command kept
   * running. Threading `ctx.signal` here is the entire fix.
   *
   * FOREGROUND ONLY (review r1 finding 2, controller ruling): `runBackground` strips this field. On
   * the pinned claude binary a turn interrupt does not kill a backgrounded command either, so it never
   * kills one here: a backgrounded command -- it ends by its own exit, a TaskStop, or the session's teardown
   * (`stopSessionShellTasks`, background-task-runtime.ts).
   */
  signal?: AbortSignal;
} {
  return {
    // Every session-derived sandbox input from the ONE shared builder (Monitor uses the same one).
    ...sandboxRunInputs(ctx),
    ...(input.dangerouslyDisableSandbox !== undefined ? { dangerouslyDisableSandbox: input.dangerouslyDisableSandbox } : {}),
    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
  };
}

function isWithinAllowedDirs(candidate: string, cwd: string, writableRoots: string[]): boolean {
  const canonicalCandidate = canonicalizePath(candidate);
  const allowed = [canonicalizePath(cwd), ...writableRoots.map(canonicalizePath)];
  return allowed.some((root) => canonicalCandidate === root || canonicalCandidate.startsWith(root + sep));
}

// RULING P3-L / I3 (fix wave, P3 close-out): the cwd-CARRY allowed set is DELIBERATELY NARROWER
// than `computeWritableRoots` above. `computeWritableRoots` answers "where may this call's spawn
// write" (tempDir/outDir included -- both remain profile-writable); this answers "where may the
// session's OWN cwd persist to" (WS-06 §6.1's "allowed WORKING directories"), which excludes
// tempDir/outDir on purpose -- see this function's own header comment on `carryCwdIfAllowed` for
// the failure mode this closes (a `cd $TMPDIR` permanently locking the session out of its own
// project). `ctx.session.getSessionRoot()` (registry.ts) is the engine-owned "starting cwd"
// identity, moved only by EnterWorktree/ExitWorktree -- NOT `ctx.cwd` itself, which is only ever
// the call's OWN (already-possibly-drifted) cwd, and would make the allowed set trivially include
// wherever the session already drifted to, defeating the whole point of a carry allow-list.
function computeCwdCarryAllowedRoots(ctx: ToolExecutionContext): string[] {
  return [ctx.session.getSessionRoot(), ...ctx.session.getBoundedRoots()];
}

// Task 8 (P3 close-out, "Settings threading" MUST; WS-12 §6.1/§5.3): the child env every spawn
// (foreground + background) exports -- `TMPDIR` always (the session scratch dir, pre-existing), plus
// `OUTDIR` when the session configured one. A session with no `ctx.outDir` gets a child env
// byte-identical to before this task.
function buildChildEnv(ctx: ToolExecutionContext): NodeJS.ProcessEnv {
  return buildSandboxChildEnv(ctx);
}

// ---------------------------------------------------------------------------------------------
// cwd-carry (WS-06 §6.1): "Main-session cwd changes carry to later calls only within allowed
// working directories." The child's own `pwd` is captured to a scratch file appended AFTER the
// user's script (never parsed from stdout, which the model already reads verbatim) -- best-effort
// and non-fatal throughout: a missing/unreadable capture file (the user's own script called `exit`
// early, or was itself a malformed/incomplete bash script whose parse never reaches these trailing
// lines) simply means no cwd carries, never a tool error.
// ---------------------------------------------------------------------------------------------

// FIXED (Task 8, "excludedCommands raw-match" MUST) -- was a LATENT TRAP: `runForeground` passes
// THIS wrapped script (not the model's raw `input.command`) as `RunCommandOptions.command`, so a
// naive `resolveExecutionPath` match against `command` would compare `excludedCommands` entries to
// the pwd-capture wrapper, never the raw command the model wrote or the settings author configured.
// `runCommand` now takes a SEPARATE `matchCommand` (spawn.ts's own field, defaulting to `command`
// when omitted) precisely for this: `runForeground` below passes `matchCommand: input.command` (the
// raw string) while still spawning the wrapped script, so `excludedCommands` matches what it was
// always meant to match, on both the foreground AND background (`runBackground`, which never wrapped
// its command to begin with, and therefore needs no `matchCommand` override) paths alike.

function carryCwdIfAllowed(pwdFile: string, ctx: ToolExecutionContext): void {
  let finalCwd: string;
  try {
    finalCwd = readFileSync(pwdFile, "utf8").trim();
  } catch {
    return;
  }
  if (!finalCwd) return;
  // RULING P3-L / I3: the carry allow-list is `computeCwdCarryAllowedRoots`, NOT the spawn's own
  // `writableRoots` (which includes tempDir/outDir -- see that function's own header for why a `cd`
  // into either must never "stick").
  if (isWithinAllowedDirs(finalCwd, ctx.cwd, computeCwdCarryAllowedRoots(ctx)) && canonicalizePath(finalCwd) !== canonicalizePath(ctx.cwd)) {
    ctx.session.setCwd(canonicalizePath(finalCwd));
  }
}

/** The absolute folder `workdir` names for this call, or the refusal to return (nothing ran). The same set of folders a `cd` may carry the session to. */
function resolveWorkdir(workdir: string, ctx: ToolExecutionContext): string | ToolResultPayload {
  const target = resolve(ctx.cwd, workdir.trim());
  const allowed = computeCwdCarryAllowedRoots(ctx);
  if (!isWithinAllowedDirs(target, ctx.cwd, allowed)) {
    return { output: `Error: cd to '${target}' was refused: it is outside the allowed working directories for this session (${allowed.join(", ")}); the command was not run`, isError: true };
  }
  let isDirectory = false;
  try {
    isDirectory = statSync(target).isDirectory();
  } catch {
    /* missing */
  }
  if (!isDirectory) return { output: `Error: cd to '${target}' failed: no such folder; the command was not run`, isError: true };
  return target;
}

function cleanupPwdFile(pwdFile: string): void {
  try {
    unlinkSync(pwdFile);
  } catch {
    /* best-effort */
  }
}

// ---------------------------------------------------------------------------------------------
// Output capping (WS-12 §6.3): success gets a straight ~30k cap; a failure gets a SMALLER
// head/tail excerpt instead of the full persisted body. Persistence (for foreground overflow only
// -- a background task already has its own `.output` file via createBackgroundTask) lands under
// `<tempDir>/bash-output/`, lazily created.
// ---------------------------------------------------------------------------------------------
interface CappedOutput {
  text: string;
  /** The output is longer than what is shown: where all of it is, or why it could not be saved. */
  saved?: { shown: number; total: number } & ({ path: string } | { notSaved: string });
}

/** The command has ended by now: a failure here (a full disk) is said beside its output, and never stands in for its result. */
function persistOverflowOutput(ctx: ToolExecutionContext, stream: "stdout" | "stderr", text: string): { path: string } | { notSaved: string } {
  // 0.0.77: the temp folder is the command's own to write, so `bash-output` may be a link it planted: the
  // shared no-follow writer makes the folder and the file and refuses one that lands outside the temp folder.
  try {
    return { path: writeNewFileUnder(ctx.tempDir, ["bash-output", `${randomUUID()}-${stream}.txt`], text) };
  } catch (error) {
    return { notSaved: error instanceof Error ? error.message : String(error) };
  }
}

function capOutput(ctx: ToolExecutionContext, stream: "stdout" | "stderr", raw: string, success: boolean): CappedOutput {
  if (raw.length === 0) return { text: "" };
  if (success) {
    if (raw.length <= INLINE_CAP) return { text: raw };
    const text = raw.slice(0, INLINE_CAP).replace(/[\uD800-\uDBFF]$/, "");
    return { text, saved: { ...persistOverflowOutput(ctx, stream, raw), shown: text.length, total: raw.length } };
  }
  if (raw.length <= FAILURE_EXCERPT_CHARS * 2) return { text: raw };
  const persisted = persistOverflowOutput(ctx, stream, raw);
  const head = raw.slice(0, FAILURE_EXCERPT_CHARS).replace(/[\uD800-\uDBFF]$/, "");
  const tail = raw.slice(-FAILURE_EXCERPT_CHARS).replace(/^[\uDC00-\uDFFF]/, "");
  const shown = head.length + tail.length;
  return { text: `${head}\n... [${raw.length - shown} of ${raw.length} characters left out here] ...\n${tail}`, saved: { ...persisted, shown, total: raw.length } };
}

// WS-12 §4: "the result MUST record the sandbox-override state." Shared by the foreground result
// text and the background "started" message (the model-facing tool_result text, both surfaces
// this executor itself renders) -- see runBackground below. Task-frames parity (2026-09-17
// contract §4 "Summary wording"): the task_notification.summary is NO LONGER one of this
// annotation's consumers -- the pin's own wording (bashBackgroundSummary below) carries no sandbox
// note at all, so a call site that used to interpolate this into a notification summary now calls
// bashBackgroundSummary instead. When the posture itself is already "override-requested" that word
// already carries the fact; the extra annotation only adds information for the (rarer, but real)
// case where the flag was set yet a DIFFERENT row of the §4.1 table won first (e.g. `enabled:
// false` beats a same-call override request) -- avoids the redundant "override-requested,
// override-requested" this would otherwise read as.
/**
 * Linux (#74's review B1): the protected paths this command's sandbox couldn't hold -- they didn't exist, so no mount
 * covers them -- and what the command made at any of them, moved aside at its end. Empty when there is nothing to say.
 */
export function protectedPathsNote(unheld: readonly string[] | undefined, quarantined: readonly string[] | undefined, end: { quarantineRoot?: string; notMoved?: { path: string; why: string }[]; heldGone?: string[]; unswept?: { root: string; why: string }[]; writeNotReopened?: { path: string; reason: string }[]; notWritable?: string[]; unfinishedReadWalks?: { folder: string }[]; writeRootsLeftOut?: { path: string; reason: string }[]; writeRootsReadOnly?: { path: string; deny: string }[] } = {}): string {
  const lines: string[] = [];
  // The write roots this command couldn't write (their walk unfinished): said for every command, its exit 0 too.
  const dropped = notWritableLine(end.notWritable ?? []);
  if (dropped !== "") lines.push(dropped);
  // The folders hidden from reads this run (a read deny's walk there unfinished): said for every command too.
  const hidden = maskedForReadsLine(end.unfinishedReadWalks ?? []);
  if (hidden !== "") lines.push(hidden);
  // The write roots left out of this command's sandbox (not there and not made, appeared from elsewhere, or not a folder): read-only to it.
  if ((end.writeRootsLeftOut ?? []).length > 0) lines.push(`[sandbox: left out of this command's writable folders (read-only to it): ${end.writeRootsLeftOut!.map((n) => `${notePath(n.path)} (${n.reason === "missing" ? "not there, and it could not be made" : n.reason === "appeared" ? "it appeared from elsewhere while the sandbox was drawn" : n.reason === "too-many-mounts" ? "too many protected paths for one command's sandbox" : "not a folder"})`).join(", ")}]`);
  // The write roots bound but kept read-only by a write deny at or above them (nothing re-opened them).
  if ((end.writeRootsReadOnly ?? []).length > 0) lines.push(`[sandbox: named writable but read-only to this command (a write deny covers it): ${end.writeRootsReadOnly!.map((n) => `${notePath(n.path)} (${n.deny === n.path ? "the folder itself is write-denied" : `inside the write-denied ${notePath(n.deny)}`})`).join(", ")}]`);
  if ((end.writeNotReopened ?? []).length > 0) lines.push(`[sandbox: allowWriteWithin did not re-open: ${end.writeNotReopened!.map((n) => `${notePath(n.path)} (${n.reason})`).join(", ")}; they stay read-only]`);
  if (unheld !== undefined && unheld.length > 0) lines.push(`[sandbox: not held (missing, checked at the command's end): ${unheld.map(notePath).join(", ")}]`);
  // What was moved aside, what couldn't be and what couldn't be swept: one line each, here OUTSIDE the command's capped
  // output (sandbox/spawn.ts `movedAsideNote`), so a chatty command can't push them out.
  const moved = movedAsideNote(quarantined ?? [], end.quarantineRoot, { notMoved: end.notMoved ?? [], unswept: end.unswept ?? [], ...(end.heldGone !== undefined ? { heldGone: end.heldGone } : {}) });
  if (moved.length > 0) lines.push(moved);
  return lines.join("\n");
}

function formatSandboxAnnotation(posture: string, sandboxOverrideRequested: boolean): string {
  if (posture === "sandboxed" && !sandboxOverrideRequested) return "";
  const overrideNote = sandboxOverrideRequested && posture !== "override-requested" ? ", override-requested" : "";
  return `[sandbox: ${posture}${overrideNote}]`;
}

// Task-frames parity (2026-09-17 contract §4 "Summary wording"): the EXACT pinned
// strings for a background bash task's own task_notification.summary -- measured directly on the
// pinned binary, not paraphrased.
//
// Review r1 finding 2: NO EXIT CODE IS EVER INVENTED. A command that timed out, blew the output cap,
// or was killed by something outside this runtime has no real exit code (`exitCode === null`); it
// reports the pinned "failed" wording WITHOUT the "with exit code <N>" suffix rather than a
// fabricated 1. A command this runtime itself killed (TaskStop, the session's teardown, an abort)
// never reaches here as "failed" at all -- see `resolveBackgroundOutcome`.
export function bashBackgroundSummary(description: string, status: "completed" | "failed", exitCode: number | null): string {
  if (status === "completed") return `Background command "${description}" completed (exit code ${exitCode ?? 0})`;
  return exitCode === null ? `Background command "${description}" failed` : `Background command "${description}" failed with exit code ${exitCode}`;
}


function savedOutputNote(stream: string, saved: NonNullable<CappedOutput["saved"]>): string {
  const shown = `${saved.shown} of ${saved.total} characters shown.`;
  return "path" in saved ? `[${stream}: ${shown} Full output: ${saved.path}]` : `[${stream}: ${shown} The command ran, but the rest of its output could not be saved: ${saved.notSaved}]`;
}

function formatForegroundResult(parts: {
  stdout: CappedOutput;
  stderr: CappedOutput;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  timeoutMs: number;
  posture: string;
  sandboxOverrideRequested: boolean;
  streamKilled: boolean;
  /** The shell never started (`RunCommandResult.spawnError`): why. */
  notStarted?: string;
  /**
   * The run's own `<sandbox_violations>` block (`sandbox/violations.ts`), or absent/empty for
   * none. Placed after the (already capped) output so no excerpt can cut it, and before the
   * status line and any exceptional sandbox note.
   */
  sandboxViolations?: string;
  /** Linux: the protected paths the sandbox couldn't hold, and what was moved aside from them (`protectedPathsNote`). */
  protectedNote?: string;
}): string {
  const lines: string[] = [];
  for (const stream of ["stdout", "stderr"] as const) {
    const { text, saved } = parts[stream];
    if (stream === "stderr") {
      if (!text) continue;
      lines.push("[stderr]");
    }
    lines.push(text || "(no stdout)");
    if (saved) lines.push(savedOutputNote(stream, saved));
  }
  if (parts.sandboxViolations) lines.push(parts.sandboxViolations);
  if (parts.protectedNote) lines.push(parts.protectedNote);
  if (parts.streamKilled) lines.push("[streamed output exceeded 5GB, killed]");
  if (parts.aborted) lines.push("[aborted]");
  else if (parts.timedOut) lines.push(`[${timeLimitWords(parts.timeoutMs)}]`);
  else if (parts.notStarted !== undefined) lines.push(`[not started: ${parts.notStarted}]`);
  // No exit code and none of the ends above: a signal from outside this runtime ended it (a crash, a kill, the system out of memory).
  else if (parts.exitCode === null) {
    if (!parts.streamKilled) lines.push("[ended by a signal, with no exit code]");
  } else lines.push(`[exit ${parts.exitCode}]`);
  const sandbox = formatSandboxAnnotation(parts.posture, parts.sandboxOverrideRequested);
  if (sandbox) lines.push(sandbox);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------
// Foreground execution
// ---------------------------------------------------------------------------------------------
async function runForeground(input: BashInput, ctx: ToolExecutionContext): Promise<ToolResultPayload> {
  // The host's per-command sandbox, when the session has one (`ctx.sandboxFor`): this command's own settings, or a refusal.
  const perCommand = await withPerCommandSandbox(ctx, buildRunCommandOptions(input, ctx), { command: input.command, background: false, ...(input.dangerouslyDisableSandbox !== undefined ? { dangerouslyDisableSandbox: input.dangerouslyDisableSandbox } : {}) });
  if (!perCommand.ok) return { output: `Error: ${perCommand.reason}`, isError: true };
  // A throw anywhere from here lets go of the answer (its descriptors, its end): `release()` is once-only, so after a run
  // that reached `runCommand` (which ends it itself) it does nothing.
  try {
    return await runForegroundWith(perCommand.options, input, ctx);
  } catch (err) {
    perCommand.release();
    throw err;
  }
}

/**
 * A system error from the run: the call's own error, saying what to do, as a background command's "failed to start" is.
 * Before the shell had a process, the system refused to start it (a command longer than it passes to a program, no
 * process left to give); after, the command ran and only its result is lost. Anything that is not a system error is
 * still thrown.
 */
function commandSystemError(err: unknown, command: string, started: boolean): ToolResultPayload | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  if (!(err instanceof Error) || typeof code !== "string" || !/^E[A-Z0-9]+$/.test(code)) return undefined;
  if (started) return { output: `Error: the command was started, but its result was lost: ${err.message}. Check what it did before running it again.`, isError: true };
  // Windows has its own code for a command line that is too long. Elsewhere that code is about a path, so a short command is not told this.
  const tooLong = code === "E2BIG" || (code === "ENAMETOOLONG" && command.length > 8_000);
  const next = tooLong ? ` The command is ${command.length} characters, more than the system passes to a program at once. Put the long text in a file with Write and name that file in the command.` : "";
  return { output: `Error: the command was not started: ${err.message}.${next}`, isError: true };
}

async function runForegroundWith(runOptions: ReturnType<typeof buildRunCommandOptions>, input: BashInput, ctx: ToolExecutionContext): Promise<ToolResultPayload> {
  const timeoutMs = resolveTimeout(input.timeout);
  const pwdFile = join(ctx.tempDir, `.bash-cwd-${randomUUID()}`);

  // Task-frames parity (contract §3): a command still running at the 2000ms mark is registered so
  // TaskStop can reach it, and so the model sees the SAME task_started/task_notification pair the
  // pin emits for a foreground call -- a command that finishes before this fires never touches the
  // registry at all. `randomUUID()` directly (never `createBackgroundTask`): a foreground row has no
  // `.output` file and must not depend on `configureBackgroundTaskRoot` having been called.
  // Review r1 finding 11: `||`, not `??` -- the pin falls back to the command for an EMPTY
  // description too, not only an absent one.
  const description = input.description || input.command;
  let foregroundTaskId: string | undefined;
  let foregroundPid: number | undefined;
  let foregroundStopOwnedProcess: (() => void) | undefined;
  const registerTimer = setTimeout(() => {
    const taskId = randomUUID();
    foregroundTaskId = taskId;
    startTracking({
      taskId,
      kind: "bash",
      outputPath: "",
      description,
      command: input.command,
      isBackgrounded: false,
      ...(foregroundPid !== undefined ? { pid: foregroundPid } : {}),
      ...(foregroundStopOwnedProcess ? { stopOwnedProcess: foregroundStopOwnedProcess } : {}),
      ...(ctx.toolUseId !== undefined ? { toolUseId: ctx.toolUseId } : {}),
      ...(ctx.agentId !== undefined ? { ownerAgentId: ctx.agentId } : {}),
      emitter: { emitFrame: ctx.emitFrame, sessionId: ctx.sessionId },
    });
    try {
      ctx.emitFrame({
        type: "system",
        subtype: "task_started",
        task_id: taskId,
        ...(ctx.toolUseId !== undefined ? { tool_use_id: ctx.toolUseId } : {}),
        description,
        is_backgrounded: false,
        task_type: "local_bash",
        uuid: randomUUID(),
        session_id: ctx.sessionId,
      });
    } catch {
      /* a torn-down session's emitFrame must never crash the timer */
    }
  }, FOREGROUND_REGISTER_MS);

  let stdout = "";
  let stderr = "";
  const stdoutDecoder = new StringDecoder("utf8");
  const stderrDecoder = new StringDecoder("utf8");
  let result: RunCommandResult;
  try {
    result = await (ctx.shellRunner ?? runCommand)({
      ...runOptions,
      command: buildPwdCaptureScript(input.command, pwdFile),
      matchCommand: input.command,
      pwdCapturePath: pwdFile,
      timeoutMs,
      // macOS Seatbelt only: watch this run's denials so its result can show them (see below).
      reportViolations: true,
      onSpawned: ({ pid, stopOwnedProcess }) => {
        foregroundPid = pid;
        foregroundStopOwnedProcess = stopOwnedProcess;
        // The timer already fired and registered a row with no pid (the ordering the header comment
        // above documents as "basically impossible" but not structurally excluded) -- merge the pid
        // in via startTracking's own "re-register while running" merge, so TaskStop can still reach
        // this row through the normal killTaskProcessGroup path.
        if (foregroundTaskId !== undefined) {
          const row = startTracking({
            taskId: foregroundTaskId,
            kind: "bash",
            outputPath: "",
            description,
            command: input.command,
            isBackgrounded: false,
            pid,
            ...(stopOwnedProcess ? { stopOwnedProcess } : {}),
            ...(ctx.toolUseId !== undefined ? { toolUseId: ctx.toolUseId } : {}),
            emitter: { emitFrame: ctx.emitFrame, sessionId: ctx.sessionId },
          });
          if (row.status !== "running") killOrphanedSpawn(pid, stopOwnedProcess);
        }
      },
      onStdout: (c) => {
        stdout += stdoutDecoder.write(c);
      },
      onStderr: (c) => {
        stderr += stderrDecoder.write(c);
      },
    });
  } catch (err) {
    clearTimeout(registerTimer);
    if (err instanceof SandboxUnavailableError || err instanceof SandboxConfigError || err instanceof WriteRootChangedError) {
      return { output: `Error: ${(err as Error).message}`, isError: true };
    }
    const systemError = commandSystemError(err, input.command, foregroundPid !== undefined);
    if (systemError !== undefined) return systemError;
    throw err;
  }
  clearTimeout(registerTimer);

  // A command run in its own `workdir` never moves the session's folder.
  stdout += stdoutDecoder.end();
  stderr += stderrDecoder.end();
  if (input.workdir === undefined) carryCwdIfAllowed(pwdFile, ctx);
  cleanupPwdFile(pwdFile);

  const success = result.exitCode === 0 && !result.timedOut && !result.aborted;

  // §3's foreground finish: emit task_notification with output_file:"" and the description as the
  // summary, then REMOVE the row (no task_updated) -- never the background surfaces' own
  // sandbox-annotated wording, which is a background-only convention.
  //
  // Review r1 finding 10: notify BEFORE removing. The wire order is unchanged (removeTask emits
  // nothing), but the engine's Notification-hook guard reads the row to tell a foreground
  // notification from a background one -- with the row already gone it had to treat "no row" as
  // foreground, which silenced the hook for every producer that has no row at all. A TaskStop that
  // already finalized this row holds its claim, so this attempt is a silent no-op (exactly one
  // notification) and `removeTask` then drops row and claim together.
  if (foregroundTaskId !== undefined) {
    const row = getTask(foregroundTaskId);
    if (row !== undefined) {
      emitTaskNotification(row, {
        status: result.aborted ? "stopped" : success ? "completed" : "failed",
        outputFile: "",
        summary: description,
      });
      removeTask(foregroundTaskId);
    }
  }

  const adopted = result.leftBehind !== undefined ? adoptLeftBehind(result.leftBehind, { command: input.command, description }, ctx) : undefined;

  const stdoutCapped = capOutput(ctx, "stdout", stdout, success);
  const stderrCapped = capOutput(ctx, "stderr", stderr, success);

  // THE SANDBOX VIOLATIONS BLOCK (claude's `<sandbox_violations>`): a sandboxed run that failed --
  // a non-zero exit, a signal, a timeout; not an interrupt, whose result nobody reads -- gets the
  // Seatbelt denials it hit, so a failure the sandbox caused (a LaunchServices error from `open`, a
  // refused connection, an EPERM) is visible to the model as the sandbox's doing. `runCommand`
  // collected them from the run's own `log stream` (`sandbox/spawn.ts`, `sandbox/violations.ts`);
  // only a macOS Seatbelt run with non-baseline denials carries any. A run that ended well carries its
  // refused writes alone, after a line that says it ended well.
  const violations = result.aborted ? undefined : result.sandboxViolations;
  const sandboxViolations = sandboxViolationsNote(violations, success);

  const protectedNote = result.aborted ? "" : protectedPathsNote(result.unheldProtectedPaths, result.quarantined, result);
  const formatted = formatForegroundResult({
      stdout: stdoutCapped,
      stderr: stderrCapped,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      aborted: result.aborted,
      timeoutMs,
      posture: result.posture,
      sandboxOverrideRequested: result.sandboxOverrideRequested,
      streamKilled: result.streamKilled,
      ...(result.spawnError !== undefined ? { notStarted: result.spawnError } : {}),
      ...(sandboxViolations !== "" ? { sandboxViolations } : {}),
      ...(protectedNote !== "" ? { protectedNote } : {}),
    });
  // A command that ran and ended with a nonzero exit, or by a signal, is a tool error (as Claude Code marks it); its
  // text is unchanged, the left-behind note included. A timeout, a stop and a stream kill report in the text alone, and
  // so does an exit 0 that left processes behind.
  const failedRun = !success && !result.timedOut && !result.aborted && !result.streamKilled;
  // E1: what a script's `exec_command` gets -- the command's output and its exit code (`null` for a timeout, a stop or
  // a stream kill). A non-zero exit is an ordinary result there, as in Codex.
  const scriptOutput = [
    stdoutCapped.text,
    ...(stdoutCapped.saved ? [savedOutputNote("stdout", stdoutCapped.saved)] : []),
    ...(stderrCapped.text.length > 0 ? [stderrCapped.text] : []),
    ...(stderrCapped.saved ? [savedOutputNote("stderr", stderrCapped.saved)] : []),
  ].join("\n");
  const structured = { output: scriptOutput, exit_code: result.timedOut || result.aborted || result.streamKilled ? null : result.exitCode };
  return { output: adopted !== undefined ? `${formatted}\n${leftBehindNote(adopted)}` : formatted, ...(failedRun ? { isError: true } : {}), ...(violations?.writes !== undefined ? { stoppedWrites: violations.writes } : {}), structured };
}

// ---------------------------------------------------------------------------------------------
// Background execution (WS-06 §6.2/§7.1, WS-12 §5.2's process-group kill reused for TaskStop)
// ---------------------------------------------------------------------------------------------
/** The longest a background command's start is waited for: past the reader's own time to be ready, whatever holds it is not that. */
const BACKGROUND_START_WAIT_MS = 2_000;

function summarizeCommand(command: string, max = 80): string {
  const oneLine = command.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

async function runBackground(input: BashInput, ctx: ToolExecutionContext): Promise<ToolResultPayload> {
  // Review r1 finding 2: the per-turn signal is dropped for a BACKGROUND run (see
  // `buildRunCommandOptions`' own `signal` note) -- a turn interrupt must not kill it.
  const perCommand = await withPerCommandSandbox(ctx, buildRunCommandOptions(input, ctx), { command: input.command, background: true, ...(input.dangerouslyDisableSandbox !== undefined ? { dangerouslyDisableSandbox: input.dangerouslyDisableSandbox } : {}) });
  if (!perCommand.ok) return { output: `Error: ${perCommand.reason}`, isError: true };
  const { signal: _turnSignal, ...runOptions } = perCommand.options;
  const timeoutMs = resolveBackgroundBashTimeout(input.timeout);

  // Pre-flight the SAME checks runCommand performs internally, synchronously, BEFORE creating the
  // background task or returning "started" to the model -- a config/availability problem must
  // surface as an immediate tool error, never as a "background task started" claim contradicted a
  // moment later by an unobservable rejected promise (runCommand is `async`, so a synchronous
  // throw inside it becomes a REJECTED PROMISE, not something this caller can inspect before its
  // own `await`/`.then` -- see spawn.ts's own header on why it is declared `async` at all).
  const decision: ReturnType<typeof resolveExecutionPath> = perCommand.perCommand ? { posture: "sandboxed", sandboxOverrideRequested: false } as ReturnType<typeof resolveExecutionPath> : resolveExecutionPath({
    settings: ctx.sandboxSettings,
    command: input.command,
    ...(input.dangerouslyDisableSandbox !== undefined ? { dangerouslyDisableSandbox: input.dangerouslyDisableSandbox } : {}),
  });
  // The settings THIS spawn runs with (the host's per-command ones when it has them), and the descriptors it owns are let go on every return before the spawn.
  if (decision.posture === "sandboxed") {
    if (!commandSandboxAvailable(perCommand.settings)) {
      perCommand.release();
      return { output: `Error: ${sandboxUnavailableMessage()}`, isError: true };
    }
    try {
      resolveNetworkPosture(perCommand.settings.network);
    } catch (err) {
      perCommand.release();
      return { output: `Error: ${(err as Error).message}`, isError: true };
    }
  }

  const { taskId, outputPath } = createBackgroundTask("bash", ctx.taskOutputRoot);
  const description = input.description ?? summarizeCommand(input.command);
  let outStream: ReturnType<typeof openTaskOutputStream>;
  try {
    outStream = openTaskOutputStream(outputPath);
  } catch (err) {
    perCommand.release();
    return { output: `Error: ${(err as Error).message}`, isError: true };
  }

  // Task 8 (found via a real differential-scenario repro, not assumed): register the task BEFORE
  // spawning, not only inside onSpawned below -- the very next lines emit task_started and,
  // critically, background_tasks_changed's own listRunningTasks() snapshot. Without this line,
  // background_tasks_changed always reported an EMPTY tasks list immediately after starting the
  // very task it was announcing (a real ordering bug, invisible to bash.test.ts's own
  // `frames.some(subtype === ...)` existence check, which never inspected the frame's own `tasks`
  // contents).
  // N3 (fix wave, nit correction, P3 close-out): the ORIGINAL comment here claimed "runCommand's own
  // spawn is asynchronous (onSpawned fires on a later tick)" -- empirically FALSE under this
  // project's own runtime (verified directly: `spawn()`'s pid is set, and `onSpawned` fires,
  // synchronously, before `runCommand(...)`'s own call site resumes -- there is no `await` anywhere
  // in spawn.ts's `runCommand` before its `new Promise(...)` executor calls `spawn()`, and a Promise
  // executor itself runs synchronously). Pre-registering here is still the correct, necessary
  // discipline regardless -- not because of THIS tick-timing claim, but because it makes the two
  // startTracking calls independent of spawn.ts's own internal implementation details: a future
  // change to `runCommand` that DID introduce a genuine await before spawning (e.g. an async
  // pre-flight check) would silently reintroduce this exact ordering bug if this call site relied on
  // onSpawned alone. Reworded so a future reader doesn't "fix" this pre-registration back out on the
  // (now corrected) belief that it was never actually necessary. startTracking's own `pid?: number`
  // is optional and `tasks.set()` is a plain overwrite, so calling it again from onSpawned with the
  // real pid is a safe, idempotent update of the SAME entry, never a duplicate.
  const emitter = { emitFrame: ctx.emitFrame, sessionId: ctx.sessionId };
  const ownership = { ...(ctx.toolUseId !== undefined ? { toolUseId: ctx.toolUseId } : {}), ...(ctx.agentId !== undefined ? { ownerAgentId: ctx.agentId } : {}) };
  const task = startTracking({ taskId, kind: "bash", outputPath, description, command: input.command, isBackgrounded: true, ...ownership, emitter });
  // The kit's runner can finish before exec_command receives the task id.
  if (ctx.hostOnlyShellTasks) task.hostOnly = true;

  // What the sandbox decided at the start (`onSpawned`, which fires before `runCommand` returns): said in the start note.
  let startReport: RunCommandStartReport | undefined;
  let spawned!: () => void;
  const hasSpawned = new Promise<void>((r) => { spawned = r; });
  const options: Parameters<typeof runCommand>[0] = {
    ...runOptions,
    command: input.command,
    timeoutMs,
    // macOS Seatbelt only: what it was refused is told with its end.
    reportViolations: true,
    // A background command a nested caller asked to be interactive has a pipe for its input, which `write_stdin` writes to.
    ...(input.interactive === true ? { stdin: true } : {}),
    onSpawned: ({ pid, stopOwnedProcess, writeStdin, closeStdin, startReport: spawnedReport }) => {
      startReport = spawnedReport;
      spawned();
      const row = startTracking({ taskId, kind: "bash", outputPath, description, command: input.command, pid, ...(stopOwnedProcess ? { stopOwnedProcess } : {}), ...(writeStdin ? { writeStdin } : {}), ...(closeStdin ? { closeStdin } : {}), isBackgrounded: true, ...ownership, emitter });
      // Review r2 finding 10 ("the option that keeps callers correct"): a TaskStop can land in the
      // window between the pre-spawn registration above and this callback -- the row is terminal by
      // the time the real pid arrives, `startTracking` correctly leaves it untouched (never re-arms
      // it), and so this pid never enters the registry at all. The OS process itself was still
      // really spawned and is really still running; nothing else will ever learn its pid to kill it.
      // Killed directly here, bypassing the registry (which has no record of this pid to act on).
      if (row.status !== "running") killOrphanedSpawn(pid, stopOwnedProcess);
    },
    onStdout: (c) => outStream.write(c),
    onStderr: (c) => outStream.write(c),
  };
  let completion: Promise<RunCommandResult>;
  try {
    completion = (ctx.shellRunner ?? runCommand)(options);
  } catch (error) {
    // A host runner may throw before it returns a promise. No start frame
    // has been sent yet, so undo the provisional registration.
    removeTask(taskId);
    outStream.end();
    perCommand.release();
    throw error;
  }

  ctx.emitFrame({
    type: "system",
    subtype: "task_started",
    task_id: taskId,
    ...(ctx.toolUseId !== undefined ? { tool_use_id: ctx.toolUseId } : {}),
    description,
    is_backgrounded: true,
    task_type: "local_bash",
    uuid: randomUUID(),
    session_id: ctx.sessionId,
  });
  ctx.emitFrame({
    type: "system",
    subtype: "background_tasks_changed",
    tasks: listRunningTasks().map(toBackgroundTasksChangedEntry),
    uuid: randomUUID(),
    session_id: ctx.sessionId,
  });

  // Fire-and-forget: run_in_background's whole point is returning before completion. Both legs are
  // defensive against a torn-down/completed session's ctx.emitFrame throwing, and both defer to
  // TaskStop if it already recorded a terminal status first (see background-task-runtime.ts's own
  // "single source of truth" status field -- whichever of {natural exit, TaskStop} runs its
  // synchronous status check-and-set first wins; Node's single-threaded event loop means there is
  // no interleaving WITHIN either branch's own synchronous block). `updateTask` is the ONE door for
  // both the terminal `task_updated {status, end_time}` and the once-per-id `task_notification` that
  // follows it (§1) -- this call site no longer builds either frame literal itself.
  completion.then(
    (result) => {
      outStream.end();
      // What it left running outlives it, as its own adopted task (a stopped one's holder already stopped them).
      if (result.leftBehind !== undefined) {
        if (getTask(taskId)?.status === "running") adoptLeftBehind(result.leftBehind, { command: input.command, description }, ctx);
        else result.leftBehind.stop();
      }
      if (getTask(taskId)?.status !== "running") return; // TaskStop / teardown already recorded a terminal status
      const outcome = resolveBackgroundOutcome(result);
      updateTask(taskId, {
        status: outcome.status,
        endTime: Date.now(),
        notification: {
          summary: outcome.status === "stopped" ? killedTaskSummary("bash", description) : result.timedOut
            ? `Background command "${description}" ${timeLimitWords(timeoutMs)}`
            : bashBackgroundSummary(description, outcome.status, outcome.exitCode),
          ...(outcome.status !== "stopped" && result.sandboxViolations !== undefined ? { sandboxNote: sandboxViolationsNote(result.sandboxViolations, outcome.status === "completed"), ...(result.sandboxViolations.writes !== undefined ? { stoppedWrites: result.sandboxViolations.writes } : {}) } : {}),
        },
      });
      // Review r1 finding 7: a torn-down session's emitFrame may throw -- never an unhandled
      // rejection inside this completion callback. The registry's status is already correct.
      try {
        ctx.emitFrame({
          type: "system",
          subtype: "background_tasks_changed",
          tasks: listRunningTasks().map(toBackgroundTasksChangedEntry),
          uuid: randomUUID(),
          session_id: ctx.sessionId,
        });
      } catch {
        /* see above */
      }
    },
    (err) => {
      outStream.end();
      if (getTask(taskId)?.status !== "running") return;
      updateTask(taskId, {
        status: "failed",
        endTime: Date.now(),
        // No RunCommandResult exists on this branch (runCommand itself rejected, pre-spawn -- e.g. a
        // config/availability problem this run's own pre-flight check at the top of runBackground
        // did not already catch) -- there is no exit code to cite, so this is a disclosed departure
        // from bashBackgroundSummary's own pinned "failed with exit code <N>" wording for the one
        // case that structurally cannot have one.
        notification: { summary: `Background command "${description}" failed to start: ${(err as Error).message}` },
      });
    },
  );

  // macOS: the command starts once its denials are being read (`startViolationMonitor`), a moment after `runCommand` returned.
  // The start note and a write to its input both need it started, so the answer waits for that moment (or for its refusal).
  if (process.platform === "darwin" && decision.posture === "sandboxed") {
    await Promise.race([hasSpawned, completion.then(() => {}, () => {}), new Promise<void>((r) => { (setTimeout(r, BACKGROUND_START_WAIT_MS) as { unref?: () => void }).unref?.(); })]);
  }

  // Linux (B1): the protected paths its sandbox can't hold; what it makes there is moved aside at ITS end.
  // And the write roots it could not hold and the folders it hid from reads this run (a read deny's walk unfinished), said at the start: the end has no note of its own.
  const backgroundUnheld = decision.posture === "sandboxed" ? protectedPathsNote(linuxUnheldProtectedPaths(sandboxRunInputs(ctx)), undefined, startReport ?? {}) : "";
  return {
    structured: { task_id: taskId, output_file: outputPath },
    output: [`background task ${taskId} started`, `output_file: ${outputPath}`, backgroundUnheld,
      formatSandboxAnnotation(decision.posture, decision.sandboxOverrideRequested),
      "Read or grep that file for output as it accumulates; TaskStop stops it.", ctx.agentId !== undefined ? ENDS_WITH_YOUR_REPLY_NOTE : ""].filter(Boolean).join("\n"),
  };
}

// ---------------------------------------------------------------------------------------------
// extractPaths (P2-T11 carry): Bash's cwd-drift-aware redirect-target extraction, reusing T3's
// grammar (splitCompound/extractRedirectTargets) rather than re-parsing shell syntax. This function
// has NO ToolExecutionContext (registry.ts's own extractPaths signature is `(input) => {...}`,
// deliberately -- see paths-seam.ts's own header), so it cannot resolve against the call's real
// cwd; it tracks `cd` drift RELATIVE TO ITSELF (never against `process.cwd()`, which `path.resolve`
// would silently substitute for a bare "." base -- a real bug this deliberately avoids) and leaves
// absolute resolution to a future caller that has the real cwd (paths-seam.ts's own
// resolveCandidatePaths is exactly that caller's tool, not this function's).
//
// N4 (fix wave, P3 close-out): `cd` detection now reuses grammar.ts's own quote-aware `leadingWord`
// scanner (exported specifically for this fix) instead of a hand-rolled quote-UNAWARE regex
// (`/^cd\s+(\S+)/`, the pre-fix version) -- `cd "my dir" && echo x > f` used to mis-base `f` because
// `\S+` stops at the first whitespace, even inside quotes, silently truncating the target to `"my`.
// `leadingWord` correctly treats the whole quoted span as one word (its returned text still
// INCLUDES the quote characters, exactly like the pre-fix regex's own captured group did -- the
// quote-STRIPPING regex below is unchanged from before this fix, only the WORD-BOUNDARY detection
// feeding it is now correct).
function joinRelative(base: string, candidate: string): string {
  if (candidate.startsWith("/")) return candidate;
  return base === "." ? candidate : `${base}/${candidate}`;
}

function extractBashPaths(input: unknown): ExtractedPaths {
  const parsed = parseBashInput(input);
  if ("error" in parsed) return emptyPathSet();
  const segments = splitCompound(parsed.command);
  if (!segments) return emptyPathSet(); // unparseable -- conservative: nothing extracted (WS-07 §3's own "fall back" posture)

  const writes: string[] = [];
  let base = ".";
  for (const segment of segments) {
    for (const target of extractRedirectTargets(segment)) {
      writes.push(joinRelative(base, target));
    }
    const trimmed = segment.trim();
    const first = leadingWord(trimmed);
    // Quote removal as bash does it (`'cd' "my dir"` changes into `my dir`) -- grammar.ts's shared one.
    if (first.word !== undefined && dequoteShellWord(first.word) === "cd") {
      const second = leadingWord(first.afterWord);
      if (second.word !== undefined) {
        const target = dequoteShellWord(second.word);
        base = joinRelative(base, target);
      }
    }
  }
  return { reads: [], writes: [...new Set(writes)] };
}

// ---------------------------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------------------------
export const bashExecutor: ToolExecutor = {
  async execute(input, ctx) {
    const guestRefusal = await guestBash(input, ctx);
    if (guestRefusal) return guestRefusal;
    const parsed = parseBashInput(input);
    if ("error" in parsed) return { output: `Error: ${parsed.error}`, isError: true };
    // `workdir`: the command runs in that folder, which must be one a `cd` could carry the session to.
    let runCtx = ctx;
    if (parsed.workdir !== undefined) {
      const refusal = resolveWorkdir(parsed.workdir, ctx);
      if (typeof refusal !== "string") return refusal;
      runCtx = { ...ctx, cwd: refusal };
    } else {
      const gone = workingFolderGone(ctx);
      if (gone !== undefined) return gone;
    }
    return parsed.run_in_background ? runBackground(parsed, runCtx) : runForeground(parsed, runCtx);
  },
};

replaceExecutor("Bash", bashExecutor, extractBashPaths);

// Exported for direct unit testing without going through the full registry/ctx machinery.
// M8 (fix wave, P3 close-out): CEILING_TIMEOUT_MS also exported for task-output.ts's own
// block:true timeout clamp (see that file's own comment) -- ONE shared ceiling constant, not a
// second hand-copied 600_000 literal.
export { parseBashInput, resolveTimeout, extractBashPaths, computeWritableRoots, capOutput, formatForegroundResult, buildRunCommandOptions, CEILING_TIMEOUT_MS };
