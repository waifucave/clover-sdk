// MIT License, Copyright (c) 2026 yanlingLabs. Adapted from video-extract-mcp's src/resolve/index.ts: which resolver an
// address (or a page) calls for. A plain article calls for none.
import { WeChatHeadlessResolver } from './wechat.ts';

/** The hosts yt-dlp is tried on first (each also matches its sub-domains). */
export const KNOWN_VIDEO_HOSTS: readonly string[] = [
  'youtube.com', 'youtu.be', 'youtube-nocookie.com', 'tiktok.com', 'instagram.com', 'x.com', 'twitter.com',
  'reddit.com', 'v.redd.it', 'vimeo.com', 'twitch.tv', 'dailymotion.com', 'bsky.app', 'streamable.com',
];

/** WeChat Channels' hosts, which the engine's own resolver takes (never yt-dlp). */
export const WECHAT_HOSTS: readonly string[] = ['weixin.qq.com', 'channels.weixin.qq.com'];

const hostIn = (host: string, list: readonly string[]): boolean => {
  const h = host.toLowerCase().replace(/\.$/, '');
  return list.some((d) => h === d || h.endsWith(`.${d}`));
};

export const isKnownVideoHost = (host: string): boolean => hostIn(host, KNOWN_VIDEO_HOSTS);
export const isWeChatHost = (host: string): boolean => hostIn(host, WECHAT_HOSTS);

/** Whether an address is itself a DASH manifest. */
export function isDashUrl(url: URL, contentType = ''): boolean {
  return /\.mpd$/i.test(url.pathname) || contentType === 'application/dash+xml';
}

/**
 * Whether a page shows a video its meta tags did not hand over: a `<video>`, an iframe of a known video host, an
 * `.m3u8` or `.mpd` address, or an `og:video` the page-media path refused (`declinedOgVideo`). Only then is the generic
 * extractor tried on a page; a plain article is never sent to it.
 */
export function pageShowsVideo(html: string, declinedOgVideo = false): boolean {
  if (declinedOgVideo) return true;
  if (/<video\b/i.test(html)) return true;
  if (/\.(m3u8|mpd)(?=[?"'\s<>)\\]|$)/i.test(html)) return true;
  for (const m of html.matchAll(/<iframe\b[^>]*?\bsrc\s*=\s*["']?([^"'\s>]+)/gi)) {
    try {
      if (isKnownVideoHost(new URL(m[1]!, 'https://x.invalid/').hostname)) return true;
    } catch { /* not an address */ }
  }
  return false;
}

/** Whether a page names a DASH manifest. */
export const pageHasDash = (html: string): boolean => /\.mpd(?=[?"'\s<>)\\]|$)/i.test(html);

export { WeChatHeadlessResolver };
