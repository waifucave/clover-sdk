// WinterCompatibilitySessionStore — the filesystem-backed SessionStore (WS-05 §6): the single
// implementation Winter v2 and the official branch consume identically.
//
// Layout (WS-05 §6):
//   { projectKey, sessionId }                    -> <home>/projects/<projectKey>/<sessionId>.jsonl
//   { ..., subpath: "subagents/agent-X" }        -> <home>/projects/<projectKey>/<sessionId>/subagents/agent-X.jsonl (+ .meta.json)
// Siblings of the main jsonl: <sessionId>.lock (writer lease), <sessionId>.summary.json (folded
// summary sidecar), <sessionId>.jsonl.tail-quarantine (repaired-away partial tails).
//
// The writer lease is per (projectKey, sessionId) ONLY — never per-subpath (WS-05 §13): a subagent
// append competes for the SAME lease as its parent session's main transcript. See leases.ts.
import {
  mkdirSync,
  lstatSync,
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  openSync,
  fsyncSync,
  fstatSync,
  readSync,
  closeSync,
  renameSync,
  rmSync,
  ftruncateSync,
  constants as fsConstants,
  realpathSync,
} from "node:fs";
import type { Dirent } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

// T7 F6 (fix-wave): WinterStoreLeaseError is NOT used by name in this file's own body — it is only
// re-exported below (a separate `export ... from` binding, which needs no import of its own) — so
// importing it here too was dead weight (TS6133). isPidAlive/readLeaseInfo are new imports for the
// lease-aware tail repair below (Ruling P1-S).
import { acquireLease, isLeaseHolderAlive, isLeaseOwnedByCurrentProcess, readLeaseInfo, releaseLease, writeAllSync, WinterStoreError, type LeaseIdentityOptions } from "./leases.ts";

export { WinterStoreError, WinterStoreLeaseError } from "./leases.ts";

// ---- WS-03 §10 pinned SessionStore type family (authored here per Controller Ruling P1-O — the
// type does not exist as code anywhere upstream of this task; Task 10 relocates store+type into
// the sdk package). Names cross-checked against
// packages/conformance/compat/anthropic/0.3.250/exports.json: SessionKey, SessionStore,
// SessionStoreEntry, SessionSummaryEntry are all present there as bare names (kind: "type"), with
// no field-level detail in that names-only snapshot — WS-03 §10's spec text is the only shape
// authority available, and this mirrors it exactly (same field names, same optionality). No
// divergence between the two sources was found for these four names.

export type SessionKey = { projectKey: string; sessionId: string; subpath?: string };

export type SessionStoreEntry = { type: string; uuid?: string; timestamp?: string; [key: string]: unknown };

// NOT pinned by WS-03 §10 or exports.json beyond the bare name "SessionSummaryEntry" — WS-05 §14
// places titles/tags/summaries semantics in the DIALECT layer's conformance corpus, not this
// store's 13-case suite, and no spec text pins concrete fields. This is a deliberately minimal,
// mechanical shape (just enough for listSessionSummaries to be real and testable now): folded
// purely from entry COUNT/TYPE/TIMESTAMP on every append, never interpreting entry semantics.
// Recorded as an explicit Open question in task-7-report.md rather than silently invented.
//
// Task 8 EXTENDS this (never removes the mechanical fields above) with the dialect writer's
// Winter-private producer/dialect metadata (WS-05 §5.4, narrowed to what P1 needs — the full
// TranscriptDialectRecord shape there is later-task scope). Delivered via DIALECT_RECORD_ENTRY_TYPE
// below, never a transcript line; optional because a summary folded before Task 8 (or any plain,
// non-dialect append) may not carry them.
//
// Task 9 extends it again with `projectDirName` — Ruling P1-N's persisted half (WS-05 §3.2): the
// resolved (WINTER_PROJECT_DIR_NAME-overridden, or default) directory name this session is actually
// stored under, so a later resume prefers this recorded value over a fresh env resolution rather
// than guessing from the CURRENT environment (dialect.ts's resolveEngineSession).
//
// Task 10 extends it once more with `name`/`tags` — WS-03 §3.1's own words: "metadata (name, tags)
// is application-facing storage API, not an implementation artifact." Written by the standalone
// session-management API's renameSession/tagSession (../sessions.ts) via mergeSessionMetadata
// below; first-classed here (rather than left to the `[key: string]: unknown` index signature)
// following the exact precedent Tasks 8/9 set for their own sidecar extensions.
export type SessionSummaryEntry = {
  sessionId: string;
  entryCount: number;
  mtime: number;
  lastEntryType?: string;
  lastTimestamp?: string;
  producerRuntime?: "claude-agent" | "winter-agent";
  producerEngineVersion?: string;
  dialectFamily?: "claude-code-jsonl";
  projectDirName?: string;
  name?: string;
  tags?: string[];
  /** The jsonl's byte length the mechanical fields were computed from (see "The summary sidecar is written at most once per flush"). Absent in a summary written before it existed. */
  coveredBytes?: number;
  /** The `entryCount` written with `coveredBytes`. A writer that does not know the field (an older runtime) moves `entryCount` and not this, which tells a reader the coverage no longer holds. */
  coveredEntries?: number;
  [key: string]: unknown;
};

// Task 8: a reserved SessionStoreEntry.type recognized by append() alongside "agent_metadata" —
// its fields are folded into the summary sidecar (see writePendingSummary) and it is NEVER written to the
// jsonl or returned by load(). dialect.ts (packages/runtime/src/store/dialect.ts) is the only
// intended producer; exported so it never hand-copies the string.
export const DIALECT_RECORD_ENTRY_TYPE = "winter_dialect_record";

/**
 * The provider-state sidecar's filename suffix (P6 R6-7): `<sessionId>.provider-state.jsonl`.
 *
 * DECLARED HERE, imported by the runtime -- one declaration, and this is the package that can own it:
 * the sdk cannot import the runtime (WS-02 §3's dependency inversion), and `delete()` below must
 * name the file to remove it. The runtime owns the RECORD SEMANTICS (`store/provider-state.ts`: the
 * envelope, the write-ahead ordering, the chain); this package owns the sidecar's LIFECYCLE at the
 * path level, because that is where the deletion transaction lives.
 */
