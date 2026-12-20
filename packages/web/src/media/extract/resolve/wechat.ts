// MIT License, Copyright (c) 2026 yanlingLabs. Ported from video-extract-mcp's src/resolve/wechat.ts.
//
// CLEAN-ROOM: this resolution was derived from Tencent's own served frontend and authenticated probes. The widely
// known reference implementation carries a Commons Clause: NEVER consult it when changing this file, and do not open it.
import type { WebDocument } from '../../document.ts';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { partialPathFor, promotePartial, discardPartial, sweepStalePartials } from '../util/partials.ts';
import type { VideoResolver, ResolveOptions, ResolveResult, ResolveFailure } from '../types.ts';
import { fetchToFile, MEDIA_DOWNLOAD_TIMEOUT_MS, type DownloadFetch } from '../util/download.ts';
import { NOT_AVAILABLE_YET, USER_INFO_URL, applyRenewal, type SessionCheck, type SessionSource } from '../seam.ts';
import { anySignal, DEFAULT_MEDIA_WORDS } from '../../contract.ts';

/**
 * WeChat Channels (视频号) headless resolver. Its yuanbao session comes from
 * the sign-in seam (`../seam.ts`), supplied by the host.
 *
 * Ported from video-extract-mcp's verified clean-room implementation.
 *
 * VERIFIED FLOW (all requests: Content-Type: application/json, X-Source: web,
 * Cookie: <yuanbao session>, plus Origin/Referer/UA):
 *   1. GET  /api/getuserinfo                                   -> HTTP 200 means cookie valid.
 *   2. POST /api/weixin/get_parse_result  {type:"video_channel_url", url, scene:1}
 *        -> data.wx_export_id
 *   3. POST /api/findergetobjecturl       {exportId:<string>}   SINGULAR string -- the
 *        {exportIds:[...]} array form fails with business-code 500.
 *        -> videoUrl, a direct MP4.
 * The resulting media URL is self-authenticated (token/sign query params): no cookie is needed
 * to download it, so a plain fetch works, exactly like DirectMediaResolver.
 */

/** Internal states from spec §7.1, mapped onto the external ResolveStatus (spec §6):
 *  resolved -> ok, auth_required -> auth_required, auth_expired -> auth_expired,
 *  unsupported_link -> unsupported (reason: 'unsupported_link'). 'ready' is a pre-flight state,
 *  not a terminal one. This type documents the mapping; it is not threaded through ResolveResult. */
export type WeChatState = 'ready' | 'auth_required' | 'auth_expired' | 'unsupported_link' | 'resolved';

const WECHAT_HOST = /(^|\.)(weixin\.qq\.com|channels\.weixin\.qq\.com)$/i;

// ---------------------------------------------------------------------------
// Share-link recognition (ported; verified 301-redirect shape -- PROTOCOL.md §1)
// ---------------------------------------------------------------------------

const SPH_PATH_RE = /^\/sph\/([A-Za-z0-9_-]+)/;

export interface ParsedShareLink { shareId: string; previewUrl: string; }

/**
 * Recognise a WeChat Channels share link and extract its "sph" share id, for display/logging
 * purposes only -- the resolve POST sends the raw url, not this id, so this is NOT a gate on
 * canResolve() or resolve(): canResolve() intentionally accepts any weixin/channels host (a
 * feed link like channels.weixin.qq.com/web/pages/feed?... has no /sph/ path yet is still a
 * real Channels URL), and resolve() lets Tencent's own parse endpoint decide what is resolvable.
 */
