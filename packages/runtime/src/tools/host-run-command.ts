// WINTER-ONLY: `run_command` (`Query.runCommand`). The host starts a shell command it has already approved, as a
// BACKGROUND task of the session, exactly as the model's own `run_in_background: true` call of the same tool would
// run: the runtime's own built-in tool of that name, the same per-command sandbox request, env, task registry and
// output file. What differs:
//
//   - only the runtime's built-in runs. A tool the HOST serves under that name (an SDK server's replacement, as on
//     Windows) and a built-in this system lacks (PowerShell on a Mac) are refused `no_task` before anything runs, no
//     hook included: the host starts and tracks such a command itself (running it here first would run it twice);
//   - no permission prompt (`canUseTool`): the host approved this exact input. The PreToolUse and PostToolUse hooks
//     still run, with `host_started: true` and the tool_use_id `host:<id>`, so a hook may still refuse it at run time;
//   - `cwd` (optional) must lie inside the session's allowed working folders, as a `cd` the tool carries must;
//   - the task's `task_started` carries `host_request_id`, and its end is the HOST's to hear: nothing about it is
//     queued for the model, and nothing its hooks say (an async hook's later output included) joins the conversation,
//     unless the host asks (`notifyModel`). It never starts a model turn itself;
//   - idempotent by `id`: a repeat answers the same task id, also after the task ended. Once its task has started an
//     id is never forgotten while the task runs; past `MAX_REMEMBERED_IDS` ids the oldest ENDED one is forgotten.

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
/** Past this many remembered ids the oldest whose task has ended is forgotten (a running one never is). */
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
   * Why the tool registered under this name can't run a host command here, or undefined when it can: it is the HOST's
   * own (an SDK server's replacement), or a built-in this system lacks (correctly absent), or unknown. Asked first:
   * such a request is refused before anything runs.
   */
  cannotRun(toolName: string): string | undefined;
  /** Is this task still running? (An id whose task runs is never forgotten.) */
  taskRunning(taskId: string): boolean;
  /** A line for the host alone (a hook that failed after the task started). */
  noticeToHost(text: string): void;
  /** The session's live working folder (a relative `cwd` resolves against it). */
  currentCwd(): string;
  /** Every folder a working directory may be in: the session's own and its added folders. */
  allowedFolders(): readonly string[];
  /** The PreToolUse hooks, with `host_started` and the given tool_use id. */
  /** `tellsModel`: the host asked for the model to hear of this call (`notifyModel`); otherwise what a hook says beyond its decision is the host's alone. */
  preToolUse(call: { toolUseId: string; toolName: string; input: Record<string, unknown>; tellsModel: boolean }): Promise<HostPreToolUseOutcome>;
  /** The PostToolUse (or, for a failed start, PostToolUseFailure) hooks, with `host_started`. Observational. */
  postToolUse(call: { toolUseId: string; toolName: string; input: Record<string, unknown>; output: string; isError: boolean; tellsModel: boolean }): Promise<void>;
  /** Runs the session's registered tool for one call, with the call's own cwd and frame sink. */
  execute(call: { id: string; name: string; input: Record<string, unknown> }, opts: { cwd?: string; hostStarted: true; emitFrame: (frame: BackgroundTaskMessage) => void }): Promise<{ output: string; isError?: boolean }>;
  /** The session's frame sink (what the tool would have written to). */
  emitFrame(frame: BackgroundTaskMessage): void;
}

// Process-wide, keyed by session and id: the promise, so a repeat that arrives while the first is still starting
// shares it, and its task id once started. A refusal is forgotten (the host may try again); a started task is remembered.
interface Remembered {
  run: Promise<{ taskId: string }>;
  taskId?: string;
}
const started = new Map<string, Remembered>();
// The host-started calls by `${sessionId}\0host:<id>`: whether the host asked for the model to hear of it. Read when the
// session folds hook output (an async hook finishing later) into the conversation: `hostCallTellsModel`.
const hostCalls = new Map<string, boolean>();

/** Test-only: forget every remembered id. */
export function resetHostRunCommandsForTest(): void {
  started.clear();
  hostCalls.clear();
}

/**
 * For a hook output tied to `toolUseId`: undefined when it is no host-started call of this session (the model's own
 * call); otherwise whether the host asked for the model to hear of it (`notifyModel`).
 */
