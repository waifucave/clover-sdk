// The whole `apply_patch` algorithm, over an injected file system (`PatchIo`), so one code path serves the local
// no-follow writer (impl/apply-patch.ts) and any other place a host can read, write and remove files (another
// computer's, an in-memory one in a test).
//
// Order of work, as in Codex (owner, 2026-12-15: "do it like codex"; no staged temp files):
//   1. AUTHORIZE: the host's door judges every path the patch touches, each under the identity of the file tool that
//      would touch it alone (`patchTouches`). Nothing is read or written yet.
//   2. CHECK every operation against the files as they are now: every target read, every new text worked out, the
//      read rules asked. Any failure here, and two operations on one file, end the call with NOTHING changed.
//   3. WRITE file by file, in patch order, each re-read and compared with what the check saw just before it is
//      written. A failure stops there: files already changed stay changed, and the error names them and the one
//      that failed.
import { resolve as resolvePathDefault } from "node:path";
import { type PatchOp, PatchMatchError, PatchSyntaxError, applyChunks, parsePatch } from "./apply-patch-format.ts";
import { splitSourceLines } from "./apply-patch-lines.ts";
import { computeLineDiff, type DiffLine } from "./line-diff.ts";

/** What a patch touches, under the file tool whose identity judges it. A move touches both of its paths. */
export interface PatchTouch {
  /** Absolute, resolved against the session's folder, whitespace trimmed (as Write and Edit do). */
  path: string;
  /** The tool that would touch this path alone: its rules, hooks and cards are the ones that apply. */
  as: "Write" | "Edit";
  role: "add" | "delete" | "update" | "move-from" | "move-to";
  /** The patch's own path text, as the model wrote it. */
  written: string;
  /** 1-based line of the header in the patch text. */
  patchLine: number;
}

type ResolvePath = (cwd: string, path: string) => string;

/** The touches of a parsed patch, in patch order. */
export function patchTouches(ops: readonly PatchOp[], cwd: string, resolvePath: ResolvePath = resolvePathDefault): PatchTouch[] {
  const out: PatchTouch[] = [];
  const at = (p: string) => resolvePath(cwd, p.trim());
  for (const op of ops) {
    if (op.kind === "add") out.push({ path: at(op.path), as: "Write", role: "add", written: op.path, patchLine: op.patchLine });
    else if (op.kind === "delete") out.push({ path: at(op.path), as: "Edit", role: "delete", written: op.path, patchLine: op.patchLine });
    else {
      const moves = op.moveTo !== undefined && at(op.moveTo) !== at(op.path);
      out.push({ path: at(op.path), as: "Edit", role: moves ? "move-from" : "update", written: op.path, patchLine: op.patchLine });
      if (moves) out.push({ path: at(op.moveTo!), as: "Write", role: "move-to", written: op.moveTo!, patchLine: op.patchLine });
    }
  }
  return out;
}

/** One file as the patch left it. For a move, `path` is the new path. */
export interface ApplyPatchFile {
  path: string;
  type: "add" | "update" | "delete" | "move";
  movedFrom?: string;
  /** What the person's diff shows for this file: the lines that changed. */
  diff: DiffLine[];
  /** 0.0.80: the file had changed on disk since the model last saw it: its changed lines (read-ladder.ts). */
  note?: string;
}

export interface ApplyPatchResult {
  /** Every path the patch wrote or removed, in patch order (a move lists its new path). Absolute. */
  changed: string[];
  files: ApplyPatchFile[];
}

/** `applyPatch` could not finish. `changed` and `files` hold what WAS written before it stopped (empty unless `stage` is "write"). */
export class ApplyPatchError extends Error {
  readonly stage: "refused" | "parse" | "check" | "write";
  readonly changed: string[];
  readonly files: ApplyPatchFile[];
  /** The path being written when a write failed. */
  readonly failed: string | undefined;
  constructor(stage: ApplyPatchError["stage"], message: string, done: ApplyPatchResult = { changed: [], files: [] }, failed?: string) {
    super(message);
    this.name = "ApplyPatchError";
    this.stage = stage;
    this.changed = done.changed;
    this.files = done.files;
    this.failed = failed;
  }
}

