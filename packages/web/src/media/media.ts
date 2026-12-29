// WebFetch's media half: an address that is itself an image, a video, audio or an HLS stream is saved to a file in the
// plugin's temp folder and handed back as a `resource_link`; a page's declared media (its meta tags and JSON-LD, and
// with `media: "all"` what its `<main>`/`<article>` holds) is found, checked like any address and saved the same way.
//
// * Every address goes through the host's fetch and passes the checks a page does before any request (https, the
//   unfetchable list, the dangerous-domain list with the user's own).
// * A file is written to `tmpDir` (the host's temp folder) and removed again on any failure or cancel.
// * No video is analysed and no site extractor (YouTube, TikTok, Instagram, X) is here: a page that yields no media
//   says so.
import { randomUUID } from "node:crypto";
import { open, rm, statfs, type FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDomainBlocked, mergeDomainLists } from "../domains.ts";
import { unfetchableUrlReason, upgradeToHttps } from "../url.ts";
import { DOWNLOAD_MAX_BYTES, MEDIA_FILE_EXT_BY_TYPE, mediaWords, type CoreFetch, type MediaWords, type ResourceLinkItem } from "./contract.ts";

export type { CoreFetch } from "./contract.ts";

/** An image is at most 25 MB. */
export const IMAGE_MAX_BYTES = 25 * 1024 * 1024;
/** The whole WebFetch call ends at 9 minutes. */
export const WEB_FETCH_TOTAL_MS = 9 * 60_000;
/** A save is refused or stopped when the temp folder's volume would have under this free after it. */
export const MIN_FREE_BYTES = 2 * 1024 ** 3;
/** The disk is looked at again every this many bytes written. */
export const DISK_CHECK_EVERY_BYTES = 64 * 1024 * 1024;
export const AUTO_MAX = { video: 1, image: 4 } as const;
export const ALL_MAX = { video: 3, image: 10 } as const;
const PLAYLIST_MAX_BYTES = 2 * 1024 * 1024;
const HLS_MAX_SEGMENTS = 50_000;
const NOTES_MAX = 8;

export type MediaMode = "auto" | "none" | "all";

/** The `maxVideoMB` setting (a number or a string) as bytes: the person's own limit, or `undefined` for none (0, the
 *  default, and anything that isn't a number of at least 1). It never lowers quality by itself: unset, the best a site
 *  has is saved. */
export function videoLimitBytes(setting: unknown): number | undefined {
  const n = typeof setting === "number" ? setting : typeof setting === "string" ? Number(setting.trim()) : NaN;
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) * 1024 * 1024 : undefined;
}

/** What one plain save of a page's media may write: the person's limit if there is one, and in any case what the host lets
 *  one fetch read (`max`, by default `DOWNLOAD_MAX_BYTES`, 2 GiB). A direct video link has no such cap: it is a download job. */
export function videoCapBytes(setting: unknown, max: number = DOWNLOAD_MAX_BYTES): number {
  return Math.min(videoLimitBytes(setting) ?? Infinity, max);
}

/** A reason the media could not be saved; its text goes to the model as it stands. */
export class MediaError extends Error {}

export interface MediaCtx {
  fetch: CoreFetch;
  /** The call's signal (the user's cancel and the 9-minute limit). */
  signal: AbortSignal;
  /** True when the user (not the time limit) ended the call. */
  cancelled: () => boolean;
  blocked: () => readonly string[];
  tmpDir: string;
  /** Free bytes on the temp folder's volume. */
  freeBytes: (dir: string) => Promise<number>;
  /** The address the call was given (https form): what a download job is keyed on, however the page then redirects. */
  askedUrl?: string;
  /** When the whole call ends (epoch ms): a download job is waited for up to a little before it. */
  deadlineAt?: number;
  videoCap: number;
  /** The person's own `maxVideoMB` limit in bytes; `undefined` is none. */
  videoLimit?: number;
  /** Every file this call has written and not removed: a cancel removes them. */
  written: Set<string>;
  /** The host's name and where its video limit is set, in the answers; left out, `DEFAULT_MEDIA_WORDS`. */
  words?: Partial<MediaWords>;
}

export async function statFree(dir: string): Promise<number> {
  const s = await statfs(dir);
  return Number(s.bavail) * Number(s.bsize);
}

// ---- addresses ------------------------------------------------------------------------------------------------

