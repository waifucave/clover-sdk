import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { guestToolUnsupported } from "../../guest/file-session.ts";
import "../descriptors/index.ts"; // side-effect only: guarantees the "write_stdin" stub exists first.
import { replaceExecutor, type ToolExecutionContext, type ToolExecutor, type ToolResultPayload } from "../registry.ts";
import { getTask } from "./background-task-runtime.ts";

// `write_stdin({task_id, chars?, eof?, yield_time_ms?})`: input for a RUNNING BACKGROUND command, and what it printed in
// answer. `eof: true` ends the command's input after `chars` (through a pipe a Ctrl-D is just a byte, not end-of-file).
// Nested-only (opt-in descriptor). Only a background command started with `interactive: true` has an input pipe
// (bash.ts); a foreground command, a finished one and an unknown id have none, and are refused in one line.

const DEFAULT_WAIT_MS = 1_000;
const MAX_WAIT_MS = 10_000;
/** The output counts as settled once it has been quiet this long after the write's answer began. */
const QUIET_MS = 120;
const POLL_MS = 20;
const MAX_ANSWER_CHARS = 30_000;

const refuse = (message: string): ToolResultPayload => ({ output: `Error: ${message}`, isError: true });
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

function sizeOf(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/** The bytes of `path` from `from` on, as text (the runtime's own task output file). */
function readFrom(path: string, from: number): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const end = Math.min(fstatSync(fd).size, from + MAX_ANSWER_CHARS * 4);
    const buf = Buffer.alloc(Math.max(0, end - from));
    readSync(fd, buf, 0, buf.length, from);
    return buf.toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export const writeStdinExecutor: ToolExecutor = {
  async execute(rawInput: unknown, ctx: ToolExecutionContext): Promise<ToolResultPayload> {
    const guestRefusal = guestToolUnsupported(ctx, "write_stdin");
    if (guestRefusal !== undefined) return guestRefusal;
    const input = typeof rawInput === "object" && rawInput !== null ? (rawInput as Record<string, unknown>) : {};
    const taskId = input["task_id"];
    const chars = input["chars"] ?? "";
    const wait = input["yield_time_ms"];
    const eof = input["eof"];
    if (typeof taskId !== "string" || taskId.length === 0) return refuse("write_stdin requires a string field 'task_id'");
    if (typeof chars !== "string") return refuse("write_stdin: 'chars' must be a string");
    if (eof !== undefined && typeof eof !== "boolean") return refuse("write_stdin: 'eof' must be a boolean");
    if (wait !== undefined && (typeof wait !== "number" || !Number.isFinite(wait) || wait < 0)) return refuse("write_stdin: 'yield_time_ms' must be a non-negative number");
    const waitMs = Math.min(wait === undefined ? DEFAULT_WAIT_MS : (wait as number), MAX_WAIT_MS);

    const task = getTask(taskId);
    if (task === undefined || task.kind !== "bash" || (task.emitter !== undefined && task.emitter.sessionId !== ctx.sessionId)) return refuse(`no background command with id ${taskId}`);
    if (task.status !== "running") return refuse(`background command ${taskId} has finished (${task.status}); it takes no input`);
    if (task.isBackgrounded === false) return refuse(`command ${taskId} is a foreground command: only a background command has an input to write to`);
    if (task.writeStdin === undefined) return refuse(`background command ${taskId} has no input to write to (start it with interactive: true)`);

    const before = sizeOf(task.outputPath);
    if (chars.length > 0) {
      try {
        await task.writeStdin(chars);
      } catch (err) {
        return refuse(`could not write to command ${taskId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (eof === true) task.closeStdin?.();
    // Wait for the answer: until the output has grown and gone quiet (after eof: until the command ends), or the
    // command ends, or the wait runs out.
    const deadline = Date.now() + waitMs;
    let seen = before;
    let quietSince = Date.now();
    while (Date.now() < deadline && getTask(taskId)?.status === "running") {
      await sleep(POLL_MS);
      const now = sizeOf(task.outputPath);
      if (now !== seen) {
        seen = now;
        quietSince = Date.now();
      } else if (eof !== true && seen > before && Date.now() - quietSince >= QUIET_MS) break; // after eof: wait for the end
    }
    await sleep(0);
    let printed = readFrom(task.outputPath, before);
    if (printed.length > MAX_ANSWER_CHARS) printed = `${printed.slice(0, MAX_ANSWER_CHARS)}\n[answer cut at ${MAX_ANSWER_CHARS} characters; the rest is in ${task.outputPath}]`;
    const status = getTask(taskId)?.status ?? "stopped";
    return { output: JSON.stringify({ output: printed, running: status === "running", status }) };
  },
};

replaceExecutor("write_stdin", writeStdinExecutor);