export function parseShareLink(rawUrl: string): ParsedShareLink | null {
  let u: URL;
  try {
    u = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (!WECHAT_HOST.test(u.hostname)) return null;

  // Form 1 (verified): https://weixin.qq.com/sph/<id>
  const idFromPath = SPH_PATH_RE.exec(u.pathname)?.[1];
  if (idFromPath) return { shareId: idFromPath, previewUrl: previewUrlFor(idFromPath) };

  // Form 2 (verified): https://channels.weixin.qq.com/finder-preview/pages/sph?id=<id>
  const idFromQuery = u.searchParams.get('id');
  if (idFromQuery && /^[A-Za-z0-9_-]+$/.test(idFromQuery) && u.pathname.includes('/sph')) {
    return { shareId: idFromQuery, previewUrl: previewUrlFor(idFromQuery) };
  }
  return null;
}

function previewUrlFor(shareId: string): string {
  return `https://channels.weixin.qq.com/finder-preview/pages/sph?id=${encodeURIComponent(shareId)}`;
}

// ---------------------------------------------------------------------------
// Wire protocol (verified endpoints/headers/body shapes)
// ---------------------------------------------------------------------------

const YUANBAO = 'https://yuanbao.tencent.com';
const PARSE_URL = `${YUANBAO}/api/weixin/get_parse_result`;
const OBJECT_URL_URL = `${YUANBAO}/api/findergetobjecturl`;
const X_SOURCE = 'web';
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Version/17.0 Safari/605.1.15';
const REQUEST_TIMEOUT_MS = 15_000;

type ApiResult = { ok: true; httpStatus: number; json: unknown; setCookies: string[] } | { ok: false; error: string };

/** POSTs JSON when `body` is given, otherwise GETs. Never throws -- network errors come back
 *  as { ok: false }, matching the "resolve() must never throw" contract for this resolver. */
async function callApi(fetchFn: DownloadFetch, url: string, cookie: string, body?: unknown, signal?: AbortSignal): Promise<ApiResult> {
  try {
    const headers: Record<string, string> = {
      Accept: 'application/json, text/plain, */*',
      'X-Source': X_SOURCE,
      Origin: YUANBAO,
      Referer: `${YUANBAO}/`,
      'User-Agent': USER_AGENT,
      Cookie: cookie,
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const res = await fetchFn(url, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error',
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: signal ? anySignal([signal, timeout]) : timeout,
    });
    const text = await res.text();
    let json: unknown = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON body; treat as no data */ }
    return { ok: true, httpStatus: res.status, json, setCookies: res.headers.getSetCookie() };
  } catch {
    // A transport error can include the request headers.
    return { ok: false, error: 'network or request error contacting WeChat resolver' };
  }
}

// ---------------------------------------------------------------------------
// Response classification (ported; verified 401/403 + inferred keyword fallbacks --
// PROTOCOL.md §6. The credential itself is never part of any response body, so none of this
// can leak it.)
// ---------------------------------------------------------------------------

type BusinessClass = 'auth' | 'unsupported' | 'not_found' | null;

const AUTH_HINT_RE = /(get\s*token\s*err|token|登录|未登录|登陆|not\s*login|unauthorized|no\s*login|invalid\s*session|请先登录|重新登录)/i;
const UNSUPPORTED_HINT_RE = /(直播|live\b|回放|replay|不支持|unsupported|无法解析|cannot\s*parse|已下架|已删除|removed|deleted|违规)/i;
const NOTFOUND_HINT_RE = /(不存在|not\s*found|无效|expired|已过期|失效|404)/i;

function extractErrorMessage(json: unknown): string | null {
  if (json && typeof json === 'object') {
    const rec = json as Record<string, unknown>;
    if (rec.error && typeof rec.error === 'object') {
      const msg = (rec.error as Record<string, unknown>).message;
      if (typeof msg === 'string') return msg;
    }
    const topMsg = rec.message ?? rec.msg;
    if (typeof topMsg === 'string') return topMsg;
  }
  return null;
}

/** Classify a response into an auth / unsupported / not_found bucket, or null (no error). */
export function classifyBusinessError(json: unknown, httpStatus: number): BusinessClass {
  if (httpStatus === 401 || httpStatus === 403) return 'auth';
  if (httpStatus === 404) return 'not_found';
  const msg = extractErrorMessage(json);
  if (msg) {
    if (/^success$/i.test(msg.trim())) return null; // "success" must never look like an error.
    if (AUTH_HINT_RE.test(msg)) return 'auth';
    if (UNSUPPORTED_HINT_RE.test(msg)) return 'unsupported';
    if (NOTFOUND_HINT_RE.test(msg)) return 'not_found';
  }
  return null;
}

