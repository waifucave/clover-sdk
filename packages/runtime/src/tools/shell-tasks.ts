// The shell kit: the runtime's command tools, usable OUTSIDE a runtime session.
//
// WHAT IT IS. `createShellTasks(deps)` gives a host the same `exec_command` / `write_stdin` / stop / list the runtime's
// own Bash tool, its background tasks and `write_stdin` run, and it is the SAME code: `exec_command` calls the Bash
// executor (tools/impl/bash.ts) with a context built from `deps`, `write_stdin` is `answerWriteStdin`
// (tools/impl/write-stdin-core.ts, which the runtime's `write_stdin` tool also calls), and every task it starts is a row
// of the runtime's one process table (tools/impl/background-task-runtime.ts). There is no second table: a command
// started here is listed, stopped and notified by the same registry as a Bash call's, with its output in the same kind
// of file and read back at the same offsets.
//
// WHAT IT DOES NOT DO: JUDGE. Whether a command may run, in which folder, with which rules, is the CALLER's door
// (a card, a floor, a rule set); the kit runs what it is handed. The sandbox the runner applies (`deps.sandboxSettings`,
// or the caller's own fenced `deps.spawner`) is the only fence inside it. A caller that wants a command judged judges it
// before calling `exec_command`.
//
// WHAT IS INJECTED (`ShellTasksDeps`): the spawner (default: the runtime's own `runCommand`; a host passes its own fenced
// one, with the runtime's `RunCommandOptions`/`RunCommandResult` shape), the sink a command's end is sent to, the folder
// output files go under, and the clocks `write_stdin` waits on. A remote run (a command another computer runs, whose
// output arrives over a link) is attached with `remote()`: no local process, the same table, file and read-back.
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BackgroundTaskMessage } from "@waifucave/clover-agent-sdk";
import type { SessionTempDirPaths } from "../paths/temp.ts";
import { type RunCommandOptions, type RunCommandResult, runCommand } from "../sandbox/spawn.ts";
import type { SandboxSettings } from "../sandbox/profile.ts";
import { DEFAULT_MAX_STREAMED_BYTES } from "../sandbox/execution-limits.ts";
import { createBackgroundTask, openTaskOutputStream } from "./background-tasks.ts";
import { bashBackgroundSummary, bashExecutor } from "./impl/bash.ts";
import { getTask, killedTaskSummary, listRunningTasks, markTaskHostOnly, startTracking, stopTask, updateTask, type BackgroundTaskStatus } from "./impl/background-task-runtime.ts";
import { answerWriteStdin, REAL_CLOCK, type WriteStdinClock } from "./impl/write-stdin-core.ts";
import { createSessionReadState } from "./read-state.ts";
import type { ToolExecutionContext } from "./registry.ts";

/** Starts a command: the runtime's `runCommand`, or a host's own fenced one of the same shape. */
export type ShellSpawner = (opts: RunCommandOptions) => Promise<RunCommandResult>;

/** A command's end, sent to `deps.notify` once per task. */
export interface ShellTaskNotice {
  task_id: string;
  status: "completed" | "failed" | "stopped";
  summary: string;
  output_file: string;
}

export interface ShellTasksDeps {
  /** The folder commands start in (relative `workdir`s resolve against it); a `cd` inside it moves the kit's live folder. */
  cwd: string;
  /** Where the kit keeps its files: output files go under `<outputDir>/tasks/`, a command's scratch folder is `<outputDir>/scratchpad/`. Made if missing. */
  outputDir: string;
  /** Names the kit's rows in the table (a task of another owner is invisible to it). Default: a fresh id. */
  sessionId?: string;
  spawner?: ShellSpawner;
  /** A background command ended (completed, failed, stopped). Never throws into the kit. */
  notify?: (notice: ShellTaskNotice) => void;
  /** The clocks `write_stdin` waits on and `exec_command` measures wall time with. */
  clock?: WriteStdinClock;
  /** The runner's sandbox settings (default `{}`: the runtime's ordinary sandbox). */
  sandboxSettings?: SandboxSettings;
  /** The home the sandbox's own denies are built from (default: the OS home). */
  home?: string;
  /** Folders besides `cwd` a `workdir` or a `cd` may go to. */
  extraRoots?: readonly string[];
  /** The most output a remote run writes to its file, in bytes (default: the local runner's cap). */
  maxStreamedBytes?: number;
}

