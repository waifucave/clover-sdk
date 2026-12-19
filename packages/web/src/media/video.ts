// WebFetch's video half: a known video site's address, or a page that shows a video its tags didn't hand over, is given
// to the engine in `extract/` (yt-dlp, at the path the host's `programs()` answers), and WeChat Channels to its own
// resolver; a direct video or audio link is fetched in Range requests (`direct.ts`). The first two big kinds are
// DOWNLOAD JOBS (`jobs.ts`): started in the background, waited for up to about eight minutes, attached by a second call.
// Whatever it saves is moved into the host's temp folder and handed back like any other saved file.
import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { directFetch } from "./direct.ts";
import { jobHash, sharedJobs, type JobManager } from "./jobs.ts";
import { fileDuration, fmtBytes, kindOf, type MediaCtx, type MediaKind, type Saved } from "./media.ts";
import { noPrograms, type Programs } from "./extract/programs.ts";
import { notAvailableYet, type SignInSeam } from "./extract/seam.ts";
import { DOWNLOAD_MAX_BYTES, DOWNLOAD_REQUEST_MAX_MS, mediaWords } from "./contract.ts";
import { ytDlpFetch, type Wanted } from "./extract/resolve/ytdlp.ts";
import { WeChatHeadlessResolver } from "./extract/resolve/wechat.ts";
import { commentArgsFor, documentFromInfo } from "./video-document.ts";
import type { WebDocument } from "./document.ts";

export type { Wanted } from "./extract/resolve/ytdlp.ts";

export interface VideoOptions {
  /** The helper programs' paths, or `undefined` when the host has none: then the answer is `{ kind: "unavailable" }`.
   *  Left out: none. */
  programs?: () => Programs | undefined;
  /** The person's sign-in, answered by the host; left out, nothing is signed in (`notAvailableYet`). */
  signIn?: SignInSeam;
  /** The environment yt-dlp runs with (its proxy); left out, this process's. */
  env?: NodeJS.ProcessEnv;
  /** The most one request of a direct link may read when the server answers no range (`DOWNLOAD_MAX_BYTES`). */
  maxRequestBytes?: number;
  /** How long the host lets one `download: true` request run (`DOWNLOAD_REQUEST_MAX_MS`); a Range request is stopped
   *  30 seconds before it. */
  requestMaxMs?: number;
  /** Test seam: runs yt-dlp as a script through this program. */
  interpreter?: string;
  /** The download jobs; the host half's one shared manager unless a test hands its own. */
  jobs?: JobManager;
  /** Set: the video's page as a document comes with the result (`document` on a saved or refused result), made from
   *  the download's own info run, so yt-dlp reads the video once. Its comments are asked for in that run (YouTube's
   *  limits, as `videoDocument`); `comments: false` or `transcript: false` leave them out. Left out, the run's
   *  arguments are as they always were. A host wanting only the document calls `videoDocument` instead. */
  document?: { comments?: boolean; transcript?: boolean };
}

export const NOT_INSTALLED = "The video tools aren't installed in this build yet, so no video was saved from this address.";

export type VideoResult =
  | { kind: "saved"; saved: Saved; title?: string; uploader?: string; site?: string; document?: WebDocument;
      /** Set when settings were asked for that this path cannot honour: the full file was saved, and this says so. */
      settingsNotApplied?: string }
  /** The address isn't a video yt-dlp takes. */
  | { kind: "not_video" }
  /** This build has no video tools. */
  | { kind: "unavailable" }
  | { kind: "stopped"; text: string; document?: WebDocument }
  /** The download is going on in the background: how far it got, and what to do to keep waiting. */
  | { kind: "progress"; text: string };