export const PROVIDER_STATE_FILE_SUFFIX = ".provider-state.jsonl";
/** What the runtime itself keeps beside a session (its permission journal, its durable approvals, its auto-mode counters): it goes with the session. */
export const RUNTIME_SIDECAR_SUFFIXES = [".permission-journal.jsonl", ".approvals.jsonl", ".auto-state.json"] as const;
/** A file kept beside a transcript whose name also ends in `.jsonl`: never a transcript of its own. */
function isSidecarJsonl(name: string): boolean {
  return name.endsWith(PROVIDER_STATE_FILE_SUFFIX) || RUNTIME_SIDECAR_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

// WS-03 §10 pins this as EXACTLY these six members — Task 9 fix-round 1 (MAJOR finding) reverted an
// earlier `listProjectKeys?()` addition here after review: exports.json's lack of field-level detail
// for SessionStore is not license to widen the pinned surface, only silence about it. The
// project-enumeration capability resume.ts's findResumeTarget needs for WS-05 §7's "then every other
// project" fallback stays SOLELY on the concrete WinterCompatibilitySessionStore class below
// (see its own listProjectKeys method) — resume.ts accesses it through a local intersection type,
// never through this exported type.
export type SessionStore = {
  append(key: SessionKey, entries: SessionStoreEntry[]): Promise<void>;
  load(key: SessionKey): Promise<SessionStoreEntry[] | null>;
  listSessions?(projectKey: string): Promise<Array<{ sessionId: string; mtime: number }>>;
  listSessionSummaries?(projectKey: string): Promise<SessionSummaryEntry[]>;
  delete?(key: SessionKey): Promise<void>;
  listSubkeys?(key: { projectKey: string; sessionId: string }): Promise<string[]>;
};

// ---------------------------------------------------------------------------------------------
// Path safety. projectKey/sessionId are always a SINGLE path segment (no internal separators);
// subpath is a RELATIVE, possibly multi-segment path whose every segment must itself be safe.
// Deliberately a lenient charset (not the narrow [A-Za-z0-9-]+ temp.ts uses for ITS keys, which
// are always machine-derived): SessionKey is a consumer-facing pinned type, so over-restricting
// what a caller may pass as projectKey/sessionId/subpath would be a Winter-only divergence the
// spec never asks for. What IS rejected is exactly WS-05 §6's list: empty, absolute, "..", and
// separator-escaping (double/trailing slashes) — never a specific character set.
// ---------------------------------------------------------------------------------------------

// What makes a name NOT one plain name on Windows though it is one on Unix; the same function, with the same reasons, as the
// runtime's `paths/segment.ts` (a private copy: the sdk exports no subpath to share it from; keep the two in step).
// WIN32 ONLY: a backslash is an ordinary character in a Unix file name, and these ids are consumer-supplied (see the
// charset note above), so refusing it on Unix would change what is valid today. On win32 a name is refused when it holds
// a path separator (`\`, which also covers UNC-looking and rooted names), a colon (drive-relative `C:x`, alternate data
// streams), a character Windows forbids in a file name, ends in a dot or a space (Windows drops them), or is a reserved
// device name (`CON`, `NUL`, `COM1`..., with or without an extension, any case). `platform` is a parameter for tests.
const RESERVED_DEVICE = /^(?:CON|PRN|AUX|NUL|COM[0-9\u00b9\u00b2\u00b3]|LPT[0-9\u00b9\u00b2\u00b3]|CONIN\$|CONOUT\$)$/i;

export function levelNameProblem(value: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== "win32") return undefined;
  if (value.includes("\\") || value.includes("/")) return "must not contain a path separator on Windows";
  if (value.includes(":")) return "must not contain a colon on Windows (a drive-relative name or an alternate data stream)";
  // eslint-disable-next-line no-control-regex
  if (/[<>"|?*\u0000-\u001f]/.test(value)) return "must not contain a character Windows forbids in a file name";
  if (value.endsWith(".") || value.endsWith(" ")) return "must not end in a dot or a space (Windows drops them, so the name would mean another)";
  if (RESERVED_DEVICE.test(value.split(".")[0]!.replace(/ +$/, ""))) return "must not be a reserved Windows device name";
  return undefined;
}

export function assertSafeSingleSegment(value: string, label: string, platform: NodeJS.Platform = process.platform): void {
  if (value === "") throw new WinterStoreError(`${label} must not be empty`);
  if (value.includes("/")) throw new WinterStoreError(`${label} must not contain a path separator: ${JSON.stringify(value)}`);
  if (value === "." || value === "..") throw new WinterStoreError(`${label} must not be a traversal segment: ${JSON.stringify(value)}`);
  const windowsProblem = levelNameProblem(value, platform);
  if (windowsProblem !== undefined) throw new WinterStoreError(`${label} ${windowsProblem}: ${JSON.stringify(value)}`);
}

// The subpath stays `/`-separated on every system (it is the store's logical key); each segment is checked as a name.
export function assertSafeSubpath(value: string, platform: NodeJS.Platform = process.platform): string[] {
  if (value === "") throw new WinterStoreError("subpath must not be empty");
  if (value.startsWith("/")) throw new WinterStoreError(`subpath must not be absolute: ${JSON.stringify(value)}`);
  const segments = value.split("/");
  for (const segment of segments) {
    if (segment === "") {
      throw new WinterStoreError(`subpath must not contain empty segments (double/trailing separators): ${JSON.stringify(value)}`);
    }
    if (segment === "." || segment === "..") {
      throw new WinterStoreError(`subpath must not contain a traversal segment: ${JSON.stringify(value)}`);
    }
    const windowsProblem = levelNameProblem(segment, platform);
    if (windowsProblem !== undefined) throw new WinterStoreError(`subpath segment ${windowsProblem}: ${JSON.stringify(value)}`);
  }
  return segments;
}

function projectDir(winterHome: string, projectKey: string): string {
  return join(winterHome, "projects", projectKey);
}

// The session-level stem (no extension) — ALWAYS used for the lease/lock path, regardless of
// whether the actual read/write targets the main session or a subpath beneath it.
function sessionStem(winterHome: string, projectKey: string, sessionId: string): string {
  assertSafeSingleSegment(projectKey, "projectKey");
  assertSafeSingleSegment(sessionId, "sessionId");
  return join(projectDir(winterHome, projectKey), sessionId);
}

interface ResourceLocation {
  dirLevels: string[]; // every directory level to create/validate, top-down (append() only)
  stem: string; // the resource's own path with no extension — shared by .jsonl and .meta.json
}

function locateResource(winterHome: string, key: SessionKey): ResourceLocation {
  assertSafeSingleSegment(key.projectKey, "projectKey");
  assertSafeSingleSegment(key.sessionId, "sessionId");
  const projDir = projectDir(winterHome, key.projectKey);
  const dirLevels = [winterHome, join(winterHome, "projects"), projDir];

  if (key.subpath === undefined) {
    return { dirLevels, stem: join(projDir, key.sessionId) };
  }

  const segments = assertSafeSubpath(key.subpath);
  let current = join(projDir, key.sessionId);
  dirLevels.push(current); // the <sessionId>/ directory itself
  for (let i = 0; i < segments.length - 1; i++) {
    current = join(current, segments[i]!); // i < segments.length - 1, always in range
    dirLevels.push(current);
  }
  const stem = join(current, segments[segments.length - 1]!); // last segment is the file basename
  return { dirLevels, stem };
}

// ---------------------------------------------------------------------------------------------
// Directory security (mirrors paths/temp.ts's ensureValidatedDir posture, re-implemented here
// with WinterStoreError rather than reused: a store-surfaced failure should read as a store
// error, and the paths module's reuse contract for this task explicitly lists only
// resolveWinterHome/transcriptProjectKey/compatibilityKeys/sessionTempDir/ensureTasksDir — never
// its private directory-validation helper).
// ---------------------------------------------------------------------------------------------

// Whose is this level? Same function, same reasons, as the runtime's `paths/owner.ts` (that file says what the check protects and what
// holds on Windows, and why the owner comparison is skipped there: Node and Bun report uid 0 for every file on Windows, and
// `process.getuid` does not exist). A private copy, as the rest of this level walk is: the sdk exports no subpath to share it from.
// Here the levels are the home, its `projects/` folder and the project and session folders under it; on Windows the home is
// under `%USERPROFILE%` by default, and the symlink check below still holds (lstat sees a planted junction or link).
// `platform` is a parameter so the Windows branch is tested on any system.
export function levelOwnedByThisUser(stat: { uid: number }, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === "win32") return true;
  return stat.uid === process.getuid!(); // POSIX: as it was. No `getuid` here is a bug to surface, never a pass.
}

function ensureSecureDir(path: string): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (err) {
    if ((err as { code?: unknown }).code !== "EEXIST") throw err;
  }
  const stat = lstatSync(path); // lstat, never stat — a symlink (dangling or not) must be caught
  if (stat.isSymbolicLink()) throw new WinterStoreError(`refusing a symlink at a level the store must own: ${path}`);
  if (!stat.isDirectory()) throw new WinterStoreError(`expected a directory, found something else at: ${path}`);
  if (!levelOwnedByThisUser(stat)) throw new WinterStoreError(`refusing a directory owned by a different uid: ${path}`);
  chmodSync(path, 0o700); // idempotent self-heal, umask-proof
}

