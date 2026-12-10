// THE SANDBOX VIOLATIONS BLOCK (macOS Seatbelt only). A sandboxed command that fails because the
// sandbox denied it usually says nothing about the sandbox: `open -a Safari` reports a LaunchServices
// error (`kLSNoExecutableErr`, "No application knows how to open URL"), a denied mach-lookup surfaces
// as whatever the library made of it, a denied write as a plain EPERM. claude's Bash tool closes that
// gap by appending the command's own Seatbelt denials to its output in a `<sandbox_violations>`
// block, read from the macOS unified log; this module is Winter's version of that mechanism.
//
// ATTRIBUTION -- a per-command tag in the profile. `tagSeatbeltDenials` gives every top-level `deny`
// rule of the command's profile a `(with message "<tag>")` modifier. The kernel appends that message
// to each denial it reports, so the unified log line reads
//     Sandbox: bash(4242) deny(1) file-write-create /private/var/.../denied/x.txt\n<tag>
// and a filter on that tag sees exactly this command's denials -- every process it started included
// (they inherit the sandbox), nothing from another command, session or app. Measured on macOS 26
// (2026-10-19, real `sandbox-exec`): the modifier works on `(deny default)`, on `(deny network*)` and
// on explicit path denies, placed before or after the filters, and it does not change what is denied.
//
// COLLECTION -- a `log stream` subscribed BEFORE the command starts. Each tag is `winter-sbx-<command
// part>-<realm part>`: the command part is fresh and unguessable per command, the realm part per realm (a
// whole runtime process, or one embedded session's Worker). ONE stream per realm serves its commands:
// `log stream --predicate '(sender == "Sandbox" AND eventMessage ENDSWITH "-<realm part>" AND NOT
// <diagnosticd>) OR eventMessage == "<stream canary>" OR <this realm's drain canaries>'`, and each line is routed to the live command whose
// full tag it carries (a line of no live command -- a finished command's left-behind process -- is dropped
// unread). The stream is confirmed once, at its start, by a CANARY (`/usr/bin/logger "<canary>"`, re-sent
// every 50 ms until the stream echoes it); a command waits for that confirmation, never for the stream's
// header. Measured: a command started on the header lost its early denials in 3 of 16 runs (they were in
// the log store, the stream was not yet subscribed); with the canary, 0 of 32. A command that joins a
// stream already confirmed starts at once: the subscription is live, and every denial logged after it
// reaches the stream (violations.darwin.test.ts: a denial as a command's very first act, on a warm stream,
// is in its block every time).
//   - The last command out starts an IDLE WINDOW (`VIOLATION_SHARED_IDLE_MS`, 30 s): a sandboxed command in
//     it reuses the stream; none, and the stream is SIGKILLed. Tool rounds of one turn are a model reply
//     apart, a few seconds to tens of seconds, so 30 s keeps a turn's commands on one stream while an idle
//     session runs no `log` at all half a minute after its last command.
//   - A stream lives at most its own `--timeout` (`VIOLATION_SHARED_LIFETIME_SECONDS`, 300 s, or a longer
//     command's own timeout plus `VIOLATION_STREAM_MARGIN_SECONDS`); a command joins only a stream that will
//     outlive the command's own timeout plus that margin, else a fresh stream (same handshake) takes over and
//     the old one stops when its commands are done.
//   - A FAILED command first puts its own drain canary in the unified log (`drain-<its tag>`, re-sent every
//     50 ms) and waits for it to come back on the stream, at most `VIOLATION_DRAIN_ECHO_TIMEOUT_MS`, then
//     drains as before; a canary that does not come back in time changes nothing else. A successful command
//     sends none. `drain` waits until no line of THAT command for `VIOLATION_DRAIN_QUIET_MS`, hard-capped at
//     `VIOLATION_DRAIN_CAP_MS` (measured ~101 ms median and max across writes, `open -b` and `nc`).
//     `VIOLATION_READ_MAX_BYTES` and `VIOLATION_TRACKED_MAX_LINES` are per command; a command past its read cap reads no more (its report says so), and the stream takes
//     no new command and stops when the others are done.
//   - A shared stream that cannot start or confirm is killed and the command falls back to a stream of its
//     own (a tag of no realm's shape: `ENDSWITH "<full tag>"`, canary `<tag>-ready`, killed at the command's
//     end) within what is left of the same `VIOLATION_STREAM_READY_TIMEOUT_MS`; commands use their own
//     streams for `VIOLATION_SHARED_RETRY_AFTER_MS` after that. A stream that cannot confirm in time leaves
//     the command without a block -- never a failed command.
// The previous design, a `log show` run after the failure, was rejected on measurement: real failures
// arrive minutes apart, so the query ran cold, 1.7-5 s with outliers of 9-11 s.
// NO ORPHANS: every stream is its own process group, recorded in the process-group ledger (an embedded
// session's host reaps it if the Worker dies), stopped when this process exits, and `log stream --timeout`
// ends it by itself even if every parent is SIGKILLed (a stream filtered on unguessable tags never writes,
// so it would never see SIGPIPE). Between commands the shared stream holds no event-loop reference: a
// one-shot run exits as soon as its work is done.
// Disclosed limits: one `log` process per realm while sandboxed commands run and for the idle window after
// the last one; its `logger` canary lines in the unified log (one or more per stream start, and one or more
// per failed command); after a SIGKILL of the
// whole process the stream ends by its `--timeout`, up to `VIOLATION_SHARED_LIFETIME_SECONDS` (or the
// longest command's timeout plus the margin) after it started; the host Code broker path
// (`runBrokeredCommand`) builds its profile in the host and reports no violations.
//
// NOISE -- every sandboxed process hits the same harmless denials at start-up (`true`, `whoami`,
// `mktemp` and `ls /nonexistent` all produced them), so a block built from them would tell the model
// that every failure was the sandbox's doing. `BASELINE_DENIALS` drops exactly those; a failure whose
// only denials are baseline gets no block at all.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { prepareHostChildLaunch } from "./host-child-floor.ts";
import { trackProcessGroup } from "../process-groups.ts";

