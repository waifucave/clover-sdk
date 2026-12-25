// MIT License, Copyright (c) 2026 yanlingLabs. Moved from MOSS's sign-in plugin (its host half), with the host's names
// and runner passed in.
//
// What a host calls after a site refused a video, its page or its captions without the person's sign-in: it wants one, or
// it answered 403 or 429 (never before: the media entry asks the seam from the refusal alone):
//
// * `readSiteCookies(url, machine, announce)`: says so first through `announce` (in MOSS, a plain line in the
//   conversation), then reads the person's browser through yt-dlp, run by the host's runner, into a jar in a private
//   temp folder; keeps only that one site's cookies, removes the jar, and answers `{ jar, browser }` with them, or
//   `{ text }`, a plain line. yt-dlp's own output is never handed on. Which browser: the default when yt-dlp reads it
//   and it isn't Safari; otherwise Firefox (no Keychain), then the first Chrome-family browser that is there. At most
//   one read may ask for the Keychain. With no `announce`, or one that fails, nothing is read.
//   A browser it reads that has no sign-in for the site gets the site's own sign-in page opened in it instead, and the
//   answer says to call the tool again once they have signed in. For captions alone no page is opened: the video is
//   there, and a transcript is no reason to put a window before the person.
// * `openSiteSignIn(url, browser, machine)`: still refused with those cookies: opens the site's sign-in page in that
//   browser (the default when it is the default) and answers `{ text }`: sign in there, then call again.
//
// Nothing in this package calls these by itself; `signInSeam` turns them into the media entry's `SignInSeam`.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { browserLabel, browserOrder, defaultBrowser, exportCookies, openInBrowser, READ_BROWSERS, type Browser, type Files, type Outside } from './browsers.ts';
import { refusedSite, siteHost } from './sites.ts';
import { signInWords, type SignInWords } from './words.ts';
import type { CookieFetch, SessionSource, SignInSeam, SignInWhat } from '../media/extract/seam.ts';
import { isKnownVideoHost } from '../media/extract/resolve/index.ts';
import { isPostAddress } from '../media/posts/index.ts';
import { notAvailableYet } from '../media/extract/seam.ts';

/** What the entry needs of the machine it runs on: all of it from the host, so rows run on fakes. */
export interface SignInMachine {
  platform: NodeJS.Platform;
  /** The host's runner for programs run as the person. Absent: the browser can't be read here, and the answer says so. */
  outside?: Outside;
  /** A private temp folder for the one jar a read writes (`tempFiles()`). */
  files: Files;
  nowSec(): number;
  /** yt-dlp as the host's runner names it (MOSS: its staged copy). It is what reads the browser's store. */
  ytDlp: string;
  words?: Partial<SignInWords>;
}

/** What `announce` says before anything is read: the host shows it to the person first (a note, a line in the UI). */
export type Announce = (text: string) => Promise<void>;

const JAR_PREFIX = 'jar-';

/** A temp folder for the jars (`root`, the host's own temp folder; the system's by default). */
export function tempFiles(root: string = tmpdir()): Files {
  return {
    privateDir: () => mkdtempSync(join(root, JAR_PREFIX)),
    read: (path) => {
      try {
        return readFileSync(path, 'utf8');
      } catch {
        return undefined;
      }
    },
    remove: (dir) => rmSync(dir, { recursive: true, force: true }),
  };
}

/** A jar a host before this one left behind (it stopped mid-read): call at start, before anything runs. */
export function sweepJars(root: string = tmpdir()): void {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return;
  }
  for (const n of names) if (n.startsWith(JAR_PREFIX)) rmSync(join(root, n), { recursive: true, force: true });
}

const httpsUrl = (v: unknown): URL | undefined => {
  if (typeof v !== 'string') return undefined;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u : undefined;
  } catch {
    return undefined;
  }
};

/** What an address is, for the lines: a post a post reader reads, a known video site's video, else a page. */
export function whatOf(url: string): SignInWhat {
  try {
    if (isPostAddress(url)) return 'post';
    return isKnownVideoHost(new URL(url).hostname) ? 'video' : 'page';
  } catch {
    return 'page';
  }
}

/** What was refused, in the lines. */
const thing = (what: SignInWhat): string => (what === 'captions' ? "this video's captions" : `this ${what}`);

/** The line `announce` is given, before anything runs (it can't name the browser yet). */
export function noteText(site: string, words?: Partial<SignInWords>, what: SignInWhat = 'video'): string {
  return `${site} refused ${thing(what)} without your sign-in. ${signInWords(words).app} reads this one site's cookies from your browser and doesn't keep them; your computer may ask once for access to the browser's saved keys.`;
}

/** The answer when there was nobody to tell first (in MOSS: the download ran on past its call). */
export const ranPast = (site: string, words?: Partial<SignInWords>, what: SignInWhat = 'video'): string => {
  const w = signInWords(words);
  return `${site} refused ${thing(what)} without the person's sign-in. This download ran on past its call, so ${w.app} couldn't say so in the conversation first and didn't read their browser: call ${w.tool} again with the same address to use it.`;
};

/** Opens the site's sign-in page (in `browser` when it is one the entry reads and not the default, on a Mac) and says
 *  so: `why` opens the answer. */