// Write-path symlink hardening only (WS-05 §13: "never follow ... a symlink outside the owned
// session tree"). A followed READ symlink yields unparseable garbage — a contained, non-harmful
// failure — so load()/summary/meta reads deliberately stay plain readFileSync (matching the
// brief's scope; not swept here). A followed WRITE symlink could corrupt an arbitrary file the
// process can write to, which is the real risk, so every open that can MODIFY through a
// pre-existing path uses O_NOFOLLOW. Lock creation/steal and the meta/summary sidecars already
// avoid this a different way (O_EXCL / write-temp+rename never follow the destination), so this
// flag set is only needed for direct-append and truncate-in-place opens.
const APPEND_FLAGS = fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW;
const RW_EXISTING_FLAGS = fsConstants.O_RDWR | fsConstants.O_NOFOLLOW;

/**
 * Returns the file's byte length before and after this append (the writer holds the lease, so nothing else appends between).
 *
 * ALL OR NOTHING, and never glued. A write that fails partway (a full disk) is cut off again at once, so the file stays
 * as it was and the next append starts on its own line. Where that cut fails too, the file is left with a piece of a line
 * at its end; the next append sees it (the last byte is no newline), sets it aside and cuts it as load() does, and when
 * even that fails it refuses to write: a line put behind the piece would make one broken line of both, and that line,
 * once others follow it, keeps the whole session from opening.
 */
function appendLinesAtomically(path: string, lines: string[]): { before: number; after: number } {
  const data = Buffer.from(
    lines.map((l) => l + "\n").join(""),
    "utf8",
  );
  cutUnfinishedLine(path);
  const fd = openSync(path, APPEND_FLAGS, 0o600);
  let after: number;
  try {
    const before = fstatSync(fd).size;
    try {
      writeAllSync(fd, data);
      fsyncSync(fd);
    } catch (err) {
      try {
        ftruncateSync(fd, before);
      } catch {
        /* the next append, or the next load, cuts it */
      }
      throw err;
    }
    after = fstatSync(fd).size;
  } finally {
    closeSync(fd);
  }
  chmodSync(path, 0o600); // self-heal — a pre-existing file's mode isn't affected by the open() mode arg
  return { before: after - data.length, after };
}

/** Cuts the piece of a line an earlier failed write left at the end of `path`, keeping it in the quarantine file. Costs one one-byte read when there is none. */
function cutUnfinishedLine(path: string): void {
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (err) {
    if ((err as { code?: unknown }).code === "ENOENT") return;
    throw err;
  }
  try {
    const size = fstatSync(fd).size;
    const last = Buffer.alloc(1);
    if (size === 0 || readSync(fd, last, 0, 1, size - 1) === 0 || last[0] === NEWLINE) return;
  } finally {
    closeSync(fd);
  }
  const whole = readFileSync(path);
  const keepBytes = whole.lastIndexOf(NEWLINE) + 1;
  quarantineTornTail(path, whole.subarray(keepBytes));
  repairTruncate(path, keepBytes);
}

function quarantineTornTail(jsonlPath: string, tornRaw: Buffer): void {
  const quarantinePath = `${jsonlPath}.tail-quarantine`;
  const fd = openSync(quarantinePath, APPEND_FLAGS, 0o600); // append — preserves history across repeated incidents
  try {
    writeAllSync(fd, tornRaw);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(quarantinePath, 0o600);
}

function repairTruncate(jsonlPath: string, keepBytes: number): void {
  const fd = openSync(jsonlPath, RW_EXISTING_FLAGS);
  try {
    ftruncateSync(fd, keepBytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeJsonAtomically(path: string, value: unknown): void {
  const data = Buffer.from(JSON.stringify(value), "utf8");
  const tmpPath = `${path}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const fd = openSync(tmpPath, "wx", 0o600); // fresh unique name — never a pre-existing symlink target
  try {
    writeAllSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmpPath, path); // rename() replaces whatever dirent sits at `path` without following it
  chmodSync(path, 0o600);
}

function readJsonIfExists<T>(path: string): T | null {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    // A directory under the sidecar's name holds no sidecar: absent, like the corrupt one below.
    if (code === "ENOENT" || code === "EISDIR") return null;
    throw err;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    // A corrupt auxiliary sidecar (summary/metadata) is auxiliary data, not the source of truth
    // (the jsonl is) — WS-03 §11's "session-store failures are auxiliary, not fatal" posture:
    // treat as absent rather than blocking the caller on data that was never load-bearing.
    return null;
  }
}

function currentSize(path: string): number {
  try {
    return statSync(path).size;
  } catch (err) {
    if ((err as { code?: unknown }).code === "ENOENT") return 0;
    throw err;
  }
}

function rmIfExists(path: string): void {
  try {
    rmSync(path);
  } catch (err) {
    if ((err as { code?: unknown }).code !== "ENOENT") throw err;
  }
}

// ---------------------------------------------------------------------------------------------
// Tail repair (WS-05 §13): a partial final line (no trailing "\n", OR newline-terminated but
// unparseable) is corruption requiring bounded repair — earlier valid entries are never dropped.
// Byte-precise (works over a Buffer, not a decoded string) so multi-byte UTF-8 content in an
// entry never shifts a truncation offset. Scoped to the FINAL line only, matching WS-05 §13's own
// "a partial final line" wording — a corrupt line elsewhere in the file is a different, out-of-
// scope failure mode this store does not attempt to self-heal.
// ---------------------------------------------------------------------------------------------

const NEWLINE = 0x0a;

interface TailRepairResult {
  entries: SessionStoreEntry[];
  torn: { raw: Buffer; keepBytes: number } | null;
}

function isParseableJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Takes a bare `null` out of a message's content, and out of its tool results' content: it holds nothing, and a message is not refused for it. */
function dropNullBlocks(message: unknown): void {
  if (typeof message !== "object" || message === null) return;
  const holder = message as { content?: unknown };
  if (!Array.isArray(holder.content)) return;
  if (holder.content.includes(null)) holder.content = holder.content.filter((block: unknown) => block !== null);
  for (const block of holder.content as unknown[]) dropNullBlocks(block);
}

function decodeCompleteLines(buf: Buffer, jsonlPath: string): SessionStoreEntry[] {
  if (buf.length === 0) return [];
  // Callers only ever pass a byte range starting at the file's first byte and ending exactly at a
  // validated newline, so this always ends in "\n" — the trailing "" from the final split is a
  // guaranteed artifact, not data.
  const lines = buf.toString("utf8").split("\n");
  lines.pop();
  const entries: SessionStoreEntry[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.length === 0) continue; // a blank line holds no entry (scanJsonl counts none for it either)
    let entry: SessionStoreEntry | null;
    try {
      entry = JSON.parse(line) as SessionStoreEntry | null;
    } catch (err) {
      throw new WinterStoreError(`session transcript ${jsonlPath} has a line that is not JSON at line ${i + 1}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (entry === null) throw new WinterStoreError(`session transcript ${jsonlPath} has a line that holds no entry (null) at line ${i + 1}`);
    dropNullBlocks(entry.message);
    entries.push(entry);
  }
  return entries;
}

function parseWithTailRepair(buf: Buffer, jsonlPath: string): TailRepairResult {
  if (buf.length === 0) return { entries: [], torn: null };

  const endsWithNewline = buf[buf.length - 1] === NEWLINE;

  if (endsWithNewline) {
    const searchEnd = buf.length - 2; // last index to search AT OR BEFORE, excluding the final byte
    const prevNL = searchEnd < 0 ? -1 : buf.lastIndexOf(NEWLINE, searchEnd);
    const lastLineStart = prevNL + 1;
    const lastLine = buf.subarray(lastLineStart, buf.length - 1).toString("utf8");
    if (isParseableJson(lastLine)) {
      return { entries: decodeCompleteLines(buf, jsonlPath), torn: null };
    }
    const keepBytes = lastLineStart;
    const tornRaw = Buffer.from(buf.subarray(lastLineStart));
    return { entries: decodeCompleteLines(buf.subarray(0, keepBytes), jsonlPath), torn: { raw: tornRaw, keepBytes } };
  }

  // No trailing newline at all — the final line was never terminated.
  const lastNL = buf.lastIndexOf(NEWLINE);
  const keepBytes = lastNL + 1; // 0 when lastNL === -1 (the WHOLE file is one torn line)
  const tornRaw = Buffer.from(buf.subarray(keepBytes));
  return { entries: decodeCompleteLines(buf.subarray(0, keepBytes), jsonlPath), torn: { raw: tornRaw, keepBytes } };
}

// Whole-branch review Important 1 / Ruling P1-S: true iff `lockPath` names a DIFFERENT process
// that is still alive. Same-pid is NEVER "foreign" (T7's re-entry rule, leases.ts's own
// acquireLease semantics) — a process's own in-flight append is not something ITS OWN read should
// ever defer to, only another process's. No lock file, an unparseable one, or a lease whose pid has
// genuinely exited are all "no live foreign holder" — the same absent/stale reading leases.ts
// itself already gives them.
function hasLiveForeignLeaseHolder(lockPath: string, opts: LeaseIdentityOptions): boolean {
  const lease = readLeaseInfo(lockPath);
  if (process.platform === "linux" && lease === null && existsSync(lockPath)) return true;
  return lease !== null && !isLeaseOwnedByCurrentProcess(lease, opts) && isLeaseHolderAlive(lease, opts);
}

// Collects every resource STEM under `dir` — a stem counts as present via EITHER its `.jsonl` or
// its `.meta.json` sidecar (a metadata-only subagent, per load()'s same fallback, has no jsonl at
// all yet is still a real, readable subkey — WS-05 §6 requires listSubkeys() for P4 materialization
// even for exactly that case). `out` is a Set so a subpath with BOTH files is reported once.
function walkResourceStems(dir: string, prefix: string, out: Set<string>): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as { code?: unknown }).code === "ENOENT") return;
    throw err;
  }
  for (const dirent of entries) {
    const relPath = prefix === "" ? dirent.name : `${prefix}/${dirent.name}`;
    if (dirent.isDirectory()) {
      walkResourceStems(join(dir, dirent.name), relPath, out);
    } else if (dirent.isFile() && isSidecarJsonl(dirent.name)) {
      continue;
    } else if (dirent.isFile() && dirent.name.endsWith(".jsonl")) {
      out.add(relPath.slice(0, -".jsonl".length));
    } else if (dirent.isFile() && dirent.name.endsWith(".meta.json")) {
      out.add(relPath.slice(0, -".meta.json".length));
    }
  }
}

