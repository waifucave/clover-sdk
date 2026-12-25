// MIT License, Copyright (c) 2026 yanlingLabs (the WeChat session types are ported from video-extract-mcp).
//
// The sign-in seam. Using the person's own sign-in runs as the person, so it is never this package's: the host answers
// the seam (MOSS, for one, through its own sign-in part). After a site refused without the person's sign-in, never
// before, `cookies` asks the host for that one site's cookies from the person's browser; refused again with them,
// `signIn` has the host open the site's sign-in page in their browser. With no seam, nothing is signed in and the answer
// says so (`NOT_AVAILABLE_YET`). WeChat Channels' yuanbao.tencent.com session comes from `wechat`; its calls carry the
// session, so they go through the source's own `fetch` (the host's, for that purpose) when it has one: a host's public
// fetch may drop a request's Cookie header on purpose. The package's sign-in entry (`@waifucave/clover-web/signin`)
// answers all of it; this entry never imports it.
import type { CookieUse, ResolveFailure, ResolveStatus } from './types.ts';
import type { DownloadFetch } from './util/download.ts';

/** The host's fetch for a request that carries the person's cookies: it keeps the host's network guard and sends the
 *  Cookie header it is given. */
export type CookieFetch = DownloadFetch;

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
  /** The fetch every yuanbao call that carries the session goes through. Absent: the resolve's own. */
  fetch?: DownloadFetch;
  /** `acquire(true)` may read the person's browser: asked only after `acquire(false)` was refused. */
  readsBrowser?: boolean;
}

/** What the site refused, for the line the person is told first: "this video", "this post", "this page", "this video's
 *  captions". A host that knows only the first three may read a new one as its video. */
export type SignInWhat = 'video' | 'post' | 'page' | 'captions';

/** What the sign-in child answered for one site: its cookies as a Netscape jar (that site's alone), or what to say. */
export type SiteCookies = { kind: 'jar'; jar: string; browser?: string } | { kind: 'stopped'; text: string };

export interface SignInSeam {
  /** The line WebFetch gives when a site refused without the person's sign-in and nothing else can be tried. */
  refusedText(host: string): string;
  /** After the site refused (never before): that one site's cookies from the person's browser. Absent: none is tried. */
  cookies?(url: string, what?: SignInWhat): Promise<SiteCookies>;
  /** Refused again with them: the site's sign-in page opened in the browser they came from; the words for the answer. */
  signIn?(url: string, browser?: string): Promise<string>;
  wechat: SessionSource;
  /** The host's fetch for a post reader's retry with the person's cookies. Absent: no reader asks for them. */
  cookieFetch?: CookieFetch;
}

/** The same seam, asking the host for the site's cookies once at most: one call may need them for the video and again for
 *  its captions, and the person is told, and their browser read, one time. The answer is held only as long as the call. */
export function askedOnce(s: SignInSeam): SignInSeam {
  let asked: Promise<SiteCookies> | undefined;
  return {
    refusedText: (host) => s.refusedText(host),
    ...(s.cookies === undefined ? {} : { cookies: (url: string, what?: SignInWhat) => (asked ??= s.cookies!(url, what)) }),
    ...(s.signIn === undefined ? {} : { signIn: (url: string, browser?: string) => s.signIn!(url, browser) }),
    wechat: s.wechat,
    ...(s.cookieFetch === undefined ? {} : { cookieFetch: s.cookieFetch }),
  };
}

/** The words for a host (`app`) that can't use the person's sign-in. */
export const signInNotAvailable = (app: string): string => `${app} can't use the person's sign-in for video sites yet`;

export const SIGN_IN_NOT_AVAILABLE = signInNotAvailable("WebFetch");

export function fail(status: Exclude<ResolveStatus, 'ok'>, cookies: CookieUse, message: string): Acquired {
  return { ok: false, failure: { status, resolvedBy: 'wechat', message, cookies } };
}

/** Nothing is signed in and nothing can be, in the words of a host named `app`. */
export function notAvailableYet(app: string): SignInSeam {
  const words = signInNotAvailable(app);
  return {
    refusedText: (host) => `${host} needs the person's sign-in for this video, and ${words}.`,
    wechat: {
      hasConfigured: () => false,
      acquire: async () => fail('auth_required', 'none', `WeChat Channels needs the person's signed-in yuanbao.tencent.com session, and ${words}.`),
      forget: () => {},
    },
  };
}

/** The default: nothing is signed in and nothing can be. */
export const NOT_AVAILABLE_YET: SignInSeam = notAvailableYet("WebFetch");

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
