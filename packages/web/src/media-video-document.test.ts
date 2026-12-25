// A video's page as a document: one yt-dlp info run, nothing downloaded; the transcript from the captions file.
// The fake yt-dlp prints a constructed info dict in yt-dlp's documented field names (yt-dlp itself is not run here).
import { harness, isBun, type BunTestModule } from "./harness.test-support.ts";
import { expect } from "./expect.test-support.ts";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeDomainLists } from "./domains.ts";
import { commentsOf, JobManager, pageDocument, videoCapBytes, videoDocument, viaYtDlp, vttText, YOUTUBE_COMMENT_ARGS, type CoreFetch, type MediaCtx, type WebDocument } from "./media/index.ts";
import { makeFake, type Fake, type FakeConfig } from "./media-fake-ytdlp.test-support.ts";

// @ts-ignore -- `bun:test` has no types under the Node-only configs (the fence, this package's own tsconfig); it is imported only under Bun.
const { describe, test } = await harness(isBun ? ((await import("bun:test")) as unknown as BunTestModule) : undefined);

const YT = "https://www.youtube.com/watch?v=abc123";
const VTT_URL = "https://captions.example/abc123.en.vtt";
const VTT = "WEBVTT\nKind: captions\n\n00:00:00.000 --> 00:00:02.000 align:start\nHello <c>and</c> welcome.\n\n00:00:02.000 --> 00:00:04.000\nHello <c>and</c> welcome.\nThis is the video.\n\nNOTE a note\n\n00:00:04.000 --> 00:00:05.000\nFish &amp; chips.\n";

const INFO = {
  _type: "video", id: "abc123", title: "A video", extractor_key: "Youtube", uploader: "Someone", uploader_url: "https://www.youtube.com/@someone",
  timestamp: 1_700_000_000, duration: 125, view_count: 12_345, like_count: 678, comment_count: 1234, webpage_url: YT, language: "en",
  thumbnail: "https://i.ytimg.com/vi/abc123/maxresdefault.jpg", description: "What the video is about.\nSecond line.",
  subtitles: { en: [{ ext: "json3", url: "https://captions.example/abc123.en.json3" }, { ext: "vtt", url: VTT_URL }] },
  automatic_captions: { en: [{ ext: "vtt", url: "https://captions.example/auto.vtt" }] },
  comments: [
    { id: "c1", parent: "root", author: "@first", text: "Great video", timestamp: 1_700_000_100, like_count: 50 },
    { id: "c2", parent: "root", author: "@second", text: "Second comment", like_count: 3, timestamp: 1_600_000_000, _time_text: "3 years ago" },
    { id: "r1", parent: "c1", author: "@someone", text: "Thanks!", like_count: 7 },
  ],
};

interface Env { root: string; fake: Fake; asked: string[]; doc(url?: string, more?: { comments?: boolean; transcript?: boolean; programs?: false }): Promise<WebDocument | { stopped: string } | undefined> }

function setup(cfg: FakeConfig, table: Record<string, () => Response> = { [VTT_URL]: () => new Response(VTT, { headers: { "content-type": "text/vtt" } }) }): Env {
  const root = mkdtempSync(join(tmpdir(), "web-videodoc-test-"));
  const tmp = join(root, "tmp");
  mkdirSync(tmp, { recursive: true });
  const fake = makeFake(join(root, "fake"), cfg);
  const asked: string[] = [];
  const fetch: CoreFetch = async (url) => { asked.push(url); const make = table[url]; return make === undefined ? new Response("nope", { status: 404 }) : make(); };
  return {
    root, fake, asked,
    doc(url = YT, more = {}) {
      const ctx: MediaCtx = { fetch, signal: new AbortController().signal, cancelled: () => false, blocked: () => mergeDomainLists(), tmpDir: tmp, freeBytes: async () => 1e12, videoCap: videoCapBytes(undefined), written: new Set() };
      return videoDocument(ctx, url, {
        programs: more.programs === false ? () => undefined : () => ({ ytDlp: fake.exe, jsRuntime: { kind: "deno", path: "/staged/deno" }, ffmpegDir: "/staged/ffmpeg" }),
        env: fake.env, interpreter: process.execPath,
        ...(more.comments === undefined ? {} : { comments: more.comments }), ...(more.transcript === undefined ? {} : { transcript: more.transcript }),
      });
    },
  };
}
function row(name: string, cfg: FakeConfig, fn: (e: Env) => Promise<void>, table?: Record<string, () => Response>): void {
  test(name, async () => {
    const e = setup(cfg, table);
    try { await fn(e); } finally { rmSync(e.root, { recursive: true, force: true }); }
  });
}
const docOf = (r: WebDocument | { stopped: string } | undefined): WebDocument => {
  if (r === undefined || "stopped" in r) throw new Error(`no document: ${JSON.stringify(r)}`);
  return r;
};