// ---------------------------------------------------------------------------------------------
// The summary sidecar is written at most once per flush, not on every append.
//
// The jsonl is the source of truth and keeps its fsync on every append. The summary's MECHANICAL fields
// (entryCount, lastEntryType, lastTimestamp, mtime) are derived from it, so the store keeps them in
// memory between flushes and writes the sidecar when: the dialect fields change (and on this store's
// first append to the session, so a session always has a summary with its producer and identity from
// its first entry on); the writer flushes (a turn's end, through TranscriptWriter.flush); the lease is
// released; metadata is merged; or anything reads a summary through this store.
//
// `coveredBytes` and `coveredEntries` (added; an older reader ignores them) are the jsonl's byte length
// the mechanical fields were computed from and the entryCount written with it. The coverage holds only
// while `entryCount` still equals `coveredEntries`: an older runtime's per-append fold moves the count
// and carries the coverage along untouched, and then a reader counts the whole jsonl again. A reader that finds the jsonl at another length (a crash between an append and the
// next flush, or a writer mid-turn in another process) recomputes the mechanical fields from the jsonl
// instead of trusting them, from `coveredBytes` on when the file only grew. A summary without the field
// (written before this change) is trusted as it always was: its writer folded it on every append.
//
// Fold rule, unchanged: `...previous` first (so name/tags and anything else survive), then the dialect
// fields, then the mechanical fields LAST and unconditionally. `lastTimestamp` moves only when the last
// entry of a batch has one; the writer sends one entry per batch, so the per-line recompute below gives
// the same answer.
// ---------------------------------------------------------------------------------------------

interface PendingSummary {
  sessionId: string;
  jsonlPath: string;
  /** jsonl length before the first append not yet in the sidecar. */
  baseBytes: number;
  /** jsonl length after the last append. */
  endBytes: number;
  count: number;
  lastEntryType?: string;
  lastTimestamp?: string;
  dialectExtra?: Record<string, unknown>;
  /** Something else (another store instance of this process, which the lease lets in) appended between this store's appends: the flush recounts from the jsonl. */
  interleaved?: boolean;
}

/** The coverage a summary records, when it still holds (see above); `undefined` for a summary without it or one an older writer has moved on. */
function coverageOf(summary: Partial<SessionSummaryEntry>): number | undefined {
  if (typeof summary.coveredBytes !== "number" || typeof summary.coveredEntries !== "number") return undefined;
  return summary.coveredEntries === (summary.entryCount ?? 0) ? summary.coveredBytes : undefined;
}

interface MechanicalFold {
  count: number;
  lastEntryType?: string;
  lastTimestamp?: string;
}

/** Folds the complete, parseable lines of `jsonlPath` from byte `from` to its end. A torn final line is not counted (load() drops it too). */
function scanJsonl(jsonlPath: string, from: number): { fold: MechanicalFold; size: number; mtimeMs: number } | null {
  let fd: number;
  try {
    fd = openSync(jsonlPath, "r");
  } catch (err) {
    if ((err as { code?: unknown }).code === "ENOENT") return null;
    throw err;
  }
  try {
    const st = fstatSync(fd);
    const size = st.size;
    const fold: MechanicalFold = { count: 0 };
    if (from >= size) return { fold, size, mtimeMs: st.mtimeMs };
    const buf = Buffer.alloc(size - from);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, from + got);
      if (n === 0) break;
      got += n;
    }
    const text = buf.subarray(0, got).toString("utf8");
    const lines = text.split("\n");
    lines.pop(); // the part after the last newline: empty, or a torn line
    for (const line of lines) {
      if (line.length === 0) continue;
      let entry: SessionStoreEntry | null;
      try {
        entry = JSON.parse(line) as SessionStoreEntry | null;
      } catch {
        continue;
      }
      if (entry === null) continue; // holds no entry; load() names it
      fold.count += 1;
      fold.lastEntryType = entry.type;
      if (entry.timestamp !== undefined) fold.lastTimestamp = entry.timestamp;
    }
    return { fold, size, mtimeMs: st.mtimeMs };
  } finally {
    closeSync(fd);
  }
}

/** The mechanical fields of `summary` made true for the jsonl as it is on disk now, or `summary` itself when they already are (or it predates `coveredBytes`). Never writes. */
function reconcileSummary(summary: SessionSummaryEntry, jsonlPath: string): SessionSummaryEntry {
  if (typeof summary.coveredBytes !== "number") return summary; // written before the field existed: trusted as before
  const covered = coverageOf(summary) ?? -1; // a coverage an older writer moved on: recount everything
  let size: number;
  try {
    size = statSync(jsonlPath).size;
  } catch (err) {
    if ((err as { code?: unknown }).code === "ENOENT") return summary;
    throw err;
  }
  if (size === covered) return summary;
  const grew = covered >= 0 && size > covered;
  const scanned = scanJsonl(jsonlPath, grew ? covered : 0);
  if (scanned === null) return summary;
  const { fold } = scanned;
  return {
    ...summary,
    entryCount: (grew ? (summary.entryCount ?? 0) : 0) + fold.count,
    ...(fold.lastEntryType !== undefined ? { lastEntryType: fold.lastEntryType } : {}),
    ...(fold.lastTimestamp !== undefined ? { lastTimestamp: fold.lastTimestamp } : {}),
    coveredBytes: scanned.size,
    coveredEntries: (grew ? (summary.entryCount ?? 0) : 0) + fold.count,
    mtime: Math.max(summary.mtime ?? 0, scanned.mtimeMs),
  };
}

