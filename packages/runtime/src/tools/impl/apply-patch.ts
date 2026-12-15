import { fstatSync } from "node:fs";
import { resolve } from "node:path";
import { guestToolUnsupported } from "../../guest/file-session.ts";
import { assertHostCodePathAccess } from "../../sandbox/host-code-protection.ts";
import { type PatchOp, PatchMatchError, PatchSyntaxError, applyChunks, parsePatch } from "../apply-patch-format.ts";
import { splitSourceLines } from "../apply-patch-lines.ts";
import { computeLineDiff, type DiffLine } from "../line-diff.ts";
import { checkPlannedTarget, closeTarget, openPlanned, planWrite, readAll, refuseHardLinks, removePlanned, replaceContents, samePath, type WritePlan } from "../no-follow-write.ts";
import { computeWritableRoots } from "../sandbox-run-inputs.ts";
import "../descriptors/index.ts"; // side-effect only: guarantees the "apply_patch" stub exists first.
import { replaceExecutor, type ToolExecutionContext, type ToolExecutor, type ToolResultPayload } from "../registry.ts";
import { evaluateEditRead, recordAfterWrite, type ReadLadderDeps } from "./read-ladder.ts";

// `apply_patch`: one call that adds, deletes, updates and moves several files, in Codex's patch format
// (apply-patch-format.ts). It is NESTED-ONLY: its descriptor is an opt-in built-in, so no session advertises it
// unless the host names it, and the `exec` script tool (E1a) reaches it as `tools.apply_patch` through `applyPatch`.
//
// Order of work, as in Codex (owner, 2026-12-15: "do it like codex"; no staged temp files):
//   1. PARSE the text; nothing is read.
//   2. AUTHORIZE: the host's door (`options.authorize`) judges every path the patch touches, each under the identity
//      of the file tool that would touch it alone (`patchTouches`). Nothing is read or written yet.
//   3. CHECK every operation against the files as they are now: the same fences, read rules and read-before-edit rule
//      as Write and Edit, every Update's new text worked out, every Delete's target read. Any failure here, and two
//      operations on one file, end the call with NOTHING changed.
//   4. WRITE file by file, in patch order, each through the no-follow writer. A failure stops there: files already
//      changed stay changed, and the error names them and the one that failed.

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