/** The patch text as ops. Throws `ApplyPatchError` (stage "parse") for text that is not in the format; nothing has been read. */
export function parsePatchOrRefuse(patch: string): PatchOp[] {
  try {
    return parsePatch(patch);
  } catch (err) {
    if (err instanceof PatchSyntaxError) throw new ApplyPatchError("parse", `The patch is not in the apply_patch format: ${err.message}. ${NOTHING}`);
    throw err;
  }
}

/**
 * The files the patch works on. Every method may throw; the message reaches the model. Paths are absolute.
 * A refusal (a fence, a link, a read rule) is a throw like any other failure.
 */
export interface PatchIo {
  /** Do these two real paths name the same file (case-insensitive places fold case)? Default: equal strings. */
  same?(a: string, b: string): boolean;
  /**
   * Judge `path` for the access the operation needs (the fences, the host's own rules) and describe what is there.
   * `real` names the file itself (links resolved), for the one-operation-per-file rule. `followLink`: a symbolic
   * link at the end of the path is followed (false: it is refused). Changes nothing.
   */
  inspect(path: string, how: { access: ReadonlyArray<"read" | "write">; followLink: boolean; createParents: boolean }): Promise<{ real: string; exists: boolean; kind: "file" | "directory" | "other" }>;
  /** The text of the regular file at `path`. */
  read(path: string, followLink: boolean): Promise<{ text: string; mtimeMs: number }>;
  /**
   * Write `content` to `path`, which must still hold `expected` (undefined: nothing may be there); a file that
   * changed since is refused. Folders above it are made when `createParents`. Returns the new mtime.
   */
  write(path: string, content: string, expected: string | undefined, createParents: boolean): Promise<{ mtimeMs: number }>;
  /** Remove the file at `path` (a link is refused), which must still hold `expected`. */
  remove(path: string, expected: string): Promise<void>;
  /**
   * Give the file at `from` the name `to`, where the two differ only in letter case on a place that folds case (one
   * file). Without it, such a move is refused.
   */
  renameCase?(from: string, to: string): Promise<void>;
}

/** The session's own rules about a file's text, which only the host that has the session can ask. All optional. */
export interface PatchPolicy {
  /** A whole file is about to be replaced (an added or moved-to path that exists). Return a note to show; throw to refuse. */
  overwrite?(path: string, text: string, mtimeMs: number): string | undefined;
  /** Stretches of the file's own text are about to change (none: lines are only added). Throw to refuse; return a note to show. */
  edit?(path: string, text: string, mtimeMs: number, stretches: readonly string[]): string | undefined;
  /** A file was written. `kind`: "full" when the model now knows every line, else "carryForward". */
  written?(path: string, before: string | undefined, after: string, mtimeMs: number, kind: "full" | "carryForward"): void;
}

export interface ApplyPatchOpsOptions {
  /** Relative paths in the patch resolve against this folder. */
  cwd: string;
  /** Turns a relative path into an absolute one. Default: Node's `path.resolve` (the local computer). */
  resolvePath?: ResolvePath;
  /**
   * The host's door for the paths of this patch, called once, before any file is read or written. Throw to refuse
   * (the message reaches the model; nothing is changed).
   */
  authorize?: (touches: readonly PatchTouch[]) => void | Promise<void>;
  policy?: PatchPolicy;
}

type Prepared =
  | { kind: "add"; path: string; previous: string | undefined; content: string; note: string | undefined }
  | { kind: "delete"; path: string; previous: string }
  | { kind: "update"; path: string; previous: string; content: string; note: string | undefined }
  | { kind: "move"; from: string; to: string; previous: string; destPrevious: string | undefined; content: string; note: string | undefined; caseOnly?: true };

const NOTHING = "Nothing was changed.";

function reasonOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** What the patch is, for a message: `update "a/b.ts"`, patch line 4. */
function describe(op: PatchOp): string {
  const verb = op.kind === "add" ? "add" : op.kind === "delete" ? "delete" : "update";
  return `${verb} "${op.path.trim()}", patch line ${op.patchLine}`;
}

