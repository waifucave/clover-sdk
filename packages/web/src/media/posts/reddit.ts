// Reddit: a post from Reddit's public oEmbed endpoint (`www.reddit.com/oembed`), the one public answer Reddit gives a
// reader without an account: the title, the author and the community. Reddit refuses its post JSON (`.json`, a 403
// "blocked by network security") and answers its post feed (`.rss`) with Not Found to a reader without an account,
// so the post's body, score and comments are not in what Reddit serves without a sign-in. A post's video (v.redd.it)
// goes through the host's video path, as for any Reddit address.
import { convertHtmlDocument } from "../../html.ts";
import { MediaError } from "../media.ts";
import type { WebDocument } from "../document.ts";
import { getText, isObj, parseJson, str, type PostCtx, type PostReader } from "./common.ts";

const HOSTS = new Set(["reddit.com", "www.reddit.com", "old.reddit.com", "new.reddit.com", "np.reddit.com", "m.reddit.com", "sh.reddit.com"]);
const POST_PATH = /^\/r\/([A-Za-z0-9_]{1,32})\/comments\/([a-z0-9]{1,12})(?:\/([^/?#]*))?/;

/** The post's address in Reddit's own form. */
export function redditPostOf(url: URL): { community: string; id: string; canonical: string } | undefined {
  if (!HOSTS.has(url.hostname.toLowerCase())) return undefined;
  const m = POST_PATH.exec(url.pathname);
  if (m === null) return undefined;
  return { community: m[1]!, id: m[2]!, canonical: `https://www.reddit.com/r/${m[1]}/comments/${m[2]}/${m[3] === undefined || m[3] === "" ? "" : `${m[3]}/`}` };
}

export const redditReader: PostReader = {
  site: "Reddit",
  match: (url) => redditPostOf(url) !== undefined,
  async read(ctx: PostCtx, url: URL): Promise<WebDocument> {
    const post = redditPostOf(url)!;
    const res = await getText(ctx, `https://www.reddit.com/oembed?url=${encodeURIComponent(post.canonical)}`);
    if (res.status === 404) throw new MediaError("Reddit says this post does not exist, or it was removed or is in a private community");
    const body = parseJson(res.text);
    if (res.status !== 200 || !isObj(body)) throw new MediaError(`Reddit's public post answer (oEmbed) gave ${res.status} for this post`);
    const title = str(body["title"]) ?? "(no title)";
    const author = str(body["author_name"]);
    const html = str(body["html"]) ?? "";
    const links = [...html.matchAll(/<a\b[^>]*href="([^"]+)"/gi)].map((m) => convertHtmlDocument(`<a href="${m[1]}">x</a>`, new URL(post.canonical)).markdown.replace(/^\[x\]\((.*)\)$/, "$1"));
    const permalink = links[0] ?? post.canonical;
    const notes = ["Reddit gives a post's body, score and comments only to a signed-in reader (its post JSON answers 403 without one)"];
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