/** An address as the checks a page passes: the https form, or why it can't be fetched. */
export function checkAddress(raw: string, base: string, blocked: readonly string[], words?: Partial<MediaWords>): { ok: true; url: URL } | { ok: false; reason: string } {
  let url: URL;
  try {
    url = upgradeToHttps(new URL(raw, base));
  } catch {
    return { ok: false, reason: "isn't a web address" };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "isn't an https address" };
  const why = unfetchableUrlReason(url);
  if (why !== undefined) return { ok: false, reason: `can't be fetched: ${why}` };
  if (isDomainBlocked(url.hostname, mergeDomainLists(blocked))) return { ok: false, reason: `is on the list of domains ${mediaWords(words).app} never fetches (${url.hostname})` };
  return { ok: true, url };
}

// ---- types ----------------------------------------------------------------------------------------------------

export type MediaKind = "image" | "video" | "audio" | "hls";

const HLS_TYPES = ["application/vnd.apple.mpegurl", "application/x-mpegurl", "audio/mpegurl", "audio/x-mpegurl"];
const EXT_TYPES: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", avif: "image/avif", svg: "image/svg+xml", bmp: "image/bmp",
  mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime", mkv: "video/x-matroska", mpg: "video/mpeg", ogv: "video/ogg",
  mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", wav: "audio/wav", flac: "audio/flac", oga: "audio/ogg", opus: "audio/ogg",
};

export const mediaType = (header: string | null): string => (header ?? "").split(";")[0]!.trim().toLowerCase();
export const pathExt = (u: string): string => {
  try {
    return /\.([a-z0-9]{1,5})$/i.exec(new URL(u).pathname)?.[1]?.toLowerCase() ?? "";
  } catch {
    return "";
  }
};

/** What an address answers with: from its content type, or (a generic or missing one) its file extension. */
export function kindOf(type: string, url: string): { kind: MediaKind; type: string } | undefined {
  const ext = pathExt(url);
  if (HLS_TYPES.includes(type) || (ext === "m3u8" && (type === "" || type.startsWith("text/") || type.startsWith("application/")))) return { kind: "hls", type: type || "application/vnd.apple.mpegurl" };
  for (const k of ["image", "video", "audio"] as const) if (type.startsWith(`${k}/`)) return { kind: k, type };
  if (type === "" || type === "application/octet-stream" || type === "binary/octet-stream") {
    const t = EXT_TYPES[ext];
    if (t !== undefined) return { kind: t.split("/")[0] as "image" | "video" | "audio", type: t };
  }
  return undefined;
}

export function extFor(type: string, url: string): string {
  const known = MEDIA_FILE_EXT_BY_TYPE[type];
  if (known !== undefined) return known;
  const sub = type.split("/")[1]?.replace(/[^a-z0-9]/g, "").slice(0, 8);
  const fromUrl = pathExt(url);
  return fromUrl !== "" && EXT_TYPES[fromUrl] !== undefined ? fromUrl : sub !== undefined && sub !== "" ? sub : "bin";
}

/** A file name from the address: safe characters only. */
export function nameBase(url: string): string {
  let last = "";
  try {
    const u = new URL(url);
    last = decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() ?? "");
  } catch {
    // no name
  }
  const stem = last.replace(/\.[A-Za-z0-9]{1,5}$/, "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 60);
  return stem === "" ? "media" : stem;
}

export function fmtBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} bytes`;
}

export function fmtDuration(sec: number): string {
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}` : `${m}:${String(r).padStart(2, "0")}`;
}

// ---- the file sink ----------------------------------------------------------------------------------------------

