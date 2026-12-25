// MIT License, Copyright (c) 2026 yanlingLabs. The order of the languages, the second try and the check that an answer is
// a captions file at all are adapted from video-extract-mcp's src/resolve/ytdlp.ts.
//
// A video's captions as text: which of the tracks yt-dlp lists to read, and every way to one of them before giving up.
//
// * The language spoken comes before any translation: what a person wrote in it, then what the site heard. Only when the
//   site lists nothing in that language is a translation read. YouTube lists some 170 machine translations beside the
//   one track it heard, and holds back exactly those first.
// * A track that answers 429 or a 5xx, or that the network loses, is asked for a second time after a moment; then the
//   next track. A few tracks at most: asking a site that holds back again and again is what makes it hold back.
// * Refused (401, 403, 429, or a page where the captions should be): once more with the person's own cookies for that
//   site, through the host's sign-in seam. yt-dlp reads the video as the person and writes that one track.
// * Whatever was tried is said, so "refused" is never taken for "has none".
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { anySignal } from "./contract.ts";
import { MediaError, type MediaCtx } from "./media.ts";
import { arr, getText, isObj, num, str } from "./posts/common.ts";
import type { Borrowed } from "./extract/resolve/borrow.ts";
import type { YtDlpTool } from "./extract/resolve/tool.ts";
import { baseArgs, classifyYtDlpError, YT_DLP_INFO_MS } from "./extract/resolve/ytdlp.ts";

/** A captions file's spoken text (WebVTT, or SubRip, whose blocks are the same but for the clock): cue timings, settings,
 *  tags and the repeats automatic captions roll forward removed. */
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

/** One caption track of a video, as yt-dlp lists it. */
export interface CaptionTrack {
  /** The site's name for it: "en", "en-GB", "en-orig". */
  lang: string;
  /** Heard by the site, not written by a person. */
  automatic: boolean;
  /** Not in the language spoken in the video: a person's translation, or the site's own. */
  translated: boolean;
  /** Where it is; a few extractors hand the file itself instead (`data`). */
  url?: string;
  data?: string;
  /** It comes as a stream's playlist, in pieces, which yt-dlp puts together. */
  pieces: boolean;
  /** The page a site wants named in the request (`Referer`, `Origin`), when its extractor says so. */
  headers: Record<string, string>;
}

/** What `captionTracks` reads of yt-dlp's info. */
export interface CaptionInfo { language?: string | null; subtitles?: unknown; automatic_captions?: unknown; http_headers?: unknown }

const family = (lang: string): string => lang.toLowerCase().split(/[-_]/)[0]!;
const ORIG = /-orig$/i;
/** The captions' language as a person reads it: "en-orig" is yt-dlp's name for the language spoken. */
export const captionLanguage = (t: Pick<CaptionTrack, "lang">): string => t.lang.replace(ORIG, "");

const hasParam = (url: string, name: string): boolean => {
  try { return new URL(url).searchParams.has(name); } catch { return false; }
};

const requestHeaders = (v: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  if (isObj(v)) for (const [k, value] of Object.entries(v)) if (/^(referer|origin)$/i.test(k) && typeof value === "string") out[k.toLowerCase()] = value;
  return out;
};

/** Every track worth reading, the best first: the language spoken before any translation, a person's before the site's
 *  own, the video's very language before another of its family ("en-US" finds "en-orig"), then English. */
