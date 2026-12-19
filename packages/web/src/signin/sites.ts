// MIT License, Copyright (c) 2026 yanlingLabs. Adapted from video-extract-mcp's src/util/signInPage.ts: its table of the
// sites people most often meet a sign-in wall on; moved from MOSS's sign-in plugin. The site's own sign-in page opens in
// the person's browser; the local page that stood in front of it is not carried over.

export interface SignInSite {
  /** Whose sign-in is needed, as a person would say it: "youtube.com". */
  host: string;
  /** What is being saved from: "YouTube". */
  platform: string;
  /** Where to sign in: the site's own sign-in page when known, else its home page. */
  signInUrl: string;
}

/** "youtube.com" for a video address: what a person would call the site. */
export function siteHost(url: string): string {
  const host = new URL(url).hostname.toLowerCase().replace(/^(www|m|mobile)\./, '');
  return host === 'youtu.be' ? 'youtube.com' : host;
}

const KNOWN_SITES: Record<string, { platform: string; signInUrl: string }> = {
  'youtube.com': { platform: 'YouTube', signInUrl: 'https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2F' },
  'instagram.com': { platform: 'Instagram', signInUrl: 'https://www.instagram.com/accounts/login/' },
  'tiktok.com': { platform: 'TikTok', signInUrl: 'https://www.tiktok.com/login' },
  'x.com': { platform: 'X', signInUrl: 'https://x.com/i/flow/login' },
  'twitter.com': { platform: 'X', signInUrl: 'https://x.com/i/flow/login' },
  'facebook.com': { platform: 'Facebook', signInUrl: 'https://www.facebook.com/login' },
  'twitch.tv': { platform: 'Twitch', signInUrl: 'https://www.twitch.tv/login' },
  'vimeo.com': { platform: 'Vimeo', signInUrl: 'https://vimeo.com/log_in' },
  'reddit.com': { platform: 'Reddit', signInUrl: 'https://www.reddit.com/login' },
  'bilibili.com': { platform: 'Bilibili', signInUrl: 'https://passport.bilibili.com/login' },
};

/** The sign-in page for a site that refused: its own when known, else its home page (always https). */
export function refusedSite(videoUrl: string): SignInSite {
  const host = siteHost(videoUrl);
  const known = KNOWN_SITES[host];
  return { host, platform: known?.platform ?? host, signInUrl: known?.signInUrl ?? `https://${new URL(videoUrl).host}/` };
}