/** Writes `pending` into the sidecar at `summaryPath` by read-modify-write (the caller holds the lease). */
function writePendingSummary(summaryPath: string, pending: PendingSummary): void {
  const previous = readJsonIfExists<Partial<SessionSummaryEntry>>(summaryPath);
  const mechanical: Partial<SessionSummaryEntry> = {};
  const coverage = previous === null ? undefined : coverageOf(previous);
  const consistent =
    pending.interleaved !== true &&
    (previous === null ? pending.baseBytes === 0 : typeof previous.coveredBytes === "number" ? coverage === pending.baseBytes : true); // no field: a summary folded per append, trusted as before
  let coveredBytes = pending.endBytes;
  if (consistent) {
    if (pending.count > 0) {
      mechanical.entryCount = (previous?.entryCount ?? 0) + pending.count;
      if (pending.lastEntryType !== undefined) mechanical.lastEntryType = pending.lastEntryType;
      if (pending.lastTimestamp !== undefined) mechanical.lastTimestamp = pending.lastTimestamp;
    }
  } else {
    // The sidecar does not cover the jsonl up to where this store's appends began (a crash before an
    // earlier flush, or a deleted/corrupt sidecar): recompute from the jsonl itself.
    const grew = coverage !== undefined && coverage <= pending.baseBytes;
    const scanned = scanJsonl(pending.jsonlPath, grew ? coverage : 0);
    if (scanned !== null) coveredBytes = scanned.size;
    if (scanned !== null && (scanned.fold.count > 0 || !grew)) {
      mechanical.entryCount = (grew ? (previous!.entryCount ?? 0) : 0) + scanned.fold.count;
      if (scanned.fold.lastEntryType !== undefined) mechanical.lastEntryType = scanned.fold.lastEntryType;
      if (scanned.fold.lastTimestamp !== undefined) mechanical.lastTimestamp = scanned.fold.lastTimestamp;
    }
  }
  // `dialectExtra`'s values are runtime-arbitrary (Record<string, unknown>), hence the cast, as before.
  const updated = {
    ...(previous ?? {}),
    ...pending.dialectExtra,
    sessionId: pending.sessionId,
    ...mechanical,
    coveredBytes,
    coveredEntries: mechanical.entryCount ?? previous?.entryCount ?? 0,
    mtime: Date.now(),
  } as SessionSummaryEntry;
  writeJsonAtomically(summaryPath, updated);
}

export interface SessionStoreAuthority {
  sessionId: string;
  assertAccess(sessionId?: string): void;
  runOperation<T>(sessionId: string, operation: () => T): T;
}

export class WinterCompatibilitySessionStore implements SessionStore {
  private readonly winterHome: string;

  private readonly leaseIdentity: LeaseIdentityOptions;
  /** Trusted constructor dependency, never a RuntimeConfig/SDK option or store file. */
  private readonly sessionAuthority: SessionStoreAuthority | undefined;
  /** Main-key summaries whose mechanical fields this store has not written yet, by summary path. */
  private readonly pendingSummaries = new Map<string, PendingSummary>();
  /** The dialect fields this store last wrote into each summary, serialized; a change is written at once. */
  private readonly writtenDialect = new Map<string, string>();

  constructor(opts: { winterHome: string; leaseIdentity?: LeaseIdentityOptions; sessionAuthority?: SessionStoreAuthority }) {
    this.winterHome = opts.winterHome;
    this.leaseIdentity = { ...opts.leaseIdentity };
    this.sessionAuthority = opts.sessionAuthority === undefined ? undefined : { ...opts.sessionAuthority };
  }

  /** Existing durable neighbours use this trusted lifetime seam, keeping their own formats/I/O.
   * A scoped operation binds the exact store root and session before any read/write or cached
   * state access. Async operations retain admission until settlement; release cannot race them. */
  runOwnedDurableOperation<T>(winterHome: string, key: SessionKey, operation: () => T): T {
    if (!this.sessionAuthority) return operation();
    this.sessionAuthority.assertAccess(key.sessionId);
    if (realpathSync(winterHome) !== this.winterHome) throw new WinterStoreError("durable state root does not match its protected store");
    locateResource(this.winterHome, key);
    return this.sessionAuthority.runOperation(key.sessionId, operation);
  }

  // Fix round 1 (reviewer #2, minor): LOAD-BEARING INVARIANT, stated once here and mirrored at
  // `releaseSessionLease` below and in `leases.ts`'s own module header. From `acquireLease` through
  // the last synchronous fs write (`appendLinesAtomically`/`writeJsonAtomically`/`writeSummaryNow`), this
  // method's body contains NO `await` at all -- every one of those calls is a plain synchronous fs
  // operation. JS's run-to-completion semantics are what make that matter: once this synchronous
  // stretch starts, nothing else queued on THIS PROCESS's event loop (a same-process
  // `releaseSessionLease` call included) can interleave until it returns, so a release can never
  // land in the middle of a claim-then-write. This is NOT an accident of "it happens to work
  // today" -- it is the entire safety property, and it holds ONLY as long as this stretch stays
  // `await`-free. If a future change ever needs an `await` between `acquireLease` and the last
  // write here, it needs an EXPLICIT in-process lock (a mutex/queue) around this method and
  // `releaseSessionLease` together -- the implicit run-to-completion guarantee stops covering it
  // the instant a real async gap opens.
  async append(key: SessionKey, entries: SessionStoreEntry[]): Promise<void> {
    // T7 F6 (fix-wave, API-consistency note): deliberately returns BEFORE locateResource's own
    // key-shape validation below — an empty batch never calls it, so append(malformedKey, []) does
    // NOT throw the way append(malformedKey, [oneEntry]) would. This is intentional, not an
    // oversight: "true no-op" means true no-op, including no validation side effect, for a call
    // that by definition touches nothing (no directory created, no lease taken, no bytes written) —
    // matching this method's own test ("append(key, []) creates nothing on disk"). A caller that
    // needs a malformed key rejected regardless of batch size should pass a real entry.
    if (entries.length === 0) return;
    this.sessionAuthority?.assertAccess(key.sessionId);

    const { dirLevels, stem } = locateResource(this.winterHome, key);
    for (const level of dirLevels) ensureSecureDir(level);

    // Exclusive writer lease, scoped to (projectKey, sessionId) ONLY — never per-subpath.
    const lockPath = `${sessionStem(this.winterHome, key.projectKey, key.sessionId)}.lock`;
    acquireLease(lockPath, this.leaseIdentity);
    chmodSync(lockPath, 0o600);

    const jsonlPath = `${stem}.jsonl`;
    const metaPath = `${stem}.meta.json`;

    // agent_metadata envelopes are partitioned OUT of the native jsonl stream (WS-05 §6): only
    // the latest one survives, written atomically to the .meta.json sidecar; load() re-synthesizes
    // it after native entries. Task 8's DIALECT_RECORD_ENTRY_TYPE is partitioned the same way, but
    // never written anywhere on its own — its fields (minus the `type` discriminator) are folded
    // into the summary sidecar below instead (WS-05 §5.2: Winter-private metadata is never a
    // transcript line). Every other entry is a normal native jsonl line.
    const nativeEntries: SessionStoreEntry[] = [];
    let latestMetadata: SessionStoreEntry | undefined;
    let dialectExtra: Record<string, unknown> | undefined;
    for (const e of entries) {
      if (e.type === "agent_metadata") {
        latestMetadata = e;
      } else if (e.type === DIALECT_RECORD_ENTRY_TYPE) {
        const { type: _type, ...fields } = e;
        dialectExtra = fields;
      } else {
        nativeEntries.push(e);
      }
    }

    let appended: { before: number; after: number } | undefined;
    if (nativeEntries.length > 0) {
      appended = appendLinesAtomically(jsonlPath, nativeEntries.map((e) => JSON.stringify(e)));
    }
    if (latestMetadata !== undefined) {
      writeJsonAtomically(metaPath, latestMetadata);
    }
    // Summary folding (mechanical fields AND the dialect record) is main-key only — a subpath key
    // (a subagent transcript) has no summary sidecar of its own (WS-05 §6), so a dialect-record
    // entry sent on a subpath key is partitioned out of its jsonl above and then silently dropped
    // here, same as it would be for any other summary-only metadata on a subkey.
    if (key.subpath === undefined && (nativeEntries.length > 0 || dialectExtra !== undefined)) {
      const summaryPath = `${sessionStem(this.winterHome, key.projectKey, key.sessionId)}.summary.json`;
      let pending = this.pendingSummaries.get(summaryPath);
      if (pending === undefined) {
        const size = appended?.before ?? currentSize(jsonlPath);
        pending = { sessionId: key.sessionId, jsonlPath, baseBytes: size, endBytes: size, count: 0 };
        this.pendingSummaries.set(summaryPath, pending);
      }
      if (appended !== undefined) {
        if (appended.before !== pending.endBytes) pending.interleaved = true;
        const lastEntry = nativeEntries[nativeEntries.length - 1]!;
        pending.count += nativeEntries.length;
        pending.endBytes = appended.after;
        pending.lastEntryType = lastEntry.type;
        if (lastEntry.timestamp !== undefined) pending.lastTimestamp = lastEntry.timestamp;
      }
      let dialectChanged = false;
      if (dialectExtra !== undefined) {
        pending.dialectExtra = dialectExtra;
        dialectChanged = this.writtenDialect.get(summaryPath) !== JSON.stringify(dialectExtra);
      }
      // Written at once when the dialect fields change (including this store's first append to the
      // session) or when there is no summary on disk yet; otherwise at the next flush.
      if (dialectChanged || !existsSync(summaryPath)) this.writeSummaryNow(summaryPath);
    }
  }

