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
//     writes no conversation text anywhere (errors only), but for a host that asks to keep what the model has read (`reading.ts`).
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
import { KeptReading, type EngineAddress, type KeptReadingOptions } from "./reading.ts";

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
  /** The turn is over. Called once; further calls do nothing. `tokens`: how much of the chat the engine holds now, when the answer said so. */
  release(tokens?: number): void;
}

/** `stopping`: told to stop, its process not over yet, its memory not given back. `off`: no process. */
export type LocalEngineState = "off" | "starting" | "ready" | "stopping";

export interface LocalEngine {
  readonly model: LocalModelPin;
  state(): LocalEngineState;
  /** Why the model can't be started now, or undefined. Starts nothing. */
  refusal(): { lasting: boolean; reason: string } | undefined;
  /** Starts the engine if it isn't running and holds it for one turn. `chat` names the chat the turn is of, for a host that keeps what the model
   *  has read (`LocalEngineOptions.reading`): then turns come one at a time, and what was read of this chat is brought back first. */
  acquire(signal?: AbortSignal, chat?: string): Promise<LocalEngineLease>;
  /** What was kept of this chat goes, now. */
  forget(chat: string): void;
  /** What was kept of every chat goes. For after `stop`: a running engine needs its folder. */
  forgetAll(): void;
  /** Stops it now, whoever holds it. It may be acquired again. */
  stop(): Promise<void>;
}

export interface LocalEngineOptions {
  files: LocalEngineFiles;
  idleMs?: number;
  startMs?: number;
  /** A folder of the host's for the one small record that lets the next run stop a process a crash left behind. */
  stateDir?: string;
  /** Keeps what the model has read of each chat, for when the engine has been let go. Absent: nothing a person wrote is ever written to the disk. */
  reading?: KeptReadingOptions;
  memory?(): ComputerMemory;
  /** Test seam: starts the server. */
  launch?(args: string[], env: Record<string, string>): ChildProcess;
  log?(line: string): void;
}

/** The server's arguments for one model. Exported so a measurement runs exactly what a person's computer runs. */
export function localEngineArgs(files: LocalEngineFiles, port: number, idleMs: number = LOCAL_ENGINE_IDLE_MS, processorOnly = false, readingFolder?: string): string[] {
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
    ...(readingFolder === undefined ? [] : ["--slot-save-path", readingFolder]),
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
  /** The chat its one slot holds, and every chat it may still hold in memory. */
  slot?: string;
  warm: Set<string>;
}

/** How much a chat has grown since it was last written before it is worth writing again: when another chat takes the slot (often, between two
 *  bots), and when the engine is let go. A file is about 13 KB a token. */
const GROWN_FOR_ANOTHER = 500;
const GROWN_AT_THE_END = 64;
/** A shorter chat is read again sooner than it is worth a file. */
const WORTH_TOKENS = 400;

const RECORD = "local-engine-process.json";

const addressOf = (run: Running): EngineAddress => ({ origin: run.baseUrl.replace(/\/v1$/, ""), apiKey: run.apiKey });

