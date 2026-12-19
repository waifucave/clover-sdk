// MIT License, Copyright (c) 2026 yanlingLabs. Adapted from video-extract-mcp's src/util/browsers.ts and src/util/cookies.ts
// (the default-browser lookups, the jar read through yt-dlp's `--cookies-from-browser`); moved from MOSS's sign-in
// plugin with its choices: which browsers are tried and in what order (at most one that may ask for the Keychain), the
// one-site jar, and the plain lines.
//
// Everything that touches the machine goes through `Outside` (the host's runner: in MOSS its plugin API's
// `outside.run`, run as the person outside the sandbox) and `Files` (a private temp folder), so the rows run on fakes.
// The browser's store is read by yt-dlp, which the host names: this module reads no database and decrypts nothing.

import { join } from 'node:path';
import { parseJar, siteCookies, toJar } from '../media/jar.ts';
import { signInWords, type SignInWords } from './words.ts';

/** The host's way to run one program as the person (an argument list, never a shell). */
export type Outside = (program: string, args: readonly string[], opts?: { timeoutMs?: number }) => Promise<{ code: number | null; stdout: string; stderr: string; timedOut?: boolean }>;

/** The host's temp folder: a private folder for one export's jar, removed whatever way it ends. */
export interface Files {
  /** A new folder only this process's user can read (0700). */
  privateDir(): string;
  read(path: string): string | undefined;
  remove(dir: string): void;
}

/** yt-dlp's names for the browsers it reads, in the order a fallback tries them. */
export type Browser = 'firefox' | 'chrome' | 'brave' | 'edge' | 'chromium' | 'vivaldi' | 'opera' | 'whale';

/** Every Chrome-family store is encrypted against the system's key store: reading one may ask for it (the macOS
 *  Keychain). Firefox's is plain. */
export const CHROMIUM: readonly Browser[] = ['chrome', 'brave', 'edge', 'chromium', 'vivaldi', 'opera', 'whale'];
/** Every browser the entry reads (never Safari). */
export const READ_BROWSERS: readonly Browser[] = ['firefox', ...CHROMIUM];

const LABELS: Record<Browser | 'safari', string> = {
  safari: 'Safari', firefox: 'Firefox', chrome: 'Chrome', brave: 'Brave', edge: 'Edge', chromium: 'Chromium', opera: 'Opera', vivaldi: 'Vivaldi', whale: 'Whale',
};
export const browserLabel = (b: Browser | 'safari'): string => LABELS[b];

/** LaunchServices bundle id -> yt-dlp name. */
const MAC_BUNDLES: Record<string, Browser | 'safari'> = {
  'com.apple.safari': 'safari', 'com.google.chrome': 'chrome', 'org.mozilla.firefox': 'firefox', 'com.brave.browser': 'brave',
  'com.microsoft.edgemac': 'edge', 'org.chromium.chromium': 'chromium', 'com.operasoftware.opera': 'opera',
  'com.vivaldi.vivaldi': 'vivaldi', 'com.naver.whale': 'whale',
};
/** xdg-settings' desktop-file name, by prefix. */
const LINUX_DESKTOP: Array<[RegExp, Browser]> = [
  [/^firefox/i, 'firefox'], [/^google-chrome/i, 'chrome'], [/^chromium/i, 'chromium'], [/^brave/i, 'brave'],
  [/^microsoft-edge/i, 'edge'], [/^vivaldi/i, 'vivaldi'], [/^opera/i, 'opera'],
];
/** The https UserChoice ProgId, by prefix. */
const WIN_PROGID: Array<[RegExp, Browser]> = [
  [/^ChromeHTML/i, 'chrome'], [/^FirefoxURL/i, 'firefox'], [/^MSEdgeHTM/i, 'edge'], [/^BraveHTML/i, 'brave'],
  [/^VivaldiHTM/i, 'vivaldi'], [/^Opera/i, 'opera'], [/^ChromiumHTM/i, 'chromium'],
];