/** Step 2 for one operation: judge the files it names and work out what it will write. No file is changed. */
async function prepare(op: PatchOp, io: PatchIo, opts: ApplyPatchOpsOptions, claimed: Array<{ real: string; patchLine: number }>): Promise<Prepared> {
  const resolvePath = opts.resolvePath ?? resolvePathDefault;
  const at = (p: string) => resolvePath(opts.cwd, p.trim());
  const claim = (path: string, real: string, patchLine: number) => {
    const same = io.same ?? ((a: string, b: string) => a === b);
    const clash = claimed.find((c) => same(c.real, real));
    if (clash !== undefined) throw new Error(`"${path}" is named by two operations of this patch (patch lines ${clash.patchLine} and ${patchLine}); put every change to one file in a single "*** Update File" operation`);
    claimed.push({ real, patchLine });
  };
  /** A path that must hold a regular file; its text. */
  const readFile = async (path: string, found: { exists: boolean; kind: "file" | "directory" | "other" }, followLink: boolean) => {
    if (!found.exists) throw new Error(`"${path}" does not exist`);
    if (found.kind === "directory") throw new Error(`"${path}" is a directory, not a file`);
    if (found.kind !== "file") throw new Error(`"${path}" is not a regular file`);
    return io.read(path, followLink);
  };
  /** The session's rule for a path that already holds a file this patch will replace whole. */
  const overwriteAllowed = (path: string, text: string, mtimeMs: number): string | undefined => opts.policy?.overwrite?.(path, text, mtimeMs);

  if (op.kind === "add") {
    const path = at(op.path);
    const found = await io.inspect(path, { access: ["write"], followLink: true, createParents: true });
    claim(path, found.real, op.patchLine);
    // Like Codex (apply-patch/src/lib.rs, Hunk::AddFile), adding a file that exists replaces it.
    if (!found.exists) return { kind: "add", path, previous: undefined, content: op.text, note: undefined };
    const current = await readFile(path, found, true);
    return { kind: "add", path, previous: current.text, content: op.text, note: overwriteAllowed(path, current.text, current.mtimeMs) };
  }

  if (op.kind === "delete") {
    const path = at(op.path);
    const found = await io.inspect(path, { access: ["read", "write"], followLink: false, createParents: false });
    claim(path, found.real, op.patchLine);
    return { kind: "delete", path, previous: (await readFile(path, found, false)).text };
  }

  const from = at(op.path);
  const to = op.moveTo === undefined ? from : at(op.moveTo);
  const moves = to !== from;
  // A move removes its source, so a link there is refused rather than followed; an in-place update follows one, as Edit does.
  const found = await io.inspect(from, { access: ["read", "write"], followLink: !moves, createParents: false });
  claim(from, found.real, op.patchLine);
  const current = await readFile(from, found, !moves);
  const outcome = applyChunks(current.text, from, op.chunks);

  // The policy's note, once per stretch the patch replaces (a chunk that only adds lines replaces none).
  const lines = splitSourceLines(current.text).lines;
  const stretches = outcome.regions.map((r) => {
    const first = lines[r.at]!;
    const last = lines[r.at + r.count - 1]!;
    return current.text.slice(first.offset, last.offset + last.text.length);
  });
  let note = opts.policy?.edit?.(from, current.text, current.mtimeMs, stretches);
  if (!moves) return { kind: "update", path: from, previous: current.text, content: outcome.content, note };

  const dest = await io.inspect(to, { access: ["write"], followLink: true, createParents: true });
  const same = io.same ?? ((a: string, b: string) => a === b);
  if (dest.exists && same(found.real, dest.real)) {
    // The two names are one file on a place that folds case: the move changes only the name's letter case.
    if (io.renameCase === undefined || from.toLowerCase() !== to.toLowerCase()) throw new Error(`"${op.moveTo!.trim()}" is the file "${op.path.trim()}" itself`);
    return { kind: "move", from, to, previous: current.text, destPrevious: undefined, content: outcome.content, note, caseOnly: true };
  }
  claim(to, dest.real, op.patchLine);
  let destPrevious: string | undefined;
  if (dest.exists) {
    const there = await readFile(to, dest, true);
    destPrevious = there.text;
    note ??= overwriteAllowed(to, there.text, there.mtimeMs);
  }
  return { kind: "move", from, to, previous: current.text, destPrevious, content: outcome.content, note };
}

/**
 * Apply the ops of a patch over `io`. Resolves with what was written; throws `ApplyPatchError` (its `files` say what
 * was written before a failure part way).
 */
