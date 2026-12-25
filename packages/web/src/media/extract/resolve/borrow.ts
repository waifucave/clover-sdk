// MIT License, Copyright (c) 2026 yanlingLabs. Adapted from video-extract-mcp's src/resolve/ytdlp.ts: its one retry with
// the person's cookies after a refusal that who is asking can change (a sign-in wall, a 403, a 429), never a second one.
//
// The person's cookies for the one site that refused, borrowed through the host's sign-in seam: the video's page, the
// video itself and its captions all take them the same way. They reach yt-dlp as a jar in the host's temp folder, for as
// long as the one retry runs; the jar is never logged and never handed to the model.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ResolveFailure } from '../types.ts';
import type { SignInSeam, SignInWhat } from '../seam.ts';

/** The site refused, and might not refuse the person: the only failures their cookies are tried on. A removed video, DRM
 *  or an address with no extractor stay what they are whoever asks. */
export const signInMayHelp = (f: ResolveFailure): boolean => f.status === 'auth_required' || f.status === 'rate_limited';

const hostOf = (url: string): string => {
  try { return new URL(url).hostname; } catch { return url; }
};

/** Why a video could not be had, as the model should read it. */
export function failureText(f: ResolveFailure, url: string, signIn: SignInSeam, app: string): string {
  const host = hostOf(url);
  if (f.status === 'auth_required') return signIn.refusedText(host);
  if (f.status === 'unsupported' && f.reason === 'drm_protected') return `it is DRM-protected, which ${app} can't save`;
  if (f.status === 'not_found') return "it isn't available (removed, private, or the address is wrong)";
  if (f.status === 'rate_limited') return `${host} refused to hand over the media for now (usually temporary: try again in a few minutes)`;
  return `the video tool said: ${f.message}`;
}

/** `p`, or `undefined` at once when the signal is raised first: a late answer is dropped, never written. */
function unlessStopped<T>(p: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise<T | undefined>((resolve, reject) => {
    const onAbort = () => resolve(undefined);
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e: unknown) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}

export interface BorrowDeps {
  url: string;
  signIn: SignInSeam;
  /** The host's temp folder: the jar's own private folder is made in it. */
  tmpDir: string;
  /** Raised to stop waiting: the person may take minutes to answer the system's question. */
  signal: AbortSignal;
  /** The host's name, in the answers. */
  app: string;
}

/** The person's cookies for one run of tries. Nothing is asked for until `take` or `afterRefusal`; `close` removes the
 *  jar, whatever way the run ended. */
export class Borrowed {
  /** What to give yt-dlp: empty until there is a jar. */
  args: string[] = [];
  /** The browser the cookies came from. */
  browser: string | undefined;
  #dir: string | undefined;
  readonly #d: BorrowDeps;
  constructor(d: BorrowDeps) { this.#d = d; }

  /** Asks the host for the site's cookies. 'ready': `args` name their jar. 'none': this host can't be asked.
   *  'stopped': the signal came first. Otherwise why not, in the host's words. */
  async take(what: SignInWhat): Promise<'ready' | 'none' | 'stopped' | { text: string }> {
    const d = this.#d;
    if (d.signIn.cookies === undefined) return 'none';
    if (d.signal.aborted) return 'stopped';
    const got = await unlessStopped(d.signIn.cookies(d.url, what), d.signal);
    if (got === undefined || d.signal.aborted) return 'stopped';
    if (got.kind === 'stopped') return { text: got.text };
    this.#dir = await mkdtemp(join(d.tmpDir, 'signin-'));
    this.browser = got.browser;
    const file = join(this.#dir, 'cookies.txt');
    await writeFile(file, got.jar, { mode: 0o600 });
    this.args = ['--cookies', file];
    return 'ready';
  }

  /**
   * After the site refused the video or its page (never before). 'retry': its cookies are there, try once more with
   * `args`. Otherwise what to answer. Refused again with them, there is no third try: a site that still wants a
   * sign-in gets its sign-in page opened in that browser; one that only holds back for now does not (signing in again
   * would change nothing).
   */
  async afterRefusal(f: ResolveFailure): Promise<'retry' | 'stopped' | { text: string }> {
    const d = this.#d;
    const plain = failureText(f, d.url, d.signIn, d.app);
    if (this.#dir !== undefined) {
      if (f.status !== 'auth_required') return { text: `${hostOf(d.url)} refused to hand over the media for now, with the person's sign-in too (usually temporary: try again in a few minutes)` };
      if (d.signIn.signIn === undefined) return { text: plain };
      const text = await unlessStopped(d.signIn.signIn(d.url, this.browser), d.signal);
      return text === undefined || d.signal.aborted ? 'stopped' : { text };
    }
    const got = await this.take('video');
    if (got === 'ready') return 'retry';
    if (got === 'stopped') return got;
    if (got === 'none') return { text: plain };
    return { text: f.status === 'auth_required' ? got.text : `${plain}. ${got.text}` };
  }

  async close(): Promise<void> {
    const dir = this.#dir;
    this.#dir = undefined;
    this.args = [];
    if (dir !== undefined) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