describe("a video's page as a document", () => {
  row("one info run, nothing downloaded: the title, uploader, date, counts, description, transcript and comments", { info: INFO }, async (e) => {
    const d = docOf(await e.doc());
    const runs = e.fake.runs();
    expect(runs).toHaveLength(1);
    const a = runs[0]!.args;
    expect(a).toContain("--skip-download");
    expect(a).toContain("-J");
    for (const x of YOUTUBE_COMMENT_ARGS) expect(a).toContain(x);
    expect(a.join(" ")).toContain("youtube:max_comments=all,100,all,5,2;comment_sort=top");
    expect(a.slice(-2)).toEqual(["--", YT]);
    expect(e.fake.downloads()).toEqual([]);
    expect(d.markdown).toContain("# A video");
    expect(d.markdown).toContain("Youtube video · by [Someone](https://www.youtube.com/@someone) · 2023-11-14T22:13:20.000Z · 2:05 · 12,345 views · 678 likes\nAddress: https://www.youtube.com/watch?v=abc123");
    expect(d.markdown).toContain("![thumbnail](https://i.ytimg.com/vi/abc123/maxresdefault.jpg)");
    expect(d.markdown).toContain("## Description\n\nWhat the video is about.\nSecond line.");
    expect(d.markdown).toContain("## Transcript (en, captions)\n\nHello and welcome.\nThis is the video.\nFish & chips.");
    // yt-dlp's comment_count (1,234 here) is how many it gathered once it gathers any, not the site's own count: no total.
    // YouTube's comment times are estimates: the site's words when yt-dlp kept them, else the day only.
    expect(d.markdown).toContain("## Comments (the first 2)\n\n- **@first** (2023-11-14, 50 likes): Great video\n  - **@someone** (7 likes): Thanks!\n- **@second** (3 years ago, 3 likes): Second comment");
    expect(d.facts).toEqual({ kind: "video", site: "Youtube", title: "A video", images: 1, comments: { included: 2, replies: 1 }, transcript: true, video: YT, notes: [] });
    expect(e.asked).toEqual([VTT_URL]); // the captions file only, never the video
  });

  row("another site: no comment arguments; automatic captions when there are no others; comments the site has but yt-dlp did not gather are said", { info: { ...INFO, extractor_key: "Vimeo", webpage_url: "https://vimeo.com/1", subtitles: {}, comments: undefined, automatic_captions: { en: [{ ext: "vtt", url: VTT_URL }] } } }, async (e) => {
    const d = docOf(await e.doc("https://vimeo.com/1"));
    expect(e.fake.runs()[0]!.args).not.toContain("--write-comments");
    expect(d.markdown).toContain("## Transcript (en, automatic captions)");
    expect(d.markdown).toContain("## Comments\n\nThe site counts 1,234 comments; yt-dlp gathered none of them for this site.");
    expect(d.facts.comments).toEqual({ included: 0, replies: 0, total: 1234 });
  });

  row("no captions: no transcript, and a note says so; comments and transcript can be left out", { info: { ...INFO, subtitles: {}, automatic_captions: {} } }, async (e) => {
    const d = docOf(await e.doc());
    expect(d.facts.transcript).toBe(false);
    expect(d.facts.notes).toEqual(["the video has no captions, so there is no transcript. Its sound can be saved with video {audioOnly: true}"]);
    const bare = docOf(await e.doc(YT, { comments: false, transcript: false }));
    expect(bare.markdown).not.toContain("## Comments");
    expect(bare.facts.comments).toBeUndefined();
    expect(e.fake.runs()[1]!.args).not.toContain("--write-comments");
  });

  row("a captions file the site refuses is a note, not a failure", { info: INFO }, async (e) => {
    const d = docOf(await e.doc());
    expect(d.facts.transcript).toBe(false);
    expect(d.facts.notes).toEqual(["the captions could not be read. Tried: the captions in en (the site answered 404); the automatic captions in en (the site answered 404). Its sound can be saved with video {audioOnly: true}"]);
  }, {});

  row("when gathering the comments fails, the video is read once more without them and the document says so", { info: { ...INFO, comments: undefined }, commentsStderr: "ERROR: [youtube] abc123: comments timed out\n" }, async (e) => {
    const d = docOf(await e.doc());
    const runs = e.fake.runs();
    expect(runs).toHaveLength(2);
    expect(runs[0]!.args).toContain("--write-comments");
    expect(runs[1]!.args).not.toContain("--write-comments");
    expect(d.markdown).toContain("## Description");
    expect(d.markdown).toContain("## Comments\n\nThe comments could not be gathered.");
    expect(d.facts.notes).toEqual(["the comments could not be gathered (yt-dlp said: ERROR: [youtube] abc123: comments timed out)"]);
    expect(d.facts.comments).toEqual({ included: 0, replies: 0, total: 1234 });
  });

  row("without helper programs there is no document and nothing runs", { info: INFO }, async (e) => {
    expect(await e.doc(YT, { programs: false })).toBeUndefined();
    expect(e.fake.runs()).toEqual([]);
  });

  row("yt-dlp's refusal is the answer", { infoExit: 1, infoStderr: "ERROR: [youtube] abc123: Video unavailable\n" }, async (e) => {
    expect(await e.doc()).toEqual({ stopped: "yt-dlp could not read this video: ERROR: [youtube] abc123: Video unavailable" });
  });

  row("an address that is no video is said so", { infoExit: 1, infoStderr: "ERROR: Unsupported URL: https://example.org/\n" }, async (e) => {
    expect(await e.doc("https://example.org/")).toEqual({ stopped: "yt-dlp does not read this address as a video" });
  });
});

