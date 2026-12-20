// A video's page as a document, for every site yt-dlp reads: one yt-dlp info run (`-J`, nothing downloaded) gives the
// title, the uploader, the date, the description, the counts, the comments yt-dlp gathers, and the caption tracks; the
// transcript is the captions' text, fetched as a small text file through the host's fetch (never the video).
//
// This is separate from the download (`viaYtDlp`), whose arguments are unchanged: a host that wants the document and
// the file calls both, and a host that wants only the text calls this alone (the "no download" path).
//
// Field names, the comment fields and `max_comments` are yt-dlp's own, as its README and `extractor/common.py` give
// them at the tag the first host pins (2026.12.06).
import { WeChatHeadlessResolver } from "./extract/resolve/wechat.ts";
import type { SignInSeam } from "./extract/seam.ts";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { COMMENTS_MAX, renderComments, type DocComment, type WebDocument } from "./document.ts";
import type { MediaCtx } from "./media.ts";
import { noPrograms, type Programs } from "./extract/programs.ts";
import { baseArgs, classifyYtDlpError, oneVideo, YT_DLP_INFO_MS, type YtDlpInfo } from "./extract/resolve/ytdlp.ts";
import { run } from "./extract/util/run.ts";
import { arr, getText, isObj, num, str } from "./posts/common.ts";

export interface VideoDocumentOptions {
  signIn?: SignInSeam;
  /** The helper programs' paths (as for `viaYtDlp`); none: the answer is `undefined`. */
  programs?: () => Programs | undefined;
  env?: NodeJS.ProcessEnv;
  /** Test seam: a program that runs yt-dlp as a script (`<interpreter> <ytDlp> <args>`). */
  interpreter?: string;
  /** Comments in the document (default true). */
  comments?: boolean;
  /** The transcript in the document, when the video has captions (default true). */
  transcript?: boolean;
}

/** The YouTube comment limits yt-dlp is given: the first 100 top-level comments in YouTube's "top" order, at most 5
 *  replies under each, one level deep (`max_comments` is max-comments,max-parents,max-replies,max-replies-per-thread,max-depth). */
export const YOUTUBE_COMMENT_ARGS = ["--write-comments", "--extractor-args", `youtube:max_comments=all,${COMMENTS_MAX},all,5,2;comment_sort=top`];

/** The info run's arguments: nothing downloaded; comments asked for only where yt-dlp can be told how many (YouTube),
 *  elsewhere only those yt-dlp gathers by itself ("if the extraction is known to be quick"). */
export function videoDocumentArgs(p: Programs, env: NodeJS.ProcessEnv, url: string, comments: boolean): string[] {
  return [...baseArgs(p, env), "--skip-download", ...(comments ? commentArgsFor(url) : []), "-J", "--", url];
}

/** The comment arguments an info run is given for this address: YouTube's limits, or none (other sites give what
 *  yt-dlp gathers by itself). The same for the document's own run and for a download's info run. */
export function commentArgsFor(url: string): string[] {
  try { return /(^|\.)(youtube\.com|youtu\.be)$/i.test(new URL(url).hostname) ? YOUTUBE_COMMENT_ARGS : []; } catch { return []; }
}

interface Info extends YtDlpInfo {
  description?: string | null; uploader_url?: string | null; channel_url?: string | null;
  timestamp?: number | null; release_timestamp?: number | null; upload_date?: string | null;
  view_count?: number | null; like_count?: number | null; comment_count?: number | null;
  webpage_url?: string | null; thumbnail?: string | null; language?: string | null;
  comments?: unknown; subtitles?: unknown; automatic_captions?: unknown;
}

