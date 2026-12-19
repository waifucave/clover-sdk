// Reddit: a post from Reddit's public oEmbed endpoint (`www.reddit.com/oembed`), the one public answer Reddit gives a
// reader without an account: the title, the author and the community. Reddit refuses its post JSON (`.json`, a 403
// "blocked by network security") and answers its post feed (`.rss`) with Not Found to a reader without an account,
// so the post's body, score and comments are not in what Reddit serves without a sign-in. A post's video (v.redd.it)
// goes through the host's video path, as for any Reddit address.
//
// With the host's sign-in seam and its cookie fetch: the post JSON is asked without cookies first; only when Reddit
// refused it (401 or 403; a rate limit is not a refusal) is the seam asked, once, for reddit.com's cookies from the person's browser, and the
// same request retried with them. The post, its body and its first 100 comments with one level of replies come from
// that answer. NOT PROVEN: this needs a signed-in check (the rows use a constructed answer in Reddit's listing shape,
// not a recorded one). Nothing of the jar is kept, and no value of it reaches a note, an error or the document.
import { convertHtmlDocument } from "../../html.ts";
import { MediaError } from "../media.ts";
import { COMMENTS_MAX, quoteBlock, renderComments, type DocComment, type WebDocument } from "../document.ts";
import { cookieHeader, cookiesFor, parseJar } from "../jar.ts";
import { INVALID_HEADER_VALUE_RE } from "../extract/seam.ts";
import { arr, getText, isObj, num, parseJson, str, type PostCtx, type PostReader } from "./common.ts";

