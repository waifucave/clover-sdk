// `fetchWebPage` -- a fetch, read as a page: HTML converted to markdown, text decoded, binary flagged.
import { decodeFetchedText, isBinaryText } from "./text.ts";
import { convertFetchedHtmlPage, cutText, WEB_FETCH_HTML_TRUNCATION_NOTICE, type HtmlAnchor } from "./html.ts";
import { MAX_URL_LENGTH } from "./url.ts";
import { checkHostAllowed, fetchWebResource, timerMs, WEB_FETCH_MAX_BYTES, WEB_FETCH_MAX_ENCODED_BYTES, WEB_FETCH_TIMEOUT_MS, wholeBytes, type WebFetchFailure, type WebFetchOptions } from "./net.ts";
import type { WebFetchCache, WebFetchCacheEntry } from "./cache.ts";

export type WebPageKind = "html" | "text" | "binary";

/** One link of an HTML page: its absolute URL and its text. */
export interface WebPageLink {
  text: string;
  url: string;
}

/** The most links a page reports. */
export const WEB_PAGE_MAX_LINKS = 500;
/** A link's text is cut to this many characters. */
export const WEB_PAGE_LINK_TEXT_MAX_CHARACTERS = 200;
/** A page title is cut to this many characters. */
export const WEB_PAGE_TITLE_MAX_CHARACTERS = 300;

export interface WebPage {
  ok: true;
  /** The URL actually fetched (after the https upgrade and any redirects). */
  finalUrl: string;
  status: number;
  statusText: string;
  contentType: string;
  kind: WebPageKind;
  /** HTML as markdown; text as text; `""` for a binary body. */
  text: string;
  /** HTML only: the first `<title>` with text, else the first `<h1>` with text, whitespace collapsed, at most `WEB_PAGE_TITLE_MAX_CHARACTERS`. */
  title?: string;
  /**
   * HTML only (always present for HTML, possibly empty): the page's links in the order their
   * `[text](href)` appears in `text` -- so the nth entry is the nth distinct link a reader of `text`
   * meets. Each URL is absolute (resolved against `finalUrl`), http(s) only, at most `MAX_URL_LENGTH`
   * characters; a URL is listed once, at its first appearance, with that appearance's text (trimmed,
   * at most `WEB_PAGE_LINK_TEXT_MAX_CHARACTERS`; an icon-only link falls back to its `title`, then its
   * `aria-label`). At most `WEB_PAGE_MAX_LINKS`. A relative `href`
   * stays relative in `text`; `<base href>` is not applied.
   */
  links?: WebPageLink[];
  /** A binary body's bytes, only with `binary: "bytes"` (capped by `maxBytes`; `truncated` says when cut). */
  bytes?: Uint8Array;
  /** True when the body was cut at `maxBytes`, or the HTML at the converter's 1,048,576-character input cap. */
  truncated: boolean;
  /** The body's size in bytes after decoding (and any truncation); on a cache hit, the cached text's UTF-8 length. */
  byteLength: number;
  /** True when the page came from `cache`. */
  fromCache: boolean;
}

export type WebPageResult = WebPage | WebFetchFailure;

export interface FetchWebPageOptions extends WebFetchOptions {
  cache?: WebFetchCache;
  /** What a binary body gives back: `"flag"` (the default) is `kind: "binary"` with `text: ""`; `"bytes"` also returns the body as `bytes`. Binary bodies are never cached either way. */
  binary?: "flag" | "bytes";
}

/** How a `Content-Type` is read: HTML, text-like (text/*, JSON, XML, JavaScript, CSV, or none at all), or binary. */
export function classifyContentType(contentType: string): WebPageKind {
  const ct = contentType.toLowerCase();
  if (ct.includes("text/html")) return "html";
  if (ct === "" || ct.startsWith("text/") || ct.includes("json") || isXmlType(ct) || ct.includes("javascript") || ct.includes("csv")) return "text";
  return "binary";
}