export function captionTracks(i: CaptionInfo): CaptionTrack[] {
  const all: (CaptionTrack & { order: number })[] = [];
  const add = (table: unknown, automatic: boolean): void => {
    if (!isObj(table)) return;
    for (const [lang, formats] of Object.entries(table)) {
      if (lang === "live_chat") continue;
      const usable = arr(formats).filter(isObj).filter((f) => (f["ext"] === "vtt" || f["ext"] === "srt") && (str(f["url"]) ?? str(f["data"])) !== undefined);
      const inPieces = (f: Record<string, unknown>): boolean => str(f["data"]) === undefined && (/^m3u8/.test(str(f["protocol"]) ?? "") || /\.m3u8(\?|#|$)/i.test(str(f["url"]) ?? ""));
      const whole = usable.filter((f) => !inPieces(f));
      const f = whole.find((x) => x["ext"] === "vtt") ?? whole[0] ?? usable[0];
      if (f === undefined) continue;
      const url = str(f["url"]), data = str(f["data"]);
      // `en` and `en-orig` are often the same file under two names.
      if (url !== undefined && all.some((t) => t.url === url)) continue;
      all.push({
        lang, automatic, translated: url !== undefined && hasParam(url, "tlang"), pieces: inPieces(f), order: all.length,
        headers: { ...requestHeaders(i.http_headers), ...requestHeaders(f["http_headers"]) },
        ...(url === undefined ? {} : { url }), ...(data === undefined ? {} : { data }),
      });
    }
  };
  add(i.subtitles, false);
  add(i.automatic_captions, true);
  // What is spoken: as the site says, else as its own hearing is named.
  const spoken = str(i.language) ?? all.find((t) => t.automatic && ORIG.test(t.lang))?.lang.replace(ORIG, "");
  if (spoken !== undefined) for (const t of all) if (family(t.lang) !== family(spoken) && !(t.automatic && ORIG.test(t.lang))) t.translated = true;
  const language = (t: CaptionTrack): number => {
    if (spoken !== undefined && family(t.lang) === family(spoken)) return ORIG.test(t.lang) ? 0 : t.lang.toLowerCase() === spoken.toLowerCase() ? 1 : 2;
    if (ORIG.test(t.lang)) return 3;
    return t.lang.toLowerCase() === "en" ? 4 : family(t.lang) === "en" ? 5 : 6;
  };
  return all
    .sort((a, b) => Number(a.translated) - Number(b.translated) || Number(a.automatic) - Number(b.automatic) || language(a) - language(b) || a.order - b.order)
    .map(({ order: _order, ...t }) => t);
}

/** The caption track to read first, by its address. */
export function captionTrack(i: CaptionInfo): { url: string; lang: string; automatic: boolean } | undefined {
  const t = captionTracks(i).find((x) => x.url !== undefined);
  return t === undefined ? undefined : { url: t.url!, lang: t.lang, automatic: t.automatic };
}

/** At most this many tracks are asked for, each at most twice. */
export const CAPTION_TRACKS_MAX = 3;
/** The wait before a track's second try. */
export const CAPTION_RETRY_MS = 2_000;
/** A site that asks for a longer wait than this is not asked again. */
const RETRY_AFTER_MAX_MS = 10_000;
const CAPTION_FETCH_MS = 30_000;

/** Every cue of a WebVTT or SubRip file has one; an error page, a consent page or an empty answer has none. */
const looksLikeCaptions = (body: string): boolean => body.includes("-->");

/** The transcript, or what each try came to. */
export interface CaptionsRead {
  got?: { track: CaptionTrack; text: string; signedIn?: true; browser?: string };
  /** What was tried and what it answered, in order, in words. */
  tried: string[];
  /** The first track the site refused as it might not refuse the person. */
  refused?: CaptionTrack;
  /** Translations left out because the site lists the spoken language too. */
  rest: CaptionTrack[];
  /** The site lists no captions at all. */
  none?: true;
}

export interface CaptionsOptions {
  /** yt-dlp, for a track that comes in pieces; absent, such a track is passed over. */
  tool?: YtDlpTool;
  /** The wait before a track's second try (`CAPTION_RETRY_MS`; a test's is short). */
  retryMs?: number;
}

type Tried = { text: string } | { why: string; refused?: true; again?: number };

const nameOf = (t: CaptionTrack): string => `${t.automatic ? (t.translated ? "the site's translation" : "the automatic captions") : "the captions"} in ${captionLanguage(t)}`;

const pause = (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve) => {
  if (signal.aborted) { resolve(); return; }
  const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
  const timer = setTimeout(done, ms);
  signal.addEventListener("abort", done, { once: true });
});

/** One request for a track's file. */
async function ask(ctx: MediaCtx, t: CaptionTrack & { url: string }): Promise<Tried> {
  let res: Awaited<ReturnType<typeof getText>>;
  try {
    res = await getText({ ...ctx, signal: anySignal([ctx.signal, AbortSignal.timeout(CAPTION_FETCH_MS)]) }, t.url, undefined, t.headers);
  } catch (e) {
    if (ctx.signal.aborted) return { why: "stopped" };
    const said = (e instanceof Error ? e.message : String(e)).replaceAll(t.url, "its address");
    // An address this package or the host never fetches stays one; anything else is the network's fault and may pass.
    return e instanceof MediaError ? { why: said } : { why: said, again: 0 };
  }
  if (res.status === 200) {
    if (looksLikeCaptions(res.text)) return { text: vttText(res.text) };
    if (res.text.trim() === "") return { why: "an empty answer" };
    return /^\s*(<!doctype html|<html)/i.test(res.text) ? { why: "a page instead of the captions", refused: true } : { why: "the answer was no captions file" };
  }
  const why = `the site answered ${res.status}`;
  const again = res.status === 429 || res.status >= 500 ? { again: res.retryAfterMs ?? 0 } : {};
  return { why, ...again, ...(res.status === 401 || res.status === 403 || res.status === 429 ? { refused: true as const } : {}) };
}

/** One track written by yt-dlp, which reads the video's page anew (with `cookieArgs`, as the person) and then the track. */
async function written(ctx: MediaCtx, tool: YtDlpTool, pageUrl: string, t: CaptionTrack, cookieArgs: readonly string[], signal: AbortSignal): Promise<Tried> {
  // yt-dlp reads the name as a pattern: a name that is more than letters, digits and dashes is not handed to it.
  if (!/^[A-Za-z0-9][\w-]*$/.test(t.lang)) return { why: "the video tool can't be asked for it" };
  const dir = await mkdtemp(join(ctx.tmpDir, "captions-"));
  try {
    const r = await tool.run([
      ...baseArgs(tool.programs, tool.env), ...cookieArgs, "--skip-download", t.automatic ? "--write-auto-subs" : "--write-subs",
      "--sub-langs", t.lang, "--sub-format", "vtt/srt/best", "-P", dir, "-o", "captions.%(ext)s", "--", pageUrl,
    ], { signal, timeoutMs: YT_DLP_INFO_MS });
    const name = (await readdir(dir)).find((n) => /^captions\..+\.(vtt|srt)$/.test(n));
    const body = name === undefined ? "" : await readFile(join(dir, name), "utf8");
    if (looksLikeCaptions(body)) return { text: vttText(body) };
    if (signal.aborted) return { why: "stopped" };
    // Its own words are left out: they name addresses and options no one here can use.
    const status = classifyYtDlpError(r.stderr).status;
    return r.code !== 0 && (status === "rate_limited" || status === "auth_required") ? { why: "refused", refused: true } : { why: "the video tool got none" };
  } catch {
    return { why: signal.aborted ? "stopped" : "the video tool couldn't be run" };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** One track, asked for a second time when the first answer may be over in a moment. */
async function readTrack(ctx: MediaCtx, pageUrl: string, t: CaptionTrack, o: CaptionsOptions): Promise<Tried> {
  if (t.data !== undefined) return looksLikeCaptions(t.data) ? { text: vttText(t.data) } : { why: "what the site gave was no captions file" };
  if (t.pieces) return o.tool === undefined ? { why: "they come in pieces, which needs the video tools" } : written(ctx, o.tool, pageUrl, t, [], ctx.signal);
  const at = { ...t, url: t.url! };
  const first = await ask(ctx, at);
  if ("text" in first || first.again === undefined || first.again > RETRY_AFTER_MAX_MS || ctx.signal.aborted) return first;
  await pause(Math.max(o.retryMs ?? CAPTION_RETRY_MS, first.again), ctx.signal);
  if (ctx.signal.aborted) return first;
  const second = await ask(ctx, at);
  if ("text" in second) return second;
  const why = second.why === first.why ? `${first.why}, twice` : `${first.why}, then ${second.why}`;
  return { why, ...(first.refused === true || second.refused === true ? { refused: true as const } : {}) };
}

async function readFirst(ctx: MediaCtx, pageUrl: string, tracks: readonly CaptionTrack[], o: CaptionsOptions): Promise<Pick<CaptionsRead, "got" | "tried" | "refused">> {
  const tried: string[] = [];
  let refused: CaptionTrack | undefined;
  for (const track of tracks) {
    const r = await readTrack(ctx, pageUrl, track, o);
    if ("text" in r && r.text !== "") return { got: { track, text: r.text }, tried };
    tried.push(`${nameOf(track)} (${"text" in r ? "there are no words in them" : r.why})`);
    if ("why" in r && r.refused === true) refused ??= track;
    if (ctx.signal.aborted) break;
  }
  return { tried, ...(refused === undefined ? {} : { refused }) };
}

/** The transcript without anyone's sign-in: the tracks in the language spoken, or, when the site lists none, its
 *  translations. */
export async function readCaptions(ctx: MediaCtx, pageUrl: string, info: CaptionInfo, o: CaptionsOptions = {}): Promise<CaptionsRead> {
  const all = captionTracks(info);
  if (all.length === 0) return { tried: [], rest: [], none: true };
  const spoken = all.filter((t) => !t.translated);
  const r = await readFirst(ctx, pageUrl, (spoken.length > 0 ? spoken : all).slice(0, CAPTION_TRACKS_MAX), o);
  return { ...r, rest: spoken.length > 0 ? all.filter((t) => t.translated) : [] };
}

/** After `readCaptions` came back with nothing: what the site refused, once more with the person's cookies for it; and
 *  when that gives nothing either, one translation, which is said to be one. `signal` ends the wait for the person. */
export async function readCaptionsFurther(ctx: MediaCtx, pageUrl: string, before: CaptionsRead, o: CaptionsOptions & { borrowed?: Borrowed; signal?: AbortSignal } = {}): Promise<CaptionsRead> {
  const tried = [...before.tried];
  const { refused, rest } = before;
  if (refused !== undefined && o.borrowed !== undefined && o.tool !== undefined && !ctx.signal.aborted) {
    const signal = o.signal ?? ctx.signal;
    try {
      const got = await o.borrowed.take("captions");
      if (got === "ready") {
        const from = o.borrowed.browser;
        const r = await written(ctx, o.tool, pageUrl, refused, o.borrowed.args, signal);
        if ("text" in r && r.text !== "") return { got: { track: refused, text: r.text, signedIn: true, ...(from === undefined ? {} : { browser: from }) }, tried, rest };
        tried.push(`the same with the person's sign-in (${"text" in r ? "there are no words in them" : signal.aborted ? "this call's time ran out" : r.why})`);
      } else if (got === "stopped") {
        tried.push("the person's sign-in (this call's time ran out)");
      } else if (got !== "none") {
        tried.push(`the person's sign-in (${got.text.replace(/\.$/, "")})`);
      }
    } finally {
      await o.borrowed.close();
    }
  }
  if (rest.length === 0 || ctx.signal.aborted) return { tried, rest };
  const last = await readFirst(ctx, pageUrl, rest.slice(0, 1), o);
  return { ...last, tried: [...tried, ...last.tried], rest };
}
