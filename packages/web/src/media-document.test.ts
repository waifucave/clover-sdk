// The media entry's documents: one address as one whole markdown document, images as addresses in it, nothing saved.
// No network: every site answer is a recorded one from `fixtures/posts/` (each file says where it came from).
import { harness, isBun, type BunTestModule } from "./harness.test-support.ts";
import { expect } from "./expect.test-support.ts";
import { readFileSync } from "node:fs";
import { convertFetchedHtml } from "./html.ts";
import { blueskyText, isPostAddress, pageDocument, readPost, renderComments, type CoreFetch, type PostCtx } from "./media/index.ts";

// @ts-ignore -- `bun:test` has no types under the Node-only configs (the fence, this package's own tsconfig); it is imported only under Bun.
const { describe, test } = await harness(isBun ? ((await import("bun:test")) as unknown as BunTestModule) : undefined);

describe("a page as a document", () => {
  // The shape a WeChat public-account article uses for its pictures (a placeholder `src`, the real one in `data-src`),
  // and the shapes other lazy loaders and responsive images use. Constructed, not recorded.
  const PAGE = `<html><head><title>An article</title></head><body><div id="js_content">
    <p>First paragraph with <a href="/next">a relative link</a> and <a href="https://other.example/x">an absolute one</a>.</p>
    <img data-src="https://mmbiz.qpic.cn/mmbiz_jpg/abc/640?wx_fmt=jpeg" src="data:image/svg+xml,%3Csvg%3E%3C/svg%3E" alt="lazy">
    <img src="/img/small.jpg" srcset="/img/small.jpg 480w, /img/large.jpg 1600w, /img/mid.jpg 800w" alt="responsive">
    <img data-original="//cdn.example/orig.png" alt="protocol-relative">
    <img src="pic.gif" alt="plain">
    <img src="data:image/gif;base64,R0lGOD" alt="only a placeholder">
  </div></body></html>`;

  test("images are written at their real absolute addresses, links absolute, nothing saved; the title is read", async () => {
    const d = await pageDocument(PAGE, "https://news.example/2026/a/story.html");
    expect(d.markdown).toContain("![lazy](https://mmbiz.qpic.cn/mmbiz_jpg/abc/640?wx_fmt=jpeg)");
    expect(d.markdown).toContain("![responsive](https://news.example/img/large.jpg)");
    expect(d.markdown).toContain("![protocol-relative](https://cdn.example/orig.png)");
    expect(d.markdown).toContain("![plain](https://news.example/2026/a/pic.gif)");
    expect(d.markdown).toContain("![only a placeholder]()");
    expect(d.markdown).not.toContain("data:image");
    expect(d.markdown).toContain("[a relative link](https://news.example/next)");
    expect(d.markdown).toContain("[an absolute one](https://other.example/x)");
    expect(d.facts).toEqual({ kind: "page", title: "An article", images: 4, transcript: false, notes: [] });
  });

  test("the root entry's conversion is unchanged: images and links as the page wrote them", async () => {
    const text = await convertFetchedHtml(PAGE);
    expect(text).toContain("![lazy](data:image/svg+xml,%3Csvg%3E%3C/svg%3E)");
    expect(text).toContain("[a relative link](/next)");
  });

  test("the whole page: nothing is cut at the root entry's 1 MiB", async () => {
    const big = `<p>${"word ".repeat(300_000)}</p><p>THE END</p>`;
    const d = await pageDocument(big, "https://big.example/");
    expect(d.markdown).toContain("THE END");
    expect(d.facts.cut).toBeUndefined();
  });
});