/** `_app` is kept for callers that pass it: the line no longer names the host (a resolve only runs with a session the
 *  host's source gave, so its sign-in is in use). */
export function businessFailure(cls: BusinessClass, _app: string = DEFAULT_MEDIA_WORDS.app): ResolveFailure | null {
  if (cls === 'auth') {
    return {
      status: 'auth_expired', resolvedBy: 'wechat',
      message: 'yuanbao rejected the WeChat session partway through resolving: the person has to sign in to yuanbao.tencent.com again.',
    };
  }
  if (cls === 'unsupported') {
    return {
      status: 'unsupported', reason: 'unsupported_link', resolvedBy: 'wechat',
      message: 'This share link is not a resolvable on-demand video (e.g. live or replay).',
    };
  }
  if (cls === 'not_found') {
    return {
      status: 'not_found', resolvedBy: 'wechat',
      message: 'The shared video does not exist or has expired.',
    };
  }
  return null;
}

/**
 * getuserinfo's verdict on a session header. Measured: 401 with no session,
 * 200 with the account's profile with one -- and with a renewed hy_token in
 * Set-Cookie when the one sent is old, which the returned header carries.
 */
export async function checkSession(fetchFn: DownloadFetch, header: string): Promise<SessionCheck> {
  const r = await callApi(fetchFn, USER_INFO_URL, header);
  if (!r.ok) return { state: 'unknown', error: r.error };
  if (classifyBusinessError(r.json, r.httpStatus) === 'auth') return { state: 'invalid' };
  if (r.httpStatus !== 200) return { state: 'unknown', error: `getuserinfo answered HTTP ${r.httpStatus}` };
  const anon = (r.json as { anonUser?: { isAnon?: unknown } } | null)?.anonUser?.isAnon === true;
  if (anon) return { state: 'invalid' };
  return { state: 'valid', header: applyRenewal(header, r.setCookies) };
}

// ---------------------------------------------------------------------------
// Field extraction (ported; verified field names -- PROTOCOL.md §4)
// ---------------------------------------------------------------------------

