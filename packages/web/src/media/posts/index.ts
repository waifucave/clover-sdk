// The post readers: one per site, each writing the same document shape. `readPost` picks the reader for an address,
// or answers `undefined` when no reader takes it (the host then reads the address as a page, or as a video). Which
// addresses go where is the host's routing; `isPostAddress` is the predicate it asks first.
import type { WebDocument } from "../document.ts";
import { checkAddress, MediaError } from "../media.ts";
import { blueskyReader } from "./bluesky.ts";
import { redditReader } from "./reddit.ts";
import { xReader } from "./x.ts";
import type { PostCtx, PostReader } from "./common.ts";

export { blueskyReader, blueskyText } from "./bluesky.ts";
export { xPostOf, xReader, xTimeOf } from "./x.ts";
export { redditPostOf, redditReader } from "./reddit.ts";
export { POST_ANSWER_MAX_BYTES, type PostCtx, type PostReader } from "./common.ts";

/** A WeChat public-account article (`mp.weixin.qq.com/s...`): a page, read with `pageDocument` (its pictures are in
 *  `data-src`, which the document reads). `isWeChatHost` takes this host too, as a sub-domain of weixin.qq.com, so a
 *  host asks this first and sends only the rest to the WeChat Channels resolver. */
export function isWeChatArticle(raw: string | URL): boolean {
  const url = parse(raw);
  return url !== undefined && url.hostname.toLowerCase() === "mp.weixin.qq.com" && /^\/s(\/|\?|$)/.test(url.pathname + (url.pathname === "/s" ? "?" : ""));
}

/** Every reader, in the order they are asked. */
export const POST_READERS: readonly PostReader[] = [blueskyReader, xReader, redditReader];

function parse(raw: string | URL): URL | undefined {
  try { return raw instanceof URL ? raw : new URL(raw); } catch { return undefined; }
}

/** The reader that takes this address, if any. */
export function postReaderFor(raw: string | URL): PostReader | undefined {
  const url = parse(raw);
  return url === undefined ? undefined : POST_READERS.find((r) => r.match(url));
}

/** Whether a reader takes this address (a post on a site the package reads). */
export function isPostAddress(raw: string | URL): boolean {
  return postReaderFor(raw) !== undefined;
}

/** The post at this address as a document, or `undefined` when no reader takes it. A refusal is a `MediaError` whose text goes to the model as it stands. */
export async function readPost(ctx: PostCtx, raw: string | URL): Promise<WebDocument | undefined> {
  const url = parse(raw);
  const reader = url === undefined ? undefined : POST_READERS.find((r) => r.match(url));
  if (reader === undefined) return undefined;
  // The address asked passes the same checks as the reader's own request, before it.
  const c = checkAddress(url!.href, url!.href, ctx.blocked(), ctx.words);
  if (!c.ok) throw new MediaError(`${url!.href} ${c.reason}`);
  return reader.read(ctx, c.url);
}