/** The block's own bounds: at most this many lines, and at most this many bytes of them. */
export const VIOLATION_BLOCK_MAX_LINES = 20;
export const VIOLATION_BLOCK_MAX_BYTES = 4_096;
/** How long a command waits for its stream to confirm before running without one. Measured ready: ~9 ms median. */
export const VIOLATION_STREAM_READY_TIMEOUT_MS = 1_000;
/** How often the canary is re-sent while the stream has not echoed it yet. */
export const VIOLATION_CANARY_INTERVAL_MS = 50;
/** A failed command on the shared stream: how long its drain waits for its drain canary's echo before draining anyway. */
export const VIOLATION_DRAIN_ECHO_TIMEOUT_MS = 500;
/** After a failure: stop once no tagged line arrived for this long ... */
export const VIOLATION_DRAIN_QUIET_MS = 100;
/** ... and never wait longer than this. */
export const VIOLATION_DRAIN_CAP_MS = 300;
/** The stream's own `--timeout`: the command's timeout plus this margin, in seconds. */
export const VIOLATION_STREAM_MARGIN_SECONDS = 5;
/** The most stream output read per command; past it the stream is stopped and the report says so. Measured: `open -b` and `swiftc` write ~0.35 MB once diagnosticd is filtered out. */
export const VIOLATION_READ_MAX_BYTES = 4 * 1_048_576;
/** The most distinct denials kept per command; past it the report says so. */
export const VIOLATION_TRACKED_MAX_LINES = 200;

const TAG_PREFIX = "winter-sbx-";
const TAG_SHAPE = /^[A-Za-z0-9_-]{1,64}$/;

/** This realm's own part of every tag it makes (the shared stream's filter): unguessable, fixed for the realm's life. */
const REALM_PART = randomBytes(6).toString("hex");

/**
 * A fresh tag for one command: `winter-sbx-<command part>-<realm part>`. The command part is unguessable, so no
 * other command's denials can carry the whole tag; the realm part is what this realm's shared stream filters on.
 */
export function newSandboxViolationTag(): string {
  return `${TAG_PREFIX}${randomBytes(8).toString("hex")}-${REALM_PART}`;
}

/**
 * Give every top-level `(deny ...)` form of an SBPL profile a `(with message "<tag>")` modifier,
 * leaving every other byte as it was. A small reader, not a regex: deny forms span lines (the
 * ancestor-rename blocks), and string and regex literals may hold parentheses. A plain string
 * (`"..."`) honours backslash escapes; a regex literal (`#"..."`) is RAW to Seatbelt -- it ends at the
 * first `"` -- so one holding a `\"` is a profile this reader will not guess about. Returns
 * `undefined` -- the caller then runs the profile UNTAGGED -- for that, for a tag that is not a plain
 * token, or for a profile whose parentheses or literals do not balance: this never hands
 * `sandbox-exec` a profile it would not have run anyway.
 */
export function tagSeatbeltDenials(profile: string, tag: string): string | undefined {
  if (!TAG_SHAPE.test(tag)) return undefined;
  const modifier = ` (with message "${tag}")`;
  let out = "";
  let depth = 0;
  let isDeny = false;
  let i = 0;
  while (i < profile.length) {
    const ch = profile[i]!;
    if (ch === "#" && profile[i + 1] === '"') {
      const end = profile.indexOf('"', i + 2);
      if (end === -1 || profile[end - 1] === "\\") return undefined; // unterminated, or a `\"` Seatbelt reads raw
      out += profile.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < profile.length && profile[j] !== '"') j += profile[j] === "\\" ? 2 : 1;
      if (j >= profile.length) return undefined; // unterminated literal
      out += profile.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (ch === ";") {
      const end = profile.indexOf("\n", i);
      const stop = end === -1 ? profile.length : end;
      out += profile.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === "(") {
      if (depth === 0) isDeny = /^\(deny[\s)]/.test(profile.slice(i, i + 6));
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth < 0) return undefined;
      if (depth === 0 && isDeny) out += modifier;
    }
    out += ch;
    i++;
  }
  return depth === 0 ? out : undefined;
}

