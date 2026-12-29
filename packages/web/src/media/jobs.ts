// One download job per address and set of options. A big download is not tied to the call that asked for it: the first
// WebFetch starts the job in the background and waits for it up to about eight minutes (under the plugin tool call's ten,
// with room for the hand-back); done in time, the file is handed back as before; not done, the answer says how far it got,
// and a second call for the same address and options ATTACHES to the running job (no second program, no restart).
//
// What a job keeps, and where:
// * Its files live in a folder of its own under the host's temp folder (`<tmpDir>/job-<hash of the key>`): a restart of
//   the host process finds the same folder and the download CONTINUES there (yt-dlp's `--continue`; a direct link's
//   next Range request starts at the partial file's size). A host that clears its temp folder at start (MOSS's engine
//   does) loses the partial: the next call finds no job and no folder, and starts again from zero, which its answer says
//   ("Download started").
// * Every path the job's program reports writing is RECORDED (in memory, and in a small file in the job's own folder so a
//   restarted host process knows them too), each with its `.part`, `.ytdl` and merge-temp siblings built from the recorded
//   path. Clean-up (after the hand-back, and after an hour with no call for the key) unlinks exactly those paths, each
//   after an `lstat` and never through a link, and then removes the folder, which fails (and says so in the log) when
//   something unrecorded is left in it. Never a glob, a pattern, a recursive removal, or a path from a tool call.
// * A job that gets no new byte for ten minutes is ended (its program's own last words go in the answer).
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rmdir, unlink, writeFile } from "node:fs/promises";
import { extname, isAbsolute, join, resolve, sep } from "node:path";
import { fmtBytes, MediaError } from "./media.ts";
import type { JobHooks, Wanted } from "./extract/resolve/ytdlp.ts";

/** How long one call waits for its job: under the plugin tool call's ten minutes, with room for the hand-back. */
export const JOB_WAIT_MS = 8 * 60_000;
/** No new byte for this long ends a job. */
export const JOB_STALL_MS = 10 * 60_000;
/** A job nobody has called about for this long is removed, files and all. */
export const JOB_IDLE_MS = 60 * 60_000;
/** How often a running job's files are looked at for progress. */
export const JOB_POLL_MS = 2_000;
/** The recorded paths of a job, kept in its own folder. */
/** The name is the one MOSS's web plugin used, kept so a job folder and a host's rows read the same after the move. */
export const JOB_RECORD_FILE = ".moss-job.json";
const RECORD_FILE = JOB_RECORD_FILE;
/** The rate is read over this much of the most recent look-ups. */
const RATE_WINDOW_MS = 30_000;

/** The key of a download: what is fetched and the options that change what comes out. Audio only ignores the picture's
 *  options, so they are left out of it. */
export function jobHash(kind: "ytdlp" | "direct", url: string, want?: Wanted): string {
  const w = want === undefined ? {} : want.audioOnly === true ? { audioOnly: true } : { maxHeight: want.maxHeight ?? null, fps: want.fps ?? null, container: want.container ?? null };
  return createHash("sha256").update(`${kind}\n${url}\n${JSON.stringify(w)}`).digest("hex");
}

export interface JobManagerOptions {
  now?: () => number;
  waitMs?: number;
  stallMs?: number;
  idleMs?: number;
  pollMs?: number;
  /** A direct link is fetched in Range requests of this many bytes (under the core's 2 GiB for one request). */
  rangeBytes?: number;
  log?: (line: string) => void;
}

/** A time a timer is set to: a positive number, no longer than a timer holds (2^31 - 1 ms; a longer one fires at
 *  once); anything else is the default. */