async function openSignIn(url: string, m: SignInMachine, why: string, browser: Browser | undefined, isDefault: boolean): Promise<{ text: string }> {
  const w = signInWords(m.words);
  const s = refusedSite(url);
  const opened = m.outside !== undefined && (await openInBrowser(s.signInUrl, m.platform, m.outside, isDefault ? undefined : browser));
  const where = browser === undefined ? 'their browser' : browserLabel(browser);
  const inIt = !isDefault && browser !== undefined && m.platform !== 'darwin' ? ` (sign in with ${where}, the browser ${w.app} reads; their default browser may have opened it)` : '';
  return {
    text: opened
      ? `${why} ${w.app} opened ${s.platform}'s sign-in page (${s.signInUrl}) in ${where}${inIt}: ask them to sign in there, then call ${w.tool} again with the same address.`
      : `${why} Ask them to sign in to ${s.platform} in ${where} (${s.signInUrl}), then call ${w.tool} again with the same address.`,
  };
}

/** Whether `b` is the person's default browser. */
const isDefaultOf = (def: Browser | 'safari' | undefined, b: Browser | undefined): boolean => b === undefined || def === b;

/** After a site refused without the person's sign-in: that one site's cookies from their browser, or a plain line. */
export async function readSiteCookies(url: unknown, m: SignInMachine, announce: Announce | undefined, what?: SignInWhat): Promise<{ jar: string; browser: Browser } | { text: string }> {
  const w = signInWords(m.words);
  const u = httpsUrl(url);
  if (u === undefined) return { text: `${w.app}'s sign-in part was asked about an address it can't read.` };
  const site = siteHost(u.toString());
  const kind = what ?? whatOf(u.toString());
  const outside = m.outside;
  if (outside === undefined) return { text: `${w.app} can't read the person's browser here, so ${site} couldn't be given their sign-in.` };
  // The announcement comes first, before anything runs; with nobody to say it to, nothing runs.
  if (announce === undefined) return { text: ranPast(site, w, kind) };
  try {
    await announce(noteText(site, w, kind));
  } catch {
    return { text: `${site} refused ${thing(kind)} without the person's sign-in, and ${w.app} couldn't say so in the conversation first, so their browser wasn't read.` };
  }
  const def = await defaultBrowser(m.platform, outside);
  const order = browserOrder(def);
  const got = await exportCookies(u.toString(), { platform: m.platform, outside, files: m.files, nowSec: m.nowSec(), order, ytDlp: m.ytDlp, words: w });
  if (got.kind === 'jar') return { jar: got.jar, browser: got.browser };
  if (got.kind === 'failed') return { text: got.text };
  if (got.browser === undefined) {
    const safari = def === 'safari' ? ` Their default browser is Safari, whose cookies ${w.app} doesn't read;` : '';
    return { text: `${site} refused ${thing(kind)} without the person's sign-in.${safari} ${w.app} found no browser here it reads (Firefox, Chrome, Brave, Edge, Chromium, Vivaldi, Opera or Whale): once they sign in to ${site} in one of them, call ${w.tool} again with the same address.` };
  }
  if (kind === 'captions') return { text: `${site} refused ${thing(kind)} without the person's sign-in, and ${browserLabel(got.browser)} has none for it: once they sign in to ${site} there, call ${w.tool} again with the same address.` };
  // Not signed in there: the sign-in page, in the browser that was read.
  return openSignIn(u.toString(), m, `${site} refused ${thing(kind)} without the person's sign-in, and ${browserLabel(got.browser)} has none for it.`, got.browser, isDefaultOf(def, got.browser));
}

/** Still refused with the person's cookies: the site's sign-in page in their browser (`browser`, the one the cookies
 *  came from, when it is one the entry reads). */
export async function openSiteSignIn(url: unknown, browser: unknown, m: SignInMachine, what?: SignInWhat): Promise<{ text: string }> {
  const w = signInWords(m.words);
  const u = httpsUrl(url);
  if (u === undefined) return { text: `${w.app}'s sign-in part was asked about an address it can't read.` };
  const b = typeof browser === 'string' && (READ_BROWSERS as readonly string[]).includes(browser) ? (browser as Browser) : undefined;
  const def = m.outside === undefined ? undefined : await defaultBrowser(m.platform, m.outside);
  return openSignIn(u.toString(), m, `${refusedSite(u.toString()).host} still refused ${thing(what ?? whatOf(u.toString()))} with the person's cookies.`, b, isDefaultOf(def, b));
}

/**
 * The media entry's `SignInSeam`, answered by this entry: `cookies` and `signIn` as above, `wechat` the session source
 * a host made (`new WeChatSession(...)`; absent, WeChat stays "not available"), and `cookieFetch`, the host's fetch for
 * a post reader's request that carries the person's cookies (absent, no reader asks for them).
 */
export function signInSeam(m: SignInMachine & { announce?: Announce; wechat?: SessionSource; cookieFetch?: CookieFetch }): SignInSeam {
  const w = signInWords(m.words);
  const none = notAvailableYet(w.app);
  return {
    refusedText: (host) => `${host} needs the person's sign-in for this video.`,
    cookies: async (url, what) => {
      const r = await readSiteCookies(url, m, m.announce, what);
      return 'jar' in r ? { kind: 'jar', jar: r.jar, browser: r.browser } : { kind: 'stopped', text: r.text };
    },
    signIn: async (url, browser) => (await openSiteSignIn(url, browser, m)).text,
    wechat: m.wechat ?? none.wechat,
    ...(m.cookieFetch === undefined ? {} : { cookieFetch: m.cookieFetch }),
  };
}