/** Moves a finished file into the temp folder, where a tool hands files back from, and describes it. */
async function adopt(ctx: MediaCtx, file: string, url: string, over: { durationSec?: number; detail?: string; kind?: "video" | "audio" }): Promise<Saved | { stopped: string }> {
  const size = (await stat(file)).size;
  if (ctx.videoLimit !== undefined && size > ctx.videoLimit) return { stopped: `the file came to ${fmtBytes(size)}, over the ${fmtBytes(ctx.videoLimit)} limit set in ${mediaWords(ctx.words).limitPlace}, so it wasn't kept.` };
  const dest = join(ctx.tmpDir, `${randomUUID().slice(0, 8)}-${basename(file)}`);
  await rename(file, dest);
  ctx.written.add(dest);
  const ext = dest.slice(dest.lastIndexOf(".") + 1).toLowerCase();
  const k = kindOf("", `https://x.invalid/f.${ext}`);
  const kind = over.kind ?? (k?.kind === "audio" ? "audio" : "video");
  const type = k?.type ?? (kind === "audio" ? "audio/mpeg" : "video/mp4");
  const durationSec = over.durationSec ?? (await fileDuration(dest));
  return {
    link: { type: "resource_link", uri: pathToFileURL(dest).href, name: basename(dest), mimeType: type },
    kind: kind === "audio" ? "audio" : "video", type, bytes: size, ...(durationSec === undefined ? {} : { durationSec }), ...(over.detail === undefined ? {} : { detail: over.detail }), url,
  };
}

/** The address through yt-dlp (`programs()` answering), as a download job: the job's own folder holds the partial and the
 *  finished file, and it is removed (by what was recorded) once the file is handed on. */
export async function viaYtDlp(ctx: MediaCtx, url: string, want: Wanted, o: VideoOptions): Promise<VideoResult> {
  const p = (o.programs ?? noPrograms)();
  if (p === undefined) return { kind: "unavailable" };
  const jobs = o.jobs ?? sharedJobs();
  await mkdir(ctx.tmpDir, { recursive: true });
  const doc = o.document;
  const infoArgs = doc === undefined || doc.comments === false ? [] : commentArgsFor(url);
  // A job that gathers comments is another job than one that does not (its info run differs).
  const key = jobHash("ytdlp", ctx.askedUrl ?? url, want) + (infoArgs.length > 0 ? ":comments" : "");
  const r = await jobs.call(key, ctx.tmpDir, (job) => ytDlpFetch(url, want, {
    programs: p, tmpDir: ctx.tmpDir, workDir: job.dir, env: o.env ?? process.env, signal: job.ac.signal, freeBytes: ctx.freeBytes,
    videoLimit: ctx.videoLimit, hooks: job.hooks(), ...(o.signIn === undefined ? {} : { signIn: o.signIn }), fmtBytes, ...(ctx.words === undefined ? {} : { words: ctx.words }),
    ...(o.interpreter === undefined ? {} : { launcher: o.interpreter }), ...(infoArgs.length > 0 ? { infoArgs } : {}),
  }), { signal: ctx.signal, ...(ctx.deadlineAt === undefined ? {} : { deadlineAt: ctx.deadlineAt }) });
  if (!r.done) return { kind: "progress", text: jobs.text(r.job, r.fresh) };
  // Two calls waiting on one job: the first takes the file.
  if (r.job.taken) return { kind: "stopped", text: "another call for the same address and options took the finished file" };
  r.job.taken = true;
  let keep = false;
  try {
    if (!r.settled.ok) { keep = true; throw r.settled.error; }
    const out = r.settled.value;
    if (out.kind === "not_video") return out;
    const document = doc === undefined || out.info === undefined ? undefined
      : await documentFromInfo(ctx, out.info, url, { ...doc, ...(out.commentsFailed === undefined ? {} : { commentsFailed: out.commentsFailed }) });
    if (out.kind === "stopped") { keep = out.keep === true; return { kind: "stopped", text: out.text, ...(document === undefined ? {} : { document }) }; }
    const detail = [out.height !== undefined ? `${out.height}p` : "", out.fps !== undefined ? `${Math.round(out.fps)} fps` : ""].filter(Boolean).join(" ");
    const saved = await adopt(ctx, out.file, url, { ...(out.durationSec === undefined ? {} : { durationSec: out.durationSec }), ...(detail === "" ? {} : { detail }), kind: out.audioOnly ? "audio" : "video" });
    if ("stopped" in saved) return { kind: "stopped", text: saved.stopped, ...(document === undefined ? {} : { document }) };
    return { kind: "saved", saved, ...(out.title === undefined ? {} : { title: out.title }), ...(out.uploader === undefined ? {} : { uploader: out.uploader }), ...(out.site === undefined ? {} : { site: out.site }), ...(document === undefined ? {} : { document }) };
  } finally {
    await jobs.finish(r.job, { keep });
  }
}

/** The line a saved result carries when quality settings were asked for on a path that saves the site's one file. */
export const SETTINGS_NOT_APPLIED = "the size, frame-rate and audio-only settings do not apply to this site; the full file was saved";

