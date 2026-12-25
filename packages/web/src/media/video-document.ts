// A video's page as a document, for every site yt-dlp reads: one yt-dlp info run (`-J`, nothing downloaded) gives the
// title, the uploader, the date, the description, the counts, the comments yt-dlp gathers, and the caption tracks; the
// transcript is the captions' text (`captions.ts`), fetched as a small text file through the host's fetch, never the
// video. A site that refuses the page is asked once more with the person's sign-in, when the host's seam has one.
//
// This is separate from the download (`viaYtDlp`), whose arguments are unchanged: a host that wants the document and
// the file calls both, and a host that wants only the text calls this alone (the "no download" path).
//
// Field names, the comment fields and `max_comments` are yt-dlp's own, as its README and `extractor/common.py` give
// them at the tag the first host pins (2026.12.06).
import { WeChatHeadlessResolver } from "./extract/resolve/wechat.ts";
import { askedOnce, type SignInSeam } from "./extract/seam.ts";
import { readCaptions, readCaptionsFurther, captionLanguage, type CaptionsRead } from "./captions.ts";
import { anySignal, mediaWords } from "./contract.ts";
import { COMMENTS_MAX, renderComments, type DocComment, type WebDocument } from "./document.ts";
import type { MediaCtx } from "./media.ts";
import { noPrograms, type Programs } from "./extract/programs.ts";
import { baseArgs, classifyYtDlpError, oneVideo, YT_DLP_INFO_MS, type YtDlpInfo } from "./extract/resolve/ytdlp.ts";
import { Borrowed, signInMayHelp } from "./extract/resolve/borrow.ts";
import { ytDlpTool } from "./extract/resolve/tool.ts";
import { arr, isObj, num, str } from "./posts/common.ts";