function firstString(obj: unknown, keys: string[]): string | undefined {
  if (!obj || typeof obj !== 'object') return undefined;
  const rec = obj as Record<string, unknown>;
  for (const k of keys) {
    const v = rec[k];
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return undefined;
}

/** Unwrap the common { data: {...} } envelope, else return the object itself. */
function dataOf(json: unknown): Record<string, unknown> {
  if (json && typeof json === 'object') {
    const rec = json as Record<string, unknown>;
    if (rec.data && typeof rec.data === 'object') return rec.data as Record<string, unknown>;
    return rec;
  }
  return {};
}

interface ParsedExport { exportId: string; title?: string; author?: string; date?: string; description?: string; }

/** Verified shape: { code:0, data:{ wx_export_id, author, desc, cover_url, playable_url } }.
 *  A missing/empty wx_export_id means the shared video is unavailable to this account. */
function extractParsedExport(json: unknown): ParsedExport | null {
  const d = dataOf(json);
  const exportId = firstString(d, ['wx_export_id', 'exportId', 'export_id']);
  if (!exportId) return null;
  const title = firstString(d, ['desc', 'title', 'objectDesc']);
  const author = firstString(d, ['author', 'nickname', 'authorName']);
  const description = firstString(d, ['desc', 'description', 'objectDesc']);
  const raw = d.create_time ?? d.createTime ?? d.publish_time ?? d.publishTime ?? d.date;
  const stamp = typeof raw === 'number' || (typeof raw === 'string' && /^\d{10,13}$/.test(raw))
    ? Number(raw) * (Number(raw) < 1e12 ? 1000 : 1)
    : typeof raw === 'string' ? Date.parse(raw) : NaN;
  const date = Number.isFinite(new Date(stamp).getTime()) ? new Date(stamp).toISOString() : undefined;
  return { exportId, ...(date ? { date } : {}), ...(description ? { description } : {}), ...(title === undefined ? {} : { title }), ...(author === undefined ? {} : { author }) };
}

export function channelsDocument(url: string, title: string, post: Pick<ParsedExport, 'author' | 'date' | 'description'>): WebDocument {
  const { author, description, date } = post;
  return {
    markdown: ['# WeChat Channels', author && `Author: ${author}`, date && `Posted: ${date}`, `Address: ${url}`, description ?? title].filter(Boolean).join('\n\n') + '\n',
    facts: { kind: 'post', site: 'WeChat Channels', title, images: 0, transcript: false, notes: [] },
  };
}

const IMAGE_EXT_RE = /\.(jpe?g|png|gif|webp|bmp|svg|ico)(\?|$)/i;
const VIDEO_EXT_RE = /\.(mp4|m3u8|ts|mov|m4v|flv)(\?|$)/i;
const VIDEO_HOST_RE = /(finder\.video\.qq\.com|\.video\.qq\.com|\.tc\.qq\.com|mmfinder|szextshort)/i;

function looksLikeMediaUrl(s: string): boolean {
  if (!/^https?:\/\//i.test(s)) return false;
  if (IMAGE_EXT_RE.test(s)) return false;
  // finder.video.qq.com/.../stodownload?... has no file extension, so accept by host too.
  return VIDEO_EXT_RE.test(s) || VIDEO_HOST_RE.test(s);
}

/** Verified shape: { videoUrl:"https://finder.video.qq.com/.../stodownload?...", authIconUrl }. */
function extractVideoUrl(json: unknown): string | null {
  if (json && typeof json === 'object') {
    const rec = json as Record<string, unknown>;
    const direct = firstString(rec, ['videoUrl', 'video_url', 'url']);
    if (direct && looksLikeMediaUrl(direct)) return direct;
    const nested = firstString(dataOf(json), ['videoUrl', 'video_url', 'url']);
    if (nested && looksLikeMediaUrl(nested)) return nested;
  }
  return null;
}

/** One version of a video the object-url answer offers, with its height and frame rate when the answer gives them. */
export interface MediaVariant { url: string; height?: number; fps?: number }

/** The usual reply has just videoUrl. Only use additional versions explicitly named in the reply. */
export function extractVariants(json: unknown): MediaVariant[] {
  const data = dataOf(json);
  const versions = data.variants ?? data.formats ?? data.videoList;
  const result = new Map<string, MediaVariant>();
  const positive = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v > 0;
  for (const item of [json, ...(Array.isArray(versions) ? versions : [])]) {
    const url = extractVideoUrl(item);
    if (!url) continue;
    const { height, fps, frameRate } = dataOf(item);
    const rate = fps ?? frameRate;
    result.set(url, { url, ...(positive(height) ? { height: Number(height) } : {}), ...(positive(rate) ? { fps: Number(rate) } : {}) });
  }
  return [...result.values()];
}

/**
 * The version to take: with the size and frame rate asked for, the best (tallest, then fastest) at or under them,
 * else the smallest measured one. Ignore unmeasured versions for a requested dimension when it is offered. Nothing
 * asked, or nothing known: the first (the site's own choice).
 */
export function chooseVariant(variants: readonly MediaVariant[], want: { maxHeight?: number; fps?: number } = {}): { variant: MediaVariant; applied: { maxHeight: boolean; fps: boolean } } | undefined {
  if (variants.length === 0) return undefined;
  const measured = (v: MediaVariant) => Number(want.maxHeight !== undefined && v.height !== undefined)
    + Number(want.fps !== undefined && v.fps !== undefined);
  const best = variants.reduce((n, v) => Math.max(n, measured(v)), 0);
  if (!best) return { variant: variants[0]!, applied: { maxHeight: false, fps: false } };
  const candidates = variants.filter(v => measured(v) === best);
  const fits = (v: MediaVariant) => (want.maxHeight === undefined || v.height === undefined || v.height <= want.maxHeight)
    && (want.fps === undefined || v.fps === undefined || v.fps <= want.fps);
  const order = (a: MediaVariant, b: MediaVariant) => (b.height ?? 0) - (a.height ?? 0) || (b.fps ?? 0) - (a.fps ?? 0);
  const fitting = candidates.filter(fits).sort(order);
  const variant = fitting[0] ?? candidates.sort(order).at(-1)!;
  return { variant, applied: {
    maxHeight: want.maxHeight !== undefined && variant.height !== undefined && variant.height <= want.maxHeight,
    fps: want.fps !== undefined && variant.fps !== undefined && variant.fps <= want.fps,
  } };
}

// ---------------------------------------------------------------------------
// The resolver
// ---------------------------------------------------------------------------

export class WeChatHeadlessResolver implements VideoResolver {
  readonly name = 'wechat';

  /** `session` is the sign-in seam's WeChat session: the default cannot sign in. */
  private readonly session: SessionSource;
  /** The host's name in the answers. */
  private readonly app: string;
  constructor(session: SessionSource = NOT_AVAILABLE_YET.wechat, app: string = DEFAULT_MEDIA_WORDS.app) {
    this.session = session;
    this.app = app;
  }

  canResolve(url: string): boolean {
    try { return WECHAT_HOST.test(new URL(url).hostname); } catch { return false; }
  }

  async resolve(url: string, opts: ResolveOptions): Promise<ResolveResult> {
    if (!this.canResolve(url)) {
      return {
        status: 'unsupported', reason: 'unsupported_link', resolvedBy: 'wechat',
        message: 'Not a WeChat Channels share link.',
      };
    }
    // Stage 1 (verified): getuserinfo vets the session before a resolve call is spent on it, and renews it -- both
    // inside acquire().
    const got = await this.session.acquire(opts.userCookies === true, { videoUrl: url, ...(opts.requestedBy === undefined ? {} : { requester: opts.requestedBy }) });
    if (!got.ok) return got.failure;
    const r = await this.resolveWith(url, opts, got.cred.header);
    if (r.status === 'auth_expired') this.session.forget(got.cred.header);
    return { ...r, cookies: got.cred.origin };
  }

  /** Text-only requests end at the share response. No media address or file is requested. */
  async document(url: string, opts: Pick<ResolveOptions, 'fetch' | 'signal'>): Promise<WebDocument | { stopped: string }> {
    if (!this.canResolve(url)) return { stopped: 'Not a WeChat Channels share link.' };
    for (const browser of [false, true]) {
      const got = await this.session.acquire(browser, { videoUrl: url });
      const result = got.ok ? await this.parse(url, opts, got.cred.header) : got.failure;
      if (!('status' in result)) return channelsDocument(url, result.title ?? 'WeChat Channels', result);
      if (got.ok && result.status === 'auth_expired') this.session.forget(got.cred.header);
      if (browser || !this.session.readsBrowser || !['auth_required', 'auth_expired'].includes(result.status)) {
        return { stopped: result.message };
      }
    }
    return { stopped: 'WeChat Channels needs a sign-in.' };
  }

  private async parse(url: string, opts: Pick<ResolveOptions, 'fetch' | 'signal'>, cookie: string): Promise<ParsedExport | ResolveFailure> {
    // Stage 2 (verified): parse the share link into a finder export id.
    const parseRes = await callApi(this.session.fetch ?? opts.fetch, PARSE_URL, cookie, { type: 'video_channel_url', url, scene: 1 }, opts.signal);
    if (!parseRes.ok) {
      return { status: 'extractor_failed', resolvedBy: 'wechat', message: `Network error contacting WeChat resolver: ${parseRes.error}` };
    }
    const parseFailure = businessFailure(classifyBusinessError(parseRes.json, parseRes.httpStatus), this.app);
    if (parseFailure) return parseFailure;

    const parsedExport = extractParsedExport(parseRes.json);
    if (!parsedExport) {
      return {
        status: 'not_found', resolvedBy: 'wechat',
        message: 'WeChat resolver returned no export id -- the shared video is unavailable (removed, private, or expired).',
      };
    }

    return parsedExport;
  }

  private async resolveWith(url: string, opts: ResolveOptions, cookie: string): Promise<ResolveResult> {
    const parsedExport = await this.parse(url, opts, cookie);
    if ('status' in parsedExport) return parsedExport;

    // Stage 3 (verified): export id -> direct media URL. exportId MUST be a singular string; the {exportIds:[...]} array
    // form fails with business-code 500.
    const objRes = await callApi(this.session.fetch ?? opts.fetch, OBJECT_URL_URL, cookie, { exportId: parsedExport.exportId }, opts.signal);
    if (!objRes.ok) {
      return { status: 'extractor_failed', resolvedBy: 'wechat', message: `Network error contacting WeChat resolver: ${objRes.error}` };
    }
    const objFailure = businessFailure(classifyBusinessError(objRes.json, objRes.httpStatus), this.app);
    if (objFailure) return objFailure;

    const chosen = chooseVariant(extractVariants(objRes.json), opts.want);
    const mediaUrl = chosen?.variant.url;
    if (!mediaUrl) {
      return {
        status: 'extractor_failed', resolvedBy: 'wechat',
        message: 'WeChat resolver reached the object-url endpoint but returned no media URL.',
      };
    }

    const shareId = parseShareLink(url)?.shareId;
    const title = parsedExport.title || parsedExport.author || (shareId ? `WeChat video ${shareId}` : 'WeChat video');
    const done = await this.download(mediaUrl, opts, title);
    if (done.status !== 'ok') return done;
    const { description, author, date } = parsedExport;
    return { ...done, post: { ...(description ? { description } : {}), ...(author ? { author } : {}), ...(date ? { date } : {}) },
      ...(chosen && (chosen.applied.maxHeight || chosen.applied.fps) ? { applied: chosen.applied } : {}) };
  }

  /** Stage 4 (verified): the media URL is self-authenticated (token+sign) -- no cookie needed. */
  private async download(mediaUrl: string, opts: ResolveOptions, title: string): Promise<ResolveResult> {
    const out = join(opts.workDir, 'source.mp4');
    // A killed process must never leave bytes under the finished name (src/util/partials.ts).
    const partial = partialPathFor(out);
    let promoted = false;
    sweepStalePartials(opts.workDir);
    try {
      const dl = await fetchToFile(opts.fetch, mediaUrl, partial, { timeoutMs: MEDIA_DOWNLOAD_TIMEOUT_MS, ...(opts.signal === undefined ? {} : { signal: opts.signal }) });
      if (!dl.ok) {
        discardPartial(partial);
        if (dl.status === 404) {
          return { status: 'not_found', resolvedBy: 'wechat', message: 'Media URL returned HTTP 404.' };
        }
        // Not auth_required/auth_expired: the yuanbao cookie does not apply to this URL (it is self-authenticated by its
        // own token+sign params). A failure here more likely means the token/sign expired between resolve and download.
        return { status: 'extractor_failed', resolvedBy: 'wechat', message: `HTTP ${dl.status} downloading media` };
      }
      promotePartial(partial, out);
      promoted = true;
      const duration = (await opts.duration?.(out)) ?? 0;
      return { status: 'ok', filePath: out, platform: 'wechat_channels', title, duration, resolvedBy: 'wechat' };
    } catch (e) {
      // Only ever our own partial; `out` only if we promoted it.
      discardPartial(partial);
      if (promoted) await unlink(out).catch(() => {});
      return { status: 'extractor_failed', resolvedBy: 'wechat', message: `Failed to download media: ${(e as Error).message}` };
    }
  }
}
