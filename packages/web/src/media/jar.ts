// MIT License, Copyright (c) 2026 yanlingLabs. Adapted from video-extract-mcp's src/util/browsers.ts (its jar parsing and
// its Cookie header); moved from MOSS's sign-in plugin. Only the cookies of the one site a refusal named are kept and
// written back as a jar. Plain text work, nothing read from a browser: the media entry uses it to send a jar the host's
// sign-in seam handed it, and the sign-in entry (`../signin/`) to make one.

/** One cookie of a Netscape cookie file. */
export interface JarCookie { domain: string; hostOnly: boolean; path: string; secure: boolean; httpOnly: boolean; expires: number; name: string; value: string }

/** Netscape records, with yt-dlp's `#HttpOnly_` prefix understood. */
export function parseJar(jar: string): JarCookie[] {
  const out: JarCookie[] = [];
  for (const line of jar.split('\n')) {
    const raw = line.replace(/\r$/, '');
    const httpOnly = raw.startsWith('#HttpOnly_');
    const bare = raw.replace(/^#HttpOnly_/, '');
    if (!bare || bare.startsWith('#')) continue;
    const f = bare.split('\t');
    if (f.length < 7) continue;
    const domain = f[0]!.toLowerCase();
    out.push({
      domain: domain.replace(/^\./, ''),
      hostOnly: !domain.startsWith('.') && f[1] !== 'TRUE',
      path: f[2] || '/',
      secure: f[3] === 'TRUE',
      httpOnly,
      expires: Number(f[4]) || 0,
      name: f[5]!,
      value: f.slice(6).join('\t'),
    });
  }
  return out;
}

/** Short or old addresses whose sign-in lives on another site: a youtu.be link is YouTube's, a twitter.com one X's. */
const SITE_ALIASES: Record<string, string> = { 'youtu.be': 'youtube.com', 'twitter.com': 'x.com', 'mobile.twitter.com': 'x.com' };

/**
 * The cookies of the one SITE a refusal named (its registrable part as the cookies themselves scope it): every cookie
 * whose domain is the address's host, a parent of it, or a host under that parent — so youtube.com's sign-in cookies
 * set for `.youtube.com` and `accounts.youtube.com` go with a `www.youtube.com` address, and no other site's do.
 * A parent is never a bare public suffix: a cookie for `com` or `co.uk` is left out.
 */
export function siteCookies(jar: JarCookie[], url: string, nowSec: number): JarCookie[] {
  const u = new URL(url);
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const labels = (SITE_ALIASES[host] ?? host).split('.');
  // The site: the host less a leading `www.`, at least two labels (three when the last two look like `co.uk`).
  const keep = labels.length >= 3 && labels.at(-2)!.length <= 3 && labels.at(-1)!.length === 2 ? 3 : 2;
  const site = labels.slice(-Math.min(keep, labels.length)).join('.');
  if (!site.includes('.')) return [];
  return jar
    .filter((c) => c.domain === site || c.domain.endsWith(`.${site}`))
    .filter((c) => !c.secure || u.protocol === 'https:')
    .filter((c) => c.expires === 0 || c.expires > nowSec)
    .sort((a, b) => b.path.length - a.path.length);
}

/** A Netscape cookie file of `cookies` (what yt-dlp's `--cookies` reads). */
export function toJar(cookies: JarCookie[]): string {
  const lines = ['# Netscape HTTP Cookie File'];
  for (const c of cookies) {
    const domain = c.hostOnly ? c.domain : `.${c.domain}`;
    lines.push([`${c.httpOnly ? '#HttpOnly_' : ''}${domain}`, c.hostOnly ? 'FALSE' : 'TRUE', c.path, c.secure ? 'TRUE' : 'FALSE', String(c.expires), c.name, c.value].join('\t'));
  }
  return `${lines.join('\n')}\n`;
}

/**
 * The cookies a browser would send with a request to `url` (RFC 6265 domain and path matching, Secure only over https,
 * expired ones dropped), longest path first. Unrelated sites' cookies in the jar never make it out.
 */
export function cookiesFor(jar: JarCookie[], url: string, nowSec: number): JarCookie[] {
  const u = new URL(url);
  const host = u.hostname.toLowerCase();
  return jar
    .filter((c) => (c.hostOnly ? host === c.domain : host === c.domain || host.endsWith(`.${c.domain}`)))
    .filter((c) => u.pathname === c.path || u.pathname.startsWith(c.path.endsWith('/') ? c.path : `${c.path}/`))
    .filter((c) => !c.secure || u.protocol === 'https:')
    .filter((c) => c.expires === 0 || c.expires > nowSec)
    .sort((a, b) => b.path.length - a.path.length);
}

/** A Cookie header value from those cookies; a repeated name keeps its first (the longest path, as `siteCookies`
 *  sorts them). */
export function cookieHeader(cookies: JarCookie[]): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const c of cookies) {
    if (seen.has(c.name)) continue;
    seen.add(c.name);
    parts.push(`${c.name}=${c.value}`);
  }
  return parts.join('; ');
}
