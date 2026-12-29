// WebFetch's video half: a known video site's address, or a page that shows a video its tags didn't hand over, is given
// to the engine in `extract/` (yt-dlp, at the path the host's `programs()` answers), and WeChat Channels to its own
// resolver; a direct video or audio link is fetched in Range requests (`direct.ts`). The first two big kinds are
// DOWNLOAD JOBS (`jobs.ts`): started in the background, waited for up to about eight minutes, attached by a second call.
// Whatever it saves is moved into the host's temp folder and handed back like any other saved file.
import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { directFetch } from "./direct.ts";
import { jobHash, sharedJobs, type JobManager } from "./jobs.ts";
import { watchDisk } from "./disk.ts";
import { fileDuration, fmtBytes, kindOf, MediaError, MIN_FREE_BYTES, type MediaCtx, type MediaKind, type Saved } from "./media.ts";
import { noPrograms, type Programs } from "./extract/programs.ts";
import { askedOnce, notAvailableYet, type SignInSeam } from "./extract/seam.ts";
import { DOWNLOAD_MAX_BYTES, DOWNLOAD_REQUEST_MAX_MS, mediaWords } from "./contract.ts";
import { ytDlpFetch, type Wanted } from "./extract/resolve/ytdlp.ts";
import { channelsDocument, WeChatHeadlessResolver } from "./extract/resolve/wechat.ts";
import { copyAudioOut } from "./extract/media/ffmpeg.ts";
import { ytDlpTool } from "./extract/resolve/tool.ts";
import { readCaptions, type CaptionInfo, type CaptionsRead } from "./captions.ts";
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
  /** Test seam: runs yt-dlp (and, for audio only on a one-file path, ffprobe and ffmpeg) as scripts through this program. */
  interpreter?: string;
  /** The download jobs; the host half's one shared manager unless a test hands its own. */
  jobs?: JobManager;
  /** Set: the video's page as a document comes with the result (`document` on a saved or refused result), made from
   *  the download's own info run, so yt-dlp reads the video once. Its comments are asked for in that run (YouTube's
   *  limits, as `videoDocument`); `comments: false` or `transcript: false` leave them out. Left out, the run's
   *  arguments are as they always were. A host wanting only the document calls `videoDocument` instead. The captions are
   *  asked for as soon as the video is known, while it downloads. */
  document?: { comments?: boolean; transcript?: boolean; captionRetryMs?: number };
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
  // One question to the person at most, whatever of this video the site refuses: the video, then its captions.
  const signIn = o.signIn === undefined ? undefined : askedOnce(o.signIn);
  const env = o.env ?? process.env;
  const r = await jobs.call(key, ctx.tmpDir, async (job) => {
    // Beside the download, on the job's own signal: the call that started it may be over before the video is.
    let captions: Promise<CaptionsRead | undefined> | undefined;
    const readNow = async (info: unknown): Promise<CaptionsRead | undefined> => {
      try {
        const tool = await ytDlpTool(p, ctx.tmpDir, env, o.interpreter);
        return await readCaptions({ ...ctx, signal: job.ac.signal }, url, info as CaptionInfo, { tool, ...(doc?.captionRetryMs === undefined ? {} : { retryMs: doc.captionRetryMs }) });
      } catch {
        return undefined; // read again with the document
      }
    };
    const out = await ytDlpFetch(url, want, {
      programs: p, tmpDir: ctx.tmpDir, workDir: job.dir, env, signal: job.ac.signal, freeBytes: ctx.freeBytes,
      videoLimit: ctx.videoLimit, hooks: job.hooks(), ...(signIn === undefined ? {} : { signIn }), fmtBytes, ...(ctx.words === undefined ? {} : { words: ctx.words }),
      ...(o.interpreter === undefined ? {} : { launcher: o.interpreter }), ...(infoArgs.length > 0 ? { infoArgs } : {}),
      ...(doc === undefined || doc.transcript === false ? {} : { onInfo: (info: unknown) => { captions = readNow(info); } }),
    });
    return { out, captions: await captions };
  }, { signal: ctx.signal, ...(ctx.deadlineAt === undefined ? {} : { deadlineAt: ctx.deadlineAt }) });
  if (!r.done) return { kind: "progress", text: jobs.text(r.job, r.fresh) };
  // Two calls waiting on one job: the first takes the file.
  if (r.job.taken) return { kind: "stopped", text: "another call for the same address and options took the finished file" };
  r.job.taken = true;
  let keep = false;
  try {
    if (!r.settled.ok) { keep = true; throw r.settled.error; }
    const { out, captions } = r.settled.value;
    if (out.kind === "not_video") return out;
    const document = doc === undefined || out.info === undefined ? undefined
      : await documentFromInfo(ctx, out.info, url, {
        ...doc, programs: () => p, env, ...(o.interpreter === undefined ? {} : { interpreter: o.interpreter }), ...(signIn === undefined ? {} : { signIn }),
        ...(captions === undefined ? {} : { captions }), ...(out.commentsFailed === undefined ? {} : { commentsFailed: out.commentsFailed }), soundOnly: want.audioOnly === true,
      });
    if (out.kind === "stopped") { keep = out.keep === true; return { kind: "stopped", text: out.text, ...(document === undefined ? {} : { document }) }; }
    const detail = [out.height !== undefined ? `${out.height}p` : "", out.fps !== undefined ? `${Math.round(out.fps)} fps` : ""].filter(Boolean).join(" ");
    const saved = await adopt(ctx, out.file, url, { ...(out.durationSec === undefined ? {} : { durationSec: out.durationSec }), ...(detail === "" ? {} : { detail }), kind: out.audioOnly ? "audio" : "video" });
    if ("stopped" in saved) return { kind: "stopped", text: saved.stopped, ...(document === undefined ? {} : { document }) };
    return { kind: "saved", saved, ...(out.title === undefined ? {} : { title: out.title }), ...(out.uploader === undefined ? {} : { uploader: out.uploader }), ...(out.site === undefined ? {} : { site: out.site }), ...(document === undefined ? {} : { document }) };
  } finally {
    await jobs.finish(r.job, { keep });
  }
}