export interface ExecCommandInput {
  cmd: string;
  workdir?: string;
  /** Milliseconds. Foreground defaults to 2 min, max 10 min. Background has no default limit, max 2 hours if set. */
  timeout?: number;
  description?: string;
  run_in_background?: boolean;
}

/** A foreground command's result; a non-zero `exit_code` is an ordinary result. `null`: a timeout, a stop or a stream kill. */
export interface ExecCommandDone {
  output: string;
  exit_code: number | null;
  wall_time_seconds: number;
}
/** A background command, started: its input is open for `write_stdin`. */
export interface ExecCommandStarted {
  task_id: string;
  output_file: string;
}
export type ExecCommandResult = ExecCommandDone | ExecCommandStarted;

export interface WriteStdinInput {
  task_id: string;
  chars?: string;
  /** End the command's input after `chars` (a later write is refused). */
  eof?: boolean;
  yield_time_ms?: number;
}
export interface WriteStdinResult {
  output: string;
  running: boolean;
  status: string;
}

export interface ShellTaskInfo {
  task_id: string;
  command: string | undefined;
  description: string;
  output_file: string;
  status: BackgroundTaskStatus;
  /** Its input is open: `write_stdin` can write to it. */
  interactive: boolean;
}

/** A command that could not be started, or was refused before it ran; the message is the runtime's own text for it. */
export class ShellTaskError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShellTaskError";
  }
}

export interface RemoteTaskStart {
  command: string;
  description?: string;
  /**
   * Sends input to the remote command (`eof: true`: end its input after `data`, which may be empty). Throw (or reject)
   * when it can't. Absent: the task takes no input and `write_stdin` says so.
   */
  writeInput?: (data: string, eof: boolean) => void | Promise<void>;
  /** Stops the remote command. */
  stop?: () => void;
}

export interface RemoteTask {
  task_id: string;
  output_file: string;
  /**
   * A chunk of the remote command's output, in arrival order. Resolves when the file has taken it: a feeder that
   * awaits it is held back while the disk catches up. Past the byte cap the output is cut (a note says where) and the
   * remote command is stopped, as a local run's is.
   */
  onOutput(chunk: string | Uint8Array, stream: "stdout" | "stderr"): Promise<void>;
  /** The remote command ended: `exit_code` null for a signal, a timeout or a lost link. Notifies once. */
  end(outcome: { exit_code: number | null; timed_out?: boolean }): void;
}

export interface ShellTasks {
  /** Run a command; a foreground one resolves when it ends, a background one at once. Throws `ShellTaskError` for a refusal (nothing ran). */
  exec_command(input: ExecCommandInput, signal?: AbortSignal): Promise<ExecCommandResult>;
  /** Input to a running background command and what it printed in answer. A refusal (finished, unknown, foreign or foreground command, closed input) throws `ShellTaskError` with the runtime's own one line. */
  write_stdin(input: WriteStdinInput): Promise<WriteStdinResult>;
  /** Stop a running background command of this kit; false for an unknown, foreign or finished one. */
  stop(task_id: string): boolean;
  /** This kit's running background commands. */
  list(): ShellTaskInfo[];
  /** Attach a command another computer runs: its output is fed through `onOutput`, and everything else (file, read-back, `write_stdin`, stop, notice) is the same. */
  remote(start: RemoteTaskStart): RemoteTask;
  /**
   * Stop every running command of this kit, remote ones included (a remote one whose host never ended it is marked
   * ended and its file closed), and let go of the kit's entry in the module's list (a later command registers it again).
   */
  stopAll(): void;
  /** The same as `stopAll()`: for a host that is done with the kit. */
  dispose(): void;
}

/** Output a remote run may have waiting for the disk before it is cut, in bytes. */
const REMOTE_QUEUE_BYTES = 64 * 1024 * 1024;

/** Each kit's way to stop all of its commands, by its session id. */
const kits = new Map<string, () => void>();

/** How many kits are registered (for tests). */
export function shellKitCountForTest(): number {
  return kits.size;
}

