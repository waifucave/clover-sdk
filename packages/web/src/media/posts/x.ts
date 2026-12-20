// X supplies the post text through oEmbed. For pictures, only use X's own public
// embed data and post metadata. Either can refuse or return a script shell.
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

async function pictures(ctx: PostCtx, post: { id: string; canonical: string }, html: string): Promise<string[]> {
  const found = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value !== "string") return;
    const raw = value.replaceAll("&amp;", "&");
    if (!/^https:\/\/pbs\.twimg\.com\/media\/[A-Za-z0-9_-]+(?:\.[a-zA-Z0-9]+)?(?:\?[A-Za-z0-9_=&%-]+)?$/.test(raw)) return;
    if (checkAddress(raw, raw, ctx.blocked(), ctx.words).ok) found.add(raw);
  };
  const tags = (source: string, inline: boolean) => {
    for (const [tag] of source.matchAll(/<(?:meta|img)\b[^>]*>/gi)) {
      if (inline ? !/^<img/i.test(tag) : !/^<meta/i.test(tag) || !/\b(?:property|name)=["'](?:og:image(?::secure_url)?|twitter:image(?::src)?)["']/i.test(tag)) continue;
      add(/\s(?:content|src)=["']([^"']+)["']/i.exec(tag)?.[1]);
    }
  };
  tags(html, true);
  if (found.size || !/pic\.(?:twitter|x)\.com|\/photo\/\d+/i.test(html)) return [...found];

  const optional = async (url: string) => {
    try {
      const r = await getText(ctx, url);
      return r.status === 200 ? r.text : "";
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      return "";
    }
  };
  const data = parseJson(await optional(`https://cdn.syndication.twimg.com/tweet-result?id=${post.id}&lang=en`));
  if (isObj(data) && data["id_str"] === post.id) {
    if (Array.isArray(data["mediaDetails"])) {
      for (const m of data["mediaDetails"]) if (isObj(m) && m["type"] === "photo") add(m["media_url_https"]);
    }
    if (!found.size && Array.isArray(data["photos"])) {
      for (const m of data["photos"]) if (isObj(m)) add(m["url"]);
    }
  }
  if (!found.size) tags(await optional(post.canonical), false);
  return [...found];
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
  // a reference to media, not itself a downloadable file.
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
  const video = media.some(link => /\/video\/\d+/.test(link));
  const images = await pictures(ctx, post, html + "\n" + media.join(" "));
  if (images.length) {
    lines.push(images.map((address, i) => `![Picture ${i + 1}](${address})`).join("\n\n"));
  } else if (media.some(link => /\/photo\/\d+/.test(link)) || (!video && /pic\.(?:twitter|x)\.com/i.test(html))) {
    const note = "X did not make this post’s pictures available without an account.";
    notes.push(note);
    lines.push(note);
  }
  notes.push("X's public answer does not say whether the post is a reply, and gives no replies without a sign-in");
  lines.push("## Comments\n\nX shows a post's replies only to a signed-in reader.");
  return {
    markdown: lines.join("\n\n") + "\n",
    facts: {
      kind: "post", site: "X", title: `X post by ${name}${handle === undefined ? "" : ` (@${handle})`}`, images: images.length, ...(video ? { video: post.canonical } : {}),
      comments: { included: 0, replies: 0 }, transcript: false, notes,
    },
  };
}