describe("the comments section", () => {
  test("says how many of how many, each comment with its replies one level in", () => {
    const r = renderComments([{ author: "a", date: "2026-01-02", score: 1200, text: "top", replies: [{ author: "b", text: "reply" }] }, { author: "c", text: "two\nlines" }], 12431);
    expect(r.markdown).toBe("## Comments (2 of 12,431)\n\n- **a** (2026-01-02, 1,200 likes): top\n  - **b**: reply\n- **c**: two\n  lines");
    expect([r.included, r.replies]).toEqual([2, 1]);
  });

  test("at most 100 top-level comments", () => {
    const many = Array.from({ length: 150 }, (_, i) => ({ author: `u${i}`, text: "x" }));
    const r = renderComments(many, 150);
    expect(r.included).toBe(100);
    expect(r.markdown.startsWith("## Comments (100 of 150)")).toBe(true);
  });
});

/** A recorded answer from `fixtures/posts/`: its `_note` says where it came from and how it was trimmed. */
const recorded = (name: string): { status: number; body: string } => {
  const j = JSON.parse(readFileSync(new URL(`./fixtures/posts/${name}`, import.meta.url), "utf8")) as Record<string, unknown>;
  if ("status" in j) return { status: j["status"] as number, body: typeof j["body"] === "string" ? j["body"] : JSON.stringify(j["body"]) };
  const { _note, ...rest } = j;
  void _note;
  return { status: 200, body: JSON.stringify(rest) };
};
/** A context whose fetch answers from a table of recorded answers, keyed by the address asked; anything else is a 404. */
function ctxOf(table: Record<string, { status: number; body: string; type?: string }>): { ctx: PostCtx; asked: string[] } {
  const asked: string[] = [];
  const fetch: CoreFetch = async (url) => {
    asked.push(url);
    const r = table[url];
    return r === undefined ? new Response("not in the table", { status: 404 }) : new Response(r.body, { status: r.status, headers: { "content-type": r.type ?? "application/json" } });
  };
  return { ctx: { fetch, signal: new AbortController().signal, blocked: () => [] }, asked };
}
const thread = (actor: string, rkey: string): string =>
  `https://public.api.bsky.app/xrpc/app.bsky.feed.getPostThread?uri=${encodeURIComponent(`at://${actor}/app.bsky.feed.post/${rkey}`)}&depth=2&parentHeight=1`;

