// A shell command whose working folder is gone: shared by Bash and Monitor.
import { statSync } from "node:fs";
import { dirname, sep } from "node:path";
import type { ToolExecutionContext, ToolResultPayload } from "./registry.ts";
import { canonicalizePath } from "../sandbox/profile.ts";

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The session's working folder was removed (often by a command of its own): nothing can start there, whatever the
 * command. The session moves to the nearest folder above it that still exists, or to its own folder, and the command
 * is NOT run -- it was written for a folder that is gone. Undefined when the folder is there.
 */
export function workingFolderGone(ctx: ToolExecutionContext): ToolResultPayload | undefined {
  if (isFolder(ctx.cwd)) return undefined;
  // Only a folder a `cd` could carry the session to: one of its own roots, or a folder under one.
  const allowed = [ctx.session.getSessionRoot(), ...ctx.session.getBoundedRoots()].map(canonicalizePath);
  let next: string | undefined;
  for (let at = dirname(ctx.cwd); ; at = dirname(at)) {
    if (isFolder(at)) {
      const canonical = canonicalizePath(at);
      if (allowed.some((root) => canonical === root || canonical.startsWith(root + sep))) next = at;
      break;
    }
    if (dirname(at) === at) break;
  }
  if (next === undefined && isFolder(ctx.session.getSessionRoot())) next = ctx.session.getSessionRoot();
  if (next === undefined) return { output: `Error: the working folder '${ctx.cwd}' no longer exists, and no folder of this session is left to move to; the command was not run.`, isError: true };
  next = canonicalizePath(next);
  ctx.session.setCwd(next);
  return { output: `Error: the working folder '${ctx.cwd}' no longer exists, so the command was not run. The working folder is now '${next}'. Run the command again from there if it still applies.`, isError: true };
}
