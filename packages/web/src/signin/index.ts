// MIT License, Copyright (c) 2026 yanlingLabs.
//
// @waifucave/clover-web/signin: the person's own sign-in for a site, for a host to use after the site refused without
// it (never before). It runs as the person, so it is its own entry: the root and media entries never import it, and
// nothing in the package calls it by itself. The host passes everything that touches the machine: the runner for
// programs run as the person (`Outside`), a temp folder (`tempFiles`), yt-dlp as that runner names it (it reads the
// browser's store: this entry reads no database and decrypts nothing), the fetch for requests that carry a session,
// and `announce`, which tells the person before a browser is read (on a Mac its store may ask for the Keychain).
import { run } from '../media/extract/util/run.ts';
import type { Outside } from './browsers.ts';

export {
  browserLabel, browserOrder, CHROMIUM, defaultBrowser, exportCookies, openInBrowser, READ_BROWSERS, READ_MS, readFailure,
  type Browser, type Exported, type Files, type Outside,
} from './browsers.ts';
export { cookieHeader, cookiesFor, parseJar, siteCookies, toJar, type JarCookie } from '../media/jar.ts';
export { refusedSite, siteHost, type SignInSite } from './sites.ts';
export { noteText, openSiteSignIn, ranPast, readSiteCookies, signInSeam, sweepJars, tempFiles, whatOf, type Announce, type SignInMachine } from './host.ts';
export { WeChatSession, wechatNoteText, type WeChatSessionOptions } from './wechat.ts';
export { DEFAULT_SIGN_IN_WORDS, signInWords, type SignInWords } from './words.ts';

/** An `Outside` for a host with no sandbox of its own: runs the program directly, as this process's user. */
export const runLocally: Outside = async (program, args, opts) => {
  const started = Date.now();
  const r = await run(program, [...args], opts?.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs });
  // `run` kills the child at the time limit: a run that lasted that long was stopped by it.
  const timedOut = opts?.timeoutMs !== undefined && Date.now() - started >= opts.timeoutMs;
  return { code: r.code, stdout: r.stdout, stderr: r.stderr, ...(timedOut ? { timedOut } : {}) };
};