export function hostCallTellsModel(sessionId: string, toolUseId: string | undefined): boolean | undefined {
  return toolUseId === undefined ? undefined : hostCalls.get(`${sessionId}\u0000${toolUseId}`);
}

/** Forgets the oldest remembered ids whose task has ended (never one still starting or running) until within the bound. */
function evict(deps: HostRunCommandDeps): void {
  if (started.size <= MAX_REMEMBERED_IDS) return;
  for (const [key, entry] of started) {
    if (started.size <= MAX_REMEMBERED_IDS) return;
    if (entry.taskId === undefined || deps.taskRunning(entry.taskId)) continue;
    started.delete(key);
    const sep0 = key.indexOf("\u0000");
    hostCalls.delete(`${key.slice(0, sep0)}\u0000host:${key.slice(sep0 + 1)}`);
  }
}

/** Starts (or, for a known id, answers) the host's command. Rejects with a `HostRunCommandRefusal`. */
export function runHostCommand(req: HostRunCommandRequest, deps: HostRunCommandDeps): Promise<{ taskId: string }> {
  const key = `${deps.sessionId}\u0000${req.id}`;
  const known = started.get(key);
  if (known !== undefined) return known.run;
  const entry: Remembered = { run: Promise.resolve({ taskId: "" }) };
  entry.run = start(req, deps, (taskId) => (entry.taskId = taskId));
  started.set(key, entry);
  evict(deps);
  entry.run.catch(() => {
    if (started.get(key) === entry) started.delete(key);
  });
  return entry.run;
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

async function start(req: HostRunCommandRequest, deps: HostRunCommandDeps, onStarted: (taskId: string) => void): Promise<{ taskId: string }> {
  // First, before the cwd check, the hooks or the tool: only the runtime's own built-in runs from here.
  const cannot = deps.cannotRun(req.tool);
  if (cannot !== undefined) throw new HostRunCommandRefusal("no_task", `run_command: ${req.tool} ${cannot}; nothing was run`);
  const cwd = checkCwd(req.cwd, deps);
  const toolUseId = `host:${req.id}`;
  const callKey = `${deps.sessionId}\u0000${toolUseId}`;
  hostCalls.set(callKey, req.notifyModel);
  // Bounded too: a refused call's entry outlives its refusal (an async hook of it may still finish), so the oldest go
  // past twice the id bound; an entry that old has no hook output left to fold (an async hook is cut off long before).
  while (hostCalls.size > 2 * MAX_REMEMBERED_IDS) hostCalls.delete(hostCalls.keys().next().value!);
  const approved: Record<string, unknown> = { ...req.input, run_in_background: true };
  const pre = await deps.preToolUse({ toolUseId, toolName: req.tool, input: approved, tellsModel: req.notifyModel });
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
        onStarted(taskId);
        deps.emitFrame({ ...frame, host_request_id: req.id });
        return;
      }
    }
    deps.emitFrame(frame);
  };
  // NEVER TWICE: once the task has started nothing below may reject (a rejection forgets the id, and a repeat would
  // start the command again). A failure after the start is the host's to hear, and the answer is still the task.
  let result: { output: string; isError?: boolean };
  try {
    result = await deps.execute({ id: toolUseId, name: req.tool, input }, { ...(cwd !== undefined ? { cwd } : {}), hostStarted: true, emitFrame });
  } catch (err) {
    if (taskId === undefined) throw err;
    deps.noticeToHost(`run_command ${req.id}: ${req.tool} failed after its task ${taskId} started: ${errorText(err)}`);
    result = { output: errorText(err), isError: true };
  }
  const failed = result.isError === true || taskId === undefined;
  try {
    await deps.postToolUse({ toolUseId, toolName: req.tool, input, output: result.output, isError: failed, tellsModel: req.notifyModel });
  } catch (err) {
    deps.noticeToHost(`run_command ${req.id}: the ${failed ? "PostToolUseFailure" : "PostToolUse"} hooks failed: ${errorText(err)}`);
  }
  if (taskId === undefined) throw new HostRunCommandRefusal("no_task", `run_command: ${req.tool} started no background task: ${result.output.slice(0, 2000)}`);
  return { taskId };
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, 2000);

function pickApproved(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ["command", "timeout", "description"] as const) if (input[key] !== undefined) out[key] = input[key];
  return out;
}
