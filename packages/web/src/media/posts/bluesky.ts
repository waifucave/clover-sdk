// Bluesky: a post from its public AppView (`public.api.bsky.app`, `app.bsky.feed.getPostThread`), which answers
// without an account or key. One request gives the post, its parent, its quoted post, its full-size images, a video's
// playlist and the first page of replies with theirs.
import { MediaError } from "../media.ts";
import { quoteBlock, renderComments, type DocComment, type WebDocument } from "../document.ts";
import { arr, getText, isObj, num, parseJson, str, type PostCtx, type PostReader } from "./common.ts";

const API = "https://public.api.bsky.app/xrpc/app.bsky.feed.getPostThread";
const POST_PATH = /^\/profile\/([^/]+)\/post\/([a-z0-9]+)\/?$/i;

/** A post's text with its facets (links, mentions, tags) as markdown links. Facet offsets count UTF-8 bytes. */
export function blueskyText(record: Record<string, unknown>): string {
  const text = str(record["text"]) ?? "";
  const bytes = new TextEncoder().encode(text);
  const dec = new TextDecoder();
  const facets = arr(record["facets"])
    .filter(isObj)
    .map((f) => ({ start: num(isObj(f["index"]) ? f["index"]["byteStart"] : undefined), end: num(isObj(f["index"]) ? f["index"]["byteEnd"] : undefined), feature: arr(f["features"]).find(isObj) }))
    .filter((f): f is { start: number; end: number; feature: Record<string, unknown> } => f.start !== undefined && f.end !== undefined && f.feature !== undefined && f.start < f.end && f.end <= bytes.length)
    .sort((a, b) => a.start - b.start);
  let out = "";
  let at = 0;
  for (const f of facets) {
    if (f.start < at) continue; // overlapping: the first one wins
    out += dec.decode(bytes.subarray(at, f.start));
    const label = dec.decode(bytes.subarray(f.start, f.end));
    const type = str(f.feature["$type"]) ?? "";
    const target = type.endsWith("#link") ? str(f.feature["uri"])
      : type.endsWith("#mention") ? (str(f.feature["did"]) === undefined ? undefined : `https://bsky.app/profile/${str(f.feature["did"])}`)
      : type.endsWith("#tag") ? (str(f.feature["tag"]) === undefined ? undefined : `https://bsky.app/hashtag/${encodeURIComponent(str(f.feature["tag"])!)}`)
      : undefined;
    out += target === undefined ? label : `[${label}](${target})`;
    at = f.end;
  }
  return out + dec.decode(bytes.subarray(at));
}

const who = (author: unknown): string => {
  if (!isObj(author)) return "someone";
  const handle = str(author["handle"]);
  const name = str(author["displayName"]);
  return name !== undefined && handle !== undefined ? `${name} (@${handle})` : handle !== undefined ? `@${handle}` : name ?? "someone";
};

/** The bsky.app address of an `at://` post address, with the author's handle when it is known. */
function webAddress(uri: string, author: unknown): string {
  const m = /^at:\/\/([^/]+)\/app\.bsky\.feed\.post\/([^/]+)$/.exec(uri);
  if (m === null) return uri;
  return `https://bsky.app/profile/${(isObj(author) ? str(author["handle"]) : undefined) ?? m[1]}/post/${m[2]}`;
}

interface Media { lines: string[]; images: number; video?: string }