// Denials every sandboxed process produces, measured with `true`, `false`, `whoami`, `id -un`,
// `mktemp`, `ls /nonexistent`, `grep x /nonexistent`, `git status` and `python3 -c 'exit(3)'` under
// the real Bash profile: dyld's dtrace helper, bash probing the controlling tty, libc's user and
// group lookups (opendirectoryd, which then falls back -- `whoami` still succeeds), the notify shm,
// and the logging/analytics endpoints (claude's runtime drops diagnosticd and analyticsd too). None
// of them is why a command fails. Matched against the operation and its target, process name and
// pid removed.
const BASELINE_DENIALS: ReadonlySet<string> = new Set([
  "file-write-data /dev/tty",
  "ipc-posix-shm-read-data apple.shm.notification_center",
  "mach-lookup com.apple.system.opendirectoryd.libinfo",
  "mach-lookup com.apple.system.opendirectoryd.membership",
  "mach-lookup com.apple.logd",
  "mach-lookup com.apple.diagnosticd",
  "mach-lookup com.apple.analyticsd",
]);
const BASELINE_PREFIXES = ["file-ioctl path:/dev/dtracehelper "];

function isBaselineDenial(operation: string): boolean {
  return BASELINE_DENIALS.has(operation) || BASELINE_PREFIXES.some((prefix) => operation.startsWith(prefix));
}

// `Sandbox: open(55300) deny(1) mach-lookup com.apple.lsd.mapdb`, or the kernel's coalesced form
// `409 duplicate reports for Sandbox: open(55300) deny(1) mach-lookup com.apple.lsd.modifydb`.
const DENIAL_LINE = /^(?:\d+ duplicate reports? for )?Sandbox: (.+?)\(\d+\) (deny\(\d+\)) (.+)$/;

/**
 * One denial from a raw unified-log `eventMessage`, or `undefined`: only a message that ENDS with
 * `\n<tag>` counts; the pid and the duplicate-report prefix are dropped (the process name stays, so
 * `open deny(1) mach-lookup com.apple.lsd.mapdb` says who was refused what); a baseline denial is
 * `"baseline"` (this command's, but never a reason it failed).
 */
export function parseSandboxViolation(message: string, tag: string): string | "baseline" | undefined {
  const suffix = `\n${tag}`;
  if (!message.endsWith(suffix)) return undefined;
  const body = message.slice(0, -suffix.length).replace(/\s+/g, " ").trim();
  const match = DENIAL_LINE.exec(body);
  if (match === null) return undefined;
  const [, processName, deny, operation] = match as unknown as [string, string, string, string];
  if (isBaselineDenial(operation)) return "baseline";
  return `${processName} ${deny} ${operation}`;
}

/** What a command's stream saw: its distinct non-baseline denials in order, and whether reading stopped early. */
export interface SandboxViolationReport {
  lines: string[];
  /** The stream output passed `VIOLATION_READ_MAX_BYTES`, or the distinct denials passed `VIOLATION_TRACKED_MAX_LINES`. */
  truncated: boolean;
}

/** Folds tagged messages into a report: repeats collapse to their first appearance, bounded. */
export class SandboxViolationCollector {
  private readonly seen = new Set<string>();
  private readonly lines: string[] = [];
  private truncated = false;
  constructor(private readonly tag: string) {}

  /** Returns whether the message was this command's (a denial of it, baseline or not). */
  add(message: string): boolean {
    const parsed = parseSandboxViolation(message, this.tag);
    if (parsed === undefined) return false;
    if (parsed === "baseline" || this.seen.has(parsed)) return true;
    if (this.lines.length >= VIOLATION_TRACKED_MAX_LINES) {
      this.truncated = true;
      return true;
    }
    this.seen.add(parsed);
    this.lines.push(parsed);
    return true;
  }

  markTruncated(): void {
    this.truncated = true;
  }

  report(): SandboxViolationReport {
    return { lines: [...this.lines], truncated: this.truncated };
  }
}

/** Every distinct denial in `messages` that belongs to `tag`, baseline removed (a convenience over the collector). */
export function parseSandboxViolations(messages: readonly string[], tag: string): string[] {
  const collector = new SandboxViolationCollector(tag);
  for (const message of messages) collector.add(message);
  return collector.report().lines;
}

/**
 * claude's block shape -- `<sandbox_violations>`, one denial per line, `</sandbox_violations>` --
 * bounded to `VIOLATION_BLOCK_MAX_LINES` lines and `VIOLATION_BLOCK_MAX_BYTES` bytes of them. What is
 * left out is counted honestly: `… N more denials` when every denial was read, `… at least N more
 * denials` (or `… more denials were not read`) when reading stopped at its own cap. No lines, no
 * block (the empty string).
 */
