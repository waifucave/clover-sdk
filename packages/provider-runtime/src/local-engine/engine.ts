// THE LOCAL MODEL ENGINE: one `llama-server` process this SDK starts, shares and lets go. No Ollama, no other app, no
// account, no key.
//
//   * ON DEMAND. Nothing runs until a turn asks (`acquire`); turns that ask while it loads share that one start.
//   * ONE COPY. One engine object is one process with one slot: turns of many sessions queue in it. Sessions in other
//     processes reach the same one through `door.ts`.
//   * LET GO. `idleMs` after the last turn ended the process is stopped, which gives back all its memory. There is one
//     timer and no polling: an idle engine is no process at all.
//   * NEVER ON A COMPUTER TOO SMALL. The pin says what the model needs; below it `acquire` refuses in plain words
//     before anything is loaded.
//   * NOTHING LEAVES THE COMPUTER. It listens on 127.0.0.1 behind a key made for this run, is told to stay offline, and
//     writes no conversation text anywhere (errors only).
//
// The server is the maker's own build and does the chat template, the tool-call form of each model family and pictures
// itself; this file knows processes and memory, nothing of tokens.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { freemem, totalmem } from "node:os";
import { dirname, join } from "node:path";
import type { LocalEngineFiles } from "./files.ts";
import type { LocalModelPin } from "./pins.ts";

/** How long the engine is kept after its last turn. */
export const LOCAL_ENGINE_IDLE_MS = 5 * 60_000;
/** The longest a start may take: a slow disk reading a few gigabytes. */
export const LOCAL_ENGINE_START_MS = 180_000;
const HEALTH_POLL_MS = 100;
const STOP_GRACE_MS = 3_000;

export type LocalEngineErrorCode = "not-installed" | "too-little-memory" | "start-failed" | "stopped";

/** Why the local model can't answer, in words a person can read. */
export class LocalEngineError extends Error {
  override readonly name = "LocalEngineError";
  constructor(readonly code: LocalEngineErrorCode, message: string) {
    super(message);
  }
}

export interface ComputerMemory {
  totalBytes: number;
  /** What is free now, where the system says it truthfully; undefined on a Mac (whose "free" leaves out what it would
   *  give back at once). */
  freeBytes?: number;
}

export function computerMemory(): ComputerMemory {
  const totalBytes = totalmem();
  if (process.platform === "darwin") return { totalBytes };
  if (process.platform === "linux") {
    try {
      const kb = /^MemAvailable:\s+(\d+) kB$/m.exec(readFileSync("/proc/meminfo", "utf8"))?.[1];
      if (kb !== undefined) return { totalBytes, freeBytes: Number(kb) * 1024 };
    } catch { /* the plain reading below */ }
  }
  return { totalBytes, freeBytes: freemem() };
}

const gb = (bytes: number): string => (bytes / 1024 ** 3).toFixed(bytes < 10 * 1024 ** 3 ? 1 : 0).replace(/\.0$/, "");

/** Whether this computer can run the model: undefined, or the plain reason it can't. `total` is for good; `free` may pass. */
export function memoryRefusal(model: Pick<LocalModelPin, "minTotalMemoryBytes" | "minFreeMemoryBytes" | "displayName">, memory: ComputerMemory): { lasting: boolean; reason: string } | undefined {
  if (memory.totalBytes < model.minTotalMemoryBytes) {
    return { lasting: true, reason: `This computer has too little memory for the local model: it has ${gb(memory.totalBytes)} GB and ${model.displayName} needs ${gb(model.minTotalMemoryBytes)} GB.` };
  }
  if (memory.freeBytes !== undefined && memory.freeBytes < model.minFreeMemoryBytes) {
    return { lasting: false, reason: `There isn't enough free memory for the local model right now: ${gb(memory.freeBytes)} GB is free and ${model.displayName} needs ${gb(model.minFreeMemoryBytes)} GB. Close something and try again.` };
  }
  return undefined;
}

export interface LocalEngineLease {
  /** `http://127.0.0.1:<port>/v1` */
  baseUrl: string;
  apiKey: string;
  /** The turn is over. Called once; further calls do nothing. */
  release(): void;
}

export type LocalEngineState = "off" | "starting" | "ready";

export interface LocalEngine {
  readonly model: LocalModelPin;
  state(): LocalEngineState;
  /** Why the model can't be started now, or undefined. Starts nothing. */
  refusal(): { lasting: boolean; reason: string } | undefined;
  /** Starts the engine if it isn't running and holds it for one turn. */
  acquire(signal?: AbortSignal): Promise<LocalEngineLease>;
  /** Stops it now, whoever holds it. It may be acquired again. */
  stop(): Promise<void>;
}

export interface LocalEngineOptions {
  files: LocalEngineFiles;
  idleMs?: number;
  startMs?: number;
  /** A folder of the host's for the one small record that lets the next run stop a process a crash left behind. */
  stateDir?: string;
  memory?(): ComputerMemory;
  /** Test seam: starts the server. */
  launch?(args: string[], env: Record<string, string>): ChildProcess;
  log?(line: string): void;
}