/** The LaunchServices preferences file, from the person's home (`outside.run` runs in it). */
const MAC_LS_PLIST = 'Library/Preferences/com.apple.LaunchServices/com.apple.launchservices.secure.plist';

/** The person's default browser as yt-dlp names it; 'safari' for Safari, `undefined` when it can't be told or yt-dlp
 *  doesn't read it (Arc, for one). Read outside the sandbox: the preference lives in the person's home. */
export async function defaultBrowser(platform: NodeJS.Platform, outside: Outside): Promise<Browser | 'safari' | undefined> {
  try {
    if (platform === 'darwin') {
      const r = await outside('plutil', ['-convert', 'json', '-o', '-', MAC_LS_PLIST], { timeoutMs: 10_000 });
      // No LaunchServices file means the default was never changed: Safari.
      if (r.code !== 0) return /no such file|doesn't exist|does not exist|couldn.t be opened/i.test(r.stderr) ? 'safari' : undefined;
      const handlers = (JSON.parse(r.stdout) as { LSHandlers?: Array<Record<string, unknown>> }).LSHandlers ?? [];
      const h = handlers.find((x) => x['LSHandlerURLScheme'] === 'https') ?? handlers.find((x) => x['LSHandlerURLScheme'] === 'http');
      if (h === undefined) return 'safari';
      return MAC_BUNDLES[String(h['LSHandlerRoleAll'] ?? '').toLowerCase()];
    }
    if (platform === 'linux') {
      const r = await outside('xdg-settings', ['get', 'default-web-browser'], { timeoutMs: 10_000 });
      return LINUX_DESKTOP.find(([re]) => re.test(r.stdout.trim()))?.[1];
    }
    if (platform === 'win32') {
      const key = 'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice';
      const r = await outside('reg', ['query', key, '/v', 'ProgId'], { timeoutMs: 10_000 });
      const progId = /ProgId\s+REG_SZ\s+(\S+)/i.exec(r.stdout)?.[1] ?? '';
      return WIN_PROGID.find(([re]) => re.test(progId))?.[1];
    }
  } catch {
    // An unreadable preference is "not known", never a failure of the export.
  }
  return undefined;
}

/** The browsers an export tries, in order: the default when yt-dlp reads it and it isn't Safari (whose store sits
 *  behind the system's Full Disk Access, which is never asked for); with Safari or a default not known, Firefox (no
 *  Keychain), then the Chrome-family browsers. `exportCookies` stops at the first Chrome-family one that is there, so
 *  at most one asks for the Keychain. */
export function browserOrder(def: Browser | 'safari' | undefined): Browser[] {
  if (def !== undefined && def !== 'safari') return [def];
  return ['firefox', ...CHROMIUM];
}

/** How long one browser's read may take: a Keychain prompt holds yt-dlp until the person answers it. */
export const READ_MS = 3 * 60_000;

/** What reading one browser came to. `absent`: it has no cookie store here (yt-dlp says so before asking for any key). */
type Read = { kind: 'jar'; jar: string } | { kind: 'absent' } | { kind: 'failed'; text: string };

/** One browser's whole jar, read by yt-dlp (`ytDlp`, as the host's runner names it) into a file of a private folder;
 *  the folder is removed before this returns. yt-dlp's output never leaves here: the jar can land in it. */
async function readBrowser(b: Browser, platform: NodeJS.Platform, outside: Outside, files: Files, ytDlp: string, w: SignInWords): Promise<Read> {
  const dir = files.privateDir();
  const target = join(dir, 'cookies.txt');
  try {
    // No address: yt-dlp still writes the jar on its way out of the usage error (exit 2).
    const r = await outside(ytDlp, ['--ignore-config', '--no-warnings', '--cookies-from-browser', b, '--cookies', target], { timeoutMs: READ_MS });
    const jar = files.read(target) ?? '';
    if (parseJar(jar).length > 0) return { kind: 'jar', jar };
    const said = `${r.stdout}\n${r.stderr}`;
    if (/could not find .*(cookie|profile)|no such file|does not exist|not installed/i.test(said)) return { kind: 'absent' };
    if (/Extracted 0 cookies/i.test(said)) return { kind: 'jar', jar: '' };
    return { kind: 'failed', text: readFailure(b, platform, said, r.timedOut === true, w) };
  } catch {
    return { kind: 'failed', text: `${w.app} couldn't run its video tool to read ${browserLabel(b)}'s cookies.` };
  } finally {
    files.remove(dir);
  }
}