/** An embed view's media as markdown lines: images at full size, a video's playlist, a link card. */
function mediaOf(embed: unknown): Media {
  const out: Media = { lines: [], images: 0 };
  if (!isObj(embed)) return out;
  const type = str(embed["$type"]) ?? "";
  if (type.startsWith("app.bsky.embed.images")) {
    for (const im of arr(embed["images"]).filter(isObj)) {
      const src = str(im["fullsize"]) ?? str(im["thumb"]);
      if (src === undefined) continue;
      out.lines.push(`![${(str(im["alt"]) ?? "").replace(/[\]\n]/g, " ")}](${src})`);
      out.images++;
    }
  } else if (type.startsWith("app.bsky.embed.video")) {
    const playlist = str(embed["playlist"]);
    if (playlist !== undefined) {
      out.video = playlist;
      out.lines.push(`Video: ${playlist}${str(embed["alt"]) === undefined ? "" : ` (${str(embed["alt"])!.replace(/\n+/g, " ")})`}`);
    }
    const thumb = str(embed["thumbnail"]);
    if (thumb !== undefined) { out.lines.push(`![video thumbnail](${thumb})`); out.images++; }
  } else if (type.startsWith("app.bsky.embed.external")) {
    const ext = isObj(embed["external"]) ? embed["external"] : {};
    const uri = str(ext["uri"]);
    if (uri !== undefined) out.lines.push(`Link card: [${str(ext["title"]) ?? uri}](${uri})${str(ext["description"]) === undefined ? "" : `: ${str(ext["description"])!.replace(/\n+/g, " ")}`}`);
  } else if (type.startsWith("app.bsky.embed.recordWithMedia")) {
    return mediaOf(embed["media"]);
  }
  return out;
}

/** The quoted record of an embed view, as a quoted block. */
function quotedOf(embed: unknown): { markdown: string; images: number } | undefined {
  if (!isObj(embed)) return undefined;
  const type = str(embed["$type"]) ?? "";
  const holder = type.startsWith("app.bsky.embed.recordWithMedia") ? (isObj(embed["record"]) ? embed["record"]["record"] : undefined) : type.startsWith("app.bsky.embed.record") ? embed["record"] : undefined;
  if (!isObj(holder)) return undefined;
  const rtype = str(holder["$type"]) ?? "";
  if (rtype.endsWith("#viewNotFound")) return { markdown: "Quoting a post that no longer exists.", images: 0 };
  if (rtype.endsWith("#viewBlocked")) return { markdown: "Quoting a post whose author blocks readers from seeing it.", images: 0 };
  if (rtype.endsWith("#viewDetached")) return { markdown: "Quoting a post its author detached from this one.", images: 0 };
  if (!rtype.endsWith("#viewRecord") || !isObj(holder["value"])) return { markdown: `Quoting a ${rtype.replace(/^app\.bsky\./, "").replace(/#.*$/, "") || "record"}.`, images: 0 };
  const media = arr(holder["embeds"]).map(mediaOf);
  const body = [blueskyText(holder["value"]), ...media.flatMap((m) => m.lines)].filter((l) => l !== "").join("\n\n");
  const date = str(holder["value"]["createdAt"]);
  return { markdown: `Quoting **${who(holder["author"])}**${date === undefined ? "" : `, ${date}`} (${webAddress(str(holder["uri"]) ?? "", holder["author"])}):\n\n${quoteBlock(body)}`, images: media.reduce((n, m) => n + m.images, 0) };
}

function commentOf(node: unknown, depth: number): DocComment | undefined {
  if (!isObj(node) || !str(node["$type"])?.endsWith("#threadViewPost") || !isObj(node["post"])) return undefined;
  const post = node["post"];
  const record = isObj(post["record"]) ? post["record"] : {};
  const media = mediaOf(post["embed"]);
  const replies = depth > 0 ? arr(node["replies"]).map((r) => commentOf(r, depth - 1)).filter((c): c is DocComment => c !== undefined) : [];
  const date = str(record["createdAt"]);
  const score = num(post["likeCount"]);
  return {
    author: who(post["author"]),
    ...(date === undefined ? {} : { date }),
    ...(score === undefined ? {} : { score }),
    text: [blueskyText(record), ...media.lines].filter((l) => l !== "").join(" "),
    ...(replies.length > 0 ? { replies } : {}),
  };
}

