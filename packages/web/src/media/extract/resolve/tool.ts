// MIT License, Copyright (c) 2026 yanlingLabs.
// yt-dlp for the runs that save no video: a video's page read as a document, and a captions file it writes.
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Programs } from '../programs.ts';
import { run, type RunResult } from '../util/run.ts';

export interface YtDlpTool {
  programs: Programs;
  env: NodeJS.ProcessEnv;
  run(args: string[], o: { signal: AbortSignal; timeoutMs: number }): Promise<RunResult>;
}

/** The host's yt-dlp with its helpers' caches in the host's temp folder. `interpreter`: a test's way to run a script. */
export async function ytDlpTool(programs: Programs, tmpDir: string, env: NodeJS.ProcessEnv, interpreter?: string): Promise<YtDlpTool> {
  const cache = join(tmpDir, 'extract-cache');
  await mkdir(join(cache, 'deno'), { recursive: true, mode: 0o700 });
  await mkdir(join(cache, 'xdg'), { recursive: true, mode: 0o700 });
  const withCaches = { ...env, DENO_DIR: join(cache, 'deno'), XDG_CACHE_HOME: join(cache, 'xdg') };
  return {
    programs, env,
    run: (args, o) => {
      const opts = { env: withCaches, cwd: tmpDir, ...o };
      return interpreter === undefined ? run(programs.ytDlp, args, opts) : run(interpreter, [programs.ytDlp, ...args], opts);
    },
  };
}