/** The plain line for a read that failed; never yt-dlp's own words. */
export function readFailure(b: Browser, platform: NodeJS.Platform, said: string, timedOut: boolean, words?: Partial<SignInWords>): string {
  const { app } = signInWords(words);
  const label = browserLabel(b);
  if (platform === 'win32' && /app.?bound|\bv20\b|10927|DPAPI/i.test(said)) {
    return `${label} on Windows locks its cookies to itself (app-bound encryption), so ${app} can't read them; signing in on the site's page in ${label} doesn't change that. A site's video that needs the person's sign-in can't be saved from ${label} on Windows yet.`;
  }
  if (timedOut) return `${label}'s cookies weren't read: nobody answered the system's question in time.`;
  if (/keyring|keychain|decrypt|safe storage|password|user canceled|denied/i.test(said)) {
    return `${label}'s cookies couldn't be read: the system's question to let ${app} read them was declined.`;
  }
  if (/database is locked|locked/i.test(said)) return `${label}'s cookies couldn't be read while ${label} holds them; closing ${label} and calling again may work.`;
  return `${app} couldn't read ${label}'s cookies.`;
}

export type Exported =
  | { kind: 'jar'; jar: string; browser: Browser }
  | { kind: 'none'; browser?: Browser }
  | { kind: 'failed'; text: string };

/**
 * The one site's cookies from the person's browser, as a Netscape jar holding nothing else. Tries the browsers of
 * `browserOrder` and stops at the first that has cookies for the site, or at the first Chrome-family browser that is
 * there at all (read or not): at most one read that may ask for the Keychain.
 */
export async function exportCookies(url: string, o: { platform: NodeJS.Platform; outside: Outside; files: Files; nowSec: number; order: readonly Browser[]; ytDlp: string; words?: Partial<SignInWords> }): Promise<Exported> {
  const w = signInWords(o.words);
  let last: Exported = { kind: 'none' };
  for (const b of o.order) {
    const read = await readBrowser(b, o.platform, o.outside, o.files, o.ytDlp, w);
    if (read.kind === 'absent') continue;
    if (read.kind === 'failed') last = { kind: 'failed', text: read.text };
    else {
      const mine = siteCookies(parseJar(read.jar), url, o.nowSec);
      if (mine.length > 0) return { kind: 'jar', jar: toJar(mine), browser: b };
      last = { kind: 'none', browser: b };
    }
    if (CHROMIUM.includes(b)) break;
  }
  return last;
}

/** Opens `url` outside the sandbox: in `browser` on a Mac (`open -b`), elsewhere in the person's default browser
 *  (the answer names the browser to sign in to when it isn't the default). True once the opener ran. */
export async function openInBrowser(url: string, platform: NodeJS.Platform, outside: Outside, browser?: Browser): Promise<boolean> {
  try {
    const bundle = browser === undefined ? undefined : Object.entries(MAC_BUNDLES).find(([, n]) => n === browser)?.[0];
    const r = platform === 'darwin' ? await outside('open', bundle === undefined ? [url] : ['-b', bundle, url], { timeoutMs: 15_000 })
      : platform === 'win32' ? await outside('explorer', [url], { timeoutMs: 15_000 })
      : await outside('xdg-open', [url], { timeoutMs: 15_000 });
    // explorer answers 1 even when it opened the address.
    return r.code === 0 || (platform === 'win32' && r.code === 1);
  } catch {
    return false;
  }
}