  /** Writes one pending summary (the lease is held by the caller's path) and forgets it. */
  private writeSummaryNow(summaryPath: string): void {
    const pending = this.pendingSummaries.get(summaryPath);
    if (pending === undefined) return;
    this.pendingSummaries.delete(summaryPath);
    writePendingSummary(summaryPath, pending);
    if (pending.dialectExtra !== undefined) this.writtenDialect.set(summaryPath, JSON.stringify(pending.dialectExtra));
  }

  /**
   * Writes this store's pending summary for `key`'s session (or for every session, without a key)
   * under the session's writer lease. The writer calls it at a turn's end; release, merge and every
   * summary read through this store call it too. A no-op when nothing is pending. Not part of the
   * pinned `SessionStore` type.
   */
  async flushSessionSummary(key?: { projectKey: string; sessionId: string }): Promise<void> {
    if (key === undefined) {
      let first: unknown;
      for (const [summaryPath, pending] of [...this.pendingSummaries]) {
        try {
          this.flushPendingUnderLease(summaryPath, pending.sessionId);
        } catch (err) {
          first ??= err;
        }
      }
      if (first !== undefined) throw first;
      return;
    }
    this.sessionAuthority?.assertAccess(key.sessionId);
    const summaryPath = `${sessionStem(this.winterHome, key.projectKey, key.sessionId)}.summary.json`;
    this.flushPendingUnderLease(summaryPath, key.sessionId);
  }

  private flushPendingUnderLease(summaryPath: string, _sessionId: string): void {
    if (!this.pendingSummaries.has(summaryPath)) return;
    const lockPath = `${summaryPath.slice(0, -".summary.json".length)}.lock`;
    try {
      acquireLease(lockPath, this.leaseIdentity);
    } catch (err) {
      // Another live writer holds the session now: what is pending is no longer this store's to write
      // (the jsonl is on disk; a reader recomputes the counts from it).
      this.pendingSummaries.delete(summaryPath);
      throw err;
    }
    this.writeSummaryNow(summaryPath);
  }

  async load(key: SessionKey): Promise<SessionStoreEntry[] | null> {
    this.sessionAuthority?.assertAccess(key.sessionId);
    const { stem } = locateResource(this.winterHome, key); // validates the key even for a pure read
    const jsonlPath = `${stem}.jsonl`;
    const metaPath = `${stem}.meta.json`;

    let raw: Buffer | null;
    try {
      raw = readFileSync(jsonlPath);
    } catch (err) {
      if ((err as { code?: unknown }).code !== "ENOENT") throw err;
      raw = null;
    }

    if (raw === null) {
      // No native jsonl at all — but the key may still be KNOWN via a metadata-only append (a
      // subagent registered via its agent_metadata envelope before ever producing native output:
      // append() never creates a jsonl for a metadata-only batch). Only a sidecar with no jsonl
      // ever existing distinguishes this from a truly unknown key, which stays null.
      const meta = readJsonIfExists<SessionStoreEntry>(metaPath);
      return meta === null ? null : [meta];
    }

    const { entries, torn } = parseWithTailRepair(raw, jsonlPath);
    if (torn !== null) {
      // Whole-branch review Important 1 / Ruling P1-S: a torn tail does not necessarily mean crash
      // corruption — it can just as well be a LIVE writer's own append() caught mid-flight, between
      // its O_APPEND write landing and THIS read's readFileSync above (Task 9's resume/continue can
      // run a read concurrently with another process still appending to the very same session; the
      // original WS-05 §13 tail-repair contract was authored assuming the writer was already gone).
      // Quarantining/truncating in that case would mutate a live writer's file out from under it —
      // its NEXT O_APPEND lands past a truncation point this reader invented, and the quarantine
      // copy captures a fragment the writer was never actually finished writing. The session-level
      // lock (never per-subpath — matching append()'s own lease scope below) is the only signal
      // available here that isn't itself racy: a DIFFERENT, still-live pid means defer entirely
      // (repair happens later — either the real owner's own next append naturally extends past the
      // "torn" point, leaving nothing left to repair, or a later read finds the holder genuinely
      // gone and repairs normally); a dead or absent holder repairs exactly as before. `entries`
      // itself is unaffected either way — parseWithTailRepair already computed the complete-lines-
      // only value above regardless of what happens to the on-disk file next.
      const lockPath = `${sessionStem(this.winterHome, key.projectKey, key.sessionId)}.lock`;
      if (!hasLiveForeignLeaseHolder(lockPath, this.leaseIdentity)) {
        quarantineTornTail(jsonlPath, torn.raw);
        repairTruncate(jsonlPath, torn.keepBytes);
      }
    }

    const meta = readJsonIfExists<SessionStoreEntry>(metaPath);
    if (meta !== null) entries.push(meta); // re-synthesized AFTER native entries

    return entries;
  }

  async listSessions(projectKey: string): Promise<Array<{ sessionId: string; mtime: number }>> {
    this.sessionAuthority?.assertAccess();
    assertSafeSingleSegment(projectKey, "projectKey");
    const dir = projectDir(this.winterHome, projectKey);
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (err) {
      if ((err as { code?: unknown }).code === "ENOENT") return [];
      throw err;
    }
    const result: Array<{ sessionId: string; mtime: number }> = [];
    const seenSessionIds = new Set<string>();
    for (const name of names) {
      if (!name.endsWith(".jsonl") || isSidecarJsonl(name)) continue; // excludes .lock/.summary.json/.meta.json/.tail-quarantine and the bare <sessionId>/ subagent dir
      if (this.sessionAuthority && name !== `${this.sessionAuthority.sessionId}.jsonl`) continue;
      const full = join(dir, name);
      const stat = statSync(full);
      if (!stat.isFile()) continue;
      const sessionId = name.slice(0, -".jsonl".length);
      seenSessionIds.add(sessionId);
      result.push({ sessionId, mtime: stat.mtimeMs });
    }
    // T7 F2 (fix-wave): a metadata-only MAIN-key session (append() called with ONLY an
    // agent_metadata entry, under a plain — not subpath — key: no native entry ever created a
    // jsonl for it) is loadable via load()'s own fallback to the .meta.json sidecar, and WS-05 §6
    // requires exactly that same "readable before it has ever produced native output" guarantee
    // 885f7fe already gave the ANALOGOUS subpath surface (load()/listSubkeys, for a subagent that
    // registers before producing output) — this extends the identical fix to the MAIN-key listing
    // surface, which 885f7fe's fix did not touch. Order-independent w.r.t. readdirSync (no
    // guaranteed name ordering): a .jsonl for the same sessionId, seen either before or after this
    // second pass, always wins over its .meta.json — a session with both is never double-counted.
    for (const name of names) {
      if (!name.endsWith(".meta.json")) continue;
      if (this.sessionAuthority && name !== `${this.sessionAuthority.sessionId}.meta.json`) continue;
      const sessionId = name.slice(0, -".meta.json".length);
      if (seenSessionIds.has(sessionId)) continue;
      const full = join(dir, name);
      const stat = statSync(full);
      if (!stat.isFile()) continue;
      seenSessionIds.add(sessionId);
      result.push({ sessionId, mtime: stat.mtimeMs });
    }
    return result;
  }