const HOSTS = new Set(["reddit.com", "www.reddit.com", "old.reddit.com", "new.reddit.com", "np.reddit.com", "m.reddit.com", "sh.reddit.com"]);
const POST_PATH = /^\/r\/([A-Za-z0-9_]{1,32})\/comments\/([a-z0-9]{1,12})(?:\/([^/?#]*))?/;

/** The post's address in Reddit's own form. */
export function redditPostOf(url: URL): { community: string; id: string; canonical: string } | undefined {
  if (!HOSTS.has(url.hostname.toLowerCase())) return undefined;
  const m = POST_PATH.exec(url.pathname);
  if (m === null) return undefined;
  return { community: m[1]!, id: m[2]!, canonical: `https://www.reddit.com/r/${m[1]}/comments/${m[2]}/${m[3] === undefined || m[3] === "" ? "" : `${m[3]}/`}` };
}

/** The post JSON's address: the post and its first comments with one level of replies, text not HTML-escaped. */
const jsonUrlOf = (id: string): string => `https://www.reddit.com/comments/${id}.json?raw_json=1&limit=${COMMENTS_MAX}&depth=2`;

const dayOf = (sec: number | undefined): string | undefined => (sec === undefined ? undefined : new Date(sec * 1000).toISOString());

function commentOf(v: unknown, depth: number): DocComment | undefined {
  if (!isObj(v) || v["kind"] !== "t1" || !isObj(v["data"])) return undefined;
  const d = v["data"];
  const text = str(d["body"]);
  if (text === undefined) return undefined;
  const replies = depth > 0 && isObj(d["replies"]) && isObj(d["replies"]["data"]) ? (arr(d["replies"]["data"]["children"]) ?? []).map((r) => commentOf(r, depth - 1)).filter((c): c is DocComment => c !== undefined) : [];
  const date = dayOf(num(d["created_utc"]));
  const score = num(d["score"]);
  return { author: `u/${str(d["author"]) ?? "[deleted]"}`, text, ...(date === undefined ? {} : { date }), ...(score === undefined ? {} : { score }), ...(replies.length === 0 ? {} : { replies }) };
}

/** The document from Reddit's post JSON (`[post listing, comments listing]`); undefined when the answer is not that. */
export function redditDocumentOf(body: unknown, post: { community: string; canonical: string }): WebDocument | undefined {
  if (!Array.isArray(body) || body.length < 2) return undefined;
  const first = isObj(body[0]) && isObj(body[0]["data"]) ? arr(body[0]["data"]["children"])?.[0] : undefined;
  if (!isObj(first) || !isObj(first["data"])) return undefined;
  const d = first["data"];
  const title = str(d["title"]) ?? "(no title)";
  const author = str(d["author"]);
  const community = str(d["subreddit"]) ?? post.community;
  const permalink = str(d["permalink"]);
  const address = permalink === undefined ? post.canonical : `https://www.reddit.com${permalink}`;
  const score = num(d["score"]);
  const total = num(d["num_comments"]);
  const when = dayOf(num(d["created_utc"]));
  const meta = [`Reddit post${author === undefined ? "" : ` by [u/${author}](https://www.reddit.com/user/${author}/)`} in [r/${community}](https://www.reddit.com/r/${community}/)`, when, score === undefined ? undefined : `${score} points`].filter(Boolean).join(" · ");
  const lines = [`# ${title}`, `${meta}\nAddress: ${address}`];
  const self = str(d["selftext"]);
  if (self !== undefined) lines.push(quoteBlock(self));
  const link = str(d["url_overridden_by_dest"]);
  if (link !== undefined && link !== address) lines.push(`Link: ${link}`);
  const images: string[] = [];
  for (const im of arr(isObj(d["preview"]) ? d["preview"]["images"] : undefined) ?? []) {
    const src = isObj(im) && isObj(im["source"]) ? str(im["source"]["url"]) : undefined;
    if (src !== undefined && src.startsWith("https://")) images.push(src);
  }
  const meta2 = isObj(d["media_metadata"]) ? d["media_metadata"] : undefined;
  for (const m of meta2 === undefined ? [] : Object.values(meta2)) {
    const src = isObj(m) && isObj(m["s"]) ? str(m["s"]["u"]) ?? str(m["s"]["gif"]) : undefined;
    if (src !== undefined && src.startsWith("https://")) images.push(src);
  }
  if (images.length > 0) lines.push(images.map((src, i) => `![Picture ${i + 1}](${src})`).join("\n"));
  const notes: string[] = ["read with the person's reddit.com cookies, after Reddit refused the post without them"];
  if (d["is_video"] === true) notes.push("the post's video goes through the video path with the same address");
  const comments = (isObj(body[1]) && isObj(body[1]["data"]) ? arr(body[1]["data"]["children"]) ?? [] : []).map((c) => commentOf(c, 1)).filter((c): c is DocComment => c !== undefined);
  const c = renderComments(comments, total);
  lines.push(c.markdown);
  return {
    markdown: lines.join("\n\n") + "\n",
    facts: { kind: "post", site: "Reddit", title, images: images.length, comments: { included: c.included, replies: c.replies, ...(total === undefined ? {} : { total }) }, transcript: false, notes },
  };
}

/** With the seam's cookie fetch: the post JSON, without cookies first, then (refused) once with the person's. The
 *  document, or why not, in words with no cookie value in them. */
async function readSignedIn(ctx: PostCtx, post: { id: string; community: string; canonical: string }): Promise<WebDocument | string> {
  const seam = ctx.signIn!;
  const jsonUrl = jsonUrlOf(post.id);
  const plain = await getText(ctx, jsonUrl);
  if (plain.status === 200) {
    const doc = redditDocumentOf(parseJson(plain.text), post);
    if (doc !== undefined) return { ...doc, facts: { ...doc.facts, notes: doc.facts.notes.filter((n) => !n.startsWith("read with the person's")) } };
  }
  if (plain.status !== 401 && plain.status !== 403) return `Reddit's post JSON gave ${plain.status}`;
  const got = await seam.cookies!(post.canonical, "post");
  if (got.kind !== "jar") return got.text;
  const header = cookieHeader(cookiesFor(parseJar(got.jar), jsonUrl, (ctx.nowSec ?? (() => Math.floor(Date.now() / 1000)))()).filter((c) => !INVALID_HEADER_VALUE_RE.test(c.value)));
  if (header === "") return "the person's browser has no reddit.com cookies";
  let signed: { status: number; text: string };
  try {
    signed = await getText(ctx, jsonUrl, header);
  } catch {
    // A failed request's error can carry a header value: never its words, a fixed line.
    return "the request with the person's cookies failed";
  }
  if (signed.status !== 200) return `Reddit refused the post JSON with the person's cookies too (${signed.status})`;
  return redditDocumentOf(parseJson(signed.text), post) ?? "Reddit's post JSON was not in the shape this reader knows";
}

export const redditReader: PostReader = {
  site: "Reddit",
  match: (url) => redditPostOf(url) !== undefined,
  async read(ctx: PostCtx, url: URL): Promise<WebDocument> {
    const post = redditPostOf(url)!;
    let why: string | undefined;
    if (ctx.signIn?.cookies !== undefined && ctx.signIn.cookieFetch !== undefined) {
      const r = await readSignedIn(ctx, post);
      if (typeof r !== "string") return r;
      why = r;
    }
    const res = await getText(ctx, `https://www.reddit.com/oembed?url=${encodeURIComponent(post.canonical)}`);
    if (res.status === 404) throw new MediaError("Reddit says this post does not exist, or it was removed or is in a private community");
    const body = parseJson(res.text);
    if (res.status !== 200 || !isObj(body)) throw new MediaError(`Reddit's public post answer (oEmbed) gave ${res.status} for this post`);
    const title = str(body["title"]) ?? "(no title)";
    const author = str(body["author_name"]);
    const html = str(body["html"]) ?? "";
    const links = [...html.matchAll(/<a\b[^>]*href="([^"]+)"/gi)].map((m) => convertHtmlDocument(`<a href="${m[1]}">x</a>`, new URL(post.canonical)).markdown.replace(/^\[x\]\((.*)\)$/, "$1"));
    const permalink = links[0] ?? post.canonical;
    const notes = ["Reddit gives a post's body, score and comments only to a signed-in reader (its post JSON answers 403 without one)", ...(why === undefined ? [] : [`the person's sign-in was not used: ${why}`])];
    const lines = [
      `# ${title}`,
      `Reddit post${author === undefined ? "" : ` by [u/${author}](https://www.reddit.com/user/${author}/)`} in [r/${post.community}](https://www.reddit.com/r/${post.community}/)\nAddress: ${permalink}`,
      "Reddit shows this post's text, score and comments only to a signed-in reader.",
      "## Comments\n\nReddit shows a post's comments only to a signed-in reader.",
    ];
    return {
      markdown: lines.join("\n\n") + "\n",
      facts: { kind: "post", site: "Reddit", title, images: 0, comments: { included: 0, replies: 0 }, transcript: false, notes },
    };
  },
};