function when(i: Info): string | undefined {
  const t = i.timestamp ?? i.release_timestamp;
  if (typeof t === "number" && Number.isFinite(t)) return new Date(t * 1000).toISOString();
  const d = i.upload_date;
  return typeof d === "string" && /^\d{8}$/.test(d) ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}` : undefined;
}

const clock = (s: number): string => {
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = Math.floor(s % 60);
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
};

/** yt-dlp's comment list (flat, each with its `parent`: "root" or a comment's id) as top-level comments with their replies.
 *  A comment's time is given as yt-dlp knows it: an exact time when it has one; when its time is an estimate (YouTube's
 *  "6 years ago", which yt-dlp keeps beside the estimated `timestamp` in `_time_text`), the site's own words, and with
 *  `estimatedTimes` and no words, the day only. */
export function commentsOf(list: unknown, o: { estimatedTimes?: boolean } = {}): DocComment[] {
  const top: (DocComment & { id?: string })[] = [];
  const byId = new Map<string, DocComment>();
  const pending: { parent: string; c: DocComment }[] = [];
  for (const raw of arr(list).filter(isObj)) {
    const text = str(raw["text"]) ?? "";
    const ts = num(raw["timestamp"]);
    const words = str(raw["_time_text"]);
    const date = words !== undefined ? words
      : ts === undefined ? undefined
      : o.estimatedTimes === true ? new Date(ts * 1000).toISOString().slice(0, 10)
      : new Date(ts * 1000).toISOString();
    const score = num(raw["like_count"]);
    const c: DocComment = {
      author: str(raw["author"]) ?? "someone", text,
      ...(date === undefined ? {} : { date }),
      ...(score === undefined ? {} : { score }),
    };
    const parent = str(raw["parent"]) ?? "root";
    const id = str(raw["id"]);
    if (parent === "root") { top.push(c); if (id !== undefined) byId.set(id, c); } else pending.push({ parent, c });
  }
  for (const { parent, c } of pending) {
    const p = byId.get(parent);
    if (p !== undefined) (p.replies ??= []).push(c);
  }
  return top;
}

/** A WebVTT file's spoken text: cue timings, settings, tags and the repeats automatic captions roll forward removed. */
export function vttText(vtt: string): string {
  const out: string[] = [];
  let last = "";
  for (const block of vtt.replace(/\r/g, "").split(/\n{2,}/)) {
    const lines = block.split("\n");
    const at = lines.findIndex((l) => l.includes("-->"));
    if (at < 0) continue;
    for (const raw of lines.slice(at + 1)) {
      const line = raw.replace(/<[^>]*>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").trim();
      if (line === "" || line === last) continue;
      out.push(line);
      last = line;
    }
  }
  return out.join("\n");
}

/** The caption track to read: the person-made subtitles before automatic captions; the video's language, else
 *  English, else the first; a WebVTT file. */
export function captionTrack(i: Info): { url: string; lang: string; automatic: boolean } | undefined {
  const pick = (table: unknown, automatic: boolean) => {
    if (!isObj(table)) return undefined;
    const langs = Object.keys(table);
    const lang = [i.language ?? undefined, i.language === undefined || i.language === null ? undefined : `${i.language}-orig`, "en", "en-US", "en-GB", ...langs.filter((l) => l.endsWith("-orig")), langs[0]]
      .find((l): l is string => l !== undefined && Array.isArray(table[l]));
    if (lang === undefined) return undefined;
    const track = arr(table[lang]).filter(isObj).find((f) => f["ext"] === "vtt" && str(f["url"]) !== undefined);
    return track === undefined ? undefined : { url: str(track["url"])!, lang, automatic };
  };
  return pick(i.subtitles, false) ?? pick(i.automatic_captions, true);
}

/**
 * A video's page as a document. `undefined` when the host has no helper programs. A failure of the info run (the
 * site refuses, wants a sign-in, the address is no video) is a `{ stopped }` with yt-dlp's reason.
 */
export async function videoDocument(ctx: MediaCtx, url: string, o: VideoDocumentOptions = {}): Promise<WebDocument | { stopped: string } | undefined> {
  if (o.signIn !== undefined) {
    const channels = new WeChatHeadlessResolver(o.signIn.wechat);
    if (channels.canResolve(url)) return channels.document(url, ctx);
  }
  const p = (o.programs ?? noPrograms)();
  if (p === undefined) return undefined;
  const env = o.env ?? process.env;
  const cache = join(ctx.tmpDir, "extract-cache");
  await mkdir(join(cache, "deno"), { recursive: true, mode: 0o700 });
  await mkdir(join(cache, "xdg"), { recursive: true, mode: 0o700 });
  const opts = { env: { ...env, DENO_DIR: join(cache, "deno"), XDG_CACHE_HOME: join(cache, "xdg") }, signal: ctx.signal, cwd: ctx.tmpDir, timeoutMs: YT_DLP_INFO_MS };
  const exec = (args: string[]) => (o.interpreter === undefined ? run(p.ytDlp, args, opts) : run(o.interpreter, [p.ytDlp, ...args], opts));
  const lastWords = (stderr: string): string => stderr.trim().split("\n").filter((l) => l.trim() !== "").slice(-2).join(" ").slice(-300);
  const args = videoDocumentArgs(p, env, url, o.comments !== false);
  let r = await exec(args);
  let commentsFailed: string | undefined;
  // Gathering comments is the slow, fragile part: when the run that asked for them fails, the video is asked for once
  // more without them, and the document says the comments could not be gathered.
  if (r.code !== 0 && !ctx.signal.aborted && args.includes("--write-comments")) {
    const without = await exec(videoDocumentArgs(p, env, url, false));
    if (without.code === 0) {
      commentsFailed = lastWords(r.stderr);
      r = without;
    }
  }
  if (r.code !== 0) {
    const f = classifyYtDlpError(r.stderr);
    const said = lastWords(r.stderr);
    return { stopped: f.status === "unsupported" && f.reason === "extractor_unsupported" ? "yt-dlp does not read this address as a video" : `yt-dlp could not read this video${said === "" ? "" : `: ${said}`}` };
  }
  let parsed: Info | undefined;
  try { parsed = oneVideo(JSON.parse(r.stdout) as Info) as Info | undefined; } catch { parsed = undefined; }
  if (parsed === undefined) return { stopped: "yt-dlp gave no video for this address" };
  return documentFromInfo(ctx, parsed, url, { ...o, ...(commentsFailed === undefined ? {} : { commentsFailed }) });
}

/**
 * The document from an info dict yt-dlp already gave (`videoDocument`'s own run, or a download's info run: `viaYtDlp`
 * with `document` set hands it back on its result). Only the captions file is fetched, through the host's fetch.
 */
export async function documentFromInfo(ctx: MediaCtx, info: unknown, url: string, o: { comments?: boolean; transcript?: boolean; commentsFailed?: string } = {}): Promise<WebDocument> {
  const i = (typeof info === "object" && info !== null ? info : {}) as Info;
  const notes: string[] = [];
  if (o.commentsFailed !== undefined) notes.push(`the comments could not be gathered${o.commentsFailed === "" ? "" : ` (yt-dlp said: ${o.commentsFailed})`}`);
  const site = i.extractor_key ?? i.extractor ?? undefined;
  const title = i.title ?? "(no title)";
  const lines: string[] = [`# ${title}`];
  const uploader = i.uploader ?? i.channel ?? undefined;
  const upUrl = i.uploader_url ?? i.channel_url ?? undefined;
  const counts = [
    site === undefined ? undefined : `${site} video`,
    uploader === undefined || uploader === null ? undefined : `by ${upUrl ? `[${uploader}](${upUrl})` : uploader}`,
    when(i),
    typeof i.duration === "number" ? clock(i.duration) : undefined,
    typeof i.view_count === "number" ? `${i.view_count.toLocaleString("en-US")} views` : undefined,
    typeof i.like_count === "number" ? `${i.like_count.toLocaleString("en-US")} likes` : undefined,
  ].filter((x): x is string => x !== undefined);
  lines.push(`${counts.join(" · ")}\nAddress: ${i.webpage_url ?? url}`);
  let images = 0;
  if (typeof i.thumbnail === "string" && /^https?:/.test(i.thumbnail)) { lines.push(`![thumbnail](${i.thumbnail})`); images++; }
  if (typeof i.description === "string" && i.description.trim() !== "") lines.push(`## Description\n\n${i.description.trim()}`);
  let transcript = false;
  if (o.transcript !== false) {
    const track = captionTrack(i);
    if (track === undefined) {
      notes.push("the video has no captions, so there is no transcript");
    } else {
      try {
        const res = await getText(ctx, track.url);
        const text = res.status === 200 ? vttText(res.text) : "";
        if (text !== "") {
          lines.push(`## Transcript (${track.lang}, ${track.automatic ? "automatic captions" : "captions"})\n\n${text}`);
          transcript = true;
        } else {
          notes.push(`the captions could not be read (the site answered ${res.status})`);
        }
      } catch (e) {
        notes.push(`the captions could not be read (${e instanceof Error ? e.message : String(e)})`);
      }
    }
  }
  let comments: WebDocument["facts"]["comments"];
  // yt-dlp's `comment_count` is the site's own count only when it gathered no comments: once it gathers them, it
  // replaces the count with how many it gathered (extractor/common.py, `extract_comments`), under this run's limits.
  const total = typeof i.comment_count === "number" && !Array.isArray(i.comments) ? i.comment_count : undefined;
  if (o.comments !== false) {
    if (o.commentsFailed !== undefined) {
      lines.push("## Comments\n\nThe comments could not be gathered.");
      comments = { included: 0, replies: 0, ...(total === undefined ? {} : { total }) };
    } else if (Array.isArray(i.comments)) {
      const c = renderComments(commentsOf(i.comments, { estimatedTimes: site === "Youtube" }));
      lines.push(c.markdown);
      comments = { included: c.included, replies: c.replies };
    } else {
      lines.push(`## Comments\n\n${total === undefined ? "yt-dlp gathered no comments for this site." : `The site counts ${total.toLocaleString("en-US")} comments; yt-dlp gathered none of them for this site.`}`);
      comments = { included: 0, replies: 0, ...(total === undefined ? {} : { total }) };
    }
  }
  return {
    markdown: lines.join("\n\n") + "\n",
    facts: {
      kind: "video", ...(site === undefined ? {} : { site }), title, images,
      ...(comments === undefined ? {} : { comments }), transcript, video: i.webpage_url ?? url, notes,
    },
  };
}