/** Stop every running command of the kit with this session id, or of every kit; each is let go of as well. */
export function stopAllShellTasks(sessionId?: string): void {
  if (sessionId !== undefined) {
    kits.get(sessionId)?.();
    return;
  }
  for (const stop of [...kits.values()]) stop();
}

const errorText = (output: string): string => (output.startsWith("Error: ") ? output.slice("Error: ".length) : output);

export function createShellTasks(deps: ShellTasksDeps): ShellTasks {
  const sessionId = deps.sessionId ?? `shell-kit-${randomUUID()}`;
  const clock = deps.clock ?? REAL_CLOCK;
  const spawner = deps.spawner;
  const paths: SessionTempDirPaths = { root: deps.outputDir, scratchpad: join(deps.outputDir, "scratchpad"), tasks: join(deps.outputDir, "tasks") };
  mkdirSync(paths.scratchpad, { recursive: true, mode: 0o700 });
  const roots = [deps.cwd, ...(deps.extraRoots ?? [])];
  let liveCwd = deps.cwd;
  const readState = createSessionReadState({ cwd: deps.cwd });
  const home = deps.home ?? homedir();

  const emitFrame = (frame: BackgroundTaskMessage): void => {
    if (deps.notify === undefined || frame.type !== "system" || frame.subtype !== "task_notification") return;
    try {
      deps.notify({ task_id: frame.task_id, status: frame.status, summary: frame.summary, output_file: frame.output_file });
    } catch {
      /* a sink that throws never breaks the kit */
    }
  };

  const contextFor = (signal: AbortSignal | undefined): ToolExecutionContext => ({
    cwd: liveCwd,
    home,
    sessionId,
    readState,
    emitFrame,
    permissions: { probeReadAccess: () => "silent" },
    tempDir: paths.scratchpad,
    sandboxSettings: deps.sandboxSettings ?? {},
    taskOutputRoot: paths,
    ...(spawner !== undefined ? { shellRunner: spawner } : {}),
    ...(signal !== undefined ? { signal } : {}),
    session: {
      setCwd: (p: string) => { liveCwd = p; },
      addBoundedRoot: (p: string) => { roots.push(p); },
      removeBoundedRoot: (p: string) => { const i = roots.indexOf(p); if (i >= 0) roots.splice(i, 1); },
      setPermissionMode() {},
      getBoundedRoots: () => [...roots],
      getPermissionMode: () => "default",
      getSessionRoot: () => deps.cwd,
      setSessionRoot() {},
    },
  });

  const owns = (taskId: string): boolean => {
    const task = getTask(taskId);
    return task !== undefined && task.kind === "bash" && task.emitter?.sessionId === sessionId;
  };

  /** The remote runs not yet ended: how to end each one here. */
  const openRemotes = new Map<string, () => void>();
  const stopOne = (taskId: string): boolean => {
    const task = getTask(taskId);
    if (task === undefined || !owns(taskId) || task.status !== "running" || task.isBackgrounded === false) return false;
    updateTask(taskId, { status: "stopped", endTime: Date.now(), notification: { summary: killedTaskSummary(task.kind, task.description) } });
    stopTask(taskId);
    return true;
  };
  const stopAll = (): void => {
    // Let go first: only this kit's own entry (a newer kit may have taken the same session id).
    if (kits.get(sessionId) === stopAll) kits.delete(sessionId);
    for (const t of listRunningTasks()) if (t.kind === "bash" && t.emitter?.sessionId === sessionId) stopOne(t.taskId);
    for (const close of [...openRemotes.values()]) close();
  };
  /** Registered while the kit may have commands; a command started after a stopAll() registers it again. */
  const register = (): void => {
    kits.set(sessionId, stopAll);
  };
  register();

  return {
    stopAll,
    dispose: stopAll,

    async exec_command(input, signal) {
      register();
      const started = clock.now();
      const background = input.run_in_background === true;
      const result = await bashExecutor.execute(
        {
          command: input.cmd,
          ...(input.workdir !== undefined ? { workdir: input.workdir } : {}),
          ...(input.timeout !== undefined ? { timeout: input.timeout } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(background ? { run_in_background: true, interactive: true } : {}),
        },
        contextFor(signal),
      );
      const structured = result.structured as { output?: string; exit_code?: number | null; task_id?: string; output_file?: string } | undefined;
      if (structured === undefined) throw new ShellTaskError(errorText(result.output));
      if (structured.task_id !== undefined && structured.output_file !== undefined) {
        // The kit's commands tell its sink, never the runtime's model queue.
        markTaskHostOnly(structured.task_id);
        return { task_id: structured.task_id, output_file: structured.output_file };
      }
      return { output: structured.output ?? "", exit_code: structured.exit_code ?? null, wall_time_seconds: Math.round((clock.now() - started) / 10) / 100 };
    },

    async write_stdin(input) {
      const answered = await answerWriteStdin(input, { sessionId }, clock);
      if (answered.isError === true) throw new ShellTaskError(errorText(answered.output));
      return JSON.parse(answered.output) as WriteStdinResult;
    },

    stop(taskId) {
      return stopOne(taskId);
    },

    list() {
      return listRunningTasks()
        .filter((t) => t.kind === "bash" && t.emitter?.sessionId === sessionId && t.isBackgrounded !== false)
        .map((t) => ({ task_id: t.taskId, command: t.command, description: t.description, output_file: t.outputPath, status: t.status, interactive: t.writeStdin !== undefined }));
    },

    remote(start) {
      register();
      const { taskId, outputPath } = createBackgroundTask("bash", paths);
      const description = start.description ?? start.command;
      const out = openTaskOutputStream(outputPath);
      const { writeInput } = start;
      startTracking({
        taskId,
        kind: "bash",
        outputPath,
        description,
        command: start.command,
        isBackgrounded: true,
        emitter: { emitFrame, sessionId },
        ...(writeInput !== undefined ? { writeStdin: async (data: string) => { await writeInput(data, false); }, closeStdin: () => { void Promise.resolve(writeInput("", true)).catch(() => {}); } } : {}),
        ...(start.stop !== undefined ? { stop: start.stop } : {}),
      });
      markTaskHostOnly(taskId);
      const cap = deps.maxStreamedBytes ?? DEFAULT_MAX_STREAMED_BYTES;
      let ended = false;
      /** No more output is written: the cap was reached, the queue overflowed, or the run ended. */
      let cut = false;
      let written = 0;
      const closeFile = (): void => {
        if (!out.writableEnded) out.end();
      };
      const cutAt = (note: string): void => {
        cut = true;
        out.write(`\n[${note}]\n`);
        closeFile();
        // As a local run past its cap is killed, the remote command is stopped.
        stopOne(taskId);
      };
      const end = (outcome: { exit_code: number | null; timed_out?: boolean }): void => {
        if (ended) return;
        ended = true;
        cut = true;
        openRemotes.delete(taskId);
        closeFile();
        if (getTask(taskId)?.status !== "running") return; // a stop already recorded its verdict
        const status = outcome.timed_out === true || outcome.exit_code === null ? "failed" : outcome.exit_code === 0 ? "completed" : "failed";
        updateTask(taskId, { status, endTime: Date.now(), notification: { summary: bashBackgroundSummary(description, status, outcome.exit_code) } });
      };
      // A stop of the whole kit: the command is stopped and, since its host may never call end(), it is ended here.
      openRemotes.set(taskId, () => {
        stopOne(taskId);
        end({ exit_code: null });
      });
      return {
        task_id: taskId,
        output_file: outputPath,
        async onOutput(chunk) {
          if (cut) return;
          const bytes = typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
          if (out.writableLength + bytes.length > REMOTE_QUEUE_BYTES) {
            cutAt(`output cut at ${written} bytes: it arrived faster than it could be written`);
            return;
          }
          const room = cap - written;
          const piece = bytes.length > room ? bytes.subarray(0, Math.max(0, room)) : bytes;
          written += piece.length;
          const drained = piece.length > 0 && !out.write(piece);
          if (bytes.length > room) cutAt(`output cut at ${cap} bytes`);
          if (drained && !out.writableEnded) await new Promise<void>((resolve) => { out.once("drain", resolve); out.once("close", resolve); });
        },
        end,
      };
    },
  };
}