export function formatSandboxViolations(report: SandboxViolationReport): string {
  if (report.lines.length === 0) return "";
  const kept: string[] = [];
  let bytes = 0;
  for (const line of report.lines) {
    const size = Buffer.byteLength(line, "utf8") + 1;
    if (kept.length >= VIOLATION_BLOCK_MAX_LINES || bytes + size > VIOLATION_BLOCK_MAX_BYTES) break;
    kept.push(line);
    bytes += size;
  }
  const more = report.lines.length - kept.length;
  const tail = report.truncated
    ? more > 0
      ? [`… at least ${more} more denials`]
      : ["… more denials were not read"]
    : more > 0
      ? [`… ${more} more denials`]
      : [];
  return ["<sandbox_violations>", ...kept, ...tail, "</sandbox_violations>"].join("\n");
}

// ---------------------------------------------------------------------------------------------
// The streams: one shared per realm, and the per-command one it falls back to
// ---------------------------------------------------------------------------------------------

/** The slice of a child process the monitor uses (a real `ChildProcess`, or a test's fake). */
export interface ViolationStreamProcess {
  pid?: number | undefined;
  stdout: NodeJS.ReadableStream | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  once(event: "close", listener: () => void): unknown;
  once(event: "error", listener: (error: Error) => void): unknown;
  /** A real child: stop it alone from holding the event loop open (the shared stream, while it waits for the next command). */
  unref?(): void;
}

/** How the monitor starts its two helpers. Replaceable for tests only. */
export interface ViolationMonitorSpawners {
  /** Start `log stream` with these arguments, as its own process group. */
  stream(args: readonly string[]): ViolationStreamProcess;
  /** Put one message in the unified log (`logger`); fire and forget. */
  canary(message: string): void;
}

const LOG_BINARY = "/usr/bin/log";
const LOGGER_BINARY = "/usr/bin/logger";

const defaultSpawners: ViolationMonitorSpawners = {
  stream(args) {
    // Through the host child floor like every other host-side helper (`getconf` in spawn.ts).
    const launch = prepareHostChildLaunch(LOG_BINARY, args);
    return spawn(launch.command, launch.args, { stdio: ["ignore", "pipe", "ignore"], detached: true });
  },
  canary(message) {
    const launch = prepareHostChildLaunch(LOGGER_BINARY, [message]);
    const child = spawn(launch.command, launch.args, { stdio: "ignore" });
    child.on("error", () => {});
  },
};

let spawners: ViolationMonitorSpawners = defaultSpawners;

/** TEST-ONLY seam: replace how the stream and the canary start. Returns the restore function. Both ends stop the shared stream. */
export function setViolationMonitorSpawnersForTest(replacement: ViolationMonitorSpawners): () => void {
  const previous = spawners;
  resetSharedViolationStream();
  spawners = replacement;
  return () => {
    resetSharedViolationStream();
    spawners = previous;
  };
}

const DIAGNOSTICD_FILTER = `NOT (eventMessage CONTAINS "mach-lookup com.apple.diagnosticd")`;

/** The `log stream` arguments for one command's tag (the per-command stream). */
export function logStreamArgsFor(tag: string, lifetimeSeconds: number): string[] {
  return [
    "stream",
    "--style",
    "ndjson",
    "--no-backtrace",
    "--timeout",
    String(Math.max(1, Math.ceil(lifetimeSeconds))),
    "--predicate",
    // diagnosticd is baseline noise that comes in storms (830 of `open -b`'s 1,257 reports): logd drops
    // it before it is ever written to the pipe.
    `(sender == "Sandbox" AND eventMessage ENDSWITH "${tag}" AND ${DIAGNOSTICD_FILTER}) OR eventMessage == "${tag}-ready"`,
  ];
}

/**
 * The shared stream's `log stream` arguments: every tag of this realm ends with `-<realmPart>`, so one
 * stream sees exactly this realm's commands' denials (each still carries its own command's full tag), and
 * `canary` is this stream's own ready echo.
 */
export function sharedLogStreamArgsFor(realmPart: string, canary: string, lifetimeSeconds: number): string[] {
  return [
    "stream",
    "--style",
    "ndjson",
    "--no-backtrace",
    "--timeout",
    String(Math.max(1, Math.ceil(lifetimeSeconds))),
    "--predicate",
    `(sender == "Sandbox" AND eventMessage ENDSWITH "-${realmPart}" AND ${DIAGNOSTICD_FILTER}) OR eventMessage == "${canary}" OR (eventMessage BEGINSWITH "${DRAIN_MARK}${TAG_PREFIX}" AND eventMessage ENDSWITH "-${realmPart}")`,
  ];
}

/** The start of a failed command's drain canary on the shared stream: `drain-<its full tag>` (`drainCanaryFor`). */
const DRAIN_MARK = "drain-";

/** The message a failed command puts in the unified log before its drain: only that command's routing sees it. */
export function drainCanaryFor(tag: string): string {
  return `${DRAIN_MARK}${tag}`;
}

/** A command's live monitor: `stop` when the command succeeded (or was interrupted), `drain` when it failed. */
export interface ViolationMonitor {
  readonly tag: string;
  /** Stop reading for this command now; report nothing. Idempotent. */
  stop(): void;
  /** Collect the trailing denials (quiet window, hard cap), stop reading for this command, and report. */
  drain(): Promise<SandboxViolationReport>;
}