describe("Bluesky posts", () => {
  test("which addresses are Bluesky posts", () => {
    expect(isPostAddress("https://bsky.app/profile/bsky.app/post/3n2m24be4e223")).toBe(true);
    expect(isPostAddress("https://bsky.app/profile/did:plc:z72i7hdynmk6r22z27h6tvur/post/3n2m24be4e223")).toBe(true);
    expect(isPostAddress("https://bsky.app/profile/bsky.app")).toBe(false);
    expect(isPostAddress("https://notbsky.app/profile/bsky.app/post/3n2m24be4e223")).toBe(false);
  });

  test("a reply with a link: the parent quoted, the link facet on exactly its text (UTF-8 offsets), the comments counted", async () => {
    const { ctx, asked } = ctxOf({ [thread("bsky.app", "3l6ovfftinx2m")]: recorded("bluesky-reply-with-link.json") });
    const d = (await readPost(ctx, "https://bsky.app/profile/bsky.app/post/3l6ovfftinx2m"))!;
    expect(asked).toHaveLength(1);
    expect(d.markdown).toContain("# Bluesky post by Bluesky (@bsky.app)");
    expect(d.markdown).toContain("Posted 2024-10-17T07:07:26.071Z · 63 replies · 283 reposts · 41 quotes · 3,246 likes");
    expect(d.markdown).toContain("In reply to **Bluesky (@bsky.app)** (https://bsky.app/profile/bsky.app/post/3l6oveex3ii2l):");
    expect(d.markdown).toContain("> 👋  Bluesky is an open social network");
    expect(d.markdown).toContain("[bsky.app/feeds](https://bsky.app/feeds)");
    expect(d.markdown).toContain("## Comments (3 of 63)");
    expect(d.facts.kind).toBe("post");
    expect(d.facts.comments?.included).toBe(3);
    expect(d.facts.comments?.total).toBe(63);
  });

  test("UTF-8 facet offsets land on the right characters after an emoji", () => {
    const text = "👋 see example.com now";
    const start = new TextEncoder().encode("👋 see ").length;
    const out = blueskyText({ text, facets: [{ index: { byteStart: start, byteEnd: start + "example.com".length }, features: [{ $type: "app.bsky.richtext.facet#link", uri: "https://example.com/" }] }] });
    expect(out).toBe("👋 see [example.com](https://example.com/) now");
  });

  test("a post with an image: the full-size address in the markdown, nothing fetched for it", async () => {
    const { ctx, asked } = ctxOf({ [thread("bsky.app", "3n2m24be4e223")]: recorded("bluesky-images.json") });
    const d = (await readPost(ctx, "https://bsky.app/profile/bsky.app/post/3n2m24be4e223"))!;
    expect(d.markdown).toContain("![Graphic showing the Germ DM button at the top of a Bluesky profile.](https://cdn.bsky.app/img/feed_fullsize/plain/did:plc:z72i7hdynmk6r22z27h6tvur/bafkreiau3zyexluy3ri4q4az2fiiagzsmn5x4drfv2pttv7z4bzxd7nopu)");
    expect(d.markdown).toContain("(https://bsky.app/profile/did:plc:4yvwfwxfz5sney4twepuzdu7)"); // a mention facet
    expect(d.facts.images).toBeGreaterThan(0);
    expect(asked).toHaveLength(1);
  });

  test("a post quoting another: the quoted post's author, date and text in a quote block", async () => {
    const { ctx } = ctxOf({ [thread("bsky.app", "3n4uxvt5rns2s")]: recorded("bluesky-quote.json") });
    const d = (await readPost(ctx, "https://bsky.app/profile/bsky.app/post/3n4uxvt5rns2s"))!;
    expect(d.markdown).toContain("Post editing is now available to all users!");
    expect(d.markdown).toContain("Quoting **Bluesky (@bsky.app)**, 2026-12-15T17:01:04.314Z (https://bsky.app/profile/bsky.app/post/3n4pwhcnzok2b):");
    expect(d.markdown).toContain("> Post editing is here in beta!");
    expect(d.markdown).toContain("> Video: https://video.bsky.app/watch/"); // the quoted post's own video, as an address
    expect(d.facts.video).toBeUndefined(); // the post itself holds none
  });

  test("a post with a video: its playlist is the video address for the host to save", async () => {
    const { ctx } = ctxOf({ [thread("bsky.app", "3n4pwhcnzok2b")]: recorded("bluesky-video.json") });
    const d = (await readPost(ctx, "https://bsky.app/profile/bsky.app/post/3n4pwhcnzok2b"))!;
    expect(d.facts.video).toBe("https://video.bsky.app/watch/did%3Aplc%3Az72i7hdynmk6r22z27h6tvur/bafkreihebihyhaivkhrvdkqrkpdvqsbjw5z5slso4mgrmxbihgnzby463m/playlist.m3u8");
    expect(d.markdown).toContain(`Video: ${d.facts.video}`);
    expect(d.facts.comments?.total).toBe(1021);
    expect(d.facts.comments?.replies).toBeGreaterThan(0); // replies to the comments, one level in
  });

  test("a post that does not exist is said so", async () => {
    const { ctx } = ctxOf({ [thread("bsky.app", "3aaaaaaaaaaaa")]: recorded("bluesky-not-found.json") });
    let said = "";
    try { await readPost(ctx, "https://bsky.app/profile/bsky.app/post/3aaaaaaaaaaaa"); } catch (e) { said = (e as Error).message; }
    expect(said).toBe("Bluesky says this post does not exist (it may have been deleted)");
  });

  test("the API address is checked against the blocked domains before any request", async () => {
    const { ctx, asked } = ctxOf({});
    let said = "";
    try { await readPost({ ...ctx, blocked: () => ["bsky.app"] }, "https://bsky.app/profile/bsky.app/post/3n2m24be4e223"); } catch (e) { said = (e as Error).message; }
    expect(said).toContain("is on the list of domains WebFetch never fetches (public.api.bsky.app)");
    expect(asked).toEqual([]);
  });
});