describe("the chapters", () => {
  row("a video with chapters lists them with their times", { info: { ...INFO, chapters: [{ start_time: 0, end_time: 60, title: "Hello" }, { start_time: 3725, end_time: 3800, title: "The end" }, { start_time: 9 }] } }, async (e) => {
    expect(docOf(await e.doc()).markdown).toContain("## Chapters\n\n- 0:00 Hello\n- 1:02:05 The end\n\n## Transcript");
  });
});

describe("several addresses at once", () => {
  row("video documents and page documents read side by side: each its own, nothing left behind but the helpers' cache", { info: { ...INFO, webpage_url: undefined } }, async (e) => {
    const urls = ["https://www.youtube.com/watch?v=one", "https://www.youtube.com/watch?v=two", "https://www.youtube.com/watch?v=three"];
    const [[v1, v2, v3], [p1, p2]] = await Promise.all([
      Promise.all(urls.map((u) => e.doc(u))),
      Promise.all([pageDocument("<title>P1</title><img src='/a.png'>", "https://p1.example/x/"), pageDocument("<title>P2</title><img src='b.png'>", "https://p2.example/y/")]),
    ]);
    expect([v1, v2, v3].map((v) => docOf(v).facts.video)).toEqual(urls);
    expect([v1, v2, v3].every((v) => docOf(v).facts.transcript)).toBe(true);
    expect([p1!.facts.title, p2!.facts.title]).toEqual(["P1", "P2"]);
    expect(p1!.markdown).toContain("https://p1.example/a.png");
    expect(p2!.markdown).toContain("https://p2.example/y/b.png");
    expect(e.fake.runs()).toHaveLength(3);
    expect(readdirSync(join(e.root, "tmp"))).toEqual(["extract-cache"]);
  });
});