/**
 * Start (or join) the stream for `tag` and resolve once it is confirmed -- or `undefined` when it cannot
 * be: no `log`, a refusal, `readyTimeoutMs` passed, or `signal` aborted. Never throws. The caller spawns
 * its command only after this resolves, and must `stop` or `drain` the monitor.
 *
 * A tag from `newSandboxViolationTag` joins this realm's SHARED stream (started, with the canary
 * handshake, if none is live or the live one would end before this command's own lifetime); any other
 * tag, a shared stream that cannot start or confirm, and the `VIOLATION_SHARED_RETRY_AFTER_MS` after
 * that, use a stream for this command alone, within what is left of the same ready budget.
 */
export async function startViolationMonitor(
  tag: string,
  opts: { lifetimeSeconds: number; readyTimeoutMs?: number; signal?: AbortSignal },
): Promise<ViolationMonitor | undefined> {
  if (!TAG_SHAPE.test(tag) || opts.signal?.aborted) return undefined;
  const budget = opts.readyTimeoutMs ?? VIOLATION_STREAM_READY_TIMEOUT_MS;
  if (sharedConfig.enabled && tag.endsWith(`-${REALM_PART}`) && Date.now() >= sharedRetryAt) {
    const started = performance.now();
    const joined = await joinSharedStream(tag, opts.lifetimeSeconds, budget, opts.signal);
    if (joined !== "fallback") return joined;
    const remaining = Math.floor(budget - (performance.now() - started));
    if (remaining <= 0 || opts.signal?.aborted) return undefined;
    return startCommandStream(tag, { ...opts, readyTimeoutMs: remaining });
  }
  return startCommandStream(tag, opts);
}

// ---------------------------------------------------------------------------------------------
// The shared stream
// ---------------------------------------------------------------------------------------------

/** How long the shared stream waits for the next sandboxed command after the last one ended, then stops. */
export const VIOLATION_SHARED_IDLE_MS = 30_000;
/** The shared stream's own `--timeout` (or a longer command's own lifetime): what bounds it if this process dies. */
export const VIOLATION_SHARED_LIFETIME_SECONDS = 300;
/** After a shared stream could not start or confirm, commands use their own stream for this long. */
export const VIOLATION_SHARED_RETRY_AFTER_MS = 60_000;

let sharedConfig = { enabled: true, idleMs: VIOLATION_SHARED_IDLE_MS, lifetimeSeconds: VIOLATION_SHARED_LIFETIME_SECONDS };
/** The stream new commands join; an older one may still serve the commands it already has (retired). */
let currentShared: SharedStream | undefined;
const liveShared = new Set<SharedStream>();
let sharedRetryAt = 0;
let exitHookInstalled = false;

/**
 * Stop this realm's shared streams now (the session is over: an embedded session's Worker calls this before it
 * reports its exit, so no idle stream is left in its process-group list). A later sandboxed command starts a new one.
 */
export function stopSharedViolationStreams(): void {
  resetSharedViolationStream();
}

/** Stop every shared stream of this realm and forget a failed start (the test seams' reset). */
function resetSharedViolationStream(): void {
  for (const stream of [...liveShared]) stream.kill();
  currentShared = undefined;
  sharedRetryAt = 0;
}

/**
 * TEST-ONLY seam: turn the shared stream off (every command uses its own, as before it existed) or shorten
 * its idle window and lifetime. Stops any live shared stream now and again on restore.
 */
export function configureSharedViolationStreamForTest(overrides: { enabled?: boolean; idleMs?: number; lifetimeSeconds?: number }): () => void {
  const previous = sharedConfig;
  resetSharedViolationStream();
  sharedConfig = { ...sharedConfig, ...overrides };
  return () => {
    resetSharedViolationStream();
    sharedConfig = previous;
  };
}

interface Subscriber {
  readonly collector: SandboxViolationCollector;
  /** Bytes of this command's own lines read so far (`VIOLATION_READ_MAX_BYTES` is per command). */
  bytes: number;
  /** Its read cap passed: nothing more is read for it, and its report says so. */
  cut: boolean;
  onActivity?: (() => void) | undefined;
  onClosed?: (() => void) | undefined;
  /** Its drain canary came back on the stream: its drain starts the quiet window and cap now. */
  onDrainEcho?: (() => void) | undefined;
}

type ReadyOutcome = "ready" | "timeout" | "aborted" | "closed";

class SharedStream {
  closed = false;
  killed = false;
  ready = false;
  /** No new command joins it; it stops once the commands it has are done. */
  retired = false;
  /** When its own `--timeout` ends it, counted from before the spawn (so never later than the real end). */
  readonly endsAt: number;
  readonly subscribers = new Map<string, Subscriber>();
  private pending = "";
  private canaryTimer: ReturnType<typeof setInterval> | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private releaseGroup: () => void;
  private readonly readyWaiters = new Set<(ok: boolean) => void>();