export const blueskyReader: PostReader = {
  site: "Bluesky",
  match: (url) => (url.hostname === "bsky.app" || url.hostname === "www.bsky.app") && POST_PATH.test(url.pathname),
  async read(ctx: PostCtx, url: URL): Promise<WebDocument> {
    const [, actor, rkey] = POST_PATH.exec(url.pathname)!;
    const api = `${API}?uri=${encodeURIComponent(`at://${decodeURIComponent(actor!)}/app.bsky.feed.post/${rkey}`)}&depth=2&parentHeight=1`;
    const res = await getText(ctx, api);
    const body = parseJson(res.text);
    if (res.status === 400 && isObj(body) && body["error"] === "NotFound") throw new MediaError("Bluesky says this post does not exist (it may have been deleted)");
    if (res.status !== 200 || !isObj(body) || !isObj(body["thread"])) throw new MediaError(`Bluesky's public API answered ${res.status} for this post`);
    const thread = body["thread"];
    const ttype = str(thread["$type"]) ?? "";
    if (ttype.endsWith("#notFoundPost")) throw new MediaError("Bluesky says this post does not exist (it may have been deleted)");
    if (ttype.endsWith("#blockedPost")) throw new MediaError("Bluesky does not show this post: its author blocks readers from seeing it");
    if (!isObj(thread["post"])) throw new MediaError("Bluesky's answer held no post");
    const post = thread["post"];
    const record = isObj(post["record"]) ? post["record"] : {};
    const lines: string[] = [];
    let images = 0;
    const author = who(post["author"]);
    lines.push(`# Bluesky post by ${author}`);
    const counts = [["replies", post["replyCount"]], ["reposts", post["repostCount"]], ["quotes", post["quoteCount"]], ["likes", post["likeCount"]]]
      .filter(([, v]) => num(v) !== undefined).map(([k, v]) => `${num(v)!.toLocaleString("en-US")} ${k as string}`);
    lines.push([`Posted ${str(record["createdAt"]) ?? "(no date)"}`, ...counts].join(" · ") + `\nAddress: ${webAddress(str(post["uri"]) ?? "", post["author"])}`);
    const parent = thread["parent"];
    if (isObj(parent) && isObj(parent["post"])) {
      const p = parent["post"];
      const pmedia = mediaOf(p["embed"]);
      images += pmedia.images;
      const ptext = [blueskyText(isObj(p["record"]) ? p["record"] : {}), ...pmedia.lines].filter((l) => l !== "").join("\n\n");
      lines.push(`In reply to **${who(p["author"])}** (${webAddress(str(p["uri"]) ?? "", p["author"])}):\n\n${quoteBlock(ptext)}`);
    } else if (isObj(parent)) {
      lines.push("In reply to a post that is deleted or not shown.");
    }
    const text = blueskyText(record);
    if (text !== "") lines.push(text);
    const media = mediaOf(post["embed"]);
    images += media.images;
    if (media.lines.length > 0) lines.push(media.lines.join("\n\n"));
    const quoted = quotedOf(post["embed"]);
    if (quoted !== undefined) { images += quoted.images; lines.push(quoted.markdown); }
    const comments = arr(thread["replies"]).map((r) => commentOf(r, 1)).filter((c): c is DocComment => c !== undefined);
    const total = num(post["replyCount"]);
    const c = renderComments(comments, total);
    images += (c.markdown.match(/!\[[^\]]*\]\(https?:/g) ?? []).length;
    lines.push(c.markdown);
    return {
      markdown: lines.join("\n\n") + "\n",
      facts: {
        kind: "post", site: "Bluesky", title: `Bluesky post by ${author}`, images,
        comments: { included: c.included, replies: c.replies, ...(total === undefined ? {} : { total }) },
        transcript: false, ...(media.video === undefined ? {} : { video: webAddress(str(post["uri"]) ?? "", post["author"]) }), notes: [],
      },
    };
  },
};