export interface VideoDocumentOptions {
  /** The person's sign-in, answered by the host: asked once at most, after the site refused the page or its captions
   *  without it (a sign-in wall, a 403, a 429). Left out, nothing is signed in. */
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
  /** The wait before a captions file's second try (`CAPTION_RETRY_MS`; a test's is short). */
  captionRetryMs?: number;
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
  comments?: unknown; subtitles?: unknown; automatic_captions?: unknown; http_headers?: unknown; chapters?: unknown;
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
  const tool = await ytDlpTool(p, ctx.tmpDir, env, o.interpreter);
  const lastWords = (stderr: string): string => stderr.trim().split("\n").filter((l) => l.trim() !== "").slice(-2).join(" ").slice(-300);
  const signIn = o.signIn === undefined ? undefined : askedOnce(o.signIn);
  const signal = forThePerson(ctx);
  let commentsFailed: string | undefined;
  /** The info run. Gathering comments is the slow, fragile part: when the run that asked for them fails, the video is
   *  asked for once more without them, and the document says the comments could not be gathered. */
  const read = async (cookieArgs: readonly string[]) => {
    const once = (comments: boolean) => tool.run([...cookieArgs, ...videoDocumentArgs(p, env, url, comments)], { signal: ctx.signal, timeoutMs: YT_DLP_INFO_MS });
    const r = await once(o.comments !== false);
    if (r.code === 0 || ctx.signal.aborted || o.comments === false || commentArgsFor(url).length === 0) return r;
    const without = await once(false);
    if (without.code !== 0) return r;
    commentsFailed = lastWords(r.stderr);
    return without;
  };
  let r = await read([]);
  if (r.code !== 0 && signIn !== undefined && !ctx.signal.aborted) {
    const f = classifyYtDlpError(r.stderr);
    if (signInMayHelp(f)) {
      const borrowed = new Borrowed({ url, signIn, tmpDir: ctx.tmpDir, signal, app: mediaWords(ctx.words).app });
      try {
        let next = await borrowed.afterRefusal(f);
        if (next === "retry") {
          r = await read(borrowed.args);
          const again = r.code === 0 ? undefined : classifyYtDlpError(r.stderr);
          if (again !== undefined && signInMayHelp(again)) next = await borrowed.afterRefusal(again);
        }
        if (next === "stopped") return { stopped: "this call's time ran out while the person's sign-in was asked for: call again with the same address" };
        if (next !== "retry") return { stopped: next.text };
      } finally {
        await borrowed.close();
      }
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
  return documentFromInfo(ctx, parsed, url, { ...o, ...(signIn === undefined ? {} : { signIn }), ...(commentsFailed === undefined ? {} : { commentsFailed }) });
}

/** How long before a call's end the person's sign-in is no longer waited for: what was read is still handed on. */
const PERSON_MARGIN_MS = 15_000;

/** The call's signal, raised a little before the call's own end: a question the person doesn't answer in time costs the
 *  transcript, never the document or the file that are already there. */
function forThePerson(ctx: MediaCtx): AbortSignal {
  if (ctx.deadlineAt === undefined) return ctx.signal;
  return anySignal([ctx.signal, AbortSignal.timeout(Math.max(0, ctx.deadlineAt - Date.now() - PERSON_MARGIN_MS))]);
}

/** What `documentFromInfo` is given besides the info: the document's own choices, and, for captions the site refuses,
 *  the host's sign-in and programs (as for `videoDocument`; without them, none is tried). */
export interface DocumentFromInfoOptions extends VideoDocumentOptions {
  commentsFailed?: string;
  /** The captions as they were read already, while the video was being saved. */
  captions?: CaptionsRead;
  /** The sound was asked for: the note on a missing transcript doesn't point to it. */
  soundOnly?: boolean;
}

/** The document's transcript, by every way there is, and the plain line about what was tried when there is none. */
async function transcriptOf(ctx: MediaCtx, i: Info, url: string, o: DocumentFromInfoOptions): Promise<{ section?: string; note?: string }> {
  const sound = o.soundOnly === true ? "" : ". Its sound can be saved with video {audioOnly: true}";
  const p = (o.programs ?? noPrograms)();
  const tool = p === undefined ? undefined : await ytDlpTool(p, ctx.tmpDir, o.env ?? process.env, o.interpreter);
  const more = { ...(tool === undefined ? {} : { tool }), ...(o.captionRetryMs === undefined ? {} : { retryMs: o.captionRetryMs }) };
  let read = o.captions ?? await readCaptions(ctx, url, i, more);
  if (read.none === true) return { note: `the video has no captions, so there is no transcript${sound}` };
  if (read.got === undefined) {
    const signal = forThePerson(ctx);
    const borrowed = o.signIn === undefined ? {} : { borrowed: new Borrowed({ url, signIn: askedOnce(o.signIn), tmpDir: ctx.tmpDir, signal, app: mediaWords(ctx.words).app }) };
    read = await readCaptionsFurther(ctx, url, read, { ...more, ...borrowed, signal });
  }
  const { got, tried } = read;
  if (got === undefined) return { note: `the captions could not be read. Tried: ${tried.join("; ")}${sound}` };
  const what = `${got.track.automatic ? "automatic captions" : "captions"}${got.track.translated ? ", translated" : ""}`;
  const section = `## Transcript (${captionLanguage(got.track)}, ${what})\n\n${got.text}`;
  if (got.signedIn === true) return { section, note: `the captions were read with the person's sign-in${got.browser === undefined ? "" : ` from ${got.browser}`}, after the site refused them without it` };
  // A translation although the site lists the language spoken: the reader should know it is one, and why.
  if (got.track.translated && tried.length > 0) return { section, note: `the transcript is a translation. Tried before it: ${tried.join("; ")}` };
  return { section };
}

/**
 * The document from an info dict yt-dlp already gave (`videoDocument`'s own run, or a download's info run: `viaYtDlp`
 * with `document` set hands it back on its result). Only the captions are fetched.
 */
export async function documentFromInfo(ctx: MediaCtx, info: unknown, url: string, o: DocumentFromInfoOptions = {}): Promise<WebDocument> {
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
  const chapters = arr(i.chapters).filter(isObj).map((c) => ({ at: num(c["start_time"]) ?? 0, title: (str(c["title"]) ?? "").trim() })).filter((c) => c.title !== "");
  if (chapters.length > 0) lines.push(`## Chapters\n\n${chapters.map((c) => `- ${clock(c.at)} ${c.title}`).join("\n")}`);
  let transcript = false;
  if (o.transcript !== false) {
    const t = await transcriptOf(ctx, i, url, o);
    if (t.section !== undefined) { lines.push(t.section); transcript = true; }
    if (t.note !== undefined) notes.push(t.note);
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

