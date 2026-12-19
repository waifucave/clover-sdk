// MIT License, Copyright (c) 2026 yanlingLabs. Ported from video-extract-mcp's src/resolve/wechatSession.ts (its order:
// the configured session, then the one this process last got, then the person's browser; every candidate vetted, and
// renewed, by getuserinfo before use). Rebuilt on this entry's browser read (yt-dlp through the host's runner, one
// site's cookies, at most one read that may ask for the Keychain) and its sign-in page step. The original's local page
// and its polling of the browser's store while the person signed in are not carried over: as for any other site, the
// sign-in page opens in their browser and the answer says to call again once they have signed in.
//
// Where a WeChat Channels resolve gets its yuanbao.tencent.com session. Every request that carries it (getuserinfo
// here, the resolve's own calls in the media entry) goes through `fetch`, the host's fetch for that purpose: a host's
// public fetch may drop Cookie on purpose, and this source does not change any fetch's rules.
//
// Permission is per call: `acquire(false)` never looks at the browser or at a session the browser gave. What this
// process remembers is the session, in memory only (a second call does not read the browser or ask for the Keychain
// again). Nothing here is written to disk beyond the one jar a read writes and removes, and no message carries a value.
import { checkSession } from '../media/extract/resolve/wechat.ts';
import { fail, INVALID_HEADER_VALUE_RE, USER_INFO_URL, YUANBAO_HOME, type Acquired, type Credential, type SessionCheck, type SessionSource } from '../media/extract/seam.ts';
import type { DownloadFetch } from '../media/extract/util/download.ts';
import { cookieHeader, cookiesFor, parseJar } from '../media/jar.ts';
import { browserLabel, browserOrder, defaultBrowser, exportCookies, openInBrowser, type Browser } from './browsers.ts';
import type { Announce, SignInMachine } from './host.ts';
import { signInWords } from './words.ts';

export interface WeChatSessionOptions extends SignInMachine {
  /** The fetch every yuanbao request that carries the session goes through: the host's own for that purpose. */
  fetch: DownloadFetch;
  /** A session the host was configured with (a Cookie header the person gave it), or null. */
  configured?: () => string | null;
  /** Said first, before the browser is read. Absent, or failing: the browser is not read. */
  announce?: Announce;
  /** getuserinfo's verdict; the default asks yuanbao through `fetch`. */
  check?: (header: string) => Promise<SessionCheck>;
}

/** The line `announce` is given before the browser is read for WeChat Channels. */
export function wechatNoteText(app: string): string {
  return `WeChat Channels needs your yuanbao.tencent.com sign-in for this video. ${app} reads this one site's cookies from your browser and keeps the session only in memory while it runs; your computer may ask once for access to the browser's saved keys.`;
}

export class WeChatSession implements SessionSource {
  readonly fetch: DownloadFetch;
  readonly readsBrowser: boolean;
  private remembered: Credential | null = null;
  private inFlight: Promise<Acquired> | null = null;
  private readonly o: WeChatSessionOptions;

  constructor(o: WeChatSessionOptions) {
    this.o = o;
    this.fetch = o.fetch;
    this.readsBrowser = o.outside !== undefined;
  }

  private check(header: string): Promise<SessionCheck> {
    return this.o.check === undefined ? checkSession(this.fetch, header) : this.o.check(header);
  }

  /** Whether a session is configured: a free check, no request. */
  hasConfigured(): boolean {
    return (this.o.configured?.() ?? null) !== null;
  }

  /** Drops the remembered session, after yuanbao rejected it mid-resolve. */
  forget(header: string): void {
    if (this.remembered?.header === header) this.remembered = null;
  }