  constructor(
    private readonly proc: ViolationStreamProcess,
    private readonly canary: string,
    lifetimeSeconds: number,
    startedAt: number,
  ) {
    this.endsAt = startedAt + lifetimeSeconds * 1000;
    liveShared.add(this);
    // WS-24's ledger: an embedded session's host SIGKILLs this group if the Worker dies first.
    this.releaseGroup = proc.pid !== undefined ? trackProcessGroup(proc.pid, "command") : () => {};
    proc.once("close", () => this.markClosed());
    proc.once("error", () => this.markClosed());
    // Between commands the stream must not keep a one-shot process alive: the process's exit stops it (below).
    proc.unref?.();
    const stdout = proc.stdout;
    if (stdout === null) {
      this.kill();
      this.markClosed();
      return;
    }
    (stdout as { unref?: () => void }).unref?.();
    stdout.setEncoding("utf8");
    stdout.on("data", (chunk: string) => this.read(chunk));
    stdout.on("error", () => {});
  }

  kill(): void {
    this.stopCanary();
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    this.retired = true;
    if (currentShared === this) currentShared = undefined;
    if (this.killed) return;
    this.killed = true;
    try {
      this.proc.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }

  private markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    this.retired = true;
    if (currentShared === this) currentShared = undefined;
    liveShared.delete(this);
    this.stopCanary();
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    this.releaseGroup();
    this.releaseGroup = () => {};
    for (const waiter of [...this.readyWaiters]) waiter(false);
    for (const subscriber of [...this.subscribers.values()]) subscriber.onClosed?.();
  }

  private stopCanary(): void {
    if (this.canaryTimer !== undefined) clearInterval(this.canaryTimer);
    this.canaryTimer = undefined;
  }

  private sendCanary = (): void => {
    try {
      spawners.canary(this.canary);
    } catch {
      /* the next tick tries again; the ready timeout bounds it */
    }
  };

  private read(chunk: string): void {
    if (this.killed) return;
    // The first output (the stream's header) means `log` is up: start the canary, and re-send it until the stream
    // echoes one -- that echo, not the header, is the proof the subscription is live.
    if (this.canaryTimer === undefined && !this.ready) {
      this.sendCanary();
      this.canaryTimer = setInterval(this.sendCanary, VIOLATION_CANARY_INTERVAL_MS);
    }
    this.pending += chunk;
    let newline: number;
    while ((newline = this.pending.indexOf("\n")) !== -1) {
      const line = this.pending.slice(0, newline);
      this.pending = this.pending.slice(newline + 1);
      this.handleLine(line);
      if (this.killed) return;
    }
    // A unified-log line is far smaller than this; a "line" that is not is not one, and the stream is not trusted further.
    if (this.pending.length > VIOLATION_READ_MAX_BYTES) this.kill();
  }

  private handleLine(line: string): void {
    if (!line.startsWith("{")) return;
    // Whose line it is, before parsing it: a line of no live command (a finished command's left-behind process) is dropped unread.
    let tag: string | undefined;
    let subscriber: Subscriber | undefined;
    for (const [candidate, entry] of this.subscribers) {
      if (line.includes(candidate)) {
        tag = candidate;
        subscriber = entry;
        break;
      }
    }
    if (subscriber === undefined && (this.ready || !line.includes(this.canary))) return;
    let message: unknown;
    try {
      message = (JSON.parse(line) as { eventMessage?: unknown }).eventMessage;
    } catch {
      return;
    }
    if (typeof message !== "string") return;
    if (message === this.canary) {
      if (!this.ready) {
        this.ready = true;
        this.stopCanary();
        for (const waiter of [...this.readyWaiters]) waiter(true);
      }
      return;
    }
    if (subscriber === undefined || tag === undefined || subscriber.cut) return;
    if (message === drainCanaryFor(tag)) {
      subscriber.onDrainEcho?.();
      return;
    }
    subscriber.bytes += Buffer.byteLength(line, "utf8") + 1;
    if (subscriber.bytes > VIOLATION_READ_MAX_BYTES) {
      // This command read all it may: its report says so; the stream takes no new command and stops once the others are done.
      subscriber.collector.markTruncated();
      subscriber.cut = true;
      this.retired = true;
      if (currentShared === this) currentShared = undefined;
      subscriber.onActivity?.();
      this.leave(tag);
      return;
    }
    if (subscriber.collector.add(message)) subscriber.onActivity?.();
  }

  join(tag: string): Subscriber {
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    const subscriber: Subscriber = { collector: new SandboxViolationCollector(tag), bytes: 0, cut: false };
    this.subscribers.set(tag, subscriber);
    return subscriber;
  }

  /** `tag`'s command reads no more. The last one out starts the idle window (or stops a retired stream now). */
  leave(tag: string): void {
    this.subscribers.delete(tag);
    if (this.subscribers.size > 0 || this.closed) return;
    if (this.retired || Date.now() >= this.endsAt) return this.kill();
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.kill(), sharedConfig.idleMs);
    (this.idleTimer as { unref?: () => void }).unref?.();
  }

  whenReady(timeoutMs: number, signal: AbortSignal | undefined): Promise<ReadyOutcome> {
    if (this.ready) return Promise.resolve("ready");
    if (this.closed) return Promise.resolve("closed");
    if (signal?.aborted) return Promise.resolve("aborted");
    return new Promise<ReadyOutcome>((resolve) => {
      const settle = (outcome: ReadyOutcome) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        this.readyWaiters.delete(waiter);
        resolve(outcome);
      };
      const timer = setTimeout(() => settle("timeout"), timeoutMs);
      const abort = () => settle("aborted");
      const waiter = (ok: boolean) => settle(ok ? "ready" : "closed");
      signal?.addEventListener("abort", abort, { once: true });
      this.readyWaiters.add(waiter);
    });
  }
}