/** The server's arguments for one model. Exported so a measurement runs exactly what a person's computer runs. */
export function localEngineArgs(files: LocalEngineFiles, port: number, idleMs: number = LOCAL_ENGINE_IDLE_MS, processorOnly = false): string[] {
  const m = files.model;
  const s = m.sampling;
  return [
    "--model", files.weights,
    ...(files.vision === undefined ? [] : ["--mmproj", files.vision]),
    "--alias", m.id,
    "--host", "127.0.0.1",
    "--port", String(port),
    "--offline",
    "--no-ui",
    "--no-slots",
    // The context the catalog row states, never the largest that fits; one slot, so turns queue and the memory is known.
    "--ctx-size", String(m.contextTokens),
    "--parallel", "1",
    // The prompts of other sessions kept in memory between turns: the default keeps up to 8 GB of them.
    "--cache-ram", "256",
    "--ctx-checkpoints", "4",
    // A small model on a person's computer answers at once instead of thinking first.
    "--reasoning", "off",
    "--temp", String(s.temperature),
    "--top-k", String(s.topK),
    "--top-p", String(s.topP),
    "--min-p", String(s.minP),
    "--repeat-penalty", String(s.repeatPenalty),
    ...(s.presencePenalty === undefined ? [] : ["--presence-penalty", String(s.presencePenalty)]),
    // Errors only: at any higher level the server's log could carry what a person wrote.
    "--log-verbosity", "1",
    // Without the graphics chip: how it is started once a start with it has failed here.
    ...(processorOnly ? ["--device", "none", ...(files.vision === undefined ? [] : ["--no-mmproj-offload"])] : []),
    // This process stops it when idle. Should this process die first, the server lets the model go by itself.
    "--sleep-idle-seconds", String(Math.max(60, Math.ceil((idleMs * 2) / 1000))),
  ];
}

/** The few variables a program needs to run at all; the host's own (keys among them) are never handed on. */
function childEnv(apiKey: string): Record<string, string> {
  const env: Record<string, string> = { LLAMA_API_KEY: apiKey };
  for (const name of ["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "SystemRoot", "SYSTEMROOT", "windir", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "XDG_RUNTIME_DIR", "XDG_DATA_DIRS", "VK_ICD_FILENAMES", "VK_DRIVER_FILES"]) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close(() => (port > 0 ? resolve(port) : reject(new Error("no free port"))));
    });
  });
}

const wait = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

