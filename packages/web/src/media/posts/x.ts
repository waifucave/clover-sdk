// X (Twitter): a post from X's public oEmbed endpoint (`publish.x.com/oembed`), the one public answer X gives a reader
// without an account: the author's name and handle, the day, and the text with its links (X's t.co short links,
// each expanded with one request to t.co, which X answers with a redirect). The post page itself is a script shell,
// and X's embed widget's data endpoint refuses a plain request, so X's own pictures and videos, a quoted post (it is
// a link in the text), whether the post is a reply, and its replies are not in what X serves without a sign-in.
//
// The expansion reads t.co's redirect: the host's fetch must honour `redirect: "manual"` (then the `location` is
// read), or follow it and give the final address as `Response.url`; otherwise the short link stays as it is.
//
// yt-dlp's info step was checked as the other route (version 2026.08.19, no cookies, public posts): for a post with
// only text or only pictures it gives the text (its t.co links as they are), the author's name and handle, the time
// and the counts, but no picture address and no quoted post; for a video post, the video's poster frames and formats.
// It adds nothing this reader needs except counts, so it is not used here; a post's video goes through the video path.
//
// This reader never asks the sign-in seam for the person's cookies: no request it may make is known to use them.
// Whether the oEmbed answer changes with a sign-in was not checked (it is a public embed endpoint), the post page is a
// script shell either way, and X's own post API wants its web
// app's built-in key besides the cookies, which this package does not send. Asking would read the person's browser
// (and on a Mac may ask for the Keychain) for nothing.
import { convertHtmlDocument } from "../../html.ts";
import type { WebDocument } from "../document.ts";
import { checkAddress, MediaError } from "../media.ts";
import { getText, isObj, parseJson, str, type PostCtx, type PostReader } from "./common.ts";

const HOSTS = new Set(["x.com", "www.x.com", "mobile.x.com", "twitter.com", "www.twitter.com", "mobile.twitter.com"]);
const POST_PATH = /^\/(?:([A-Za-z0-9_]{1,15})|i\/web)\/status(?:es)?\/(\d{1,25})(?:\/.*)?$/;
/** X's ids carry their time since 2010-11-04 (the "snowflake" layout): the milliseconds since this, shifted left 22 bits. */
const SNOWFLAKE_EPOCH_MS = 1288834974657;
/** At most this many short links in one post are expanded (each is one request whose body is never read). */
const SHORT_LINKS_MAX = 10;
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/** The post's address in X's own form, and its id. */
export function xPostOf(url: URL): { id: string; user?: string; canonical: string } | undefined {
  if (!HOSTS.has(url.hostname.toLowerCase())) return undefined;
  const m = POST_PATH.exec(url.pathname);
  if (m === null) return undefined;
  const user = m[1];
  return { id: m[2]!, ...(user === undefined ? {} : { user }), canonical: `https://x.com/${user ?? "i/web"}/status/${m[2]}` };
}

/** "March 21, 2006" as 2006-03-21, or undefined. */
function dayOf(text: string): string | undefined {
  const m = /^([A-Za-z]+) (\d{1,2}), (\d{4})$/.exec(text.trim());
  const month = m === null ? -1 : MONTHS.indexOf(m[1]!.toLowerCase());
  if (m === null || month < 0) return undefined;
  return `${m[3]}-${String(month + 1).padStart(2, "0")}-${m[2]!.padStart(2, "0")}`;
}

/** The exact time an id carries, when it agrees (within a day) with the day X's answer gives; ids from before 2010 carry none. */
export function xTimeOf(id: string, day: string | undefined): string | undefined {
  if (day === undefined) return undefined;
  let ms: number;
  try { ms = Number(BigInt(id) >> 22n) + SNOWFLAKE_EPOCH_MS; } catch { return undefined; }
  const said = Date.parse(`${day}T12:00:00Z`);
  return Math.abs(ms - said) <= 36 * 3_600_000 ? new Date(ms).toISOString() : undefined;
}

