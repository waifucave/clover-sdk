// MIT License, Copyright (c) 2026 yanlingLabs. Ported from video-extract-mcp's src/util/run.ts, without its status hooks.
import { spawn } from 'node:child_process';

/** The longest wait a timer holds (2^31 - 1 ms); a longer one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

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
    child.stdout.on('data', (d: string) => { if (opts.onStdout === undefined) stdout = take(stdout, d); else opts.onStdout(d); });
    child.stderr.on('data', (d: string) => { stderr = take(stderr, d); opts.onStderr?.(d); });
    child.on('error', (e) => { done(); reject(e); });
    // A child this run killed is answered when it is gone: its pipes may stay open in a process it started, which is
    // not this run's to wait for. A child that ended by itself is answered at `close`, with all it wrote.
    child.on('exit', (code) => {
      if (!killed) return;
      done();
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ stdout, stderr, code: code ?? -1, truncated });
    });
    child.on('close', (code) => { done(); resolve({ stdout, stderr, code: code ?? -1, truncated }); });
  });
}