/** Rejects when `signal` aborts first; `promise` itself goes on (another turn may be waiting for it). */
function orAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException("aborted", "AbortError"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason ?? new DOMException("aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

interface Running {
  child: ChildProcess;
  baseUrl: string;
  apiKey: string;
  exited: Promise<void>;
  gone: boolean;
  /** It is being stopped on purpose. */
  ending: boolean;
}

const RECORD = "local-engine-process.json";

export function createLocalEngine(o: LocalEngineOptions): LocalEngine {
  const idleMs = o.idleMs ?? LOCAL_ENGINE_IDLE_MS;
  const log = o.log ?? (() => {});
  const record = o.stateDir === undefined ? undefined : join(o.stateDir, RECORD);
  let running: Running | undefined;
  let starting: Promise<Running> | undefined;
  let held = 0;
  let idle: ReturnType<typeof setTimeout> | undefined;
  /** Raised by `stop()`: a start under way when it was called doesn't survive it. */
  let epoch = 0;
  /** The server died by itself while it could use the graphics chip (a driver that doesn't work is the usual reason): from
   *  then on, as long as this host runs, it is started on the processor alone. */
  let processorOnly = false;

  const killAtExit = (): void => { running?.child.kill("SIGKILL"); };

  const refusal = (): { lasting: boolean; reason: string } | undefined => {
    if (running !== undefined && !running.gone) return undefined;
    return memoryRefusal(o.files.model, (o.memory ?? computerMemory)());
  };

  /** A process this host's last run left behind (it crashed, or was killed): stopped, once it has shown that it holds the
   *  key that run made. Anything else on that port, or under that process id by now, is left alone. */
  const stopLeftover = async (): Promise<void> => {
    if (record === undefined) return;
    let left: { pid?: unknown; port?: unknown; key?: unknown };
    try { left = JSON.parse(readFileSync(record, "utf8")) as typeof left; } catch { return; }
    rmSync(record, { force: true });
    if (typeof left.pid !== "number" || typeof left.port !== "number" || typeof left.key !== "string") return;
    try {
      const ask = async (headers: Record<string, string>): Promise<number> => {
        const r = await fetch(`http://127.0.0.1:${left.port as number}/props`, { headers, signal: AbortSignal.timeout(500) });
        await r.body?.cancel();
        return r.status;
      };
      if (await ask({}) === 401 && await ask({ authorization: `Bearer ${left.key}` }) === 200) process.kill(left.pid, "SIGKILL");
    } catch { /* nothing answers there: nothing was left */ }
  };

  const start = async (at: number): Promise<Running> => {
    await stopLeftover();
    const port = await freePort();
    const apiKey = randomBytes(24).toString("base64url");
    const withChip = !processorOnly;
    const args = localEngineArgs(o.files, port, idleMs, processorOnly);
    const env = childEnv(apiKey);
    const began = Date.now();
    const child = o.launch?.(args, env) ?? spawn(o.files.server, args, { cwd: dirname(o.files.server), env, stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let tail = "";
    child.stderr?.on("data", (chunk: Buffer) => { tail = (tail + chunk.toString("utf8")).slice(-2_000); });
    const run: Running = {
      child, apiKey, baseUrl: `http://127.0.0.1:${port}/v1`, gone: false, ending: false,
      exited: new Promise<void>((resolve) => {
        const over = (): void => {
          run.gone = true;
          if (withChip && !run.ending) processorOnly = true;
          if (running === run) running = undefined;
          resolve();
        };
        child.once("exit", over);
        child.once("error", (err) => { tail = err.message; over(); });
      }),
    };
    if (record !== undefined && child.pid !== undefined) {
      try {
        mkdirSync(dirname(record), { recursive: true });
        writeFileSync(record, JSON.stringify({ pid: child.pid, port, key: apiKey }), { mode: 0o600 });
      } catch { /* without it a crash leaves the server to let the model go by itself */ }
    }
    const deadline = began + (o.startMs ?? LOCAL_ENGINE_START_MS);
    for (;;) {
      if (at !== epoch) {
        run.ending = true;
        child.kill("SIGKILL");
        throw new LocalEngineError("stopped", "The local model was stopped while it was starting.");
      }
      if (run.gone && withChip) {
        log("the local model didn't start with this computer's graphics chip; it starts on the processor");
        return await start(at);
      }
      if (run.gone) {
        const why = tail.trim().split("\n").at(-1)?.slice(0, 300);
        throw new LocalEngineError("start-failed", `The local model couldn't start on this computer${why === undefined || why === "" ? "" : `: ${why}`}.`);
      }
      const ok = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2_000) }).then(async (r) => { await r.body?.cancel(); return r.ok; }, () => false);
      if (ok) break;
      if (Date.now() > deadline) {
        run.ending = true;
        child.kill("SIGKILL");
        throw new LocalEngineError("start-failed", "The local model took too long to start on this computer.");
      }
      await wait(HEALTH_POLL_MS);
    }
    log(`the local model is ready (${o.files.model.id}, ${Date.now() - began} ms)`);
    return run;
  };

  const settle = (): void => {
    if (idle !== undefined) clearTimeout(idle);
    idle = undefined;
    if (held > 0 || running === undefined) return;
    idle = setTimeout(() => { if (held === 0) void engine.stop(); }, idleMs);
    idle.unref?.();
  };

  const engine: LocalEngine = {
    model: o.files.model,
    state: () => (running !== undefined ? "ready" : starting !== undefined ? "starting" : "off"),
    refusal,
    async acquire(signal) {
      if (signal?.aborted === true) throw signal.reason ?? new DOMException("aborted", "AbortError");
      held += 1;
      if (idle !== undefined) clearTimeout(idle);
      idle = undefined;
      try {
        if (running === undefined || running.gone) {
          if (starting === undefined) {
            const no = refusal();
            if (no !== undefined) throw new LocalEngineError("too-little-memory", no.reason);
            const at = epoch;
            process.once("exit", killAtExit);
            starting = start(at).then((run) => { running = run; return run; }).finally(() => {
              starting = undefined;
              if (running === undefined) process.removeListener("exit", killAtExit);
              settle();
            });
            starting.catch(() => {});
          }
          await orAborted(starting, signal);
        }
        const run = running;
        if (run === undefined) throw new LocalEngineError("stopped", "The local model stopped.");
        let over = false;
        return {
          baseUrl: run.baseUrl,
          apiKey: run.apiKey,
          release: () => {
            if (over) return;
            over = true;
            held -= 1;
            settle();
          },
        };
      } catch (err) {
        held -= 1;
        settle();
        throw err;
      }
    },
    async stop() {
      epoch += 1;
      if (idle !== undefined) clearTimeout(idle);
      idle = undefined;
      await starting?.catch(() => {});
      const run = running;
      running = undefined;
      process.removeListener("exit", killAtExit);
      if (run !== undefined && !run.gone) {
        run.ending = true;
        run.child.kill("SIGTERM");
        const over = await Promise.race([run.exited.then(() => true), wait(STOP_GRACE_MS).then(() => false)]);
        if (!over) run.child.kill("SIGKILL");
        await run.exited;
        log("the local model was let go");
      }
      if (record !== undefined) rmSync(record, { force: true });
    },
  };
  return engine;
}