  async listSessionSummaries(projectKey: string): Promise<SessionSummaryEntry[]> {
    this.sessionAuthority?.assertAccess();
    assertSafeSingleSegment(projectKey, "projectKey");
    const dir = projectDir(this.winterHome, projectKey);
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (err) {
      if ((err as { code?: unknown }).code === "ENOENT") return [];
      throw err;
    }
    const result: SessionSummaryEntry[] = [];
    for (const name of names) {
      if (!name.endsWith(".summary.json")) continue;
      if (this.sessionAuthority && name !== `${this.sessionAuthority.sessionId}.summary.json`) continue;
      const summaryPath = join(dir, name);
      this.flushPendingQuietly(summaryPath);
      const parsed = readJsonIfExists<SessionSummaryEntry>(summaryPath);
      if (this.sessionAuthority && parsed !== null && parsed.sessionId !== this.sessionAuthority.sessionId) continue;
      if (parsed !== null) result.push(reconcileSummary(parsed, `${summaryPath.slice(0, -".summary.json".length)}.jsonl`));
    }
    return result;
  }

  async delete(key: SessionKey): Promise<void> {
    this.sessionAuthority?.assertAccess(key.sessionId);
    const { stem } = locateResource(this.winterHome, key);
    if (key.subpath === undefined) {
      // The explicit product deletion transaction (WS-05 §6): the ONLY place a cascade happens —
      // removes the flat main jsonl, every sidecar, AND the whole nested subagent tree (if any).
      //
      // "EVERY SIDECAR" INCLUDES THE PROVIDER-STATE ONE, and it did not until P6 T3's re-review found
      // it missing. That file is the single sink for opaque provider state — `encrypted_content`,
      // thinking signatures, `thoughtSignature` — the state the whole provider architecture exists to
      // keep out of model-readable storage. Surviving an explicit product deletion is the one outcome
      // it must never have, and the comment above already promised it did not.
      // rmSync's recursive removal is inherently symlink-safe (WS-05 §13): it unlinks a symlink it
      // encounters rather than following it, so a planted symlink inside the tree can never cause
      // deletion of anything outside the owned session directory.
      // Nothing pending may write the summary back after the session is gone.
      this.pendingSummaries.delete(`${stem}.summary.json`);
      this.writtenDialect.delete(`${stem}.summary.json`);
      rmIfExists(`${stem}.jsonl`);
      rmIfExists(`${stem}.jsonl.tail-quarantine`);
      rmIfExists(`${stem}.lock`);
      rmIfExists(`${stem}.summary.json`);
      rmIfExists(`${stem}.meta.json`);
      rmIfExists(`${stem}${PROVIDER_STATE_FILE_SUFFIX}`);
      for (const suffix of RUNTIME_SIDECAR_SUFFIXES) rmIfExists(`${stem}${suffix}`);
      // The <sessionId>/ subagent directory, if present — which carries each child's OWN sidecar
      // (`subagents/agent-<id>.provider-state.jsonl`), so the recursive removal covers those.
      rmSync(stem, { recursive: true, force: true });
    } else {
      // Targeted deletion of just one subkey resource — no cascade beyond it. The subkey's own
      // provider-state sidecar is part of THAT resource, not of anything beyond it, so it goes too:
      // leaving it would strand opaque state whose transcript no longer exists.
      rmIfExists(`${stem}.jsonl`);
      rmIfExists(`${stem}.jsonl.tail-quarantine`);
      rmIfExists(`${stem}.meta.json`);
      rmIfExists(`${stem}${PROVIDER_STATE_FILE_SUFFIX}`);
    }
  }

  async listSubkeys(key: { projectKey: string; sessionId: string }): Promise<string[]> {
    this.sessionAuthority?.assertAccess(key.sessionId);
    const sessionDir = sessionStem(this.winterHome, key.projectKey, key.sessionId); // no extension = the directory itself
    const results = new Set<string>();
    walkResourceStems(sessionDir, "", results);
    return [...results];
  }

