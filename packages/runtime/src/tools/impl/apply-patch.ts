import { fstatSync, renameSync } from "node:fs";
import { join } from "node:path";
import { guestToolUnsupported } from "../../guest/file-session.ts";
import { assertHostCodePathAccess } from "../../sandbox/host-code-protection.ts";
import { decodeTextFile } from "../apply-patch-lines.ts";
import { type ApplyPatchResult, type PatchIo, type PatchPolicy, type PatchTouch, ApplyPatchError, applyPatchOps, parsePatchOrRefuse } from "../apply-patch-run.ts";
import { checkPlannedTarget, closeTarget, openPlanned, planWrite, readAll, refuseHardLinks, removePlanned, replaceContents, samePath } from "../no-follow-write.ts";
import { computeWritableRoots } from "../sandbox-run-inputs.ts";
import "../descriptors/index.ts"; // side-effect only: guarantees the "apply_patch" stub exists first.
import { replaceExecutor, type ToolExecutionContext, type ToolExecutor, type ToolResultPayload } from "../registry.ts";
import { evaluateEditRead, recordAfterWrite, type ReadLadderDeps } from "./read-ladder.ts";

// `apply_patch`: one call that adds, deletes, updates and moves several files, in Codex's patch format
// (apply-patch-format.ts). It is NESTED-ONLY: its descriptor is an opt-in built-in, so no session advertises it
// unless the host names it, and the `exec` script tool (E1a) reaches it as `tools.apply_patch` through `applyPatch`.
//
// The algorithm (check everything, then write file by file) is `applyPatchOps` in apply-patch-run.ts; this file is
// the LOCAL side of it: the no-follow writer, the session's fences and the read-before-edit rule.
export { ApplyPatchError, applyPatchOps, patchTouches } from "../apply-patch-run.ts";
export type { ApplyPatchFile, ApplyPatchOpsOptions, ApplyPatchResult, PatchIo, PatchPolicy, PatchTouch } from "../apply-patch-run.ts";

export interface ApplyPatchOptions {
  /**
   * The host's door for the paths of this patch, called once, before any file is read or written. Throw to refuse
   * (the message reaches the model; nothing is changed).
   */
  authorize?: (touches: readonly PatchTouch[]) => void | Promise<void>;
}

/** The files of this computer, through the session's fences and the no-follow writer. */
export function localPatchIo(ctx: ToolExecutionContext): PatchIo {
  return {
    same: samePath,
    async inspect(path, how) {
      if (how.access.includes("read")) assertHostCodePathAccess(path, "read", ctx.sandboxSettings, ctx.cwd);
      if (how.access.includes("write")) assertHostCodePathAccess(path, "write", ctx.sandboxSettings, ctx.cwd, computeWritableRoots(ctx));
      const plan = planWrite(path, { followLeafLink: how.followLink, createParents: how.createParents });
      checkPlannedTarget(plan, ctx, how.access);
      const existing = plan.existing;
      return { real: plan.realPath, exists: existing !== undefined, kind: existing === undefined || existing.isFile() ? "file" : existing.isDirectory() ? "directory" : "other" };
    },
    async read(path, followLink) {
      const plan = planWrite(path, { followLeafLink: followLink, createParents: false });
      checkPlannedTarget(plan, ctx, ["read"]);
      const target = openPlanned(plan, { mode: "read", refuseHardLinks: refuseHardLinks(ctx) });
      try {
        return { text: decodeTextFile(readAll(target.fd), path), mtimeMs: target.stat.mtimeMs };
      } finally {
        closeTarget(target);
      }
    },
    async write(path, content, expected, createParents) {
      const plan = planWrite(path, { followLeafLink: true, createParents });
      checkPlannedTarget(plan, ctx, ["write"]);
      if (expected === undefined) {
        if (plan.existing !== undefined) throw new Error(`"${path}" appeared after the patch was checked; it was not written`);
        const target = openPlanned(plan, { mode: "create", refuseHardLinks: refuseHardLinks(ctx) });
        try {
          replaceContents(target.fd, content);
          return { mtimeMs: fstatSync(target.fd).mtimeMs };
        } finally {
          closeTarget(target);
        }
      }
      if (plan.existing === undefined) throw new Error(`"${path}" is gone since the patch was checked; it was not written`);
      const target = openPlanned(plan, { mode: "existing", refuseHardLinks: refuseHardLinks(ctx) });
      try {
        if (decodeTextFile(readAll(target.fd), path) !== expected) throw new Error(`"${path}" changed after the patch was checked; it was not written`);
        replaceContents(target.fd, content);
        return { mtimeMs: fstatSync(target.fd).mtimeMs };
      } finally {
        closeTarget(target);
      }
    },
    async remove(path, expected) {
      const plan = planWrite(path, { followLeafLink: false, createParents: false });
      checkPlannedTarget(plan, ctx, ["write"]);
      if (plan.existing === undefined) throw new Error(`"${path}" is gone since the patch was checked; it was not removed`);
      const check = openPlanned(plan, { mode: "read", refuseHardLinks: refuseHardLinks(ctx) });
      try {
        if (decodeTextFile(readAll(check.fd), path) !== expected) throw new Error(`"${path}" changed after the patch was checked; it was not removed`);
      } finally {
        closeTarget(check);
      }
      removePlanned(plan);
    },
    async renameCase(from, to) {
      const source = planWrite(from, { followLeafLink: false, createParents: false });
      const dest = planWrite(to, { followLeafLink: false, createParents: false });
      checkPlannedTarget(source, ctx, ["write"]);
      checkPlannedTarget(dest, ctx, ["write"]);
      if (source.existing === undefined || !source.existing.isFile()) throw new Error(`"${from}" is gone since the patch was checked; it was not renamed`);
      if (!samePath(source.realParent, dest.realParent)) throw new Error(`"${to}" is not in the folder of "${from}"; it was not renamed`);
      renameSync(source.realPath, join(source.realParent, dest.base));
    },
  };
}