/** What a path that saves the site's one file says of the settings it could not apply: only those, by name. */
export function settingsLine(notApplied: { size?: boolean; frameRate?: boolean; container?: boolean; audioWhy?: string; audioCopied?: boolean }): string | undefined {
  const names = [notApplied.size ? "size" : "", notApplied.frameRate ? "frame-rate" : "", notApplied.container ? "container" : ""].filter(Boolean);
  const parts: string[] = [];
  if (names.length > 0) {
    const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
    parts.push(`the ${list} setting${names.length === 1 ? " does" : "s do"} not apply to this site`);
  }
  if (notApplied.audioWhy !== undefined) parts.push(`audio only could not be applied (${notApplied.audioWhy})`);
  if (parts.length === 0) return undefined;
  return `${parts.join("; ")}${notApplied.audioCopied === true ? "" : "; the full file was saved"}`;
}

/**
 * A one-file path's saved result, finished for the settings asked: with `audioOnly`, the sound track is copied out of
 * the saved file with the host's ffmpeg (stream copy, never a re-encode) and the video file removed; with no ffmpeg,
 * no sound track, or a failed copy, the full file stays and the result says why. Size, frame rate and container are
 * named as not applied unless the resolver chose a version that honours them (`applied`).
 */
async function finishOneFile(ctx: MediaCtx, r: VideoResult, want: Wanted | undefined, o: VideoOptions, applied?: { maxHeight: boolean; fps: boolean }): Promise<VideoResult> {
  if (r.kind !== "saved" || want === undefined) return r;
  let out: VideoResult & { kind: "saved" } = r;
  let audioWhy: string | undefined;
  if (want.audioOnly === true && r.saved.kind === "video") {
    const p = (o.programs ?? noPrograms)();
    if (p === undefined) {
      audioWhy = "no ffmpeg was given";
    } else {
      const videoFile = fileURLToPath(r.saved.link.uri);
      // The copy leaves the disk its MIN_FREE_BYTES too, or is not made.
      const lowWhy = `the disk has under ${fmtBytes(MIN_FREE_BYTES)} free`;
      const work = join(ctx.tmpDir, `audio-${randomUUID().slice(0, 8)}`);
      await mkdir(work, { recursive: true, mode: 0o700 });
      const disk = watchDisk(() => ctx.freeBytes(ctx.tmpDir), ctx.signal);
      try {
        const base = basename(videoFile).replace(/\.[^.]+$/, "").replace(/^[0-9a-f]{8}-/, "");
        const got = (await ctx.freeBytes(ctx.tmpDir).catch(() => Infinity)) < MIN_FREE_BYTES ? { ok: false as const, why: lowWhy } : await copyAudioOut(p.ffmpegDir, videoFile, work, base, { ...(o.interpreter === undefined ? {} : { interpreter: o.interpreter }), env: o.env ?? process.env, signal: disk.signal })
          .catch((err: unknown) => { if (disk.low() && !ctx.signal.aborted) return { ok: false as const, why: lowWhy }; throw err; });
        if (!got.ok) {
          audioWhy = disk.low() ? lowWhy : got.why;
        } else {
          const saved = await adopt(ctx, got.file, r.saved.url, { kind: "audio", ...(r.saved.durationSec === undefined ? {} : { durationSec: r.saved.durationSec }), detail: got.codec });
          if ("stopped" in saved) {
            audioWhy = saved.stopped;
          } else {
            // The video file, when it is this call's own recorded file: removed, and no longer handed back.
            if (ctx.written.has(videoFile)) {
              await rm(videoFile, { force: true });
              ctx.written.delete(videoFile);
            }
            out = { ...r, saved };
          }
        }
      } finally {
        disk.end();
        await rm(work, { recursive: true, force: true }).catch(() => {});
      }
    }
  }
  const line = settingsLine({
    size: want.maxHeight !== undefined && applied?.maxHeight !== true,
    frameRate: want.fps !== undefined && applied?.fps !== true,
    container: want.container !== undefined && want.audioOnly !== true,
    ...(audioWhy === undefined ? {} : { audioWhy }), audioCopied: out !== r,
  });
  return line === undefined ? out : { ...out, settingsNotApplied: line };
}

