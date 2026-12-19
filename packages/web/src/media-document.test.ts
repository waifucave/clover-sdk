// The media entry's documents: one address as one whole markdown document, images as addresses in it, nothing saved.
// No network: every site answer is a recorded one from `fixtures/posts/` (each file says where it came from).
import { harness, isBun, type BunTestModule } from "./harness.test-support.ts";
import { expect } from "./expect.test-support.ts";
import { convertFetchedHtml } from "./html.ts";
import { pageDocument, renderComments } from "./media/index.ts";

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