  // Task 9, Winter-only extension — deliberately NOT part of the exported SessionStore type (see
  // its own comment above; fix-round 1 reverted an earlier attempt to declare it there). Lives ONLY
  // here, on the concrete class — a real TS class is free to carry members beyond what an interface
  // it implements requires, so `this instanceof WinterCompatibilitySessionStore` callers (main.ts,
  // testing.ts, resume.ts's local intersection cast) can still reach it while `store: SessionStore`
  // parameters correctly see only the pinned six. Every top-level directory directly under
  // <winterHome>/projects/, i.e. every known projectKey. No mtime/sort guarantee, matching
  // listSessions' own "order not guaranteed" contract.
  async listProjectKeys(): Promise<string[]> {
    this.sessionAuthority?.assertAccess();
    const dir = join(this.winterHome, "projects");
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as { code?: unknown }).code === "ENOENT") return [];
      throw err;
    }
    return entries.filter((e) => e.isDirectory()).map((e) => e.name);
  }

  // Task 10, Winter-only extension — same posture as listProjectKeys above: deliberately NOT part
  // of the exported SessionStore type (WS-03 §10 pins exactly six members), lives ONLY on the
  // concrete class. A minimal store addition (flagged in task-10-report.md) so the standalone
  // session-management API's renameSession/tagSession (../sessions.ts) can merge caller-supplied
  // metadata into the summary sidecar under the SAME writer lease + atomic-write discipline
  // append()/writePendingSummary already use for that exact file — rather than a second,
  // independently-implemented read-modify-write in a different module racing the real one.
  // Lease-guarded (unlike a bare read+writeJsonAtomically) because writePendingSummary's own read-modify-
  // write only ever runs already inside append()'s held lease — an unleased merge here could lose
  // an update raced against a live engine session actively appending to the same summary file.
  // `patch`'s own conditional keys naturally implement "only touch the field being set" (an
  // omitted field spreads nothing, leaving `...previous`'s value for it untouched) — callers pass
  // exactly one of `name`/`tags` per call today, but this merges any combination correctly.
  /**
   * ONE session's folded summary, read by its own path.
   *
   * Phase 6 Task 3 (review round 2, M2). `listSessionSummaries` reads and parses EVERY
   * `*.summary.json` in the project directory, which is O(#sessions) -- fine for enumerating a picker,
   * wrong for the one question a RESUME asks about ITSELF ("did this session record a provider
   * identity?"), which a busy project would pay for on every resume.
   *
   * Deliberately NOT part of the exported `SessionStore` type -- same posture as `listProjectKeys`/
   * `mergeSessionMetadata`/`claimWriterLease` above: WS-03 §10 pins that surface as exactly its six
   * members, and a caller reaches this through a LOCAL intersection type instead. `null` for a session
   * with no summary yet, which is indistinguishable from one that never existed and is the honest
   * answer to both.
   */
  /**
   * P6 fix wave (the public `forkSession()` door): copies a session's provider-state sidecar onto a
   * FORK. Winter-only, on the concrete class like `readSessionSummary`, and generic by design -- the
   * sdk cannot import the runtime's record codec (WS-02 §3), so this is a LINE rewrite: every parseable
   * record is re-owned to the fork's `sessionId` and given a FRESH `uuid` (the store's idempotency key;
   * two sessions sharing record uuids would collide into one upserted row) while its `anchorUuid` stays
   * -- `forkSessionByKey` keeps entry uuids, which is exactly what makes the copied anchors meaningful.
   * An unparseable line (a torn tail) is skipped, never fatal; a source with no sidecar copies nothing.
   * Written with the same 0600 / O_APPEND / O_NOFOLLOW / fsync posture the transcript gets. Returns the
   * number of records copied.
   */
  async copyProviderStateForFork(src: SessionKey, dest: SessionKey): Promise<number> {
    this.sessionAuthority?.assertAccess(src.sessionId);
    this.sessionAuthority?.assertAccess(dest.sessionId);
    const { stem: srcStem } = locateResource(this.winterHome, src);
    const { stem: destStem, dirLevels } = locateResource(this.winterHome, dest);
    let raw: string;
    try {
      raw = readFileSync(`${srcStem}${PROVIDER_STATE_FILE_SUFFIX}`, "utf8");
    } catch (err) {
      if ((err as { code?: unknown }).code === "ENOENT") return 0;
      throw err;
    }
    const lines: string[] = [];
    for (const line of raw.split("\n")) {
      if (line.length === 0) continue;
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof record !== "object" || record === null || Array.isArray(record)) continue;
      lines.push(JSON.stringify({ ...(record as Record<string, unknown>), uuid: randomUUID(), sessionId: dest.sessionId }));
    }
    if (lines.length === 0) return 0;
    for (const level of dirLevels) ensureSecureDir(level);
    appendLinesAtomically(`${destStem}${PROVIDER_STATE_FILE_SUFFIX}`, lines);
    return lines.length;
  }

  async readSessionSummary(key: { projectKey: string; sessionId: string }): Promise<SessionSummaryEntry | null> {
    this.sessionAuthority?.assertAccess(key.sessionId);
    assertSafeSingleSegment(key.projectKey, "projectKey");
    assertSafeSingleSegment(key.sessionId, "sessionId");
    const stem = sessionStem(this.winterHome, key.projectKey, key.sessionId);
    this.flushPendingQuietly(`${stem}.summary.json`);
    const parsed = readJsonIfExists<SessionSummaryEntry>(`${stem}.summary.json`);
    return parsed === null ? null : reconcileSummary(parsed, `${stem}.jsonl`);
  }

  /** A read flushes what this store has pending first; a failure there leaves the read to recompute from the jsonl. */
  private flushPendingQuietly(summaryPath: string): void {
    const pending = this.pendingSummaries.get(summaryPath);
    if (pending === undefined) return;
    try {
      this.flushPendingUnderLease(summaryPath, pending.sessionId);
    } catch {
      /* the jsonl stays the truth; reconcileSummary recomputes */
    }
  }

  async mergeSessionMetadata(key: { projectKey: string; sessionId: string }, patch: { name?: string; tags?: string[] }): Promise<void> {
    this.sessionAuthority?.assertAccess(key.sessionId);
    const stem = sessionStem(this.winterHome, key.projectKey, key.sessionId);
    const lockPath = `${stem}.lock`;
    acquireLease(lockPath, this.leaseIdentity);
    chmodSync(lockPath, 0o600);

    const summaryPath = `${stem}.summary.json`;
    this.writeSummaryNow(summaryPath); // what this store has pending goes in first; the lease is held
    const previous = readJsonIfExists<Partial<SessionSummaryEntry>>(summaryPath) ?? {};
    const updated = {
      ...previous,
      ...patch,
      sessionId: key.sessionId,
      mtime: Date.now(),
    } as SessionSummaryEntry;
    writeJsonAtomically(summaryPath, updated);
  }

  // Fix-wave, Ruling P1-S — same posture as listProjectKeys/mergeSessionMetadata above:
  // deliberately NOT part of the exported SessionStore type, lives ONLY on the concrete class.
  // Claims (or, same-pid, re-verifies — leases.ts's own re-entry rule) the writer lease for `key`
  // WITHOUT appending anything — dialect.ts's resolveEngineSession calls this on a resolved
  // continue/resume/fork target BEFORE reading back its transcript, so a session another LIVE
  // process already holds fails typed here and pre-init, rather than sailing through resolution and
  // only discovering the conflict on its first append deep inside the turn loop — which
  // engine.ts's own "store failures are auxiliary, never turn-fatal" posture (WS-03 §11) SWALLOWS
  // silently, the exact "successful-looking run that persists nothing" state this method exists to
  // prevent. Mirrors append()'s own opening sequence (ensure every directory level, then acquire)
  // exactly, so a resume target's already-existing directories are a no-op self-heal, never a
  // special case.
  async acquireSessionLease(key: { projectKey: string; sessionId: string }): Promise<void> {
    this.sessionAuthority?.assertAccess(key.sessionId);
    const { dirLevels } = locateResource(this.winterHome, key);
    for (const level of dirLevels) ensureSecureDir(level);
    const lockPath = `${sessionStem(this.winterHome, key.projectKey, key.sessionId)}.lock`;
    acquireLease(lockPath, this.leaseIdentity);
    chmodSync(lockPath, 0o600);
  }

  /** Whether THIS process holds the writer lease for `key` right now. Reads only; never takes, renews or releases it. */
  holdsSessionLease(key: { projectKey: string; sessionId: string }): boolean {
    this.sessionAuthority?.assertAccess(key.sessionId);
    const held = readLeaseInfo(`${sessionStem(this.winterHome, key.projectKey, key.sessionId)}.lock`);
    return held !== null && isLeaseOwnedByCurrentProcess(held, this.leaseIdentity);
  }

  /**
   * Phase 10b Lane S, S8 (W18-5): releases the writer lease `acquireSessionLease`/`append`'s own
   * opening sequence took, but ONLY when THIS pid holds it -- `leases.ts`'s own `releaseLease` is
   * the entire safety property, reproduced here just for the routing: same-pid, idempotent, never
   * another pid's lease. The router calls this for a WINTER destination, after its own write-ahead
   * producer record lands and BEFORE `confirmInit` -- so the daemon's pid writes NOTHING to the
   * canonical transcript once the winter child holds the lease (W18-5's own ordering constraint).
   *
   * Deliberately NOT part of the exported `SessionStore` type (same posture as
   * `acquireSessionLease` immediately above) -- lives only on this concrete class.
   *
   * Fix round 1 (reviewer #2, minor): the OTHER half of `append`'s own load-bearing invariant
   * (see that method's own header comment). This method's body is synchronous too (`releaseLease`
   * is a single plain fs call, no `await`), so a `releaseSessionLease` call and a same-process
   * `append` call can never interleave mid-way -- whichever one the event loop runs next, it runs
   * to completion before the other can start. That is what makes "release between two appends"
   * safe without any lock object anywhere in this class: JS's run-to-completion is the lock, for as
   * long as neither method's synchronous stretch grows an `await`.
   */
  async releaseSessionLease(key: { projectKey: string; sessionId: string }): Promise<boolean> {
    this.sessionAuthority?.assertAccess(key.sessionId);
    const stem = sessionStem(this.winterHome, key.projectKey, key.sessionId);
    const lockPath = `${stem}.lock`;
    // The summary this store still has pending is written while the lease is still its own.
    const summaryPath = `${stem}.summary.json`;
    const held = readLeaseInfo(lockPath);
    try {
      if (held !== null && isLeaseOwnedByCurrentProcess(held, this.leaseIdentity)) this.writeSummaryNow(summaryPath);
    } catch {
      /* auxiliary: the jsonl is on disk and a reader recomputes the counts from it; the release goes on */
    }
    this.pendingSummaries.delete(summaryPath);
    this.writtenDialect.delete(summaryPath);
    return releaseLease(lockPath, this.leaseIdentity);
  }
}