/** Where a t.co short link leads, read from X's redirect without following it; undefined when X does not say. */
async function expand(ctx: PostCtx, short: string): Promise<string | undefined> {
  const c = checkAddress(short, short, ctx.blocked(), ctx.words);
  if (!c.ok) return undefined;
  try {
    const res = await ctx.fetch(c.url.href, { signal: ctx.signal, redirect: "manual" });
    await res.body?.cancel().catch(() => {});
    const to = res.status >= 300 && res.status < 400 ? res.headers.get("location") : res.url !== "" && res.url !== c.url.href ? res.url : null;
    return to === null || to === "" ? undefined : new URL(to, c.url).href;
  } catch {
    return undefined;
  }
}

export const xReader: PostReader = {
  site: "X",
  match: (url) => xPostOf(url) !== undefined,
  async read(ctx: PostCtx, url: URL): Promise<WebDocument> {
    const post = xPostOf(url)!;
    return readXPost(ctx, post);
  },
};

async function readXPost(ctx: PostCtx, post: { id: string; canonical: string }): Promise<WebDocument> {
  const res = await getText(ctx, `https://publish.x.com/oembed?url=${encodeURIComponent(post.canonical)}`);
  if (res.status === 404 || res.status === 403) throw new MediaError("X does not show this post without a sign-in: it does not exist, was deleted, or its account is protected");
  const body = parseJson(res.text);
  if (res.status !== 200 || !isObj(body) || str(body["html"]) === undefined) throw new MediaError(`X's public post answer (oEmbed) gave ${res.status} for this post`);
  const html = str(body["html"])!;
  const pm = /<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(html);
  const tail = html.slice(pm === null ? 0 : pm.index + pm[0].length);
  const by = /&mdash;\s*([\s\S]*?)\s*\(@([A-Za-z0-9_]{1,15})\)/.exec(tail);
  const dateLink = /<a\b[^>]*>([^<]*)<\/a>\s*<\/blockquote>/i.exec(tail);
  const name = by === null ? (str(body["author_name"]) ?? "someone") : convertHtmlDocument(by[1]!, new URL(post.canonical)).markdown.trim();
  const handle = by?.[2] ?? str(body["author_url"])?.split("/").pop();
  const day = dateLink === null ? undefined : dayOf(dateLink[1]!);
  const time = xTimeOf(post.id, day);
  let text = pm === null ? "" : convertHtmlDocument(pm[1]!, new URL(post.canonical)).markdown.trim();

  const notes: string[] = [];
  const lines: string[] = [];
  const media: string[] = [];
  // Expand X's short links: the text says where each leads. One that leads to this post's own photo or video page is
  // one of its pictures or videos, which X serves only to a signed-in reader.
  const shorts = [...new Set([...text.matchAll(/\]\((https?:\/\/t\.co\/[A-Za-z0-9]+)\)/g)].map((m) => m[1]!))].slice(0, SHORT_LINKS_MAX);
  for (const short of shorts) {
    const to = await expand(ctx, short);
    if (to === undefined) continue;
    text = text.split(`](${short})`).join(`](${to})`);
    let target: URL;
    try { target = new URL(to); } catch { continue; }
    if (xPostOf(target)?.id === post.id && /\/(photo|video)\/\d+\/?$/.test(target.pathname)) media.push(to);
  }

  lines.push(`# X post by ${name}${handle === undefined ? "" : ` (@${handle})`}`);
  lines.push(`Posted ${time ?? day ?? "(no date)"}\nAddress: ${post.canonical}`);
  if (text !== "") lines.push(text);
  if (media.length > 0) {
    const what = media.length === 1 ? "a picture or video" : `${media.length} pictures or videos`;
    notes.push(`the post has ${what}, which X serves only to a signed-in reader or its own script page: open the post in the browser tool to see them`);
    lines.push(`Pictures or videos: ${media.length} (X serves them only to a signed-in reader or its own script page; open the post in the browser tool to see them): ${media.join(" ")}`);
  }
  notes.push("X's public answer does not say whether the post is a reply, and gives no replies without a sign-in");
  lines.push("## Comments\n\nX shows a post's replies only to a signed-in reader.");
  return {
    markdown: lines.join("\n\n") + "\n",
    facts: {
      kind: "post", site: "X", title: `X post by ${name}${handle === undefined ? "" : ` (@${handle})`}`, images: 0,
      comments: { included: 0, replies: 0 }, transcript: false, notes,
    },
  };
}
