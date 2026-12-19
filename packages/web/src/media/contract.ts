// What the media half takes from its host, and the constants it used to read from the host's SDK. Nothing here imports
// anything outside this package: the fetch, the temp folder, the blocked-domain list, the size caps, the sign-in seam
// and the helper programs are all handed in by the host.

/** The tool-result item a saved file is handed back as: an MCP `resource_link` to a regular file in the temp folder. */
export interface ResourceLinkItem {
  type: "resource_link";
  uri: string;
  name: string;
  mimeType?: string;
  /** Never set; it lets a result item be read as text or as a link without a cast. */
  text?: undefined;
}

/** The third argument of the host's fetch. `download: true` is the form a host lets read a large body (a media file);
 *  a host whose fetch has no such distinction ignores it. */
export interface MediaFetchOptions {
  download?: boolean;
}

/** The host's fetch. It must refuse what the host never fetches (private addresses, its own blocked list) on every hop:
 *  the media half checks each address before any request (https, the unfetchable list, the blocked domains), but the
 *  network guard is the fetch's. */
export type CoreFetch = (url: string, init?: RequestInit, opts?: MediaFetchOptions) => Promise<Response>;

/** The most one `download: true` request is expected to read: 2 GiB. A plain save of a page's media is held to it, and a
 *  direct link that answers no range and is bigger is refused. */
export const DOWNLOAD_MAX_BYTES = 2 * 1024 ** 3;
/** The longest one `download: true` request is expected to run: nine minutes. A Range request of a direct link is
 *  stopped by this package 30 seconds before it. */
export const DOWNLOAD_REQUEST_MAX_MS = 9 * 60_000;

/** A file's extension by its media type. */
export const MEDIA_FILE_EXT_BY_TYPE: Readonly<Record<string, string>> = {
  "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp", "image/avif": "avif", "image/svg+xml": "svg", "image/bmp": "bmp", "image/tiff": "tiff",
  "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov", "video/x-matroska": "mkv", "video/mpeg": "mpg", "video/ogg": "ogv", "video/mp2t": "ts",
  "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/aac": "aac", "audio/ogg": "ogg", "audio/wav": "wav", "audio/x-wav": "wav", "audio/wave": "wav", "audio/flac": "flac", "audio/webm": "weba",
  "application/pdf": "pdf", "text/plain": "txt", "text/markdown": "md", "text/csv": "csv", "application/json": "json",
};

/** The host's own words in the answers: its name, and where a person sets the largest video it saves. */
export interface MediaWords {
  /** Who never fetches a blocked domain, can't use a sign-in, can't save DRM: "WebFetch" unless the host names itself. */
  app: string;
  /** Where the `maxVideoMB` limit is set, as in "over the 500 MB limit set in <this>". */
  limitPlace: string;
}

export const DEFAULT_MEDIA_WORDS: MediaWords = { app: "WebFetch", limitPlace: "the settings" };

/** The words, with any the host left out taken from the defaults. */
export function mediaWords(w?: Partial<MediaWords>): MediaWords {
  return { app: w?.app ?? DEFAULT_MEDIA_WORDS.app, limitPlace: w?.limitPlace ?? DEFAULT_MEDIA_WORDS.limitPlace };
}

/** `AbortSignal.any`, which Node has from 20.3: on an older Node 20 the same thing built by hand (the package promises
 *  Node >= 20). */
export function anySignal(signals: AbortSignal[]): AbortSignal {
  if (typeof AbortSignal.any === "function") return AbortSignal.any(signals);
  const ac = new AbortController();
  for (const s of signals) {
    if (s.aborted) { ac.abort(s.reason); break; }
    s.addEventListener("abort", () => ac.abort(s.reason), { once: true, signal: ac.signal });
  }
  return ac.signal;
}