/** Whether any of the settings only yt-dlp honours was asked for. */
export function asksSettings(want: Wanted | undefined): boolean {
  return want !== undefined && (want.maxHeight !== undefined || want.fps !== undefined || want.audioOnly === true || want.container !== undefined);
}

/** `r` with the settings line when settings were asked for: a path without them saves the full file, never refuses. */
function noting(r: VideoResult, want: Wanted | undefined): VideoResult {
  return r.kind === "saved" && asksSettings(want) ? { ...r, settingsNotApplied: SETTINGS_NOT_APPLIED } : r;
}

/** A direct video or audio link, fetched in Range requests as a download job. `knownSize` is what the first plain request
 *  said (Content-Length), checked against the disk before any body is fetched. `want` (the settings asked for) is not
 *  applied: the file is the file; a saved result then says so in `settingsNotApplied`. */
export async function viaDirect(ctx: MediaCtx, url: string, what: { kind: MediaKind; type: string }, knownSize: number | undefined, o: VideoOptions, want?: Wanted): Promise<VideoResult> {
  return noting(await viaDirectAsIs(ctx, url, what, knownSize, o), want);
}

async function viaDirectAsIs(ctx: MediaCtx, url: string, what: { kind: MediaKind; type: string }, knownSize: number | undefined, o: VideoOptions): Promise<VideoResult> {
  const jobs = o.jobs ?? sharedJobs();
  await mkdir(ctx.tmpDir, { recursive: true });
  const r = await jobs.call(jobHash("direct", ctx.askedUrl ?? url), ctx.tmpDir, (job) => directFetch(job, url, {
    fetch: ctx.fetch, freeBytes: ctx.freeBytes, videoLimit: ctx.videoLimit, type: what.type, mediaKind: what.kind, knownSize, rangeBytes: jobs.rangeBytes,
    maxRequestBytes: o.maxRequestBytes ?? DOWNLOAD_MAX_BYTES, requestMs: (o.requestMaxMs ?? DOWNLOAD_REQUEST_MAX_MS) - 30_000,
    ...(ctx.words === undefined ? {} : { words: ctx.words }),
  }), { signal: ctx.signal, ...(ctx.deadlineAt === undefined ? {} : { deadlineAt: ctx.deadlineAt }) });
  if (!r.done) return { kind: "progress", text: jobs.text(r.job, r.fresh) };
  if (r.job.taken) return { kind: "stopped", text: "another call for the same address took the finished file" };
  r.job.taken = true;
  let keep = false;
  try {
    if (!r.settled.ok) { keep = true; throw r.settled.error; }
    const out = r.settled.value;
    if (out.kind === "stopped") { keep = out.keep === true; return { kind: "stopped", text: out.text }; }
    const saved = await adopt(ctx, out.file, url, { kind: what.kind === "audio" ? "audio" : "video" });
    if ("stopped" in saved) return { kind: "stopped", text: saved.stopped };
    return { kind: "saved", saved };
  } finally {
    await jobs.finish(r.job, { keep });
  }
}

/** A WeChat Channels share link through the engine's own resolver (which needs the person's sign-in, not yet usable). */
/** WeChat Channels through its own resolver, which gives one file: `want` is not applied, and a saved result says so
 *  in `settingsNotApplied`. */
export async function viaWeChat(ctx: MediaCtx, url: string, o: VideoOptions, want?: Wanted): Promise<VideoResult> {
  return noting(await viaWeChatAsIs(ctx, url, o), want);
}

async function viaWeChatAsIs(ctx: MediaCtx, url: string, o: VideoOptions): Promise<VideoResult> {
  const workDir = join(ctx.tmpDir, `wechat-${randomUUID().slice(0, 8)}`);
  try {
    await mkdir(workDir, { recursive: true, mode: 0o700 });
    const app = mediaWords(ctx.words).app;
    const r = await new WeChatHeadlessResolver((o.signIn ?? notAvailableYet(app)).wechat, app).resolve(url, {
      workDir, fetch: ctx.fetch, signal: ctx.signal, duration: fileDuration,
    });
    if (r.status !== "ok") return { kind: "stopped", text: r.message };
    const saved = await adopt(ctx, r.filePath, url, r.duration > 0 ? { durationSec: r.duration } : {});
    if ("stopped" in saved) return { kind: "stopped", text: saved.stopped };
    return { kind: "saved", saved, ...(r.title === "" ? {} : { title: r.title }), site: "WeChat Channels" };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