function startSharedStream(lifetimeSeconds: number): SharedStream | undefined {
  const canary = `${TAG_PREFIX}${randomBytes(8).toString("hex")}-ready`;
  const lifetime = Math.max(Math.ceil(lifetimeSeconds), sharedConfig.lifetimeSeconds);
  const startedAt = Date.now();
  let proc: ViolationStreamProcess;
  try {
    proc = spawners.stream(sharedLogStreamArgsFor(REALM_PART, canary, lifetime));
  } catch {
    return undefined;
  }
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    // This process ending (a one-shot run, an embedded session's Worker exit) stops its streams with it; a kill
    // that skips this is what `--timeout` and the ledger are for.
    process.once("exit", () => {
      for (const stream of [...liveShared]) stream.kill();
    });
  }
  const stream = new SharedStream(proc, canary, lifetime, startedAt);
  return stream.closed ? undefined : stream;
}

async function joinSharedStream(tag: string, lifetimeSeconds: number, budgetMs: number, signal: AbortSignal | undefined): Promise<ViolationMonitor | undefined | "fallback"> {
  let stream = currentShared;
  // A stream that would end before this command could (its own `--timeout`) takes no new command: a fresh one does.
  if (stream !== undefined && (stream.closed || stream.retired || stream.endsAt - Date.now() < lifetimeSeconds * 1000)) {
    stream.retired = true;
    if (stream.subscribers.size === 0) stream.kill();
    currentShared = stream = undefined;
  }
  if (stream === undefined) {
    stream = startSharedStream(lifetimeSeconds);
    if (stream === undefined) {
      sharedRetryAt = Date.now() + VIOLATION_SHARED_RETRY_AFTER_MS;
      return "fallback";
    }
    currentShared = stream;
  }
  const subscriber = stream.join(tag);
  const outcome = await stream.whenReady(budgetMs, signal);
  if (outcome === "ready" && !stream.closed) return sharedMonitor(stream, tag, subscriber);
  stream.leave(tag);
  if (outcome === "aborted") return undefined;
  if (!stream.ready) {
    // It never confirmed: it is not used again, and the next commands use their own streams for a while.
    stream.kill();
    sharedRetryAt = Date.now() + VIOLATION_SHARED_RETRY_AFTER_MS;
  }
  return "fallback";
}