export function createLocalEngine(o: LocalEngineOptions): LocalEngine {
  const idleMs = o.idleMs ?? LOCAL_ENGINE_IDLE_MS;
  const log = o.log ?? (() => {});
  const record = o.stateDir === undefined ? undefined : join(o.stateDir, RECORD);
  let running: Running | undefined;
  let starting: Promise<Running> | undefined;
  /** The end of the process last told to stop, until it is over. */
  let ending: Promise<void> | undefined;
  const end = (run: Running, signal: "SIGTERM" | "SIGKILL"): void => {
    run.ending = true;
    const over = run.exited.then(() => { if (ending === over) ending = undefined; });
    ending = over;
    run.child.kill(signal);
  };
  let held = 0;
  let idle: ReturnType<typeof setTimeout> | undefined;
  /** Raised by `stop()`: a start under way when it was called doesn't survive it. */
  let epoch = 0;
  /** The server died by itself while it could use the graphics chip (a driver that doesn't work is the usual reason): from
   *  then on, as long as this host runs, it is started on the processor alone. */
  let processorOnly = false;
  const reading = o.reading === undefined ? undefined : new KeptReading(o.reading, o.files);
  /** Each chat's tokens, now and in its file. */
  const holds = new Map<string, number>();
  const kept = new Map<string, number>();
  /** With `reading`, one at a time: a turn, or the letting go. Everybody else waits here, in order. */
  let taken = false;
  const line: Array<() => void> = [];
  const take = async (signal?: AbortSignal): Promise<void> => {
    if (!taken) { taken = true; return; }
    await new Promise<void>((resolve, reject) => {
      const mine = (): void => { signal?.removeEventListener("abort", gone); resolve(); };
      const gone = (): void => { line.splice(line.indexOf(mine), 1); reject(signal!.reason ?? new DOMException("aborted", "AbortError")); };
      line.push(mine);
      signal?.addEventListener("abort", gone, { once: true });
    });
  };
  const give = (): void => { const next = line.shift(); if (next === undefined) taken = false; else next(); };

  /** Writes what the slot holds, if it has grown by `least` since it was last written. */
  const keepSlot = async (run: Running, least: number): Promise<void> => {
    const chat = run.slot;
    if (reading === undefined || chat === undefined || run.gone) return;
    const now = holds.get(chat);
    if (now !== undefined && (now < WORTH_TOKENS || now - (kept.get(chat) ?? 0) < least)) return;
    if (await reading.keep(addressOf(run), chat) && now !== undefined) kept.set(chat, now);
  };
  /** Before a turn of `chat`: what the engine read of it is there again, and what it read of the chat it held isn't lost for it. */
  const turnTo = async (run: Running, chat: string | undefined): Promise<void> => {
    if (reading === undefined || (chat === run.slot && chat !== undefined)) return;
    if (chat !== undefined) reading.remember(chat);
    // A chat of this run is in the engine's own memory still. One that isn't, and has a file, takes the slot by it: what the slot holds is then dropped.
    const back = chat !== undefined && !run.warm.has(chat) && reading.has(chat);
    await keepSlot(run, back ? GROWN_AT_THE_END : GROWN_FOR_ANOTHER);
    if (back) {
      if (run.slot !== undefined) run.warm.delete(run.slot);
      const tokens = await reading.bring(addressOf(run), chat);
      if (tokens !== undefined) { holds.set(chat, tokens); kept.set(chat, tokens); }
    }
    delete run.slot;
    if (chat !== undefined) { run.slot = chat; run.warm.add(chat); }
  };

  const killAtExit = (): void => { running?.child.kill("SIGKILL"); };

  const refusal = (): { lasting: boolean; reason: string } | undefined => {
    // One that is ending still has the memory the next one will use.
    if ((running !== undefined && !running.gone) || ending !== undefined) return undefined;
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
    // A folder that can't be had is no reason not to answer: nothing is kept then.
    let folder: string | undefined;
    try { reading?.prepare(); folder = reading?.folder; } catch { log("what the local model reads can't be kept: its folder can't be made"); }
    const port = await freePort();
    const apiKey = randomBytes(24).toString("base64url");
    const withChip = !processorOnly;
    const args = localEngineArgs(o.files, port, idleMs, processorOnly, folder);
    const env = childEnv(apiKey);
    const began = Date.now();
    const child = o.launch?.(args, env) ?? spawn(o.files.server, args, { cwd: dirname(o.files.server), env, stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let tail = "";
    child.stderr?.on("data", (chunk: Buffer) => { tail = (tail + chunk.toString("utf8")).slice(-2_000); });
    const run: Running = {
      child, apiKey, baseUrl: `http://127.0.0.1:${port}/v1`, gone: false, ending: false, warm: new Set(),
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
        end(run, "SIGKILL");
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
        end(run, "SIGKILL");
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
    idle = setTimeout(() => { if (held === 0) void letGo(); }, idleMs);
    idle.unref?.();
  };

  /** Nobody has written for a while. What was read is kept first; a turn that comes meanwhile waits for that and goes on with the same engine. */
  const letGo = async (): Promise<void> => {
    if (reading === undefined) return engine.stop();
    await take();
    try {
      if (running !== undefined && held === 0) await keepSlot(running, GROWN_AT_THE_END);
      if (held === 0) await engine.stop();
    } finally {
      give();
    }
  };

  const engine: LocalEngine = {
    model: o.files.model,
    state: () => (running !== undefined ? "ready" : starting !== undefined ? "starting" : ending !== undefined ? "stopping" : "off"),
    refusal,
    async acquire(signal, chat) {
      if (signal?.aborted === true) throw signal.reason ?? new DOMException("aborted", "AbortError");
      held += 1;
      if (idle !== undefined) clearTimeout(idle);
      idle = undefined;
      let mine = false;
      try {
        if (reading !== undefined) { await take(signal); mine = true; }
        // One copy: the next one starts when the last one's process is over.
        while (ending !== undefined) await orAborted(ending, signal);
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
        await turnTo(run, chat);
        signal?.throwIfAborted();
        let over = false;
        return {
          baseUrl: run.baseUrl,
          apiKey: run.apiKey,
          release: (tokens) => {
            if (over) return;
            over = true;
            if (chat !== undefined && reading !== undefined) {
              // Shorter than its file: the chat was begun anew, and the file is of another beginning.
              if (tokens === undefined || tokens < (kept.get(chat) ?? 0)) kept.delete(chat);
              if (tokens === undefined) holds.delete(chat); else holds.set(chat, tokens);
            }
            if (mine) give();
            held -= 1;
            settle();
          },
        };
      } catch (err) {
        if (mine) give();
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
        end(run, "SIGTERM");
        const over = await Promise.race([run.exited.then(() => true), wait(STOP_GRACE_MS).then(() => false)]);
        if (!over) run.child.kill("SIGKILL");
        await run.exited;
        log("the local model was let go");
      } else {
        // Another stop is under way (it was being let go for being idle): this one is over when that one is.
        await ending;
      }
      if (record !== undefined) rmSync(record, { force: true });
    },
    forget(chat) {
      holds.delete(chat);
      kept.delete(chat);
      reading?.forget(chat);
      if (running?.slot === chat) delete running.slot;
      running?.warm.delete(chat);
    },
    forgetAll() {
      holds.clear();
      kept.clear();
      reading?.forgetAll();
    },
  };
  return engine;
}