  async acquire(userCookies: boolean): Promise<Acquired> {
    const w = signInWords(this.o.words);
    const configured = this.o.configured?.() ?? null;
    if (configured !== null) {
      const c = await this.check(configured);
      if (c.state === 'valid') return { ok: true, cred: { header: c.header, origin: 'wechat_cookie' } };
      // A probe that could not reach yuanbao is not a verdict on the session; the resolve's calls say what is wrong.
      if (c.state === 'unknown') return { ok: true, cred: { header: configured, origin: 'wechat_cookie' } };
      if (!userCookies) return fail('auth_expired', 'wechat_cookie', 'yuanbao rejected the configured WeChat session; it has expired.');
    } else if (!userCookies) {
      return fail('auth_required', 'none', "WeChat Channels needs the person's signed-in yuanbao.tencent.com session, and none is configured.");
    }

    if (this.remembered !== null) {
      const c = await this.check(this.remembered.header);
      if (c.state === 'valid') {
        this.remembered = { ...this.remembered, header: c.header };
        return { ok: true, cred: this.remembered };
      }
      if (c.state === 'unknown') return { ok: true, cred: this.remembered };
      this.remembered = null;
    }
    if (this.o.outside === undefined) {
      return fail('auth_required', 'none', `WeChat Channels needs the person's signed-in yuanbao.tencent.com session, and ${w.app} can't read their browser here.`);
    }
    // One browser read however many calls arrive together: they all wait on the same one.
    this.inFlight ??= this.fromBrowser().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async fromBrowser(): Promise<Acquired> {
    const o = this.o;
    const w = signInWords(o.words);
    const outside = o.outside!;
    if (o.announce === undefined) {
      return fail('auth_required', 'none', `WeChat Channels needs the person's yuanbao.tencent.com sign-in. ${w.app} couldn't say so in the conversation first and didn't read their browser: call ${w.tool} again with the same address to use it.`);
    }
    try {
      await o.announce(wechatNoteText(w.app));
    } catch {
      return fail('auth_required', 'none', `WeChat Channels needs the person's yuanbao.tencent.com sign-in, and ${w.app} couldn't say so in the conversation first, so their browser wasn't read.`);
    }
    const def = await defaultBrowser(o.platform, outside);
    const got = await exportCookies(YUANBAO_HOME, { platform: o.platform, outside, files: o.files, nowSec: o.nowSec(), order: browserOrder(def), ytDlp: o.ytDlp, words: w });
    if (got.kind === 'failed') return fail('auth_required', 'none', got.text);
    if (got.kind === 'jar') {
      const usable = cookiesFor(parseJar(got.jar), USER_INFO_URL, o.nowSec()).filter((c) => !INVALID_HEADER_VALUE_RE.test(c.value));
      if (usable.length > 0) {
        const header = cookieHeader(usable);
        const c = await this.check(header);
        const origin = `browser:${got.browser}` as const;
        if (c.state === 'valid') {
          this.remembered = { header: c.header, origin };
          return { ok: true, cred: this.remembered };
        }
        if (c.state === 'unknown') return { ok: true, cred: { header, origin } };
      }
    }
    const b: Browser | undefined = got.browser;
    if (b === undefined) {
      const safari = def === 'safari' ? ` Their default browser is Safari, whose cookies ${w.app} doesn't read;` : '';
      return fail('auth_required', 'none', `WeChat Channels needs the person's yuanbao.tencent.com sign-in.${safari} ${w.app} found no browser here it reads (Firefox, Chrome, Brave, Edge, Chromium, Vivaldi, Opera or Whale): once they sign in to yuanbao.tencent.com in one of them, call ${w.tool} again with the same address.`);
    }
    // Not signed in there (or yuanbao refused what was there): yuanbao's page, in the browser that was read.
    const label = browserLabel(b);
    const opened = await openInBrowser(YUANBAO_HOME, o.platform, outside, def === b ? undefined : b);
    const why = `WeChat Channels needs the person's yuanbao.tencent.com sign-in, and ${label} has none that works.`;
    return fail('auth_required', 'none', opened
      ? `${why} ${w.app} opened ${YUANBAO_HOME} in ${label}: ask them to sign in there (the WeChat QR code, or a phone number), then call ${w.tool} again with the same address.`
      : `${why} Ask them to sign in at ${YUANBAO_HOME} in ${label} (the WeChat QR code, or a phone number), then call ${w.tool} again with the same address.`);
  }
}