/**
 * What a patch records about reads, and the notes it shows. A patch carries its own proof: every hunk's context must
 * match the file as it is now, or nothing is written (applyChunks). So, as in Codex, no file needs to have been read
 * first: an update, a delete, a move, and an add onto an existing file are not refused by the read-before-edit rule
 * (Write and Edit keep it; the person's read rules, levels, cards, hooks and the sandbox all still apply). When the
 * file changed since the model last saw it, the note says what changed, as Edit's does.
 */
export function localPatchPolicy(ctx: ToolExecutionContext): PatchPolicy {
  const deps: ReadLadderDeps = { readState: ctx.readState, probeReadAccess: ctx.permissions.probeReadAccess };
  const strength = ctx.editStrength !== undefined ? { strength: ctx.editStrength } : {};
  const noteOf = (decision: ReturnType<typeof evaluateEditRead>): string | undefined => (decision.eligible ? decision.note : undefined);
  return {
    overwrite(path, text, mtimeMs) {
      return noteOf(evaluateEditRead({ filePath: path, currentMtimeMs: mtimeMs, operation: "overwrite", ...strength, currentContent: text }, deps));
    },
    edit(path, text, mtimeMs, stretches) {
      let note: string | undefined;
      for (const oldString of stretches.length === 0 ? [""] : stretches) {
        note ??= noteOf(evaluateEditRead({ filePath: path, currentMtimeMs: mtimeMs, operation: "edit", ...strength, currentContent: text, oldString, replaceAll: true }, deps));
      }
      return note;
    },
    written(path, before, after, mtimeMs, kind) {
      recordAfterWrite(deps, path, { before, after, mtimeMs, kind });
    },
  };
}

/**
 * Apply a patch to this computer's files. Resolves with what was written; throws `ApplyPatchError` (its `files` say
 * what was written before a failure part way). Paths in the patch are relative to the session's folder (`ctx.cwd`) or absolute.
 */
export async function applyPatch(input: { patch: string }, ctx: ToolExecutionContext, options: ApplyPatchOptions = {}): Promise<ApplyPatchResult> {
  // A confined guest session has no implementation of this tool: never fall through to host writes.
  const guestRefusal = guestToolUnsupported(ctx, "apply_patch");
  if (guestRefusal !== undefined) throw new ApplyPatchError("refused", guestRefusal.output);
  const ops = parsePatchOrRefuse(input.patch);
  return applyPatchOps(ops, localPatchIo(ctx), { cwd: ctx.cwd, ...(options.authorize !== undefined ? { authorize: options.authorize } : {}), policy: localPatchPolicy(ctx) });
}

const applyPatchExecutor: ToolExecutor = {
  async execute(rawInput: unknown, ctx: ToolExecutionContext): Promise<ToolResultPayload> {
    const patch = typeof rawInput === "object" && rawInput !== null ? (rawInput as Record<string, unknown>)["patch"] : undefined;
    if (typeof patch !== "string") return { output: "Error: apply_patch requires a string field 'patch'", isError: true };
    // E1: inside an `exec` script each path is judged as the Write or Edit that would touch it alone (the session's
    // rules, mode, fences and read rules), with ONE card for the paths that ask; one refused path refuses the whole patch
    // before anything is written.
    // With no door to judge its paths (a host that built its own executor deps), the patch is refused, never run unjudged.
    const authorizeTouches = ctx.exec?.authorizeTouches;
    if (authorizeTouches === undefined) return { output: "Error: apply_patch: this session offers no door to judge the patch's paths, so nothing was changed", isError: true };
    const authorize = async (touches: readonly PatchTouch[]): Promise<void> => {
      const refusal = await authorizeTouches(touches, ctx.toolUseId);
      if (refusal !== undefined) throw new ApplyPatchError("refused", refusal);
    };
    try {
      const result = await applyPatch({ patch }, ctx, { authorize });
      return { output: JSON.stringify(result), structured: { changed: result.changed } };
    } catch (err) {
      return { output: `Error: ${err instanceof Error ? err.message : String(err)}`, isError: true };
    }
  },
};

replaceExecutor("apply_patch", applyPatchExecutor);
