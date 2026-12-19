// MIT License, Copyright (c) 2026 yanlingLabs (the WeChat session types are ported from video-extract-mcp).
//
// The sign-in seam. Using the person's own sign-in runs as the person, so it is not this plugin's: a small child of
// MOSS's tree, `moss/sign-in`, names the programs it runs outside its sandbox and is the only part judged to run
// outside; WebFetch reaches it through a private point (`../signin.ts`, `SIGN_IN_POINT`). After a site refused without
// the person's sign-in, never before, `cookies` asks it for that one site's cookies from the person's browser; refused
// again with them, `signIn` has it open the site's sign-in page in their browser. WeChat Channels' session stays "not
// available yet": the core's public fetch drops a request's Cookie header (`public-fetch.ts`, `PUBLIC_DROPPED_HEADERS`),
// so its yuanbao.tencent.com calls can't carry one; the ported session code (`signin/wechatSession.ts` at 0a8d000d8)
// returns with a ruling on that.
import type { CookieUse, ResolveFailure, ResolveStatus } from './types.ts';

export const YUANBAO_HOME = 'https://yuanbao.tencent.com/';
export const USER_INFO_URL = 'https://yuanbao.tencent.com/api/getuserinfo';

/** A session header and where it came from. */
export interface Credential { header: string; origin: CookieUse }

/** getuserinfo's verdict. 'valid' carries the header with any renewal applied. */
export type SessionCheck =
  | { state: 'valid'; header: string }
  | { state: 'invalid' }
  | { state: 'unknown'; error: string };

export type Acquired = { ok: true; cred: Credential } | { ok: false; failure: ResolveFailure };

/** Where a WeChat resolve gets its yuanbao session. */
export interface SessionSource {
  /** Whether a session is configured -- a free check, no request. */
  hasConfigured(): boolean;
  acquire(userCookies: boolean, page?: { videoUrl?: string; requester?: string }): Promise<Acquired>;
  /** Drops a remembered session after yuanbao rejected it mid-resolve. */
  forget(header: string): void;
}

/** What the sign-in child answered for one site: its cookies as a Netscape jar (that site's alone), or what to say. */
export type SiteCookies = { kind: 'jar'; jar: string; browser?: string } | { kind: 'stopped'; text: string };

export interface SignInSeam {
  /** The line WebFetch gives when a site refused without the person's sign-in and nothing else can be tried. */
  refusedText(host: string): string;
  /** After the site refused (never before): that one site's cookies from the person's browser. Absent: none is tried. */
  cookies?(url: string): Promise<SiteCookies>;
  /** Refused again with them: the site's sign-in page opened in the browser they came from; the words for the answer. */
  signIn?(url: string, browser?: string): Promise<string>;
  wechat: SessionSource;
}

export const SIGN_IN_NOT_AVAILABLE = "MOSS can't use the person's sign-in for video sites yet";

export function fail(status: Exclude<ResolveStatus, 'ok'>, cookies: CookieUse, message: string): Acquired {
  return { ok: false, failure: { status, resolvedBy: 'wechat', message, cookies } };
}

/** The default: nothing is signed in and nothing can be. */
export const NOT_AVAILABLE_YET: SignInSeam = {
  refusedText: (host) => `${host} needs the person's sign-in for this video, and ${SIGN_IN_NOT_AVAILABLE}.`,
  wechat: {
    hasConfigured: () => false,
    acquire: async () => fail('auth_required', 'none', `WeChat Channels needs the person's signed-in yuanbao.tencent.com session, and ${SIGN_IN_NOT_AVAILABLE}.`),
    forget: () => {},
  },
};

// C0 controls and DEL cannot appear in a header value.
export const INVALID_HEADER_VALUE_RE = /[\x00-\x08\x0A-\x1F\x7F]/;

/**
 * The header with a response's Set-Cookie renewals applied. Deletions are ignored on purpose: getuserinfo deletes the
 * old host-only copy of each cookie and sets a domain-wide one of the same name in the same response, and a name-keyed
 * header must keep the value, not drop it.
 */
export function applyRenewal(header: string, setCookies: string[]): string {
  const jar = new Map<string, string>();
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) jar.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  for (const sc of setCookies) {
    const [pair = '', ...attrs] = sc.split(';');
    const i = pair.indexOf('=');
    if (i <= 0) continue;
    const name = pair.slice(0, i).trim();
    const value = pair.slice(i + 1).trim();
    const deletes = attrs.some((a) => /^\s*max-age\s*=\s*(0|-\d+)\s*$/i.test(a));
    if (!value || deletes || INVALID_HEADER_VALUE_RE.test(value)) continue;
    jar.set(name, value);
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
}
