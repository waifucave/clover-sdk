// A shell command whose working folder is gone: shared by Bash and Monitor, and by the engine for the calls that follow
// in the same model message.
import { statSync } from "node:fs";
import { dirname, isAbsolute, sep } from "node:path";
import type { ToolExecutionContext, ToolResultPayload } from "./registry.ts";
import { canonicalizePath } from "../sandbox/profile.ts";

type Stat = (path: string) => { isDirectory(): boolean };

/** "folder"; "gone" (nothing there, or something that is not a folder); or the code of the error that kept the system from telling. */
function folderState(path: string, stat: Stat): "folder" | "gone" | { code: string } {
  try {
    return stat(path).isDirectory() ? "folder" : "gone";
  } catch (error) {
    const code = String((error as { code?: unknown } | null)?.code ?? "unknown error");
    return code === "ENOENT" || code === "ENOTDIR" ? "gone" : { code };
  }
}

/** The answer to a call that follows, in one model message, the one that found the folder gone. */
export function notRunFolderGone(cwd: string, what: "command" | "call"): string {
  return `Error: the working folder '${cwd}' no longer exists, so the ${what} was not run.`;
}

/**
 * The session's working folder was removed (often by a command of its own): nothing can start there, whatever the
 * command. The command is NOT run -- it was written for a folder that is gone -- and the session moves to the nearest
 * folder above it that still exists, or to its own folder. In an engine the move waits for the end of the round
 * (`moveAfterRound`): the message's later calls were written for the same folder. A command the host started never
 * moves the session. A folder that is there but can't be reached (no permission, a lost mount) moves nothing either:
 * it may come back. Undefined when the folder is there.
 */
export function workingFolderGone(ctx: ToolExecutionContext, stat: Stat = statSync): ToolResultPayload | undefined {
  if (ctx.hostStarted !== true && ctx.session.movingAfterRound?.() !== undefined) return { output: notRunFolderGone(ctx.cwd, "command"), isError: true };
  const state = folderState(ctx.cwd, stat);
  if (state === "folder") return undefined;
  if (state !== "gone") return { output: `Error: the working folder '${ctx.cwd}' cannot be reached (${state.code}), so the command was not run. The working folder has not changed.`, isError: true };
  if (ctx.hostStarted === true) return { output: notRunFolderGone(ctx.cwd, "command"), isError: true };
  // Only a folder a `cd` could carry the session to: one of its own roots, or a folder under one.
  const allowed = [ctx.session.getSessionRoot(), ...ctx.session.getBoundedRoots()].map(canonicalizePath);
  let next: string | undefined;
  for (let at = dirname(ctx.cwd); ; at = dirname(at)) {
    if (folderState(at, stat) === "folder") {
      const canonical = canonicalizePath(at);
      if (allowed.some((root) => canonical === root || canonical.startsWith(root + sep))) next = at;
      break;
    }
    if (dirname(at) === at) break;
  }
  if (next === undefined && folderState(ctx.session.getSessionRoot(), stat) === "folder") next = ctx.session.getSessionRoot();
  if (next === undefined) return { output: `Error: the working folder '${ctx.cwd}' no longer exists, and no folder of this session is left to move to; the command was not run.`, isError: true };
  next = canonicalizePath(next);
  if (ctx.session.moveAfterRound !== undefined) ctx.session.moveAfterRound(next);
  else ctx.session.setCwd(next);
  return { output: `${notRunFolderGone(ctx.cwd, "command")} The working folder is now '${next}'. Run the command again from there if it still applies.`, isError: true };
}

const isRelative = (path: unknown): boolean => typeof path === "string" && !isAbsolute(path.trim());

/** Whether this call of a built-in tool runs in, or resolves a path against, the session's working folder. */
export function dependsOnWorkingFolder(name: string, input: unknown): boolean {
  const fields = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
  switch (name) {
    case "Bash":
    case "PowerShell":
      return fields.workdir === undefined || isRelative(fields.workdir);
    case "Monitor":
      return fields.command !== undefined;
    case "Read":
    case "Write":
    case "Edit":
      return isRelative(fields.file_path);
    case "NotebookEdit":
      return isRelative(fields.notebook_path);
    case "Glob":
    case "Grep":
      return fields.path === undefined || isRelative(fields.path);
    case "apply_patch":
      return typeof fields.patch === "string" && [...fields.patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.*)$/gm)].some((line) => isRelative(line[1]));
    // A subagent and a workflow start in the folder; a worktree is looked up from it.
    case "Agent":
    case "Workflow":
    case "EnterWorktree":
    case "ExitWorktree":
      return true;
    default:
      return false;
  }
}
