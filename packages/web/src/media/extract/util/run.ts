// MIT License, Copyright (c) 2026 yanlingLabs. Ported from video-extract-mcp's src/util/run.ts, without its status hooks.
import { spawn } from 'node:child_process';

/** The longest wait a timer holds (2^31 - 1 ms); a longer one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** After a child this run stopped is gone, its pipes are read until they have been quiet this long... */
const DRAIN_QUIET_MS = 50;
/** ...and never longer than this in all. */
const DRAIN_MAX_MS = 1_000;

export interface RunOpts {
  cwd?: string;
  /** Killed (SIGKILL) when it runs this long. */
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /** The call's signal: the child it started is killed when it aborts (no other process is). */
  signal?: AbortSignal;
  /** Each of stdout and stderr is kept to this many bytes (the rest is dropped and `truncated` says so). */
  maxBytes?: number;
  /** Called with each piece of stdout as it arrives; stdout is then not kept (a long download's progress lines are not
   *  worth holding), and `stdout` in the result is empty. */
  onStdout?: (chunk: string) => void;
  /** Called with each piece of stderr as it arrives (it is still kept). */
  onStderr?: (chunk: string) => void;
}

export interface RunResult { stdout: string; stderr: string; code: number; truncated: boolean }

/** Runs one program with an argument list (never a shell) and answers its output and exit code. A program that can't
 *  be started rejects. */
export async function run(cmd: string, args: string[], opts: RunOpts = {}): Promise<RunResult> {
  const cap = opts.maxBytes ?? 32 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted === true) { reject(new Error('stopped')); return; }
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    let truncated = false;
    const take = (have: string, d: string): string => {
      if (have.length + d.length <= cap) return have + d;
      truncated = true;
      return have + d.slice(0, Math.max(0, cap - have.length));
    };
    let killed = false; // by this run: its time ran out, or its signal came
    const kill = () => { killed = true; child.kill('SIGKILL'); };
    const timer = opts.timeoutMs ? setTimeout(kill, Math.min(opts.timeoutMs, MAX_TIMER_MS)) : null;
    const onAbort = kill;
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const done = () => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    let pieces = 0; // how many came, on both pipes
    child.stdout.on('data', (d: string) => { pieces += 1; if (opts.onStdout === undefined) stdout = take(stdout, d); else opts.onStdout(d); });
    child.stderr.on('data', (d: string) => { pieces += 1; stderr = take(stderr, d); opts.onStderr?.(d); });
    child.on('error', (e) => { done(); reject(e); });
    // A child that ended by itself is answered at `close`, with all it wrote. So is one this run killed, when its pipes
    // close with it; but they may stay open in a process it started, which is not this run's to wait for. What the
    // child wrote is already in the pipes when it is gone, so they are read on only until nothing has come for
    // DRAIN_QUIET_MS, and for DRAIN_MAX_MS at most: a process that keeps writing into them does not hold the answer.
    let quiet: ReturnType<typeof setTimeout> | undefined;
    let most: ReturnType<typeof setTimeout> | undefined;
    const answer = (code: number | null) => {
      clearTimeout(quiet);
      clearTimeout(most);
      done();
      resolve({ stdout, stderr, code: code ?? -1, truncated });
    };
    child.on('exit', (code) => {
      if (!killed) return;
      done();
      let over = false;
      const end = () => {
        if (over) return;
        over = true;
        child.stdout.destroy();
        child.stderr.destroy();
        answer(code);
      };
      // Either timer can be due before the pipes were looked at (this process was busy): `setImmediate` runs after a look at
      // them, so what was waiting there is read before the answer.
      const listen = (seen: number) => {
        quiet = setTimeout(() => setImmediate(() => { if (!over) { if (pieces === seen) end(); else listen(pieces); } }), DRAIN_QUIET_MS);
      };
      listen(pieces);
      most = setTimeout(() => setImmediate(end), DRAIN_MAX_MS);
      child.once('close', () => { over = true; });
    });
    child.on('close', answer);
  });
}