function timerMs(value: number | undefined, fallback: number): number {
  return Math.min(typeof value === "number" && value > 0 ? value : fallback, 2 ** 31 - 1);
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

/** The siblings yt-dlp (and the merge step) make from a file's path: what to look for besides the path itself. */
function siblings(path: string): string[] {
  const ext = extname(path);
  const stem = ext === "" ? path : path.slice(0, -ext.length);
  return [path, `${path}.part`, `${path}.ytdl`, ...(ext === "" ? [] : [`${stem}.temp${ext}`])];
}

export class Job {
  readonly dir: string;
  readonly ac = new AbortController();
  /** Everything the job's program reported writing, siblings included: full paths inside `dir`, nothing else. */
  readonly records = new Set<string>();
  readonly startedAt: number;
  lastCallAt: number;
  total: number | undefined;
  bytes = 0;
  done = false;
  /** A call took the finished file (a second waiter on the same job finds it taken). */
  taken = false;
  /** The job ended without a file and kept its partial: the next call for the key carries on from it. */
  failed = false;
  stalledMs: number | undefined;
  promise: Promise<Settled<unknown>> = Promise.resolve({ ok: true, value: undefined });
  #samples: { t: number; b: number }[] = [];
  #growthAt: number;
  #persist: Promise<void> = Promise.resolve();
  timer: ReturnType<typeof setInterval> | undefined;

  readonly hash: string;
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  constructor(hash: string, tmpDir: string, now: () => number, log: (line: string) => void) {
    this.hash = hash;
    this.now = now;
    this.log = log;
    this.dir = join(tmpDir, `job-${hash.slice(0, 24)}`);
    this.startedAt = this.lastCallAt = this.#growthAt = now();
  }

  #inside(p: string): string | undefined {
    if (!isAbsolute(p)) return undefined;
    const r = resolve(p);
    return r.startsWith(this.dir + sep) ? r : undefined;
  }

  /** A path the program says it writes: recorded with its siblings, if it is inside the job's own folder. */
  record(path: string): void {
    let p = this.#inside(path);
    if (p === undefined) return;
    // A partial or state file names the file it belongs to.
    p = p.replace(/\.(part|ytdl)$/, "");
    if (p === join(this.dir, RECORD_FILE)) return;
    const before = this.records.size;
    for (const s of siblings(p)) this.records.add(s);
    if (this.records.size !== before) this.#persist = this.#persist.then(() => writeFile(join(this.dir, RECORD_FILE), JSON.stringify([...this.records]), { mode: 0o600 })).catch(() => {});
  }

  /** The recorded paths an earlier host half left (the job's own file; a broken or missing one is empty). */
  async load(): Promise<void> {
    try {
      const list: unknown = JSON.parse(await readFile(join(this.dir, RECORD_FILE), "utf8"));
      if (Array.isArray(list)) for (const p of list) if (typeof p === "string") { const q = this.#inside(p); if (q !== undefined) this.records.add(q); }
    } catch {
      // none
    }
  }

  async flush(): Promise<void> {
    await this.#persist;
  }

  /** Looks at the job's folder: the bytes in it (a read only: what is removed later is only what was recorded), the rate
   *  over the last half minute, and whether anything grew. What a program reports writing is not relied on for this. */
  async poll(): Promise<void> {
    let sum = 0;
    for (const name of await readdir(this.dir).catch(() => [] as string[])) {
      if (name === RECORD_FILE) continue;
      const st = await lstat(join(this.dir, name)).catch(() => undefined);
      if (st?.isFile() === true) sum += st.size;
    }
    const t = this.now();
    if (sum > this.bytes) this.#growthAt = t;
    this.bytes = sum;
    this.#samples.push({ t, b: sum });
    while (this.#samples.length > 2 && t - this.#samples[0]!.t > RATE_WINDOW_MS) this.#samples.shift();
  }

  /** Bytes a second, from the recent look-ups; `undefined` while there is nothing to tell. */
  rate(): number | undefined {
    const first = this.#samples[0], last = this.#samples.at(-1);
    if (first === undefined || last === undefined || last.t <= first.t || last.b <= first.b) return undefined;
    return (last.b - first.b) / ((last.t - first.t) / 1000);
  }

  idleFor(): number {
    return this.now() - this.#growthAt;
  }

  /** What a program that runs in this job is given. */
  hooks(): JobHooks {
    return {
      record: (p) => this.record(p),
      planned: (b) => { this.total = b; },
      have: async () => { await this.poll(); return this.bytes; },
      where: () => (this.total === undefined ? fmtBytes(this.bytes) : `${fmtBytes(Math.min(this.bytes, this.total))} of ${fmtBytes(this.total)}`),
      stalledFor: () => this.stalledMs,
    };
  }

  /** Removes exactly what was recorded, then the folder. */
  async clean(): Promise<void> {
    await this.flush();
    for (const p of [...this.records, join(this.dir, RECORD_FILE)]) {
      const st = await lstat(p).catch(() => undefined);
      if (st === undefined) continue;
      if (st.isDirectory()) { this.log(`web: a download's recorded path ${p} is a folder; left alone`); continue; }
      // `unlink` of a link removes the link, never what it points at.
      await unlink(p).catch((e: NodeJS.ErrnoException) => { if (e.code !== "ENOENT") this.log(`web: couldn't remove ${p}: ${e.code ?? "an error"}`); });
    }
    this.records.clear();
    await rmdir(this.dir).catch((e: NodeJS.ErrnoException) => { if (e.code !== "ENOENT") this.log(`web: the download folder ${this.dir} was left: ${e.code ?? "an error"} (something not recorded is in it)`); });
  }
}

export type CallResult<T> = { done: true; job: Job; settled: Settled<T> } | { done: false; job: Job; fresh: boolean };

export class JobManager {
  readonly jobs = new Map<string, Job>();
  readonly now: () => number;
  readonly waitMs: number;
  readonly stallMs: number;
  readonly idleMs: number;
  readonly pollMs: number;
  readonly rangeBytes: number;
  readonly log: (line: string) => void;
  #sweeper: ReturnType<typeof setInterval> | undefined;

  constructor(o: JobManagerOptions = {}) {
    this.now = o.now ?? Date.now;
    // Zero is a wait too: a call then answers at once with how far its download got.
    this.waitMs = o.waitMs === 0 ? 0 : timerMs(o.waitMs, JOB_WAIT_MS);
    this.stallMs = o.stallMs ?? JOB_STALL_MS;
    this.idleMs = o.idleMs ?? JOB_IDLE_MS;
    this.pollMs = timerMs(o.pollMs, JOB_POLL_MS);
    this.rangeBytes = o.rangeBytes ?? 1024 ** 3;
    this.log = o.log ?? ((l) => console.error(l));
  }

  /** The job for `hash` (started with `start` when there is none), waited for up to the wait limit or the call's end.
   *  Finished: its outcome (the caller hands the file back and then `release`s the job). Not finished: the job, and
   *  whether this call started it. A call that is cancelled leaves the job running. */
  async call<T>(hash: string, tmpDir: string, start: (job: Job) => Promise<T>, o: { signal: AbortSignal; deadlineAt?: number }): Promise<CallResult<T>> {
    await this.sweep();
    let job = this.jobs.get(hash);
    // A job that ended without a file and kept its partial: this call starts the key's job again, over the same folder.
    if (job?.failed === true) {
      this.jobs.delete(hash);
      job = undefined;
    }
    const fresh = job === undefined;
    if (job === undefined) {
      const made = new Job(hash, tmpDir, this.now, this.log);
      job = made;
      this.jobs.set(hash, made);
      made.promise = (async (): Promise<Settled<unknown>> => {
        try {
          await mkdir(made.dir, { recursive: true, mode: 0o700 });
          await made.load();
          await made.poll();
          made.timer = setInterval(() => void this.#watch(made), this.pollMs);
          made.timer.unref?.();
          return { ok: true, value: await start(made) };
        } catch (error) {
          return { ok: false, error };
        } finally {
          made.done = true;
          if (made.timer !== undefined) clearInterval(made.timer);
          await made.poll().catch(() => {});
        }
      })();
      this.#sweeping();
    }
    job.lastCallAt = this.now();
    const room = o.deadlineAt === undefined ? Infinity : o.deadlineAt - Date.now() - 30_000;
    const waitMs = Math.min(this.waitMs, Math.max(1_000, room));
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const winner = await Promise.race([
        job.promise.then(() => "done" as const),
        new Promise<"wait">((res) => { timer = setTimeout(() => res("wait"), waitMs); }),
        new Promise<never>((_, rej) => {
          if (o.signal.aborted) rej(new MediaError("stopped"));
          onAbort = () => rej(new MediaError("stopped"));
          o.signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
      if (winner === "done") return { done: true, job, settled: (await job.promise) as Settled<T> };
      await job.poll();
      return { done: false, job, fresh };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort !== undefined) o.signal.removeEventListener("abort", onAbort);
    }
  }

  /** A look at a running job: its progress, and the stall limit. */
  async #watch(job: Job): Promise<void> {
    if (job.done) return;
    await job.poll().catch(() => {});
    if (!job.done && job.stalledMs === undefined && job.idleFor() >= this.stallMs) {
      job.stalledMs = job.idleFor();
      job.ac.abort();
    }
  }

  /** The answer for a job that is still going: how far it got, the rate and the time left when known. */
  text(job: Job, fresh: boolean): string {
    const done = job.total === undefined ? job.bytes : Math.min(job.bytes, job.total);
    const of = job.total === undefined
      ? `${fmtBytes(done)} so far`
      : `${fmtBytes(done)} of ${fmtBytes(job.total)} (${job.total > 0 ? Math.min(99, Math.floor((done / job.total) * 100)) : 0}%)`;
    const rate = job.rate();
    const left = rate !== undefined && job.total !== undefined && job.total > done ? (job.total - done) / rate : undefined;
    return `${fresh ? "Download started" : "Still downloading"}: ${of}${rate === undefined ? "" : `, ${fmtBytes(rate)}/s`}${left === undefined ? "" : `, about ${timeLeft(left)} left`}. `
      + "Call WebFetch again with the same URL and options to keep waiting; it does not restart or lower the quality.";
  }

  /** A job that is over: its files are removed, except that a job which ended without a file and holds a partial keeps it
   *  (until the idle hour) so that the next call for the key continues it. */
  async finish(job: Job, o: { keep: boolean }): Promise<void> {
    await job.poll().catch(() => {});
    if (o.keep && job.bytes > 0) {
      job.failed = true;
      await job.flush();
      return;
    }
    await this.release(job);
  }

  /** Ends a job and removes what it recorded (after the hand-back, a failure, or the idle hour). */
  async release(job: Job): Promise<void> {
    if (this.jobs.get(job.hash) === job) this.jobs.delete(job.hash);
    if (job.timer !== undefined) clearInterval(job.timer);
    job.ac.abort();
    // The program is gone before its files are: nothing writes while they are removed.
    await Promise.race([job.promise, new Promise((r) => setTimeout(r, 5_000).unref?.())]);
    await job.clean();
    this.#sweeping();
  }

  /** Removes every job nobody has called about for the idle hour. */
  async sweep(): Promise<void> {
    const t = this.now();
    for (const job of [...this.jobs.values()]) if (t - job.lastCallAt >= this.idleMs) await this.release(job);
  }

  /** Stops every running program and leaves the files (this host half is going; the next one continues them). */
  async close(): Promise<void> {
    if (this.#sweeper !== undefined) clearInterval(this.#sweeper);
    this.#sweeper = undefined;
    const all = [...this.jobs.values()];
    this.jobs.clear();
    for (const job of all) {
      if (job.timer !== undefined) clearInterval(job.timer);
      job.ac.abort();
    }
    await Promise.race([Promise.allSettled(all.map((j) => j.promise)), new Promise((r) => setTimeout(r, 5_000).unref?.())]);
  }

  /** The idle sweep runs while there is a job. */
  #sweeping(): void {
    if (this.jobs.size > 0 && this.#sweeper === undefined) {
      this.#sweeper = setInterval(() => void this.sweep(), Math.min(60_000, this.idleMs));
      this.#sweeper.unref?.();
    } else if (this.jobs.size === 0 && this.#sweeper !== undefined) {
      clearInterval(this.#sweeper);
      this.#sweeper = undefined;
    }
  }
}

/** "3 minutes", "about an hour and 5 minutes": a time left, roughly. */
export function timeLeft(sec: number): string {
  if (sec < 60) return "under a minute";
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} minute${min === 1 ? "" : "s"}`;
  const h = Math.floor(min / 60), m = min % 60;
  return `${h} hour${h === 1 ? "" : "s"}${m === 0 ? "" : ` ${m} minute${m === 1 ? "" : "s"}`}`;
}

let shared: JobManager | undefined;
/** The host half's one manager: every WebFetch of every session shares it, so one address is one job. */
export function sharedJobs(): JobManager {
  return (shared ??= new JobManager());
}
export async function closeSharedJobs(): Promise<void> {
  const m = shared;
  shared = undefined;
  await m?.close();
}
