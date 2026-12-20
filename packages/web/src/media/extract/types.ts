// MIT License, Copyright (c) 2026 yanlingLabs. Adapted from video-extract-mcp's src/types.ts: only what resolving and
// downloading use (the analysis, transcript and frame types are dropped).
import type { DownloadFetch } from './util/download.ts';

export type ResolveStatus =
  | 'ok' | 'auth_required' | 'auth_expired' | 'needs_interaction'
  | 'unsupported' | 'not_found' | 'rate_limited' | 'extractor_failed';

export type UnsupportedReason = 'drm_protected' | 'unsupported_link' | 'extractor_unsupported';

/**
 * What credential a resolve actually sent to the platform -- never its value.
 * 'none': nothing. 'wechat_cookie': a WeChat session handed in by the sign-in seam. 'browser:<name>': cookies read from
 * that browser (a later slice; nothing in this one reads a browser).
 */
export type CookieUse = 'none' | 'wechat_cookie' | `browser:${string}`;

export interface ResolvedMedia {
  status: 'ok';
  filePath: string;
  platform: string;
  title: string;
  post?: { description?: string; author?: string; date?: string };
  duration: number;
  resolvedBy: 'ytdlp' | 'wechat';
  /** Which of the size and frame-rate settings asked for (`ResolveOptions.want`) the file honours: a resolver that
   *  could choose among versions of the video says so here; absent, none was. */
  applied?: { maxHeight: boolean; fps: boolean };
  /** Absent means 'none'. */
  cookies?: CookieUse;
}

export interface ResolveFailure {
  status: Exclude<ResolveStatus, 'ok'>;
  reason?: UnsupportedReason | string;
  message: string;
  resolvedBy?: string;
  /** What the failed attempt sent; absent means 'none'. */
  cookies?: CookieUse;
}

export type ResolveResult = ResolvedMedia | ResolveFailure;

export interface ResolveOptions {
  /** A folder the resolver may write in (the call's own; removed by the caller). */
  workDir: string;
  /** The user allowed THIS call to use their browser session (a later slice; the seam answers "not available yet"). */
  userCookies?: boolean;
  /** Who asked, as the user knows them: named on the sign-in page. */
  requestedBy?: string;
  /** The plugin API's fetch: every request the engine makes goes through it. */
  fetch: DownloadFetch;
  signal?: AbortSignal;
  /** The length of a saved file, when known (the web plugin's header reader). */
  duration?: (file: string) => Promise<number | undefined>;
  /** The size and frame rate asked for: a resolver offered several versions takes the best at or under them. */
  want?: { maxHeight?: number; fps?: number };
}

export interface VideoResolver {
  readonly name: string;
  canResolve(url: string): boolean;
  resolve(url: string, opts: ResolveOptions): Promise<ResolveResult>;
}
