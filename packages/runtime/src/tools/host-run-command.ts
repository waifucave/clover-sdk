// WINTER-ONLY: `run_command` (`Query.runCommand`). The host starts a shell command it has already approved, as a
// BACKGROUND task of the session, exactly as the model's own `run_in_background: true` call of the same tool would
// run: the tool REGISTERED under that name in the session (a host that replaced Bash gets its own), the same
// per-command sandbox request, env, task registry and output file. What differs:
//
//   - no permission prompt (`canUseTool`): the host approved this exact input. The PreToolUse and PostToolUse hooks
//     still run, with `host_started: true` and the tool_use_id `host:<id>`, so a hook may still refuse it at run time;
//   - `cwd` (optional) must lie inside the session's allowed working folders, as a `cd` the tool carries must;
//   - the task's `task_started` carries `host_request_id`, and its end is the HOST's to hear: nothing about it is
//     queued for the model unless the host asks (`notifyModel`). It never starts a model turn itself;
//   - idempotent by `id` for the life of this process: a repeat answers the same task id, also after the task ended;
//   - a tool the HOST serves under that name (an SDK server's replacement) is refused `no_task` before anything runs:
//     the host starts and tracks such a command itself (running it here first would run it twice).
//
// The engine supplies the session-bound parts (`HostRunCommandDeps`); this file holds the order of the steps.
import { existsSync, statSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import type { BackgroundTaskMessage } from "@waifucave/clover-agent-sdk";
import { canonicalizePath } from "../sandbox/profile.ts";
import { markTaskHostOnly } from "./impl/background-task-runtime.ts";

export const HOST_RUN_COMMAND_SUBTYPE = "run_command";
export const HOST_RUN_COMMAND_TOOLS = ["Bash", "PowerShell"] as const;
export type HostRunCommandTool = (typeof HOST_RUN_COMMAND_TOOLS)[number];

/** The longest request id accepted (it is echoed into frames and the tool_use id). */
const MAX_ID_LENGTH = 256;
/** The most ids remembered per process; the oldest is forgotten past this. */
const MAX_REMEMBERED_IDS = 4096;

export interface HostRunCommandRequest {
  id: string;
  tool: HostRunCommandTool;
  input: { command: string; timeout?: number; description?: string };
  cwd?: string;
  notifyModel: boolean;
}

/** Why a request did not start a task: `code` is the control response's error code. */
export class HostRunCommandRefusal extends Error {
  constructor(
    readonly code: "invalid_request" | "cwd_refused" | "hook_denied" | "no_task",
    message: string,
  ) {
    super(message);
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The wire payload (snake_case, as `stop_task`'s) to a request; throws `invalid_request`. */
export function parseHostRunCommand(payload: unknown): HostRunCommandRequest {
  const bad = (message: string): never => {
    throw new HostRunCommandRefusal("invalid_request", `run_command: ${message}`);
  };
  if (!isRecord(payload)) return bad("needs a payload");
  const { id, tool, input, cwd, notify_model: notifyModel } = payload;
  if (typeof id !== "string" || id.length === 0 || id.length > MAX_ID_LENGTH) return bad(`needs an id of 1 to ${MAX_ID_LENGTH} characters`);
  if (typeof tool !== "string" || !(HOST_RUN_COMMAND_TOOLS as readonly string[]).includes(tool)) return bad(`tool must be one of ${HOST_RUN_COMMAND_TOOLS.join(", ")}`);
  if (!isRecord(input)) return bad("needs an input");
  const { command, timeout, description } = input;
  if (typeof command !== "string" || command.trim().length === 0) return bad("input.command must be a non-empty string");
  if (timeout !== undefined && (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0)) return bad("input.timeout must be a positive number");
  if (description !== undefined && typeof description !== "string") return bad("input.description must be a string");
  if (cwd !== undefined && (typeof cwd !== "string" || cwd.length === 0)) return bad("cwd must be a non-empty string");
  if (notifyModel !== undefined && typeof notifyModel !== "boolean") return bad("notify_model must be a boolean");
  return {
    id,
    tool: tool as HostRunCommandTool,
    // Only the three fields the host approved: nothing else of the tool's schema rides along (the sandbox stays on).
    input: { command, ...(timeout !== undefined ? { timeout: timeout as number } : {}), ...(description !== undefined ? { description: description as string } : {}) },
    ...(cwd !== undefined ? { cwd: cwd as string } : {}),
    notifyModel: notifyModel === true,
  };
}

/** The PreToolUse answer, reduced to what a host-started call acts on. */
export type HostPreToolUseOutcome = { refuse: string } | { input?: Record<string, unknown> };

export interface HostRunCommandDeps {
  sessionId: string;
  /**
   * Is the tool registered under this name served by the HOST (an in-process SDK server's tool, or any MCP server's),
   * not run by the runtime? Such a tool can start no runtime task, so the request is refused before anything runs:
   * the host starts and tracks that command itself.
   */
  hostServed(toolName: string): boolean;
  /** The session's live working folder (a relative `cwd` resolves against it). */
  currentCwd(): string;
  /** Every folder a working directory may be in: the session's own and its added folders. */
  allowedFolders(): readonly string[];
  /** The PreToolUse hooks, with `host_started` and the given tool_use id. */
  preToolUse(call: { toolUseId: string; toolName: string; input: Record<string, unknown> }): Promise<HostPreToolUseOutcome>;
  /** The PostToolUse (or, for a failed start, PostToolUseFailure) hooks, with `host_started`. Observational. */
  postToolUse(call: { toolUseId: string; toolName: string; input: Record<string, unknown>; output: string; isError: boolean }): Promise<void>;
  /** Runs the session's registered tool for one call, with the call's own cwd and frame sink. */
  execute(call: { id: string; name: string; input: Record<string, unknown> }, opts: { cwd?: string; emitFrame: (frame: BackgroundTaskMessage) => void }): Promise<{ output: string; isError?: boolean }>;
  /** The session's frame sink (what the tool would have written to). */
  emitFrame(frame: BackgroundTaskMessage): void;
}

// Process-wide, keyed by session and id: the promise, so a repeat that arrives while the first is still starting
// shares it. A refusal is forgotten (the host may try again); a started task is remembered.
const started = new Map<string, Promise<{ taskId: string }>>();

/** Test-only: forget every remembered id. */
export function resetHostRunCommandsForTest(): void {
  started.clear();
}

/** Starts (or, for a known id, answers) the host's command. Rejects with a `HostRunCommandRefusal`. */
export function runHostCommand(req: HostRunCommandRequest, deps: HostRunCommandDeps): Promise<{ taskId: string }> {
  const key = `${deps.sessionId}\u0000${req.id}`;
  const known = started.get(key);
  if (known !== undefined) return known;
  const run = start(req, deps);
  started.set(key, run);
  while (started.size > MAX_REMEMBERED_IDS) started.delete(started.keys().next().value!);
  run.catch(() => {
    if (started.get(key) === run) started.delete(key);
  });
  return run;
}

/** The working folder, resolved and checked; undefined when the request names none. Throws `cwd_refused`. */
function checkCwd(cwd: string | undefined, deps: HostRunCommandDeps): string | undefined {
  if (cwd === undefined) return undefined;
  const absolute = isAbsolute(cwd) ? cwd : resolve(deps.currentCwd(), cwd);
  if (!existsSync(absolute) || !statSync(absolute).isDirectory()) throw new HostRunCommandRefusal("cwd_refused", `run_command: ${JSON.stringify(cwd.slice(0, 512))} is not an existing folder`);
  const real = canonicalizePath(absolute);
  const inside = deps.allowedFolders().some((folder) => {
    const root = canonicalizePath(folder);
    return real === root || real.startsWith(root.endsWith(sep) ? root : root + sep);
  });
  if (!inside) throw new HostRunCommandRefusal("cwd_refused", `run_command: ${JSON.stringify(cwd.slice(0, 512))} is outside this session's allowed folders`);
  return real;
}

async function start(req: HostRunCommandRequest, deps: HostRunCommandDeps): Promise<{ taskId: string }> {
  // First, before the cwd check, the hooks or the tool: a host-served tool is never called from here.
  if (deps.hostServed(req.tool)) throw new HostRunCommandRefusal("no_task", `run_command: ${req.tool} in this session is the host's own tool, which runs no runtime background task; nothing was run`);
  const cwd = checkCwd(req.cwd, deps);
  const toolUseId = `host:${req.id}`;
  const approved: Record<string, unknown> = { ...req.input, run_in_background: true };
  const pre = await deps.preToolUse({ toolUseId, toolName: req.tool, input: approved });
  if ("refuse" in pre) throw new HostRunCommandRefusal("hook_denied", pre.refuse);
  // A hook's rewrite applies to the three approved fields; the call stays a background one.
  const input = pre.input !== undefined ? { ...pickApproved(pre.input), run_in_background: true } : approved;

  let taskId: string | undefined;
  const emitFrame = (frame: BackgroundTaskMessage): void => {
    if (frame.subtype === "task_started") {
      // Every task this call starts (the command, and what it leaves running) is the host's alone unless asked.
      if (!req.notifyModel) markTaskHostOnly(frame.task_id);
      if (taskId === undefined) {
        taskId = frame.task_id;
        deps.emitFrame({ ...frame, host_request_id: req.id });
        return;
      }
    }
    deps.emitFrame(frame);
  };
  const result = await deps.execute({ id: toolUseId, name: req.tool, input }, { ...(cwd !== undefined ? { cwd } : {}), emitFrame });
  const failed = result.isError === true || taskId === undefined;
  await deps.postToolUse({ toolUseId, toolName: req.tool, input, output: result.output, isError: failed });
  if (taskId === undefined) throw new HostRunCommandRefusal("no_task", `run_command: ${req.tool} started no background task: ${result.output.slice(0, 2000)}`);
  return { taskId };
}

function pickApproved(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ["command", "timeout", "description"] as const) if (input[key] !== undefined) out[key] = input[key];
  return out;
}