/** Waits for `p`, or throws when the signal ends first. */
async function orAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw new MediaError("stopped");
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, rej) => {
    onAbort = () => rej(new MediaError("stopped"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([p, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
    p.catch(() => {});
  }
}

/** One file being written: a body streamed into it, the caps and the disk checked on the way. */
export class Sink {
  written = 0;
  private nextCheck = DISK_CHECK_EVERY_BYTES;
  readonly path: string;
  private handle: FileHandle;
  private readonly cap: number;
  private readonly ctx: MediaCtx;
  private constructor(path: string, handle: FileHandle, cap: number, ctx: MediaCtx) {
    this.path = path;
    this.handle = handle;
    this.cap = cap;
    this.ctx = ctx;
  }

  static async open(ctx: MediaCtx, base: string, ext: string, cap: number, pending: number): Promise<Sink> {
    const free = await ctx.freeBytes(ctx.tmpDir);
    if (free - pending < MIN_FREE_BYTES) throw new MediaError(`the temp folder's disk would have under ${fmtBytes(MIN_FREE_BYTES)} free after it`);
    const path = join(ctx.tmpDir, `${base}-${randomUUID().slice(0, 8)}.${ext}`);
    const handle = await open(path, "wx", 0o600);
    ctx.written.add(path);
    return new Sink(path, handle, cap, ctx);
  }

  /** Appends one response's body. A `Content-Length` past what's left of the cap is refused before reading. */
  async pump(res: Response): Promise<void> {
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > this.cap - this.written) {
      void res.body?.cancel().catch(() => {});
      throw new MediaError(`is ${fmtBytes(declared)}, over the ${fmtBytes(this.cap)} limit`);
    }
    const reader = res.body?.getReader();
    if (reader === undefined) return;
    try {
      for (;;) {
        const { done, value } = await orAbort(reader.read(), this.ctx.signal);
        if (done || value === undefined) break;
        if (this.written + value.byteLength > this.cap) throw new MediaError(`is past the ${fmtBytes(this.cap)} limit; stopped`);
        await this.handle.write(value);
        this.written += value.byteLength;
        if (this.written >= this.nextCheck) {
          this.nextCheck += DISK_CHECK_EVERY_BYTES;
          const free = await this.ctx.freeBytes(this.ctx.tmpDir);
          if (free < MIN_FREE_BYTES) throw new MediaError(`stopped: the temp folder's disk is down to ${fmtBytes(free)} free`);
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  }

  async close(): Promise<void> {
    await this.handle.close().catch(() => {});
  }

  /** Closes and removes the file. */
  async discard(): Promise<void> {
    await this.close();
    await rm(this.path, { force: true }).catch(() => {});
    this.ctx.written.delete(this.path);
  }
}

// ---- duration -----------------------------------------------------------------------------------------------------

const MOOV_READ_MAX = 64 * 1024 * 1024;

function mvhdSeconds(buf: Buffer): number | undefined {
  for (let p = 0; p + 8 <= buf.length;) {
    const size = buf.readUInt32BE(p);
    const type = buf.toString("latin1", p + 4, p + 8);
    if (type === "mvhd") {
      const v = buf[p + 8];
      let timescale: number;
      let duration: number;
      if (v === 1 && p + 40 <= buf.length) {
        timescale = buf.readUInt32BE(p + 28);
        duration = Number(buf.readBigUInt64BE(p + 32));
      } else if (v === 0 && p + 28 <= buf.length) {
        timescale = buf.readUInt32BE(p + 20);
        duration = buf.readUInt32BE(p + 24);
      } else return undefined;
      return timescale > 0 && duration > 0 && Number.isFinite(duration) ? duration / timescale : undefined;
    }
    if (size < 8) return undefined;
    p += size;
  }
  return undefined;
}

/** An MP4's length from `moov/mvhd`, wherever `moov` is: the top-level boxes are walked by their sizes, so the tail is
 *  read without reading the media in between. */
export async function mp4Duration(fh: FileHandle, size: number): Promise<number | undefined> {
  const hdr = Buffer.alloc(16);
  let off = 0;
  for (let i = 0; i < 500 && off + 8 <= size; i++) {
    const { bytesRead } = await fh.read(hdr, 0, 16, off);
    if (bytesRead < 8) return undefined;
    let boxSize = hdr.readUInt32BE(0);
    const type = hdr.toString("latin1", 4, 8);
    let head = 8;
    if (boxSize === 1) {
      if (bytesRead < 16) return undefined;
      boxSize = Number(hdr.readBigUInt64BE(8));
      head = 16;
    } else if (boxSize === 0) boxSize = size - off;
    if (boxSize < head) return undefined;
    if (type === "moov") {
      const len = Math.min(boxSize - head, MOOV_READ_MAX, size - off - head);
      const buf = Buffer.alloc(len);
      const r = await fh.read(buf, 0, len, off + head);
      return mvhdSeconds(buf.subarray(0, r.bytesRead));
    }
    off += boxSize;
  }
  return undefined;
}

const EBML = { segment: 0x18538067, info: 0x1549a966, timescale: 0x2ad7b1, duration: 0x4489, cluster: 0x1f43b675 };

function vint(buf: Buffer, p: number, keepMarker: boolean): { value: number; len: number; unknown: boolean } | undefined {
  const b = buf[p];
  if (b === undefined || b === 0) return undefined;
  const len = Math.clz32(b) - 24 + 1;
  if (p + len > buf.length) return undefined;
  let value = keepMarker ? b : b & (0xff >> len);
  let ones = (b & (0xff >> len)) === (0xff >> len);
  for (let i = 1; i < len; i++) {
    const x = buf[p + i]!;
    value = value * 256 + x;
    if (x !== 0xff) ones = false;
  }
  return { value, len, unknown: !keepMarker && ones };
}

/** A WebM/Matroska file's length: `Segment/Info/Duration` times `TimecodeScale` (1 ms when absent), read from the
 *  start of the file, where `Info` is. */
export function webmDuration(buf: Buffer): number | undefined {
  let scale = 1_000_000;
  let dur: number | undefined;
  const walk = (start: number, end: number): void => {
    for (let p = start; p < end;) {
      const id = vint(buf, p, true);
      if (id === undefined) return;
      const size = vint(buf, p + id.len, false);
      if (size === undefined) return;
      const data = p + id.len + size.len;
      if (id.value === EBML.cluster) return;
      if (id.value === EBML.segment || id.value === EBML.info) {
        walk(data, size.unknown ? end : Math.min(end, data + size.value));
        if (id.value === EBML.info) return;
      } else if (size.unknown) return;
      else if (id.value === EBML.timescale && data + size.value <= buf.length && size.value <= 6) {
        let v = 0;
        for (let i = 0; i < size.value; i++) v = v * 256 + buf[data + i]!;
        scale = v;
      } else if (id.value === EBML.duration && data + size.value <= buf.length) {
        if (size.value === 4) dur = buf.readFloatBE(data);
        else if (size.value === 8) dur = buf.readDoubleBE(data);
      }
      p = data + size.value;
    }
  };
  walk(0, buf.length);
  return dur !== undefined && Number.isFinite(dur) && dur > 0 ? (dur * scale) / 1e9 : undefined;
}

/** The length of a saved file in seconds, from its header: an MP4 family file or a WebM/Matroska one; otherwise undefined. */
export async function fileDuration(path: string): Promise<number | undefined> {
  let fh: FileHandle | undefined;
  try {
    fh = await open(path, "r");
    const size = (await fh.stat()).size;
    const head = Buffer.alloc(Math.min(size, 256 * 1024));
    const { bytesRead } = await fh.read(head, 0, head.length, 0);
    const h = head.subarray(0, bytesRead);
    if (h.length >= 12 && h.toString("latin1", 4, 8) === "ftyp") return await mp4Duration(fh, size);
    if (h.length >= 4 && h.readUInt32BE(0) === 0x1a45dfa3) return webmDuration(h);
  } catch {
    // no duration
  } finally {
    await fh?.close().catch(() => {});
  }
  return undefined;
}

// ---- HLS ----------------------------------------------------------------------------------------------------------

function attrs(line: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of line.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) out[m[1]!] = m[2]!.replace(/^"|"$/g, "");
  return out;
}

export interface HlsVariant { url: string; bandwidth: number }

/** The master playlist's variant to take: the highest BANDWIDTH whose audio is in the same stream (one whose `AUDIO`
 *  group has a rendition with its own address is skipped). */
export function pickVariant(master: string, base: string): HlsVariant | undefined {
  const lines = master.split(/\r?\n/).map((l) => l.trim());
  const separateAudio = new Set<string>();
  for (const l of lines) {
    if (!l.startsWith("#EXT-X-MEDIA:")) continue;
    const a = attrs(l.slice(13));
    if (a.TYPE === "AUDIO" && a.URI !== undefined && a["GROUP-ID"] !== undefined) separateAudio.add(a["GROUP-ID"]);
  }
  // The address line after each line (the next that is neither empty nor a tag), read once from the end.
  const following: (string | undefined)[] = new Array(lines.length);
  let address: string | undefined;
  for (let i = lines.length - 1; i >= 0; i--) {
    following[i] = address;
    const l = lines[i]!;
    if (l !== "" && !l.startsWith("#")) address = l;
  }
  let best: HlsVariant | undefined;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (!l.startsWith("#EXT-X-STREAM-INF:")) continue;
    const a = attrs(l.slice(18));
    const next = following[i];
    if (next === undefined) continue;
    if (a.AUDIO !== undefined && separateAudio.has(a.AUDIO)) continue;
    const bandwidth = Number(a.BANDWIDTH ?? 0) || 0;
    let url: string;
    try {
      url = new URL(next, base).href;
    } catch {
      continue;
    }
    if (best === undefined || bandwidth > best.bandwidth) best = { url, bandwidth };
  }
  return best;
}

export interface HlsPlan { map?: string; segments: string[]; duration: number }

/** A media playlist's plan, or why it isn't taken: encrypted, live (no end), or cut into byte ranges. */
export function planPlaylist(text: string, base: string): HlsPlan | string {
  const resolve = (u: string) => new URL(u, base).href;
  const segments: string[] = [];
  let map: string | undefined;
  let duration = 0;
  let ended = false;
  try {
    for (const raw of text.split(/\r?\n/)) {
      const l = raw.trim();
      if (l === "") continue;
      if (l.startsWith("#EXT-X-KEY:")) {
        const m = attrs(l.slice(11)).METHOD;
        if (m !== undefined && m !== "NONE") return "it is encrypted";
      } else if (l.startsWith("#EXT-X-SESSION-KEY:")) {
        continue;
      } else if (l.startsWith("#EXT-X-MAP:")) {
        const a = attrs(l.slice(11));
        if (a.BYTERANGE !== undefined) return "it is cut into byte ranges";
        if (a.URI !== undefined) {
          const u = resolve(a.URI);
          if (map !== undefined && map !== u) return "its format changes part way";
          map = u;
        }
      } else if (l.startsWith("#EXT-X-BYTERANGE")) {
        return "it is cut into byte ranges";
      } else if (l.startsWith("#EXTINF:")) {
        const d = Number.parseFloat(l.slice(8));
        if (Number.isFinite(d)) duration += d;
      } else if (l.startsWith("#EXT-X-ENDLIST")) {
        ended = true;
      } else if (!l.startsWith("#")) {
        segments.push(resolve(l));
        if (segments.length > HLS_MAX_SEGMENTS) return `it has over ${HLS_MAX_SEGMENTS} parts`;
      }
    }
  } catch {
    return "its addresses aren't valid";
  }
  if (!ended) return "it is a live stream (it has no end)";
  if (segments.length === 0) return "it has no parts";
  return { ...(map === undefined ? {} : { map }), segments, duration };
}

// ---- saving ---------------------------------------------------------------------------------------------------------

export interface Saved {
  link: ResourceLinkItem;
  kind: MediaKind;
  type: string;
  bytes: number;
  durationSec?: number;
  /** More about a video a site's tool saved: its picture size and frame rate. */
  detail?: string;
  url: string;
}

const get = (ctx: MediaCtx, url: string, download: boolean) =>
  ctx.fetch(url, { method: "GET", redirect: "follow", signal: ctx.signal, headers: { accept: "*/*" } }, download ? { download: true } : undefined);

async function readPlaylist(res: Response, ctx: MediaCtx): Promise<string> {
  const reader = res.body?.getReader();
  if (reader === undefined) return "";
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < PLAYLIST_MAX_BYTES) {
      const { done, value } = await orAbort(reader.read(), ctx.signal);
      if (done || value === undefined) break;
      parts.push(value);
      total += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(parts).toString("utf8");
}

async function hlsParts(ctx: MediaCtx, url: string, text: string, depth: number): Promise<{ plan: HlsPlan; playlist: string }> {
  if (!text.trimStart().startsWith("#EXTM3U")) throw new MediaError("isn't a playlist");
  if (/^#EXT-X-STREAM-INF:/m.test(text)) {
    if (depth > 0) throw new MediaError("the playlist lists playlists again");
    const v = pickVariant(text, url);
    if (v === undefined) throw new MediaError("the stream keeps its audio in a separate stream, which isn't supported yet");
    const c = checkAddress(v.url, url, ctx.blocked(), ctx.words);
    if (!c.ok) throw new MediaError(`the stream's address ${c.reason}`);
    const res = await get(ctx, c.url.href, false);
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      throw new MediaError(`the stream's playlist answered ${res.status}`);
    }
    return hlsParts(ctx, c.url.href, await readPlaylist(res, ctx), depth + 1);
  }
  const plan = planPlaylist(text, url);
  if (typeof plan === "string") throw new MediaError(`the stream can't be saved: ${plan}`);
  return { plan, playlist: url };
}

async function saveHls(ctx: MediaCtx, url: string, text: string): Promise<Saved> {
  const { plan } = await hlsParts(ctx, url, text, 0);
  const fmp4 = plan.map !== undefined;
  const type = fmp4 ? "video/mp4" : "video/mp2t";
  const sink = await Sink.open(ctx, nameBase(url), fmp4 ? "mp4" : "ts", ctx.videoCap, 0);
  try {
    for (const part of [...(plan.map === undefined ? [] : [plan.map]), ...plan.segments]) {
      const c = checkAddress(part, url, ctx.blocked(), ctx.words);
      if (!c.ok) throw new MediaError(`a part's address ${c.reason}`);
      const res = await get(ctx, c.url.href, true);
      if (!res.ok) {
        void res.body?.cancel().catch(() => {});
        throw new MediaError(`a part answered ${res.status}`);
      }
      await sink.pump(res);
    }
  } catch (err) {
    await sink.discard();
    throw err;
  }
  await sink.close();
  const link: ResourceLinkItem = { type: "resource_link", uri: pathToFileURL(sink.path).href, name: basename(sink.path), mimeType: type };
  return { link, kind: "hls", type, bytes: sink.written, ...(plan.duration > 0 ? { durationSec: plan.duration } : {}), url };
}

/** Saves what `res` (the answer to a fetch with `download: true`) holds, if it is of the kind wanted; its body is
 *  always read or cancelled. */
export async function saveResponse(ctx: MediaCtx, res: Response, url: string, want: "image" | "video" | "any"): Promise<Saved> {
  const finalUrl = res.url || url;
  if (!res.ok) {
    void res.body?.cancel().catch(() => {});
    throw new MediaError(`answered ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`);
  }
  const type = mediaType(res.headers.get("content-type"));
  const k = kindOf(type, finalUrl);
  const okKind = k !== undefined && (want === "any" || (want === "image" ? k.kind === "image" : k.kind !== "image"));
  if (k === undefined || !okKind) {
    void res.body?.cancel().catch(() => {});
    throw new MediaError(`is ${type === "" ? "of no known type" : type}, not ${want === "image" ? "an image" : want === "video" ? "a video file" : "a media file"}`);
  }
  if (k.kind === "hls") return saveHls(ctx, finalUrl, await readPlaylist(res, ctx));
  const cap = k.kind === "image" ? IMAGE_MAX_BYTES : ctx.videoCap;
  const declared = Number(res.headers.get("content-length"));
  const sink = await Sink.open(ctx, nameBase(finalUrl), extFor(k.type, finalUrl), cap, Number.isFinite(declared) && declared > 0 ? declared : 0).catch((err) => {
    void res.body?.cancel().catch(() => {});
    throw err;
  });
  try {
    await sink.pump(res);
  } catch (err) {
    await sink.discard();
    throw err;
  }
  await sink.close();
  const durationSec = k.kind === "image" ? undefined : await fileDuration(sink.path);
  const link: ResourceLinkItem = { type: "resource_link", uri: pathToFileURL(sink.path).href, name: basename(sink.path), mimeType: k.type };
  return { link, kind: k.kind, type: k.type, bytes: sink.written, ...(durationSec === undefined ? {} : { durationSec }), url: finalUrl };
}

/** One line on what was saved. */
export function describeSaved(s: Saved): string {
  const what = s.kind === "hls" ? "video (HLS stream)" : s.kind;
  return `${what}, ${s.type}, ${fmtBytes(s.bytes)}${s.durationSec === undefined ? "" : `, ${fmtDuration(s.durationSec)} long`}${s.detail === undefined ? "" : `, ${s.detail}`}`;
}

// ---- finding media in a page -------------------------------------------------------------------------------------

export interface Candidate {
  kind: "video" | "image";
  raw: string;
  /** Declared in the page's meta tags or JSON-LD (as against found in `<main>`/`<article>`). */
  declared: boolean;
}

export interface Found {
  candidates: Candidate[];
  /** Declared addresses left out, with why (e.g. an embed player). */
  skipped: { raw: string; why: string }[];
}

const entity = (s: string): string =>
  s.replace(/&(#x[0-9a-f]+|#\d+|amp|quot|apos|lt|gt|nbsp);/gi, (_, e: string) => {
    const l = e.toLowerCase();
    if (l === "amp") return "&";
    if (l === "quot") return '"';
    if (l === "apos") return "'";
    if (l === "lt") return "<";
    if (l === "gt") return ">";
    if (l === "nbsp") return " ";
    const n = l.startsWith("#x") ? Number.parseInt(l.slice(2), 16) : Number.parseInt(l.slice(1), 10);
    return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : "";
  });

function tagAttrs(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of s.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
    const k = m[1]!.toLowerCase();
    if (!(k in out)) out[k] = entity(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return out;
}

/** The attributes of each `<name ...>` in `html`, in order: what `/<name\b([^>]*)>/gi` captures, in one pass. An opening
 *  that is never closed ends the walk: nothing after it can close either. */
function* openTags(html: string, name: string): Generator<string> {
  const opener = new RegExp(`<${name}\\b`, "gi");
  for (let m = opener.exec(html); m !== null; m = opener.exec(html)) {
    const end = html.indexOf(">", opener.lastIndex);
    if (end < 0) return;
    yield html.slice(opener.lastIndex, end);
    opener.lastIndex = end + 1;
  }
}

/** What is between the tags of the first `<name ...>...</name>` in `html`: what `/<name\b[^>]*>([\s\S]*?)<\/name>/i`
 *  captures, in one pass. */
function firstElement(html: string, name: string): string | undefined {
  const opener = new RegExp(`<${name}\\b`, "gi");
  if (opener.exec(html) === null) return undefined;
  const open = html.indexOf(">", opener.lastIndex);
  if (open < 0) return undefined;
  const closer = new RegExp(`</${name}>`, "gi");
  closer.lastIndex = open + 1;
  const close = closer.exec(html);
  if (close === null) return undefined;
  return html.slice(open + 1, close.index);
}

const isVideoType = (t: string): boolean => t.startsWith("video/") || HLS_TYPES.includes(t) || t.startsWith("audio/");

/** The title: `og:title`, else `<title>`. */
export function pageTitle(html: string): string | undefined {
  for (const tag of openTags(html, "meta")) {
    const a = tagAttrs(tag);
    if ((a.property ?? a.name)?.toLowerCase() === "og:title" && (a.content ?? "").trim() !== "") return a.content!.replace(/\s+/g, " ").trim();
  }
  const t = firstElement(html, "title");
  return t === undefined || t.trim() === "" ? undefined : entity(t).replace(/\s+/g, " ").trim();
}

function ldMedia(html: string, out: { videos: { raw: string; type?: string }[]; images: string[] }): void {
  let nodes = 0;
  const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);
  const imageOf = (v: unknown, depth: number): void => {
    if (Array.isArray(v)) { for (const x of v) imageOf(x, depth + 1); return; }
    const s = str(v);
    if (s !== undefined) { out.images.push(s); return; }
    if (v !== null && typeof v === "object" && depth < 6) {
      const o = v as Record<string, unknown>;
      const u = str(o.url) ?? str(o.contentUrl);
      if (u !== undefined) out.images.push(u);
    }
  };
  const walk = (v: unknown, depth: number): void => {
    if (depth > 6 || nodes++ > 2000) return;
    if (Array.isArray(v)) { for (const x of v) walk(x, depth + 1); return; }
    if (v === null || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    const types = ([] as unknown[]).concat(o["@type"] ?? []).filter((t): t is string => typeof t === "string");
    if (types.includes("VideoObject")) {
      const u = str(o.contentUrl);
      const f = str(o.encodingFormat);
      if (u !== undefined) out.videos.push({ raw: u, ...(f === undefined ? {} : { type: f.toLowerCase() }) });
    }
    if (types.includes("ImageObject")) {
      const u = str(o.contentUrl) ?? str(o.url);
      if (u !== undefined) out.images.push(u);
    }
    if ("image" in o) imageOf(o.image, 0);
    for (const x of Object.values(o)) if (x !== null && typeof x === "object") walk(x, depth + 1);
  };
  // Each `<script type="application/ld+json">`: a script of another type is passed over to the next one.
  const opener = /<script\b/gi;
  const closer = /<\/script>/gi;
  while (opener.exec(html) !== null) {
    const open = html.indexOf(">", opener.lastIndex);
    if (open < 0) break;
    const isLd = /type\s*=\s*["']?application\/ld\+json/i.test(html.slice(opener.lastIndex, open));
    opener.lastIndex = open + 1;
    if (!isLd) continue;
    closer.lastIndex = open + 1;
    const close = closer.exec(html);
    if (close === null) break;
    opener.lastIndex = closer.lastIndex;
    try {
      walk(JSON.parse(html.slice(open + 1, close.index)), 0);
    } catch {
      // not JSON
    }
  }
}

/** The largest candidate of an `<img>`'s `srcset` (by its `w` or `x` descriptor), else its `src`. */
function imgAddress(a: Record<string, string>): string | undefined {
  let best: { url: string; w: number } | undefined;
  for (const part of (a.srcset ?? "").split(",")) {
    const [u, d] = part.trim().split(/\s+/);
    if (u === undefined || u === "") continue;
    const w = d === undefined ? 1 : Number.parseFloat(d) || 1;
    if (best === undefined || w > best.w) best = { url: u, w };
  }
  return best?.url ?? (a.src === undefined || a.src === "" ? undefined : a.src);
}

/** The media a page declares (meta tags, JSON-LD) and, for `all`, what its `<main>`/`<article>` holds. */
export function findMedia(html: string, all: boolean): Found {
  const videos: { raw: string; type?: string }[] = [];
  const images: string[] = [];
  const skipped: Found["skipped"] = [];
  let lastVideo: { raw: string; type?: string; skipped?: boolean } | undefined;
  let twitterStream: { raw: string; type?: string } | undefined;
  const pushVideo = (v: { raw: string; type?: string }) => {
    if (v.type !== undefined && !isVideoType(v.type)) skipped.push({ raw: v.raw, why: `is declared as ${v.type}, not a video file (a player page)` });
    else videos.push({ raw: v.raw });
  };
  const pending: { raw: string; type?: string }[] = [];
  for (const tag of openTags(html, "meta")) {
    const a = tagAttrs(tag);
    const key = (a.property ?? a.name ?? "").toLowerCase();
    const val = (a.content ?? "").trim();
    if (val === "") continue;
    if (key === "og:video" || key === "og:video:url" || key === "og:video:secure_url") {
      lastVideo = { raw: val };
      pending.push(lastVideo);
    } else if (key === "og:video:type") {
      if (lastVideo !== undefined && lastVideo.type === undefined) lastVideo.type = val.toLowerCase();
    } else if (key === "twitter:player:stream") {
      twitterStream = { raw: val };
    } else if (key === "twitter:player:stream:content_type") {
      if (twitterStream !== undefined) twitterStream.type = val.toLowerCase();
    } else if (key === "og:image" || key === "og:image:url" || key === "og:image:secure_url" || key === "twitter:image" || key === "twitter:image:src") {
      images.push(val);
    }
  }
  for (const v of pending) pushVideo(v);
  if (twitterStream !== undefined) pushVideo(twitterStream);
  const ld = { videos: [] as { raw: string; type?: string }[], images: [] as string[] };
  ldMedia(html, ld);
  for (const v of ld.videos) pushVideo(v);
  images.push(...ld.images);
  const candidates: Candidate[] = [
    ...videos.map((v) => ({ kind: "video" as const, raw: v.raw, declared: true })),
    ...images.map((raw) => ({ kind: "image" as const, raw, declared: true })),
  ];
  if (all) {
    const region = firstElement(html, "main") ?? firstElement(html, "article");
    if (region !== undefined) {
      for (const tag of openTags(region, "video")) {
        const a = tagAttrs(tag);
        if (a.src) candidates.push({ kind: "video", raw: a.src, declared: false });
      }
      for (const tag of openTags(region, "source")) {
        const a = tagAttrs(tag);
        if (a.src && (a.type ?? "").toLowerCase().startsWith("video/")) candidates.push({ kind: "video", raw: a.src, declared: false });
      }
      for (const tag of openTags(region, "img")) {
        const a = tagAttrs(tag);
        const w = Number.parseInt(a.width ?? "", 10);
        const h = Number.parseInt(a.height ?? "", 10);
        if ((Number.isFinite(w) && w < 50) || (Number.isFinite(h) && h < 50)) continue;
        const u = imgAddress(a);
        if (u !== undefined) candidates.push({ kind: "image", raw: u, declared: false });
      }
    }
  }
  return { candidates, skipped };
}

/** What a page's media comes to for a mode: the checked addresses to try, in order, and the ones refused. */
export function planPageMedia(found: Found, base: string, mode: MediaMode, blocked: readonly string[], words?: Partial<MediaWords>): { video: URL[]; image: URL[]; refused: { raw: string; why: string }[] } {
  const seen = new Set<string>();
  const out = { video: [] as URL[], image: [] as URL[], refused: [...found.skipped] };
  for (const c of found.candidates) {
    if (mode === "auto" && !c.declared) continue;
    if (/^\s*(data|blob|javascript):/i.test(c.raw)) continue;
    const r = checkAddress(c.raw, base, blocked, words);
    if (!r.ok) {
      out.refused.push({ raw: c.raw.slice(0, 200), why: r.reason });
      continue;
    }
    if (seen.has(r.url.href)) continue;
    seen.add(r.url.href);
    out[c.kind].push(r.url);
  }
  return out;
}

/** Saves a page's media for `auto` or `all`; each failure is a note, never an error of the page. */
export async function savePageMedia(ctx: MediaCtx, plan: ReturnType<typeof planPageMedia>, mode: "auto" | "all"): Promise<{ saved: Saved[]; notes: string[] }> {
  const max = mode === "all" ? ALL_MAX : AUTO_MAX;
  const saved: Saved[] = [];
  const notes: string[] = plan.refused.slice(0, NOTES_MAX).map((r) => `${oneLine(r.raw)} was not saved: it ${r.why}.`);
  for (const kind of ["video", "image"] as const) {
    let got = 0;
    for (const url of plan[kind]) {
      if (got >= max[kind]) break;
      try {
        const res = await get(ctx, url.href, true);
        saved.push(await saveResponse(ctx, res, url.href, kind));
        got += 1;
      } catch (err) {
        if (ctx.cancelled()) throw err;
        if (ctx.signal.aborted) {
          notes.push(`${url.href} was not saved: the ${WEB_FETCH_TOTAL_MS / 60_000}-minute limit for the call was reached.`);
          return { saved, notes };
        }
        if (notes.length < NOTES_MAX) notes.push(`${url.href} was not saved: ${err instanceof Error ? err.message : String(err)}.`);
      }
    }
  }
  return { saved, notes };
}

export const oneLine = (t: string): string => t.replace(/\s+/g, " ").trim();