describe("the pieces", () => {
  test("captions text: timings, tags, notes and rolled-forward repeats removed", () => {
    expect(vttText(VTT)).toBe("Hello and welcome.\nThis is the video.\nFish & chips.");
  });

  test("comment times: exact where the site gives them, the day or the site's words where they are estimates", () => {
    const list = [{ id: "a", parent: "root", text: "x", timestamp: 1_700_000_100 }, { id: "b", parent: "root", text: "y", timestamp: 1_700_000_100, _time_text: "2 years ago" }];
    expect(commentsOf(list).map((c) => c.date)).toEqual(["2023-11-14T22:15:00.000Z", "2 years ago"]);
    expect(commentsOf(list, { estimatedTimes: true }).map((c) => c.date)).toEqual(["2023-11-14", "2 years ago"]);
  });

  test("comments: replies under their parent, a reply whose parent is not there left out", () => {
    const c = commentsOf([{ id: "a", parent: "root", text: "x" }, { id: "b", parent: "a", text: "y" }, { id: "c", parent: "gone", text: "z" }]);
    expect(c).toEqual([{ author: "someone", text: "x", replies: [{ author: "someone", text: "y" }] }]);
  });
});

describe("the file and the document from one yt-dlp read", () => {
  test("a download asked for its document reads the video once: one info run with the comment limits, one download; the document comes with the file", async () => {
    const root = mkdtempSync(join(tmpdir(), "web-videodoc-test-"));
    const tmp = join(root, "tmp");
    mkdirSync(tmp, { recursive: true });
    const fake = makeFake(join(root, "fake"), { info: { ...INFO, requested_formats: [{ filesize: 2000 }] }, fileBytes: 2000 });
    const jobs = new JobManager({ pollMs: 20, log: () => {} });
    try {
      const asked: string[] = [];
      const fetch: CoreFetch = async (url) => { asked.push(url); return url === VTT_URL ? new Response(VTT) : new Response("nope", { status: 404 }); };
      const ctx: MediaCtx = { fetch, signal: new AbortController().signal, cancelled: () => false, blocked: () => mergeDomainLists(), tmpDir: tmp, freeBytes: async () => 1e12, askedUrl: YT, videoCap: videoCapBytes(undefined), written: new Set() };
      const r = await viaYtDlp(ctx, YT, {}, {
        programs: () => ({ ytDlp: fake.exe, jsRuntime: { kind: "deno", path: "/staged/deno" }, ffmpegDir: "/staged/ffmpeg" }),
        env: fake.env, interpreter: process.execPath, jobs, document: {},
      });
      expect(r.kind).toBe("saved");
      const runs = fake.runs();
      expect(runs).toHaveLength(2);
      expect(runs.filter((x) => x.args.includes("-J"))).toHaveLength(1);
      for (const x of YOUTUBE_COMMENT_ARGS) expect(runs[0]!.args).toContain(x);
      expect(runs[1]!.args).not.toContain("--write-comments");
      const d = r.kind === "saved" ? r.document : undefined;
      expect(d?.markdown).toContain("## Description");
      expect(d?.markdown).toContain("## Transcript (en, captions)");
      expect(d?.markdown).toContain("## Comments (the first 2)");
      expect(asked).toEqual([VTT_URL]);
    } finally {
      await jobs.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