/** The touches of a parsed patch, in patch order. */
export function patchTouches(ops: readonly PatchOp[], cwd: string): PatchTouch[] {
  const out: PatchTouch[] = [];
  const at = (p: string) => resolve(cwd, p.trim());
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

export interface ApplyPatchOptions {
  /**
   * The host's door for the paths of this patch, called once, before any file is read or written. Throw to refuse
   * (the message reaches the model; nothing is changed). `exec` passes the same judge that every nested Write and Edit
   * goes through, called once per touch with its `as` identity.
   */
  authorize?: (touches: readonly PatchTouch[]) => void | Promise<void>;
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

type Prepared =
  | { kind: "add"; path: string; previous: string | undefined; content: string; note: string | undefined }
  | { kind: "delete"; path: string; previous: string }
  | { kind: "update"; path: string; previous: string; content: string; note: string | undefined }
  | { kind: "move"; from: string; to: string; previous: string; destPrevious: string | undefined; content: string; note: string | undefined };

const NOTHING = "Nothing was changed.";

function reasonOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function readStrength(ctx: ToolExecutionContext): { strength?: NonNullable<ToolExecutionContext["editStrength"]> } {
  return ctx.editStrength !== undefined ? { strength: ctx.editStrength } : {};
}

/** The text of a regular file the plan found, read through one verified descriptor. */
function readPlanned(plan: WritePlan, ctx: ToolExecutionContext): { text: string; mtimeMs: number } {
  if (plan.existing === undefined) throw new Error(`"${plan.lexicalPath}" does not exist`);
  if (plan.existing.isDirectory()) throw new Error(`"${plan.lexicalPath}" is a directory, not a file`);
  if (!plan.existing.isFile()) throw new Error(`"${plan.lexicalPath}" is not a regular file`);
  checkPlannedTarget(plan, ctx, ["read"]);
  const target = openPlanned(plan, { mode: "read", refuseHardLinks: refuseHardLinks(ctx) });
  try {
    return { text: readAll(target.fd).toString("utf8"), mtimeMs: target.stat.mtimeMs };
  } finally {
    closeTarget(target);
  }
}

/**
 * Step 3 for one operation: judge the files it names and work out what it will write. No file is changed.
 * `claimed` collects every real path an earlier operation of this patch named, for the one-operation-per-file rule.
 */
function prepare(op: PatchOp, ctx: ToolExecutionContext, deps: ReadLadderDeps, claimed: Array<{ real: string; patchLine: number }>): Prepared {
  const claim = (plan: WritePlan, patchLine: number) => {
    const clash = claimed.find((c) => samePath(c.real, plan.realPath));
    if (clash !== undefined) throw new Error(`"${plan.lexicalPath}" is named by two operations of this patch (patch lines ${clash.patchLine} and ${patchLine}); put every change to one file in a single "*** Update File" operation`);
    claimed.push({ real: plan.realPath, patchLine });
  };
  const at = (p: string) => resolve(ctx.cwd, p.trim());
  const writeAccess = (path: string) => assertHostCodePathAccess(path, "write", ctx.sandboxSettings, ctx.cwd, computeWritableRoots(ctx));
  const readAccess = (path: string) => assertHostCodePathAccess(path, "read", ctx.sandboxSettings, ctx.cwd);
  /** Write's rule for a path that already holds a file this patch will replace whole. */
  const overwriteAllowed = (path: string, text: string, mtimeMs: number): string | undefined => {
    const decision = evaluateEditRead({ filePath: path, currentMtimeMs: mtimeMs, operation: "overwrite", ...readStrength(ctx), currentContent: text }, deps);
    if (!decision.eligible) throw new Error(decision.reason);
    return decision.note;
  };

  if (op.kind === "add") {
    const path = at(op.path);
    writeAccess(path);
    const plan = planWrite(path, { followLeafLink: true, createParents: true });
    checkPlannedTarget(plan, ctx, ["write"]);
    claim(plan, op.patchLine);
    // Like Codex, adding a file that exists replaces it; here that is Write's overwrite, with Write's read rule.
    if (plan.existing === undefined) return { kind: "add", path, previous: undefined, content: op.text, note: undefined };
    const current = readPlanned(plan, ctx);
    return { kind: "add", path, previous: current.text, content: op.text, note: overwriteAllowed(path, current.text, current.mtimeMs) };
  }

  if (op.kind === "delete") {
    const path = at(op.path);
    readAccess(path);
    writeAccess(path);
    const plan = planWrite(path, { followLeafLink: false, createParents: false });
    checkPlannedTarget(plan, ctx, ["read", "write"]);
    claim(plan, op.patchLine);
    return { kind: "delete", path, previous: readPlanned(plan, ctx).text };
  }

  const from = at(op.path);
  const to = op.moveTo === undefined ? from : at(op.moveTo);
  const moves = to !== from;
  readAccess(from);
  writeAccess(from);
  // A move removes its source, so a link there is refused rather than followed; an in-place update follows one, as Edit does.
  const plan = planWrite(from, { followLeafLink: !moves, createParents: false });
  checkPlannedTarget(plan, ctx, ["read", "write"]);
  claim(plan, op.patchLine);
  const current = readPlanned(plan, ctx);
  const outcome = applyChunks(current.text, from, op.chunks);

  // Edit's read rule, once per stretch the patch replaces (a chunk that only adds lines replaces none).
  const lines = splitSourceLines(current.text).lines;
  const stretches = outcome.regions.length === 0 ? [""] : outcome.regions.map((r) => {
    const first = lines[r.at]!;
    const last = lines[r.at + r.count - 1]!;
    return current.text.slice(first.offset, last.offset + last.text.length);
  });
  let note: string | undefined;
  for (const oldString of stretches) {
    const decision = evaluateEditRead({ filePath: from, currentMtimeMs: current.mtimeMs, operation: "edit", ...readStrength(ctx), currentContent: current.text, oldString, replaceAll: true }, deps);
    if (!decision.eligible) throw new Error(decision.reason);
    note ??= decision.note;
  }
  if (!moves) return { kind: "update", path: from, previous: current.text, content: outcome.content, note };

  writeAccess(to);
  const destPlan = planWrite(to, { followLeafLink: true, createParents: true });
  checkPlannedTarget(destPlan, ctx, ["write"]);
  claim(destPlan, op.patchLine);
  let destPrevious: string | undefined;
  if (destPlan.existing !== undefined) {
    const there = readPlanned(destPlan, ctx);
    destPrevious = there.text;
    note ??= overwriteAllowed(to, there.text, there.mtimeMs);
  }
  return { kind: "move", from, to, previous: current.text, destPrevious, content: outcome.content, note };
}

/** What the patch is, for a message: `update "a/b.ts"` at patch line 4. */
function describe(op: PatchOp): string {
  const verb = op.kind === "add" ? "add" : op.kind === "delete" ? "delete" : "update";
  return `${verb} "${op.path.trim()}", patch line ${op.patchLine}`;
}

/** Step 4, one file: write `content` to `path`, which must still hold `expected` (undefined: must not exist). Returns the new mtime. */
function writeChecked(path: string, content: string, expected: string | undefined, ctx: ToolExecutionContext, createParents: boolean): number {
  const plan = planWrite(path, { followLeafLink: true, createParents });
  checkPlannedTarget(plan, ctx, ["write"]);
  if (expected === undefined) {
    if (plan.existing !== undefined) throw new Error(`"${path}" appeared after the patch was checked; it was not written`);
    const target = openPlanned(plan, { mode: "create", refuseHardLinks: refuseHardLinks(ctx) });
    try {
      replaceContents(target.fd, content);
      return fstatSync(target.fd).mtimeMs;
    } finally {
      closeTarget(target);
    }
  }
  if (plan.existing === undefined) throw new Error(`"${path}" is gone since the patch was checked; it was not written`);
  const target = openPlanned(plan, { mode: "existing", refuseHardLinks: refuseHardLinks(ctx) });
  try {
    if (readAll(target.fd).toString("utf8") !== expected) throw new Error(`"${path}" changed after the patch was checked; it was not written`);
    replaceContents(target.fd, content);
    return fstatSync(target.fd).mtimeMs;
  } finally {
    closeTarget(target);
  }
}

/** Step 4, one removal: `path` must still hold `expected`. */
function removeChecked(path: string, expected: string, ctx: ToolExecutionContext): void {
  const plan = planWrite(path, { followLeafLink: false, createParents: false });
  checkPlannedTarget(plan, ctx, ["write"]);
  if (readPlanned(plan, ctx).text !== expected) throw new Error(`"${path}" changed after the patch was checked; it was not removed`);
  removePlanned(plan);
}

/**
 * Apply a patch. Resolves with what was written; throws `ApplyPatchError` (its `files` say what was written before a
 * failure part way). Paths in the patch are relative to the session's folder (`ctx.cwd`) or absolute.
 */
export async function applyPatch(input: { patch: string }, ctx: ToolExecutionContext, options: ApplyPatchOptions = {}): Promise<ApplyPatchResult> {
  // A confined guest session has no implementation of this tool: never fall through to host writes.
  const guestRefusal = guestToolUnsupported(ctx, "apply_patch");
  if (guestRefusal !== undefined) throw new ApplyPatchError("refused", guestRefusal.output);

  let ops: PatchOp[];
  try {
    ops = parsePatch(input.patch);
  } catch (err) {
    if (err instanceof PatchSyntaxError) throw new ApplyPatchError("parse", `The patch is not in the apply_patch format: ${err.message}. ${NOTHING}`);
    throw err;
  }

  if (options.authorize !== undefined) {
    try {
      await options.authorize(patchTouches(ops, ctx.cwd));
    } catch (err) {
      throw new ApplyPatchError("refused", `${reasonOf(err)} ${NOTHING}`);
    }
  }

  const deps: ReadLadderDeps = { readState: ctx.readState, probeReadAccess: ctx.permissions.probeReadAccess };
  const prepared: Array<{ op: PatchOp; work: Prepared }> = [];
  const claimed: Array<{ real: string; patchLine: number }> = [];
  for (const op of ops) {
    try {
      prepared.push({ op, work: prepare(op, ctx, deps, claimed) });
    } catch (err) {
      const hunk = err instanceof PatchMatchError ? "" : ` (${describe(op)})`;
      throw new ApplyPatchError("check", `The patch does not apply: ${reasonOf(err)}${hunk}. ${NOTHING}`);
    }
  }

  const done: ApplyPatchResult = { changed: [], files: [] };
  for (const { op, work } of prepared) {
    const target = work.kind === "move" ? work.to : work.path;
    try {
      let file: ApplyPatchFile;
      if (work.kind === "delete") {
        removeChecked(work.path, work.previous, ctx);
        file = { path: work.path, type: "delete", diff: computeLineDiff(work.previous, "") };
      } else if (work.kind === "add") {
        const mtimeMs = writeChecked(work.path, work.content, work.previous, ctx, true);
        recordAfterWrite(deps, work.path, { before: work.previous, after: work.content, mtimeMs, kind: "full" });
        file = { path: work.path, type: "add", diff: computeLineDiff(work.previous ?? "", work.content), ...(work.note !== undefined ? { note: work.note } : {}) };
      } else if (work.kind === "update") {
        const mtimeMs = writeChecked(work.path, work.content, work.previous, ctx, false);
        recordAfterWrite(deps, work.path, { before: work.previous, after: work.content, mtimeMs, kind: "carryForward" });
        file = { path: work.path, type: "update", diff: computeLineDiff(work.previous, work.content), ...(work.note !== undefined ? { note: work.note } : {}) };
      } else {
        // As in Codex, a move writes the new file first and only then removes the old one.
        const mtimeMs = writeChecked(work.to, work.content, work.destPrevious, ctx, true);
        recordAfterWrite(deps, work.to, { before: work.destPrevious ?? work.previous, after: work.content, mtimeMs, kind: "carryForward" });
        file = { path: work.to, type: "move", movedFrom: work.from, diff: computeLineDiff(work.previous, work.content), ...(work.note !== undefined ? { note: work.note } : {}) };
        done.changed.push(work.to);
        done.files.push(file);
        removeChecked(work.from, work.previous, ctx);
        continue;
      }
      done.changed.push(target);
      done.files.push(file);
    } catch (err) {
      const written = done.changed.length === 0 ? "No file had been changed before it." : `Already changed: ${done.changed.map((p) => `"${p}"`).join(", ")}.`;
      const oldFileFailed = work.kind === "move" && done.changed.includes(work.to);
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

const applyPatchExecutor: ToolExecutor = {
  async execute(rawInput: unknown, ctx: ToolExecutionContext): Promise<ToolResultPayload> {
    const patch = typeof rawInput === "object" && rawInput !== null ? (rawInput as Record<string, unknown>)["patch"] : undefined;
    if (typeof patch !== "string") return { output: "Error: apply_patch requires a string field 'patch'", isError: true };
    try {
      return { output: JSON.stringify(await applyPatch({ patch }, ctx)) };
    } catch (err) {
      if (err instanceof ApplyPatchError) return { output: `Error: ${err.message}`, isError: true };
      return { output: `Error: ${reasonOf(err)}`, isError: true };
    }
  },
};

replaceExecutor("apply_patch", applyPatchExecutor);