/** XML by its type: `…/xml`, `…/x-xml`, `…/xml-…` or `…+xml`. A type that only has "xml" in a longer name (an office document's) is not. */
function isXmlType(ct: string): boolean {
  const type = (ct.split(";")[0] ?? "").trim();
  return /\/(x-)?xml(-|$)/.test(type) || type.endsWith("+xml");
}

function hostOf(url: string): string | undefined {
  try {
    const host = new URL(url).hostname;
    return host.length > 0 ? host : undefined;
  } catch {
    return undefined;
  }
}

/** A page's anchors as `WebPage.links`: resolved against `base`, http(s) only, deduplicated by URL at first appearance, capped. */
function linksFrom(anchors: readonly HtmlAnchor[], base: string): WebPageLink[] {
  const links: WebPageLink[] = [];
  const seen = new Set<string>();
  for (const anchor of anchors) {
    if (links.length >= WEB_PAGE_MAX_LINKS) break;
    let url: string;
    try {
      const parsed = new URL(anchor.href, base);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      url = parsed.href;
    } catch {
      continue;
    }
    if (url.length > MAX_URL_LENGTH || seen.has(url)) continue;
    seen.add(url);
    links.push({ text: cutText(anchor.text.trim(), WEB_PAGE_LINK_TEXT_MAX_CHARACTERS).trim(), url });
  }
  return links;
}

/** A copy, so a caller sorting or editing `page.links` never edits a cached entry. */
function copyLinks(links: readonly WebPageLink[]): WebPageLink[] {
  return links.map((link) => ({ text: link.text, url: link.url }));
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/** How long the cache may take to answer, and the call's own signal: a cache is waited for no longer than either. */
type CacheWait = Pick<WebFetchOptions, "signal" | "timeoutMs">;

/** `work`'s answer, or `undefined` when it throws, when the wait's time runs out, or when its signal comes first. */
async function within<T>(work: () => T | Promise<T>, wait: CacheWait): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    if (wait.signal?.aborted === true) return undefined;
    const pending = Promise.resolve(work());
    pending.catch(() => {});
    return await Promise.race([
      pending,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timerMs(wait.timeoutMs, WEB_FETCH_TIMEOUT_MS));
        onAbort = () => resolve(undefined);
        wait.signal?.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) wait.signal?.removeEventListener("abort", onAbort);
  }
}

/** A cache that fails, or does not answer in time, is a miss. */
async function cacheGet(cache: WebFetchCache, key: string, wait: CacheWait): Promise<WebFetchCacheEntry | undefined> {
  return (await within(() => cache.get(key), wait)) ?? undefined;
}

/** A cache that fails, or does not answer in time, is a cache that did not store. */
async function cacheSet(cache: WebFetchCache, key: string, entry: WebFetchCacheEntry, wait: CacheWait): Promise<void> {
  await within(() => cache.set(key, entry), wait);
}

/** Whether a fetch with these options could bring more of the page than the stored copy holds. */
function couldBringMore(entry: WebFetchCacheEntry, options: WebFetchOptions): boolean {
  // A whole page, or HTML that filled the converter: no byte limit gives more.
  if (!entry.truncated || (entry.kind === "html" && entry.text.endsWith(WEB_FETCH_HTML_TRUNCATION_NOTICE))) return false;
  const maxBytes = wholeBytes(options.maxBytes, WEB_FETCH_MAX_BYTES);
  if (entry.cutAt) return (entry.cutAt.limit === "encoded" ? wholeBytes(options.maxEncodedBytes, WEB_FETCH_MAX_ENCODED_BYTES) : maxBytes) > entry.cutAt.bytes;
  // An entry that does not say where it was cut (an earlier version's, or a cache's that keeps only the fields it knows):
  // a text shows how long its body was at least (a U+FFFD may stand for a single byte); markdown does not.
  return entry.kind === "html" || utf8Length(entry.text.replaceAll("\uFFFD", "?")) < maxBytes;
}

/**
 * Fetches `url` and reads it as a page. Every expected failure is a typed `WebFetchFailure` (see
 * `fetchWebResource`); this function does not throw for them.
 */
