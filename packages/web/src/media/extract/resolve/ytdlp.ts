// MIT License, Copyright (c) 2026 yanlingLabs. Adapted from video-extract-mcp's src/resolve/ytdlp.ts: the error
// classifier is ported as it was; the run is this package's (two runs, a size check between them, no quality cap, no
// captions). The caption fetching, the manual-subtitle retry and the range retry served the dropped transcript half and
// are not carried over. The cookie retry: only after the site refused without the person's sign-in, once per download,
// with the one site's cookies the host's sign-in seam read from the person's browser, in a jar in the host's temp folder
// that is removed when the run ends and is never logged or handed to the model.
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { run } from '../util/run.ts';
import { rangePastEnd } from '../util/range.ts';
import type { Programs } from '../programs.ts';
import type { ResolveFailure } from '../types.ts';
import { notAvailableYet, type SignInSeam } from '../seam.ts';
import { mediaWords, type MediaWords } from '../../contract.ts';

export { rangePastEnd };

export function classifyYtDlpError(stderr: string): ResolveFailure {
  const s = stderr.toLowerCase();
  if (/drm|widevine|protected by drm/.test(s)) {
    return { status: 'unsupported', reason: 'drm_protected', message: 'DRM-protected media', resolvedBy: 'ytdlp' };
  }
  if (/sign in|log in|login required|private video|members-only|age.?restricted|cookies/.test(s)) {
    return { status: 'auth_required', message: 'Authentication required', resolvedBy: 'ytdlp' };
  }
  if (/video unavailable|not available|has been removed|does not exist|404/.test(s)) {
    return { status: 'not_found', message: 'Media not found', resolvedBy: 'ytdlp' };
  }
  if (/unsupported url|no video formats|no suitable extractor/.test(s)) {
    return { status: 'unsupported', reason: 'extractor_unsupported', message: 'No extractor for this URL', resolvedBy: 'ytdlp' };
  }
  // The platform served metadata but refused the media transfer. Deliberately its own status rather than
  // extractor_failed: extractor_failed reads terminal ("this video cannot be had"), while this is nearly always
  // temporary and clears on its own. Ordered AFTER the auth check on purpose: "Sign in to confirm you're not a bot" is
  // bot-detection too, but a sign-in genuinely resolves it, so it stays auth_required. A bare 403 has no such remedy.
  if (/http error 403|403: forbidden|403 forbidden|http error 429|429: too many requests|too many requests|rate.?limit/.test(s)) {
    return {
      status: 'rate_limited',
      message: 'The platform served metadata but refused to hand over the media (HTTP 403/429). This is usually temporary '
        + 'rate limiting rather than a permanent failure: the same request often succeeds a few minutes later.',
      resolvedBy: 'ytdlp',
    };
  }
  // A raw "ffmpeg exited with code N" tells a caller nothing it can act on. Deliberately NOT reported as rate_limited:
  // without a 403/429 anywhere in stderr there is no evidence it was throttling.
  const ff = /ffmpeg exited with code (\d+)/.exec(s);
  if (ff) {
    return {
      status: 'extractor_failed',
      message: `ffmpeg could not fetch or mux the media (exit ${ff[1]}). Raw: ${stderr.slice(-200).trim()}`,
      resolvedBy: 'ytdlp',
    };
  }
  // Debug lines are dropped before the tail is taken, so a traceback does not bury what actually went wrong.
  const meaningful = stderr.split('\n')
    .filter((l) => !/^\s*\[debug\]/.test(l) && !/^\s+File "/.test(l) && !/^\s+self\./.test(l))
    .join('\n');
  return {
    status: 'extractor_failed',
    message: meaningful.slice(-300).trim() || stderr.slice(-300).trim() || 'yt-dlp failed',
    resolvedBy: 'ytdlp',
  };
}

// ---- what the bot may ask for --------------------------------------------------------------------------------------

export const CONTAINERS = ['mp4', 'mkv', 'webm', 'mov'] as const;
export type Container = (typeof CONTAINERS)[number];

/** The optional fields of a WebFetch call that shape the video. Nothing here is a cap by default: with none of them set,
 *  the best resolution and frame rate the site has are taken. */
export interface Wanted {
  /** The tallest picture wanted, in pixels: the best at or under it (the smallest above it when nothing is under). */
  maxHeight?: number;
  /** The highest frame rate wanted. */
  fps?: number;
  /** The container a video and its audio are merged into; the streams are copied, never re-encoded. */
  container?: Container;
  /** Only the audio, in the format the site has it (no re-encoding: this build's ffmpeg only copies). */
  audioOnly?: boolean;
}

/** The format selection: yt-dlp's own default sort picks the best, and a limit only ever narrows it on request. */
export function formatArgs(w: Wanted): string[] {
  if (w.audioOnly === true) return ['-f', 'ba/b', '-x', '--audio-format', 'best'];
  const sort: string[] = [];
  if (w.maxHeight !== undefined) sort.push(`res:${w.maxHeight}`);
  if (w.fps !== undefined) sort.push(`fps:${w.fps}`);
  return [
    '-f', 'bv*+ba/b',
    ...(sort.length > 0 ? ['-S', sort.join(',')] : []),
    // "mp4/mkv": the first of these that can hold the chosen streams as they are, so the best quality is never given
    // up to fit a container.
    '--merge-output-format', w.container ?? 'mp4/mkv',
  ];
}

/** What a progress line of the download run starts with: the final and the partial file's paths follow, tab-separated.
 *  The name is the one MOSS's web plugin used, kept so a host's existing fakes and rows read it unchanged. */
export const PROGRESS_TAG = 'MOSSPROG';

/** The arguments every run has, whatever it does. */
export function baseArgs(p: Programs, env: NodeJS.ProcessEnv, progress = false): string[] {
  const proxy = (env.HTTPS_PROXY ?? env.https_proxy ?? '').trim();
  return [
    '--ignore-config', '--no-playlist', '-I', '1', '--match-filters', '!is_live',
    '--js-runtimes', `${p.jsRuntime.kind}:${p.jsRuntime.path}`,
    '--ffmpeg-location', p.ffmpegDir,
    // This build's ffmpeg has no network protocols: yt-dlp's own downloader fetches everything.
    '--downloader', 'native',
    ...(proxy === '' ? [] : ['--proxy', proxy]),
    '--socket-timeout', '30', '--retries', '3', '--fragment-retries', '3', '-N', '4',
    '--no-warnings', '--color', 'no_color',
    // The download run reports each file it writes (the job records them and watches their size); the info run is silent.
    ...(progress
      ? ['--newline', '--progress', '--progress-delta', '2', '--progress-template', `download:${PROGRESS_TAG}\t%(progress.filename)s\t%(progress.tmpfilename)s`]
      : ['--no-progress']),
    // A partial file from an earlier run of this same download is continued, never started again.
    '--continue',
  ];
}

// ---- the run -------------------------------------------------------------------------------------------------------

/** The slice of yt-dlp's info dict this reads. */
export interface YtDlpInfo {
  _type?: string;
  entries?: YtDlpInfo[];
  title?: string; id?: string; extractor_key?: string; extractor?: string;
  uploader?: string | null; channel?: string | null;
  duration?: number | null;
  is_live?: boolean | null;
  width?: number | null; height?: number | null; fps?: number | null; ext?: string | null;
  filesize?: number | null; filesize_approx?: number | null;
  requested_formats?: Array<{ filesize?: number | null; filesize_approx?: number | null }>;
}

/** The info of the one video (a playlist's first entry when the address was a list). */
export function oneVideo(info: YtDlpInfo): YtDlpInfo | undefined {
  if (info._type === 'playlist') return info.entries?.find((e) => e !== null && typeof e === 'object');
  return info;
}

/** The size the chosen streams will have, and whether they are separate files to be merged; `undefined` when the site
 *  gives no size. */
export function plannedSize(v: YtDlpInfo): { bytes: number | undefined; merged: boolean } {
  const parts = v.requested_formats !== undefined && v.requested_formats.length > 0 ? v.requested_formats : [v];
  let total = 0;
  for (const f of parts) total += f.filesize ?? f.filesize_approx ?? 0;
  return { bytes: total > 0 ? total : undefined, merged: parts.length > 1 };
}

/** What the job this run belongs to offers: it records what yt-dlp writes (and so can remove exactly that later) and knows
 *  how far the download got. */
export interface JobHooks {
  /** A path yt-dlp says it writes. */
  record(path: string): void;
  /** The size the chosen streams will have, once known. */
  planned(bytes: number | undefined): void;
  /** Bytes already in the job's folder from an earlier run of the same download (a resume). */
  have(): Promise<number>;
  /** How far it got, in words ("1.2 GB of 3.4 GB"), for a line that says where a stop happened. */
  where(): string;
  /** Set when the job's signal was raised because no new byte came for too long: how long (ms). */
  stalledFor(): number | undefined;
}

export interface YtDlpDeps {
  programs: Programs;
  /** The plugin's own temp folder: the helpers' caches live under it. */
  tmpDir: string;
  /** The job's own folder (made, and removed, by the job): partial and finished files are written here. */
  workDir: string;
  env: NodeJS.ProcessEnv;
  /** The job's signal: raised to stop the run (the job's end, or a stall). Never the call's. */
  signal: AbortSignal;
  freeBytes: (dir: string) => Promise<number>;
  /** The person's own limit (the `maxVideoMB` setting) in bytes; `undefined` is none. */
  videoLimit: number | undefined;
  hooks: JobHooks;
  signIn?: SignInSeam;
  fmtBytes: (n: number) => string;
  /** Test seam: a program that runs yt-dlp as a script (`<launcher> <ytDlp> <args>`), for a fake that is a script. */
  launcher?: string;
  /** The host's name and where its video limit is set, in the answers. */
  words?: Partial<MediaWords>;
  /** More arguments for the info run only (the comments a document asks for). Left out, the info run is as always.
   *  When the run with them fails, the info run is made once more without them. */
  infoArgs?: string[];
}

export type YtDlpOutcome =
  /** The file is in `deps.workDir`. */
  | { kind: 'saved'; file: string; title?: string; uploader?: string; site?: string; durationSec?: number; width?: number; height?: number; fps?: number; ext: string; audioOnly: boolean } & InfoSeen
  /** The address isn't one yt-dlp takes (or it has no video): the caller falls back to the page. */
  | { kind: 'not_video' }
  /** It can't be saved, and why, as the model should read it. */
  | ({ kind: 'stopped'; text: string; failure?: ResolveFailure; keep?: true } & InfoSeen);

/** What the info run gave, on an outcome that came after it: the one video's info dict, and, when the run asked for
 *  comments failed and the video was read again without them, what yt-dlp said. */
export interface InfoSeen { info?: unknown; commentsFailed?: string }

/** How long a download was quiet, in words. */
export function quietFor(ms: number): string {
  if (ms >= 60_000) return `${Math.round(ms / 60_000)} minutes`;
  if (ms >= 1_000) return `${Math.round(ms / 1_000)} seconds`;
  return 'a moment';
}

/** The info run is stopped at this. The download run has no time limit: a job that gets no new byte for too long is ended
 *  by the job (`JobHooks.stalledFor`). */
export const YT_DLP_INFO_MS = 3 * 60_000;

function failureText(f: ResolveFailure, url: string, signIn: SignInSeam, app: string): string {
  let host = url;
  try { host = new URL(url).hostname; } catch { /* the address as it is */ }
  if (f.status === 'auth_required') return signIn.refusedText(host);
  if (f.status === 'unsupported' && f.reason === 'drm_protected') return `it is DRM-protected, which ${app} can't save`;
  if (f.status === 'not_found') return "it isn't available (removed, private, or the address is wrong)";
  if (f.status === 'rate_limited') return `${host} refused to hand over the media for now (usually temporary: try again in a few minutes)`;
  return `the video tool said: ${f.message}`;
}

/** Everything yt-dlp said, minus any JSON line, so a video's own title saying "sign in" never reads as an error. */
function diagnostics(r: { stdout: string; stderr: string }): string {
  return `${r.stderr}\n${r.stdout.split('\n').filter((l) => !l.trimStart().startsWith('{')).join('\n')}`;
}

export async function ytDlpFetch(url: string, want: Wanted, d: YtDlpDeps): Promise<YtDlpOutcome> {
  // The person's cookies for this one site, when a refusal brought them: a jar removed whatever way the run ends.
  const jar: { dir?: string; browser?: string } = {};
  try {
    const seen: InfoSeen = {};
    const out = await fetchWith(url, want, d, jar, seen);
    return out.kind === 'not_video' || seen.info === undefined ? out : { ...out, info: seen.info, ...(seen.commentsFailed === undefined ? {} : { commentsFailed: seen.commentsFailed }) };
  } finally {
    if (jar.dir !== undefined) await rm(jar.dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function fetchWith(url: string, want: Wanted, d: YtDlpDeps, jar: { dir?: string; browser?: string }, seen: InfoSeen): Promise<YtDlpOutcome> {
  const words = mediaWords(d.words);
  const signIn = d.signIn ?? notAvailableYet(words.app);
  let cookieArgs: string[] = [];
  /** After the site refused without the person's sign-in (never before): its cookies from their browser, once. 'retry'
   *  when there are some to try; otherwise what to answer. Refused again with them: their browser's sign-in page. */
  /** `p`, or `undefined` at once when the job's signal is raised first: a late answer is dropped, never written. */
  const unlessStopped = <T>(p: Promise<T>): Promise<T | undefined> => {
    if (d.signal.aborted) return Promise.resolve(undefined);
    return new Promise<T | undefined>((resolve, reject) => {
      const onAbort = () => resolve(undefined);
      d.signal.addEventListener('abort', onAbort, { once: true });
      p.then(
        (v) => { d.signal.removeEventListener('abort', onAbort); resolve(v); },
        (e: unknown) => { d.signal.removeEventListener('abort', onAbort); reject(e); },
      );
    });
  };
  const afterRefusal = async (f: ResolveFailure): Promise<'retry' | 'aborted' | Extract<YtDlpOutcome, { kind: 'stopped' }>> => {
    if (jar.dir !== undefined) {
      if (signIn.signIn === undefined) return { kind: 'stopped', text: failureText(f, url, signIn, words.app), failure: f };
      const text = await unlessStopped(signIn.signIn(url, jar.browser));
      return text === undefined || d.signal.aborted ? 'aborted' : { kind: 'stopped', text, failure: f };
    }
    if (signIn.cookies === undefined) return { kind: 'stopped', text: failureText(f, url, signIn, words.app), failure: f };
    // The person may take minutes to answer the system's question; a stop of the job ends the wait at once.
    const got = await unlessStopped(signIn.cookies(url, 'video'));
    if (got === undefined || d.signal.aborted) return 'aborted';
    if (got.kind === 'stopped') return { kind: 'stopped', text: got.text, failure: f };
    jar.dir = await mkdtemp(join(d.tmpDir, 'signin-'));
    if (got.browser !== undefined) jar.browser = got.browser;
    const file = join(jar.dir, 'cookies.txt');
    await writeFile(file, got.jar, { mode: 0o600 });
    cookieArgs = ['--cookies', file];
    return 'retry';
  };
  const cache = join(d.tmpDir, 'extract-cache');
  await mkdir(join(cache, 'deno'), { recursive: true, mode: 0o700 });
  await mkdir(join(cache, 'xdg'), { recursive: true, mode: 0o700 });
  await mkdir(d.workDir, { recursive: true, mode: 0o700 });
  const env: NodeJS.ProcessEnv = { ...d.env, DENO_DIR: join(cache, 'deno'), XDG_CACHE_HOME: join(cache, 'xdg') };
  const base = [...baseArgs(d.programs, d.env), ...formatArgs(want)];
  const exec = (args: string[], more: { timeoutMs?: number; onStdout?: (c: string) => void; onStderr?: (c: string) => void } = {}) => {
    const opts = { env, signal: d.signal, cwd: d.workDir, ...more };
    return d.launcher === undefined ? run(d.programs.ytDlp, args, opts) : run(d.launcher, [d.programs.ytDlp, ...args], opts);
  };
  /** The job's signal was raised: for a stall the outcome says so with what yt-dlp last said; otherwise the job is over. */
  const stoppedBy = (r: { stdout: string; stderr: string }): YtDlpOutcome => {
    const ms = d.hooks.stalledFor();
    if (ms === undefined) throw new Error('stopped');
    const said = diagnostics(r).trim().split('\n').filter((l) => l.trim() !== '').slice(-2).join(' ').slice(-300);
    return { kind: 'stopped', keep: true, text: `no new data came for ${quietFor(ms)}, so the download was ended at ${d.hooks.where()}${said === '' ? '' : `. yt-dlp said: ${said}`}` };
  };

  // 1. Ask what it would take, without taking it; a refusal for want of the person's sign-in asks again once with it.
  let extra = d.infoArgs ?? [];
  let info = await exec([...base, ...extra, '-J', '--', url], { timeoutMs: YT_DLP_INFO_MS });
  if (info.code !== 0 && extra.length > 0 && !d.signal.aborted) {
    const without = await exec([...base, '-J', '--', url], { timeoutMs: YT_DLP_INFO_MS });
    if (without.code === 0) {
      seen.commentsFailed = diagnostics(info).trim().split('\n').filter((l) => l.trim() !== '').slice(-2).join(' ').slice(-300);
      extra = [];
      info = without;
    }
  }
  for (;;) {
    if (d.signal.aborted) return stoppedBy(info);
    if (info.code === 0) break;
    const f = classifyYtDlpError(diagnostics(info));
    if (f.status === 'unsupported' && f.reason === 'extractor_unsupported') return { kind: 'not_video' };
    if (f.status !== 'auth_required') return { kind: 'stopped', text: failureText(f, url, signIn, words.app), failure: f };
    const next = await afterRefusal(f);
    if (next === 'aborted') return stoppedBy(info);
    if (next !== 'retry') return next;
    info = await exec([...base, ...cookieArgs, ...extra, '-J', '--', url], { timeoutMs: YT_DLP_INFO_MS });
  }
  let parsed: YtDlpInfo | undefined;
  try { parsed = JSON.parse(info.stdout.trim().split('\n').filter((l) => l.startsWith('{')).pop() ?? '') as YtDlpInfo; } catch { /* below */ }
  if (parsed === undefined) {
    // `!is_live` leaves a live stream out and prints nothing.
    if (/does not pass filter/i.test(info.stderr + info.stdout)) return { kind: 'stopped', text: "it is a live stream, which has no end to save" };
    return { kind: 'not_video' };
  }
  const v = oneVideo(parsed);
  if (v === undefined) return { kind: 'not_video' };
  seen.info = v;
  if (v.is_live === true) return { kind: 'stopped', text: 'it is a live stream, which has no end to save' };

  // 2. Does it fit? Before a byte is fetched: refuse only what could not, naming both sizes. No size given: go on, and
  // if the disk fills, say how far it got.
  const { bytes, merged } = plannedSize(v);
  d.hooks.planned(bytes);
  if (bytes !== undefined) {
    const shape = [v.height ? `${v.height}p` : '', v.fps ? `${Math.round(v.fps)} fps` : ''].filter(Boolean).join(' ');
    const what = `the video${shape === '' ? '' : ` (${shape})`}`;
    const askLess = want.audioOnly === true ? '' : ' Ask for a lower maxHeight, or audioOnly, for something smaller.';
    if (d.videoLimit !== undefined && bytes > d.videoLimit) {
      return { kind: 'stopped', text: `${what} is about ${d.fmtBytes(bytes)}, over the ${d.fmtBytes(d.videoLimit)} limit set in ${words.limitPlace}, so it wasn't saved.${askLess}` };
    }
    // Merging writes the merged file while the parts are still there; what an earlier run of this download already
    // holds is not needed again.
    const need = Math.max(0, bytes * (merged ? 2 : 1) - (await d.hooks.have()));
    const free = await d.freeBytes(d.workDir);
    if (need > free) {
      return { kind: 'stopped', text: `${what} needs ${d.fmtBytes(need)}${merged ? ' (its parts and the merged file)' : ''}; ${d.fmtBytes(free)} free on the disk, so it wasn't downloaded.${askLess}` };
    }
  }

  // 3. Take it. Each file it writes is reported as it goes (the job records them); the final path is what it prints last.
  const printed: string[] = [];
  /** A line that reports a file being written (on stdout, or on stderr: either may carry it); true when it was one. */
  const reported = (t: string): boolean => {
    if (t.startsWith(PROGRESS_TAG + '\t')) {
      for (const p of t.split('\t').slice(1)) if (isAbsolute(p)) d.hooks.record(p);
      return true;
    }
    const dest = /^\[download\] Destination: (.+)$/.exec(t) ?? /^\[download\] (.+) has already been downloaded$/.exec(t);
    if (dest === null) return false;
    if (isAbsolute(dest[1]!)) d.hooks.record(dest[1]!);
    return true;
  };
  /** Splits what arrives into lines and hands each whole one to `fn`. */
  const lines = (fn: (line: string) => void) => {
    let pending = '';
    return {
      push(chunk: string) {
        pending += chunk;
        let at: number;
        while ((at = pending.indexOf('\n')) >= 0) { fn(pending.slice(0, at).trim()); pending = pending.slice(at + 1); }
      },
      end() { fn(pending.trim()); pending = ''; },
    };
  };
  const fromStdout = lines((t) => { if (t !== '' && !reported(t) && isAbsolute(t)) printed.push(t); });
  const fromStderr = lines((t) => { if (t !== '') reported(t); });
  const dl = [...baseArgs(d.programs, d.env, true), ...formatArgs(want)];
  const take = async () => {
    const r = await exec([...dl, ...cookieArgs, '--no-simulate', '--print', 'after_move:filepath', '--restrict-filenames', '-P', d.workDir, '-o', '%(title).60B-%(id).24B.%(ext)s', '--', url], { onStdout: (c) => fromStdout.push(c), onStderr: (c) => fromStderr.push(c) });
    fromStdout.end();
    fromStderr.end();
    return r;
  };
  let out = await take();
  for (;;) {
    if (d.signal.aborted) return stoppedBy(out);
    if (out.code === 0) break;
    const said = diagnostics(out);
    if (/no space left on device|errno 28|\bENOSPC\b/i.test(said)) return { kind: 'stopped', keep: true, text: `the disk filled up at ${d.hooks.where()}, so the download stopped` };
    const f = classifyYtDlpError(said);
    if (f.status === 'auth_required') {
      // The site refused the media itself without the person's sign-in: once with it, the partial carried on.
      const next = await afterRefusal(f);
      if (next === 'aborted') return stoppedBy(out);
      if (next !== 'retry') return { ...next, keep: true };
      out = await take();
      continue;
    }
    // A refusal that comes back later (rate limit, a network failure) leaves a partial worth continuing.
    return { kind: 'stopped', text: failureText(f, url, signIn, words.app), failure: f, ...(f.status === 'rate_limited' || f.status === 'extractor_failed' ? { keep: true as const } : {}) };
  }
  const file = await producedFile(printed, d.workDir);
  if (file === undefined) return { kind: 'stopped', text: 'the video tool finished but wrote no file' };
  d.hooks.record(file);
  const ext = file.slice(file.lastIndexOf('.') + 1).toLowerCase();
  return {
    kind: 'saved', file, ext, audioOnly: want.audioOnly === true,
    ...(v.title ? { title: v.title } : {}),
    ...((v.uploader ?? v.channel) ? { uploader: (v.uploader ?? v.channel)! } : {}),
    ...((v.extractor_key ?? v.extractor) ? { site: (v.extractor_key ?? v.extractor)! } : {}),
    ...(typeof v.duration === 'number' && v.duration > 0 ? { durationSec: v.duration } : {}),
    ...(want.audioOnly === true ? {} : {
      ...(v.width ? { width: v.width } : {}), ...(v.height ? { height: v.height } : {}), ...(v.fps ? { fps: v.fps } : {}),
    }),
  };
}

/** The finished file: the last path yt-dlp printed that is a file in the work folder, else the largest finished file
 *  there (leftovers of a run are never taken for one). */
async function producedFile(printed: string[], workDir: string): Promise<string | undefined> {
  for (const line of [...printed].reverse()) {
    try {
      if ((await stat(line)).isFile()) return line;
    } catch { /* not a file */ }
  }
  let best: { path: string; size: number } | undefined;
  for (const name of await readdir(workDir).catch(() => [] as string[])) {
    if (/\.(part|ytdl|temp)(-Frag\d+)?$|\.f\d+\./.test(name)) continue;
    const path = join(workDir, name);
    const s = await stat(path).catch(() => undefined);
    if (s?.isFile() === true && (best === undefined || s.size > best.size)) best = { path, size: s.size };
  }
  return best?.path;
}