/** A direct video or audio link, fetched in Range requests as a download job. `knownSize` is what the first plain request
 *  said (Content-Length), checked against the disk before any body is fetched. `want` (the settings asked for) is not
 *  applied: the file is the file; a saved result then says so in `settingsNotApplied`. */
export async function viaDirect(ctx: MediaCtx, url: string, what: { kind: MediaKind; type: string }, knownSize: number | undefined, o: VideoOptions, want?: Wanted): Promise<VideoResult> {
  return finishOneFile(ctx, await viaDirectAsIs(ctx, url, what, knownSize, o), want, o);
}

/** How long one Range request may run: 30 seconds under the host's own time for a request, and a second at least. A
 *  time that is no positive number is the host's default. */
function rangeRequestMs(requestMaxMs: number | undefined): number {
  const max = typeof requestMaxMs === "number" && Number.isFinite(requestMaxMs) && requestMaxMs > 0 ? requestMaxMs : DOWNLOAD_REQUEST_MAX_MS;
  return Math.max(1_000, max - 30_000);
}

async function viaDirectAsIs(ctx: MediaCtx, url: string, what: { kind: MediaKind; type: string }, knownSize: number | undefined, o: VideoOptions): Promise<VideoResult> {
  const jobs = o.jobs ?? sharedJobs();
  await mkdir(ctx.tmpDir, { recursive: true });
  const r = await jobs.call(jobHash("direct", ctx.askedUrl ?? url), ctx.tmpDir, (job) => directFetch(job, url, {
    fetch: ctx.fetch, freeBytes: ctx.freeBytes, videoLimit: ctx.videoLimit, type: what.type, mediaKind: what.kind, knownSize, rangeBytes: jobs.rangeBytes,
    maxRequestBytes: o.maxRequestBytes ?? DOWNLOAD_MAX_BYTES, requestMs: rangeRequestMs(o.requestMaxMs),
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

/** Select an offered version, then report any settings the source couldn't supply. */
export async function viaWeChat(ctx: MediaCtx, url: string, o: VideoOptions, want?: Wanted): Promise<VideoResult> {
  const r = await viaWeChatAsIs(ctx, url, o, want);
  return finishOneFile(ctx, r.result, want, o, r.applied);
}

async function viaWeChatAsIs(ctx: MediaCtx, url: string, o: VideoOptions, want?: Wanted): Promise<{ result: VideoResult; applied?: { maxHeight: boolean; fps: boolean } }> {
  const workDir = join(ctx.tmpDir, `wechat-${randomUUID().slice(0, 8)}`);
  let downloading = false;
  const disk = watchDisk(async () => (downloading ? ctx.freeBytes(ctx.tmpDir) : Infinity), ctx.signal);
  // The video's own request (the `download` one): its size, when the answer gives it, must leave the disk its room.
  const fetch: MediaCtx["fetch"] = async (address, init, opts) => {
    const res = await ctx.fetch(address, init, opts);
    if (opts?.download === true && res.ok) {
      const declared = Number(res.headers.get("content-length"));
      if ((await ctx.freeBytes(ctx.tmpDir)) - (Number.isFinite(declared) ? declared : 0) < MIN_FREE_BYTES) {
        void res.body?.cancel().catch(() => {});
        throw new MediaError(`the disk would have under ${fmtBytes(MIN_FREE_BYTES)} free after it`);
      }
      downloading = true;
    }
    return res;
  };
  try {
    await mkdir(workDir, { recursive: true, mode: 0o700 });
    const app = mediaWords(ctx.words).app;
    const session = (o.signIn ?? notAvailableYet(app)).wechat;
    const resolver = new WeChatHeadlessResolver(session, app);
    const opts = {
      workDir, fetch, signal: disk.signal, duration: fileDuration,
      ...(want === undefined ? {} : { want: { ...(want.maxHeight === undefined ? {} : { maxHeight: want.maxHeight }), ...(want.fps === undefined ? {} : { fps: want.fps }) } }),
    };
    let r = await resolver.resolve(url, opts);
    // Refused without the person's browser (no session, or yuanbao rejected the one there was): only then, and only
    // when the source can, their browser is asked, once.
    if ((r.status === "auth_required" || r.status === "auth_expired") && session.readsBrowser === true) {
      r = await resolver.resolve(url, { ...opts, userCookies: true });
    }
    if (r.status !== "ok" && disk.low() && !ctx.signal.aborted) return { result: { kind: "stopped", text: `the disk has under ${fmtBytes(MIN_FREE_BYTES)} free, so the download was stopped` } };
    if (r.status !== "ok") return { result: { kind: "stopped", text: r.message } };
    const saved = await adopt(ctx, r.filePath, url, r.duration > 0 ? { durationSec: r.duration } : {});
    if ("stopped" in saved) return { result: { kind: "stopped", text: saved.stopped } };
    const document = channelsDocument(url, r.title, r.post ?? {});
    return { result: { kind: "saved", saved, document, ...(r.title === "" ? {} : { title: r.title }), site: "WeChat Channels" }, ...(r.applied === undefined ? {} : { applied: r.applied }) };
  } finally {
    disk.end();
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