export async function applyPatchOps(ops: readonly PatchOp[], io: PatchIo, opts: ApplyPatchOpsOptions): Promise<ApplyPatchResult> {
  if (opts.authorize !== undefined) {
    try {
      await opts.authorize(patchTouches(ops, opts.cwd, opts.resolvePath));
    } catch (err) {
      throw new ApplyPatchError("refused", `${reasonOf(err)} ${NOTHING}`);
    }
  }

  const prepared: Array<{ op: PatchOp; work: Prepared }> = [];
  const claimed: Array<{ real: string; patchLine: number }> = [];
  for (const op of ops) {
    try {
      prepared.push({ op, work: await prepare(op, io, opts, claimed) });
    } catch (err) {
      const hunk = err instanceof PatchMatchError ? "" : ` (${describe(op)})`;
      throw new ApplyPatchError("check", `The patch does not apply: ${reasonOf(err)}${hunk}. ${NOTHING}`);
    }
  }

  const done: ApplyPatchResult = { changed: [], files: [] };
  for (const { op, work } of prepared) {
    const target = work.kind === "move" ? work.to : work.path;
    try {
      if (work.kind === "delete") {
        await io.remove(work.path, work.previous);
        done.changed.push(work.path);
        done.files.push({ path: work.path, type: "delete", diff: computeLineDiff(work.previous, "") });
      } else if (work.kind === "add") {
        const { mtimeMs } = await io.write(work.path, work.content, work.previous, true);
        opts.policy?.written?.(work.path, work.previous, work.content, mtimeMs, "full");
        done.changed.push(work.path);
        done.files.push({ path: work.path, type: "add", diff: computeLineDiff(work.previous ?? "", work.content), ...(work.note !== undefined ? { note: work.note } : {}) });
      } else if (work.kind === "update") {
        const { mtimeMs } = await io.write(work.path, work.content, work.previous, false);
        opts.policy?.written?.(work.path, work.previous, work.content, mtimeMs, "carryForward");
        done.changed.push(work.path);
        done.files.push({ path: work.path, type: "update", diff: computeLineDiff(work.previous, work.content), ...(work.note !== undefined ? { note: work.note } : {}) });
      } else if (work.caseOnly === true) {
        // One file whose name changes only in letter case: its text is written in place, then it is renamed.
        const { mtimeMs } = await io.write(work.from, work.content, work.previous, false);
        const saved: ApplyPatchFile = { path: work.from, type: "update", diff: computeLineDiff(work.previous, work.content), ...(work.note !== undefined ? { note: work.note } : {}) };
        const index = done.changed.length;
        done.changed.push(work.from);
        done.files.push(saved);
        opts.policy?.written?.(work.from, work.previous, work.content, mtimeMs, "carryForward");
        await io.renameCase!(work.from, work.to);
        done.changed[index] = work.to;
        done.files[index] = { ...saved, path: work.to, type: "move", movedFrom: work.from };
        opts.policy?.written?.(work.to, work.previous, work.content, mtimeMs, "carryForward");
      } else {
        // As in Codex, a move writes the new file first and only then removes the old one.
        const { mtimeMs } = await io.write(work.to, work.content, work.destPrevious, true);
        opts.policy?.written?.(work.to, work.destPrevious ?? work.previous, work.content, mtimeMs, "carryForward");
        done.changed.push(work.to);
        done.files.push({ path: work.to, type: "move", movedFrom: work.from, diff: computeLineDiff(work.previous, work.content), ...(work.note !== undefined ? { note: work.note } : {}) });
        await io.remove(work.from, work.previous);
      }
    } catch (err) {
      const written = done.changed.length === 0 ? "No file had been changed before it." : `Already changed: ${done.changed.map((p) => `"${p}"`).join(", ")}.`;
      const oldFileFailed = work.kind === "move" && !work.caseOnly && done.changed.includes(work.to);
      const failedPath = work.kind === "move" && oldFileFailed ? work.from : target;
      const failedLabel = work.kind === "move" && oldFileFailed ? `removing the old file "${work.from}" (the new file "${work.to}" is written)` : `"${target}"`;
      const rest = prepared.slice(prepared.findIndex((p) => p.work === work) + 1).map((p) => `"${p.work.kind === "move" ? p.work.to : p.work.path}"`);
      throw new ApplyPatchError(
        "write",
        `The patch stopped part way, at ${describe(op)}: ${failedLabel} failed (${reasonOf(err)}). ${written}${rest.length > 0 ? ` Not attempted: ${rest.join(", ")}.` : ""}`,
        done,
        failedPath,
      );
    }
  }
  return done;
}