export async function fetchWebPage(url: string | URL, options: FetchWebPageOptions = {}): Promise<WebPageResult> {
  const key = url instanceof URL ? url.toString() : url;
  const { cache, binary, ...fetchOptions } = options;
  if (cache !== undefined) {
    const stored = await cacheGet(cache, key, fetchOptions);
    // An HTML entry without links (stored by 0.0.58, or by a cache that keeps only the fields it knows)
    // is a miss: a served HTML page always carries its links. So is one cut shorter than this call asks for.
    const hit = stored !== undefined && !(stored.kind === "html" && stored.links === undefined) && !couldBringMore(stored, fetchOptions) ? stored : undefined;
    if (hit !== undefined) {
      const inputHost = hostOf(key);
      const finalHost = hostOf(hit.finalUrl);
      for (const host of new Set([inputHost, finalHost])) {
        if (host === undefined) continue;
        const refusal = await checkHostAllowed(host, fetchOptions);
        if (refusal !== undefined) return refusal;
      }
      const textBytes = utf8Length(hit.text);
      return {
        ok: true,
        finalUrl: hit.finalUrl,
        status: hit.status,
        statusText: hit.statusText,
        contentType: hit.contentType,
        kind: hit.kind,
        text: hit.text,
        ...(hit.title !== undefined ? { title: hit.title } : {}),
        ...(hit.links !== undefined ? { links: copyLinks(hit.links) } : {}),
        truncated: hit.truncated,
        byteLength: textBytes,
        fromCache: true,
      };
    }
  }

  const fetched = await fetchWebResource(url, fetchOptions);
  if (!fetched.ok) return fetched;
  let kind = classifyContentType(fetched.contentType);
  let text = "";
  let title: string | undefined;
  let links: WebPageLink[] | undefined;
  let truncated = fetched.truncated;
  if (kind === "html") {
    const converted = await convertFetchedHtmlPage(decodeFetchedText(fetched.body, fetched.contentType, true));
    text = converted.text;
    if (converted.title !== undefined) title = cutText(converted.title, WEB_PAGE_TITLE_MAX_CHARACTERS).trim();
    links = linksFrom(converted.anchors, fetched.finalUrl);
    if (text.endsWith(WEB_FETCH_HTML_TRUNCATION_NOTICE)) truncated = true;
  } else if (kind === "text") {
    text = decodeFetchedText(fetched.body, fetched.contentType, false);
    // Named as text (or not named at all), and not text.
    if (isBinaryText(text)) {
      kind = "binary";
      text = "";
    }
  }
  const page: WebPage = {
    ok: true,
    finalUrl: fetched.finalUrl,
    status: fetched.status,
    statusText: fetched.statusText,
    contentType: fetched.contentType,
    kind,
    text,
    ...(title !== undefined ? { title } : {}),
    ...(links !== undefined ? { links } : {}),
    ...(kind === "binary" && binary === "bytes" ? { bytes: fetched.body } : {}),
    truncated,
    byteLength: fetched.body.byteLength,
    fromCache: false,
  };
  if (cache !== undefined && kind !== "binary") {
    const bytes = utf8Length(text) + (title !== undefined ? utf8Length(title) : 0) + (links ?? []).reduce((sum, link) => sum + utf8Length(link.url) + utf8Length(link.text), 0);
    // A cut body holds exactly `maxBytes` when that is the cap that cut it.
    const maxBytes = wholeBytes(fetchOptions.maxBytes, WEB_FETCH_MAX_BYTES);
    const cutAt: WebFetchCacheEntry["cutAt"] = !fetched.truncated ? undefined
      : fetched.body.byteLength >= maxBytes ? { limit: "decoded", bytes: maxBytes }
      : { limit: "encoded", bytes: wholeBytes(fetchOptions.maxEncodedBytes, WEB_FETCH_MAX_ENCODED_BYTES) };
    await cacheSet(cache, key, { finalUrl: page.finalUrl, status: page.status, statusText: page.statusText, contentType: page.contentType, kind, text, ...(title !== undefined ? { title } : {}), ...(links !== undefined ? { links: copyLinks(links) } : {}), truncated, ...(cutAt !== undefined ? { cutAt } : {}), bytes }, fetchOptions);
  }
  return page;
}