function sharedMonitor(stream: SharedStream, tag: string, subscriber: Subscriber): ViolationMonitor {
  let left = false;
  const leave = () => {
    if (left) return;
    left = true;
    subscriber.onActivity = undefined;
    subscriber.onClosed = undefined;
    stream.leave(tag);
  };
  let draining: Promise<SandboxViolationReport> | undefined;
  return {
    tag,
    stop: leave,
    drain() {
      draining ??= new Promise<SandboxViolationReport>((resolve) => {
        let quiet: ReturnType<typeof setTimeout> | undefined;
        let cap: ReturnType<typeof setTimeout> | undefined;
        let resend: ReturnType<typeof setInterval> | undefined;
        let echoWait: ReturnType<typeof setTimeout> | undefined;
        const stopBarrier = () => {
          if (resend !== undefined) clearInterval(resend);
          if (echoWait !== undefined) clearTimeout(echoWait);
          resend = echoWait = undefined;
          subscriber.onDrainEcho = undefined;
        };
        const done = () => {
          stopBarrier();
          if (quiet !== undefined) clearTimeout(quiet);
          if (cap !== undefined) clearTimeout(cap);
          leave();
          resolve(subscriber.collector.report());
        };
        if (left || stream.closed || subscriber.cut) return done();
        const arm = () => {
          if (quiet !== undefined) clearTimeout(quiet);
          quiet = setTimeout(done, VIOLATION_DRAIN_QUIET_MS);
        };
        // The quiet window and cap, as a command's own stream had them, from the canary's echo on.
        const quietDrain = () => {
          stopBarrier();
          cap = setTimeout(done, VIOLATION_DRAIN_CAP_MS);
          subscriber.onActivity = () => (subscriber.cut ? done() : arm());
          arm();
        };
        // THE DRAIN CANARY: a failed command logs its own canary after it ended and waits for it to come back on the
        // stream before draining. Re-sent like the start canary; if it has not come back in
        // `VIOLATION_DRAIN_ECHO_TIMEOUT_MS`, the drain goes on as it would have without it.
        const canary = drainCanaryFor(tag);
        const send = () => {
          try {
            spawners.canary(canary);
          } catch {
            /* the next tick tries again; the budget bounds it */
          }
        };
        subscriber.onActivity = () => {
          if (subscriber.cut) done();
        };
        subscriber.onClosed = done;
        subscriber.onDrainEcho = quietDrain;
        echoWait = setTimeout(quietDrain, VIOLATION_DRAIN_ECHO_TIMEOUT_MS);
        send();
        resend = setInterval(send, VIOLATION_CANARY_INTERVAL_MS);
      });
      return draining;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The per-command stream (a tag of no realm, or the fallback)
// ---------------------------------------------------------------------------------------------

async function startCommandStream(
  tag: string,
  opts: { lifetimeSeconds: number; readyTimeoutMs?: number; signal?: AbortSignal },
): Promise<ViolationMonitor | undefined> {
  if (opts.signal?.aborted) return undefined;
  const canaryMessage = `${tag}-ready`;
  let proc: ViolationStreamProcess;
  try {
    proc = spawners.stream(logStreamArgsFor(tag, opts.lifetimeSeconds));
  } catch {
    return undefined;
  }
  // WS-24's ledger: an embedded session's host SIGKILLs this group if the Worker dies first.
  let releaseGroup = proc.pid !== undefined ? trackProcessGroup(proc.pid, "command") : () => {};
  const collector = new SandboxViolationCollector(tag);
  let closed = false;
  let killed = false;
  let ready = false;
  let bytes = 0;
  let pending = "";
  let canaryTimer: ReturnType<typeof setInterval> | undefined;
  let onReady: (() => void) | undefined;
  let onActivity: (() => void) | undefined;
  let onClosed: (() => void) | undefined;

  const kill = () => {
    if (canaryTimer !== undefined) clearInterval(canaryTimer);
    canaryTimer = undefined;
    if (killed) return;
    killed = true;
    try {
      proc.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  };
  const markClosed = () => {
    if (closed) return;
    closed = true;
    if (canaryTimer !== undefined) clearInterval(canaryTimer);
    canaryTimer = undefined;
    releaseGroup();
    releaseGroup = () => {};
    onClosed?.();
  };
  proc.once("close", markClosed);
  proc.once("error", markClosed);

  const sendCanary = () => {
    try {
      spawners.canary(canaryMessage);
    } catch {
      /* the next tick tries again; the ready timeout bounds it */
    }
  };
  const handleLine = (line: string) => {
    if (!line.startsWith("{")) return;
    let message: unknown;
    try {
      message = (JSON.parse(line) as { eventMessage?: unknown }).eventMessage;
    } catch {
      return;
    }
    if (typeof message !== "string") return;
    if (message === canaryMessage) {
      if (!ready) {
        ready = true;
        if (canaryTimer !== undefined) clearInterval(canaryTimer);
        canaryTimer = undefined;
        onReady?.();
      }
      return;
    }
    if (collector.add(message)) onActivity?.();
  };

  const stdout = proc.stdout;
  if (stdout === null) {
    kill();
    markClosed();
    return undefined;
  }
  stdout.setEncoding("utf8");
  stdout.on("data", (chunk: string) => {
    if (killed) return;
    // The first output (the stream's header) means `log` is up: start the canary, and re-send it until
    // the stream echoes one -- that echo, not the header, is the proof the subscription is live.
    if (canaryTimer === undefined && !ready) {
      sendCanary();
      canaryTimer = setInterval(sendCanary, VIOLATION_CANARY_INTERVAL_MS);
    }
    bytes += Buffer.byteLength(chunk, "utf8");
    if (bytes > VIOLATION_READ_MAX_BYTES) {
      collector.markTruncated();
      kill();
      onActivity?.();
      return;
    }
    pending += chunk;
    let newline: number;
    while ((newline = pending.indexOf("\n")) !== -1) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      handleLine(line);
    }
  });
  stdout.on("error", () => {});

  const confirmed = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => settle(false), opts.readyTimeoutMs ?? VIOLATION_STREAM_READY_TIMEOUT_MS);
    const abort = () => settle(false);
    opts.signal?.addEventListener("abort", abort, { once: true });
    function settle(ok: boolean) {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", abort);
      onReady = undefined;
      onClosed = undefined;
      resolve(ok);
    }
    onReady = () => settle(true);
    onClosed = () => settle(false);
    if (ready) settle(true);
    else if (closed) settle(false);
  });
  if (!confirmed) {
    kill();
    return undefined;
  }

  let draining: Promise<SandboxViolationReport> | undefined;
  return {
    tag,
    stop: kill,
    drain() {
      draining ??= new Promise<SandboxViolationReport>((resolve) => {
        let quiet: ReturnType<typeof setTimeout> | undefined;
        let cap: ReturnType<typeof setTimeout> | undefined;
        const done = () => {
          if (quiet !== undefined) clearTimeout(quiet);
          if (cap !== undefined) clearTimeout(cap);
          onActivity = undefined;
          onClosed = undefined;
          kill();
          resolve(collector.report());
        };
        if (closed || killed) return done();
        const arm = () => {
          if (quiet !== undefined) clearTimeout(quiet);
          quiet = setTimeout(done, VIOLATION_DRAIN_QUIET_MS);
        };
        cap = setTimeout(done, VIOLATION_DRAIN_CAP_MS);
        onActivity = () => (killed ? done() : arm());
        onClosed = done;
        arm();
      });
      return draining;
    },
  };
}
