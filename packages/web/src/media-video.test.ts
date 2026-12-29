// The media entry's video half against a fake yt-dlp: the arguments it is given, the size check between the two runs,
// the sign-in seam, the download jobs. No network; the helper program is a test script run by this test's own runtime.
// Moved from MOSS's web plugin with the code. There the rows went through MOSS's WebFetch tool; here they call
// `viaYtDlp` and `viaWeChat`, which that tool calls, with a context built as the tool builds it. The rows about which
// addresses the tool routes where, and the tool's own sentences, stay MOSS's.
import { harness, isBun, type BunTestModule } from "./harness.test-support.ts";
import { expect } from "./expect.test-support.ts";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { mergeDomainLists } from "./domains.ts";
import {
  chooseVariant, describeSaved, extractVariants, settingsLine, type MediaVariant, isKnownVideoHost, isWeChatHost, JOB_RECORD_FILE, JobManager, MIN_FREE_BYTES, KNOWN_VIDEO_HOSTS, NOT_AVAILABLE_YET, notAvailableYet, pageShowsVideo,
  videoCapBytes, videoLimitBytes, videoDocument, viaWeChat, viaYtDlp, type CoreFetch, type MediaCtx, type MediaWords, type Programs, type SignInSeam, type VideoResult, type Wanted,
} from "./media/index.ts";
import { makeFake, type Fake, type FakeConfig } from "./media-fake-ytdlp.test-support.ts";
import { makeFakeFfmpeg } from "./media-fake-ffmpeg.test-support.ts";

// @ts-ignore -- `bun:test` has no types under the Node-only configs (the fence, this package's own tsconfig); it is imported only under Bun.
const { describe, test } = await harness(isBun ? ((await import("bun:test")) as unknown as BunTestModule) : undefined);

const MiB = 1024 * 1024;
const GiB = 1024 ** 3;
const YT = "https://www.youtube.com/watch?v=abc123";
const MOSS_WORDS: MediaWords = { app: "MOSS", limitPlace: "the plugin's settings (Largest video WebFetch saves)" };

const info = (over: Record<string, unknown> = {}) => ({
  _type: "video", id: "abc123", title: "A video", uploader: "Someone", extractor_key: "Youtube", duration: 125, width: 3840, height: 2160, fps: 60, ext: "webm",
  requested_formats: [{ filesize: 100 * MiB }, { filesize: 5 * MiB }], ...over,
});
const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];

interface Opts {
  free?: number;
  maxVideoMB?: unknown;
  env?: NodeJS.ProcessEnv;
  signIn?: SignInSeam;
  /** false: the host has no helper programs. */
  programs?: false;
  jobs?: ConstructorParameters<typeof JobManager>[0];
  words?: Partial<MediaWords>;
  fetch?: CoreFetch;
}
interface Env {
  root: string;
  /** The host's temp folder. */
  tmp: string;
  fake: Fake;
  jobs: JobManager;
  logged: string[];
  /** One WebFetch's video half, as a host calls it: the fake through this runtime, keyed on the address asked. */
  call(url?: string, want?: Wanted, signal?: AbortSignal): Promise<VideoResult>;
  /** The host process restarts: its jobs stop (their files stay) and a new manager takes over the same temp folder. */
  restart(more?: ConstructorParameters<typeof JobManager>[0]): Promise<void>;
}

function setup(cfg: FakeConfig, o: Opts = {}): Env {
  const root = mkdtempSync(join(tmpdir(), "web-extract-test-"));
  const tmp = join(root, "tmp");
  mkdirSync(tmp, { recursive: true });
  const fake = makeFake(join(root, "fake"), cfg);
  const logged: string[] = [];
  const progs = (): Programs => ({ ytDlp: fake.exe, jsRuntime: { kind: "deno", path: "/staged/deno" }, ffmpegDir: "/staged/ffmpeg" });
  const e: Env = {
    root, tmp, fake, logged,
    jobs: new JobManager({ pollMs: 20, log: (l) => logged.push(l), ...o.jobs }),
    call(url = YT, want = {}, signal = new AbortController().signal) {
      const limit = videoLimitBytes(o.maxVideoMB);
      const ctx: MediaCtx = {
        fetch: o.fetch ?? (async () => new Response("nope", { status: 404 })), signal, cancelled: () => signal.aborted, blocked: () => mergeDomainLists(),
        tmpDir: tmp, freeBytes: async () => o.free ?? 100 * GiB, askedUrl: url, videoCap: videoCapBytes(o.maxVideoMB), ...(limit === undefined ? {} : { videoLimit: limit }),
        written: new Set(), ...(o.words === undefined ? {} : { words: o.words }),
      };
      return viaYtDlp(ctx, url, want, {
        programs: o.programs === false ? () => undefined : progs, env: { ...fake.env, ...o.env }, interpreter: process.execPath, jobs: e.jobs,
        ...(o.signIn === undefined ? {} : { signIn: o.signIn }),
      });
    },
    async restart(more = {}) {
      await e.jobs.close();
      e.jobs = new JobManager({ pollMs: 20, log: (l) => logged.push(l), ...o.jobs, ...more });
    },
  };
  return e;
}
async function done(e: Env): Promise<void> {
  await e.jobs.close();
  rmSync(e.root, { recursive: true, force: true });
}
function row(name: string, cfg: FakeConfig, o: Opts, fn: (e: Env) => Promise<void>): void {
  test(name, async () => {
    const e = setup(cfg, o);
    try { await fn(e); } finally { await done(e); }
  });
}
async function refusal(p: Promise<unknown>): Promise<string> {
  try { await p; } catch (err) { return err instanceof Error ? err.message : String(err); }
  throw new Error("expected a refusal");
}
const said = (r: VideoResult): string => (r.kind === "stopped" || r.kind === "progress" ? r.text : r.kind === "saved" ? describeSaved(r.saved) : `(${r.kind})`);
const fileOf = (r: VideoResult): string => { if (r.kind !== "saved") throw new Error(`not saved: ${JSON.stringify(r)}`); return fileURLToPath(r.saved.link.uri); };
const jobFolders = (e: Env) => readdirSync(e.tmp).filter((n) => n.startsWith("job-"));

describe("the helper seam", () => {
  row("with no helper programs the answer is 'unavailable' and nothing runs", { info: info() }, { programs: false }, async (e) => {
    expect(await e.call()).toEqual({ kind: "unavailable" });
    expect(e.fake.runs()).toEqual([]);
  });
});

describe("a known video site", () => {
  row("is saved at the best quality by default: the full argument list of both runs", { info: info(), ext: "webm", fileBytes: 4096 }, {}, async (e) => {
    const r = await e.call();
    const runs = e.fake.runs();
    expect(runs).toHaveLength(2);
    const [asked, took] = runs;
    for (const run of [asked!, took!]) {
      const a = run.args;
      expect(a).toContain("--ignore-config");
      expect(a).toContain("--no-playlist");
      expect(flag(a, "-I")).toBe("1");
      expect(flag(a, "--match-filters")).toBe("!is_live");
      expect(flag(a, "--js-runtimes")).toBe("deno:/staged/deno");
      expect(flag(a, "--ffmpeg-location")).toBe("/staged/ffmpeg");
      expect(flag(a, "--downloader")).toBe("native");
      expect(flag(a, "--socket-timeout")).toBe("30");
      expect(flag(a, "--retries")).toBe("3");
      expect(flag(a, "--fragment-retries")).toBe("3");
      expect(flag(a, "-N")).toBe("4");
      // the best, with yt-dlp's own default sort: no limit of any kind
      expect(flag(a, "-f")).toBe("bv*+ba/b");
      expect(a).not.toContain("-S");
      expect(a.join(" ")).not.toMatch(/res:|height<=|1080|720/);
      expect(flag(a, "--merge-output-format")).toBe("mp4/mkv");
      // remux only, and nothing signed in
      expect(a).not.toContain("-x");
      expect(a.join(" ")).not.toMatch(/--recode|--embed|--cookies|--proxy|--audio-format/);
      expect(a.slice(-2)).toEqual(["--", YT]);
      expect(run.deno).toBe(join(e.tmp, "extract-cache", "deno"));
      expect(run.xdg).toBe(join(e.tmp, "extract-cache", "xdg"));
    }
    expect(asked!.args).toContain("-J");
    expect(took!.args).not.toContain("-J");
    expect(took!.args).toContain("--no-simulate");
    expect(flag(took!.args, "--print")).toBe("after_move:filepath");
    // the answer: a file in the temp folder, described, with the work folder gone
    const path = fileOf(r);
    expect(dirname(path)).toBe(e.tmp);
    expect(statSync(path).size).toBe(4096);
    expect(jobFolders(e)).toEqual([]);
    expect(r.kind === "saved" && [r.title, r.uploader, r.site]).toEqual(["A video", "Someone", "Youtube"]);
    expect(said(r)).toContain("2160p 60 fps");
    expect(said(r)).toContain("2:05 long");
  });

  test("the optional fields, one by one", async () => {
    const sortOf = async (want: Wanted) => {
      const e = setup({ info: info() });
      try {
        await e.call(YT, want);
        const a = e.fake.runs()[0]!.args;
        return { sort: a.includes("-S") ? flag(a, "-S") : undefined, merge: flag(a, "--merge-output-format"), f: flag(a, "-f") };
      } finally { await done(e); }
    };
    expect(await sortOf({ maxHeight: 720 })).toEqual({ sort: "res:720", merge: "mp4/mkv", f: "bv*+ba/b" });
    expect(await sortOf({ fps: 30 })).toEqual({ sort: "fps:30", merge: "mp4/mkv", f: "bv*+ba/b" });
    expect(await sortOf({ maxHeight: 1080, fps: 30 })).toEqual({ sort: "res:1080,fps:30", merge: "mp4/mkv", f: "bv*+ba/b" });
    expect(await sortOf({ container: "mkv" })).toEqual({ sort: undefined, merge: "mkv", f: "bv*+ba/b" });
    expect(await sortOf({ container: "webm", maxHeight: 480 })).toEqual({ sort: "res:480", merge: "webm", f: "bv*+ba/b" });
  });

  row("audio only takes the best audio as it is: no conversion, no merge, its format named", { info: info({ requested_formats: [{ filesize: 3 * MiB }], height: null, width: null, fps: null }), ext: "m4a", fileBytes: 900 }, {}, async (e) => {
    const r = await e.call(YT, { audioOnly: true });
    const a = e.fake.runs()[1]!.args;
    expect(flag(a, "-f")).toBe("ba/b");
    expect(a).toContain("-x");
    expect(flag(a, "--audio-format")).toBe("best");
    expect(a).not.toContain("--merge-output-format");
    expect(a).not.toContain("-S");
    expect(a.join(" ")).not.toMatch(/mp3|--recode|--audio-quality/);
    expect(r.kind === "saved" && r.saved.link.name.endsWith(".m4a")).toBe(true);
    expect(r.kind === "saved" && r.saved.link.mimeType).toBe("audio/mp4");
    expect(said(r)).toContain("audio/mp4");
  });

  row("a download that wouldn't fit is refused with its size and the free space, and nothing is downloaded", { info: info({ requested_formats: [{ filesize: 600 * MiB }, { filesize: 100 * MiB }] }) }, { free: 1 * GiB }, async (e) => {
    const r = await e.call();
    expect(said(r)).toContain("needs 1.4 GB (its parts and the merged file); 1.0 GB free on the disk");
    expect(said(r)).toContain("wasn't downloaded");
    expect(said(r)).toContain("lower maxHeight");
    expect(e.fake.runs()).toHaveLength(1); // only the `-J` run
    expect(jobFolders(e)).toEqual([]);
  });

  row("what fits is not refused, whatever its quality: a 1.5 GB 4K file with room for it", { info: info({ requested_formats: [{ filesize: 1500 * MiB }, { filesize: 20 * MiB }] }), fileBytes: 1000 }, { free: 10 * GiB }, async (e) => {
    expect((await e.call()).kind).toBe("saved");
    expect(e.fake.runs()).toHaveLength(2);
  });

  row("a video over 2 GiB is not refused for its size: there is no cap, and the quality is not lowered", { info: info({ requested_formats: [{ filesize: 3 * GiB }, { filesize: 10 * MiB }] }), fileBytes: 1000 }, {}, async (e) => {
    expect((await e.call()).kind).toBe("saved");
    expect(e.fake.downloads()[0]!.args).not.toContain("-S");
  });

  row("the maxVideoMB setting is the person's own limit, said in the host's words", { info: info({ requested_formats: [{ filesize: 300 * MiB }] }) }, { maxVideoMB: 100, words: MOSS_WORDS }, async (e) => {
    expect(said(await e.call())).toContain("over the 100.0 MB limit set in the plugin's settings (Largest video WebFetch saves), so it wasn't saved.");
    expect(e.fake.runs()).toHaveLength(1);
  });

  row("info with requested_formats null is one file, and it is saved", { info: info({ requested_formats: null, filesize: 5 * MiB }), fileBytes: 500 }, {}, async (e) => {
    expect((await e.call()).kind).toBe("saved");
  });

  test("an unset maxVideoMB holds nothing back", async () => {
    for (const unset of [undefined, 0]) {
      const e = setup({ info: info({ requested_formats: [{ filesize: 300 * MiB }] }), fileBytes: 500 }, { maxVideoMB: unset });
      try { expect((await e.call()).kind).toBe("saved"); } finally { await done(e); }
    }
  });

  row("a live stream is left out and said so", { infoSilentStderr: "[download] Live now does not pass filter (!is_live), skipping ..\n" }, {}, async (e) => {
    expect(said(await e.call())).toContain("live stream");
    expect(e.fake.runs()).toHaveLength(1);
  });

  row("a refusal that needs the person's sign-in is said plainly: no cookies are used, no second try", { infoExit: 1, infoStderr: "ERROR: [youtube] abc123: Sign in to confirm you're not a bot\n" }, {}, async (e) => {
    const text = said(await e.call());
    expect(text).toBe("www.youtube.com needs the person's sign-in for this video, and WebFetch can't use the person's sign-in for video sites yet.");
    const runs = e.fake.runs();
    expect(runs).toHaveLength(1);
    expect(runs[0]!.args.join(" ")).not.toMatch(/cookies|browser/);
  });

  row("the default seam speaks in the host's name", { infoExit: 1, infoStderr: "ERROR: Private video. Sign in\n" }, { words: MOSS_WORDS }, async (e) => {
    expect(said(await e.call())).toBe("www.youtube.com needs the person's sign-in for this video, and MOSS can't use the person's sign-in for video sites yet.");
    expect(notAvailableYet("MOSS").refusedText("x.example")).toBe("x.example needs the person's sign-in for this video, and MOSS can't use the person's sign-in for video sites yet.");
  });

  row("a sign-in seam that is not the default is the one asked for the refusal's words", { infoExit: 1, infoStderr: "ERROR: Private video. Sign in\n" }, { signIn: { ...NOT_AVAILABLE_YET, refusedText: (host) => `custom words for ${host}` } }, async (e) => {
    expect(said(await e.call())).toContain("custom words for www.youtube.com");
  });

  test("a removed video says so; DRM says so; a generic failure says what the tool said", async () => {
    for (const [stderr, words] of [["ERROR: Video unavailable\n", "isn't available"], ["ERROR: This video is DRM protected\n", "DRM-protected, which WebFetch can't save"], ["ERROR: HTTP Error 429: Too Many Requests\n", "usually temporary"], ["ERROR: weird breakage\n", "weird breakage"]] as const) {
      const e = setup({ infoExit: 1, infoStderr: stderr });
      try { expect(said(await e.call())).toContain(words); } finally { await done(e); }
    }
    const e = setup({ infoExit: 1, infoStderr: "ERROR: This video is DRM protected\n" }, { words: MOSS_WORDS });
    try { expect(said(await e.call())).toContain("it is DRM-protected, which MOSS can't save"); } finally { await done(e); }
  });

  row("Unsupported URL is not a video: the host falls back to the page", { infoExit: 1, infoStderr: "ERROR: Unsupported URL: https://www.youtube.com/nothing\n" }, {}, async (e) => {
    expect(await e.call("https://www.youtube.com/nothing")).toEqual({ kind: "not_video" });
    expect(e.fake.runs()).toHaveLength(1);
  });

  test("the proxy is passed on only when the environment has one", async () => {
    const withEnv = async (env: NodeJS.ProcessEnv) => {
      const e = setup({ info: info() }, { env });
      try {
        await e.call();
        return e.fake.runs().map((r) => (r.args.includes("--proxy") ? flag(r.args, "--proxy") : undefined));
      } finally { await done(e); }
    };
    expect(await withEnv({})).toEqual([undefined, undefined]);
    expect(await withEnv({ HTTPS_PROXY: "http://proxy.invalid:3128" })).toEqual(["http://proxy.invalid:3128", "http://proxy.invalid:3128"]);
    expect(await withEnv({ https_proxy: "http://lower.invalid:1" })).toEqual(["http://lower.invalid:1", "http://lower.invalid:1"]);
    expect(await withEnv({ HTTP_PROXY: "http://not-this.invalid:1" })).toEqual([undefined, undefined]);
  });

  row("a call that is cancelled leaves the download going: the tool is not tied to the call; closing the jobs stops the child it started", { info: info(), hangMs: 60_000 }, {}, async (e) => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const started = Date.now();
    expect(await refusal(e.call(YT, {}, ac.signal))).toBe("stopped");
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(e.jobs.jobs.size).toBe(1);
    const closing = Date.now();
    await e.jobs.close(); // stops the tool it started
    expect(Date.now() - closing).toBeLessThan(5_000);
    expect(e.fake.runs()).toHaveLength(1);
  });
});

describe("which addresses and pages the video tools are for", () => {
  test("the known list: each host and its sub-domains, nothing that only looks like one", () => {
    for (const h of ["youtube.com", "youtu.be", "tiktok.com", "instagram.com", "x.com", "twitter.com", "reddit.com", "v.redd.it", "vimeo.com", "twitch.tv", "dailymotion.com", "bsky.app", "streamable.com"]) expect(KNOWN_VIDEO_HOSTS).toContain(h);
    for (const h of ["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be", "vm.tiktok.com", "x.com", "mobile.twitter.com", "old.reddit.com", "v.redd.it", "player.vimeo.com", "clips.twitch.tv", "www.dailymotion.com", "bsky.app", "streamable.com"]) expect(isKnownVideoHost(h)).toBe(true);
    for (const h of ["notyoutube.com", "youtube.com.evil.example", "fox.com", "mix.com", "example.org", "twitch.tv.example"]) expect(isKnownVideoHost(h)).toBe(false);
    expect(isWeChatHost("weixin.qq.com")).toBe(true);
    expect(isWeChatHost("channels.weixin.qq.com")).toBe(true);
    expect(isWeChatHost("qq.com")).toBe(false);
  });

  test("page hints: a <video>, a known iframe, an .m3u8 or .mpd address; an article shows none", () => {
    expect(pageShowsVideo("<p>text</p><video src='/a'></video>")).toBe(true);
    expect(pageShowsVideo("<iframe width=1 src=\"https://www.youtube.com/embed/x\"></iframe>")).toBe(true);
    expect(pageShowsVideo("<iframe src='https://player.vimeo.com/video/1'></iframe>")).toBe(true);
    expect(pageShowsVideo("<script>var u='https://c.example/a/master.m3u8?t=1'</script>")).toBe(true);
    expect(pageShowsVideo("<link href=\"/a/manifest.mpd\">")).toBe(true);
    expect(pageShowsVideo("<p>text</p>", true)).toBe(true);
    expect(pageShowsVideo("<iframe src='https://ads.example/frame'></iframe><p>about the m3u8 format</p><a href='/guide.html'>mpd guide</a>")).toBe(false);
    expect(pageShowsVideo("<html><body><article><h1>News</h1><p>Long article text.</p><img src='/x.jpg'></article></body></html>")).toBe(false);
  });
});

describe("WeChat Channels", () => {
  const W = "https://weixin.qq.com/sph/abc";
  const wechatCtx = (tmp: string, fetch: CoreFetch, words?: Partial<MediaWords>): MediaCtx => ({
    fetch, signal: new AbortController().signal, cancelled: () => false, blocked: () => mergeDomainLists(), tmpDir: tmp, freeBytes: async () => 100 * GiB,
    videoCap: videoCapBytes(undefined), written: new Set(), ...(words === undefined ? {} : { words }),
  });

  test("says the site needs the person's sign-in and that it can't be used yet; nothing is fetched", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "web-wechat-test-"));
    try {
      const seen: string[] = [];
      const r = await viaWeChat(wechatCtx(tmp, async (url) => { seen.push(url); return new Response("", { status: 404 }); }), W, {});
      expect(said(r)).toContain("needs the person's signed-in yuanbao.tencent.com session");
      expect(said(r)).toContain("WebFetch can't use the person's sign-in for video sites yet");
      expect(seen).toEqual([]);
      const moss = await viaWeChat(wechatCtx(tmp, async () => new Response("", { status: 404 }), MOSS_WORDS), W, {});
      expect(said(moss)).toContain("MOSS can't use the person's sign-in for video sites yet");
      expect(readdirSync(tmp)).toEqual([]);
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  });

  test("with a session the seam gives, the engine's own resolver saves the video", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "web-wechat-test-"));
    try {
      const seam: SignInSeam = { ...NOT_AVAILABLE_YET, wechat: { hasConfigured: () => true, forget: () => {}, acquire: async () => ({ ok: true, cred: { header: "hy_token=t; hy_user=u", origin: "wechat_cookie" } }) } };
      const bodies: unknown[] = [];
      const table: Record<string, () => Response> = {
        "https://yuanbao.tencent.com/api/weixin/get_parse_result": () => new Response(JSON.stringify({ code: 0, msg: "success", data: { wx_export_id: "export/ABC", author: "Tester", desc: "A channel video", create_time: 1704067200 } })),
        "https://yuanbao.tencent.com/api/findergetobjecturl": () => new Response(JSON.stringify({ videoUrl: "https://finder.video.qq.com/x/stodownload?token=t" })),
        "https://finder.video.qq.com/x/stodownload?token=t": () => new Response(new Uint8Array(3000).fill(5), { headers: { "content-type": "video/mp4" } }),
      };
      const seen: { url: string; cookie: string | null; download: boolean }[] = [];
      const fetch: CoreFetch = async (url, init, opts) => {
        seen.push({ url, cookie: new Headers(init?.headers).get("cookie"), download: opts?.download === true });
        if (init?.body !== undefined) bodies.push(JSON.parse(String(init.body)));
        const make = table[url];
        return make === undefined ? new Response("nope", { status: 404 }) : make();
      };
      const post = await videoDocument(wechatCtx(tmp, fetch), W, { signIn: seam });
      expect(post && "markdown" in post && post.markdown).toContain("Author: Tester");
      expect(seen.map(s => s.url)).toEqual(["https://yuanbao.tencent.com/api/weixin/get_parse_result"]);
      expect(readdirSync(tmp)).toEqual([]);
      bodies.length = 0;
      const r = await viaWeChat(wechatCtx(tmp, fetch), W, { signIn: seam }, { maxHeight: 720, audioOnly: true });
      expect(r.kind).toBe("saved");
      // WeChat's resolver gives one file: the size cannot be chosen, and with no ffmpeg given the sound cannot be copied
      // out either; the full file is saved and the result names exactly those two.
      expect(r.kind === "saved" && r.settingsNotApplied).toBe("the size setting does not apply to this site; audio only could not be applied (no ffmpeg was given); the full file was saved");
      expect(r.kind === "saved" && [r.site, r.title]).toEqual(["WeChat Channels", "A channel video"]);
      expect(r.kind === "saved" && r.document?.markdown).toContain("Author: Tester");
      expect(r.kind === "saved" && r.document?.markdown).toContain("Posted: 2024-01-01");
      expect(r.kind === "saved" && r.document?.markdown).toContain("A channel video");
      expect(bodies[1]).toEqual({ exportId: "export/ABC" }); // the singular string, not a list
      expect(seen.at(-1)).toEqual({ url: "https://finder.video.qq.com/x/stodownload?token=t", cookie: null, download: true });
      expect(readdirSync(tmp).filter((n) => n.startsWith("wechat-"))).toEqual([]);
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  });
});

describe("WeChat Channels and the settings", () => {
  const W2 = "https://weixin.qq.com/sph/abc";
  const seam: SignInSeam = { ...NOT_AVAILABLE_YET, wechat: { hasConfigured: () => true, forget: () => {}, acquire: async () => ({ ok: true, cred: { header: "hy_token=t; hy_user=u", origin: "wechat_cookie" } }) } };
  const fetchOf = (): CoreFetch => async (url) => {
    const table: Record<string, () => Response> = {
      "https://yuanbao.tencent.com/api/weixin/get_parse_result": () => new Response(JSON.stringify({ code: 0, msg: "success", data: { wx_export_id: "export/ABC", author: "Tester", desc: "A channel video", create_time: 1704067200 } })),
      "https://yuanbao.tencent.com/api/findergetobjecturl": () => new Response(JSON.stringify({ videoUrl: "https://finder.video.qq.com/x/stodownload?token=t" })),
      "https://finder.video.qq.com/x/stodownload?token=t": () => new Response(new Uint8Array(3000).fill(5), { headers: { "content-type": "video/mp4" } }),
    };
    const make = table[url];
    return make === undefined ? new Response("nope", { status: 404 }) : make();
  };

  test("audio only: the one MP4's sound track is copied out with the host's ffmpeg (stream copy), the video file removed", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "web-wechat-test-"));
    const ff = makeFakeFfmpeg(join(tmp, "..", `${basename(tmp)}-ff`), { codec: "aac" });
    try {
      const ctx: MediaCtx = {
        fetch: fetchOf(), signal: new AbortController().signal, cancelled: () => false, blocked: () => mergeDomainLists(), tmpDir: tmp, freeBytes: async () => 100 * GiB,
        videoCap: videoCapBytes(undefined), written: new Set(),
      };
      const r = await viaWeChat(ctx, W2, { signIn: seam, programs: () => ({ ytDlp: "/none", jsRuntime: { kind: "deno", path: "/none" }, ffmpegDir: ff.dir }), interpreter: process.execPath, env: ff.env }, { audioOnly: true });
      expect(r.kind).toBe("saved");
      expect(r.kind === "saved" && [r.saved.kind, r.saved.type, r.saved.link.name.endsWith(".m4a"), r.site]).toEqual(["audio", "audio/mp4", true, "WeChat Channels"]);
      expect(r.kind === "saved" && "settingsNotApplied" in r).toBe(false);
      const args = ff.runs()[0]!;
      for (const x of ["-map", "0:a:0", "-vn", "-c:a", "copy"]) expect(args).toContain(x);
      expect(readdirSync(tmp).filter((n) => n.endsWith(".mp4"))).toEqual([]);
      expect(readdirSync(tmp).filter((n) => n.endsWith(".m4a"))).toHaveLength(1);
    } finally { rmSync(tmp, { recursive: true, force: true }); rmSync(ff.dir, { recursive: true, force: true }); }
  });

  test("a Channels video, and the copy of its sound track, are not saved where they would leave under 2 GB free", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "web-wechat-test-"));
    const ff = makeFakeFfmpeg(join(tmp, "..", `${basename(tmp)}-ff`), { codec: "aac" });
    const alive = setInterval(() => {}, 1_000); // the made-up body holds no socket, and Node leaves when nothing is held
    try {
      let free = MIN_FREE_BYTES + 2000;
      let body = (): BodyInit => new Uint8Array(3000);
      const fetch: CoreFetch = async (url, init, opts) => (opts?.download === true ? new Response(body(), { headers: { "content-type": "video/mp4", "content-length": "3000" } }) : fetchOf()(url, init, opts));
      const ctx: MediaCtx = {
        fetch, signal: new AbortController().signal, cancelled: () => false, blocked: () => mergeDomainLists(), tmpDir: tmp, freeBytes: async () => free,
        videoCap: videoCapBytes(undefined), written: new Set(),
      };
      const save = (want: Wanted = {}) => viaWeChat(ctx, W2, { signIn: seam, programs: () => ({ ytDlp: "/none", jsRuntime: { kind: "deno", path: "/none" }, ffmpegDir: ff.dir }), interpreter: process.execPath, env: ff.env }, want);
      expect(said(await save())).toBe("Failed to download media: the disk would have under 2.0 GB free after it");
      // The disk fills while the body comes.
      free = 100 * GiB;
      body = () => {
        let pulls = 0;
        return new ReadableStream<Uint8Array>({ pull(c) { if (pulls++ === 0) { c.enqueue(new Uint8Array(100)); return; } free = 1 * GiB; return new Promise(() => {}); } });
      };
      expect(said(await save())).toBe("the disk has under 2.0 GB free, so the download was stopped");
      expect(readdirSync(tmp)).toEqual([]);
      // Room for the video (the look before it), then none for the copy: the full file stays.
      let looks = 0;
      ctx.freeBytes = async () => (looks++ === 0 ? 100 * GiB : 1 * GiB);
      body = () => new Uint8Array(3000);
      const r = await save({ audioOnly: true });
      expect(r.kind === "saved" && r.settingsNotApplied).toBe("audio only could not be applied (the disk has under 2.0 GB free); the full file was saved");
      expect(ff.runs()).toEqual([]);
    } finally { clearInterval(alive); rmSync(tmp, { recursive: true, force: true }); rmSync(ff.dir, { recursive: true, force: true }); }
  });

  test("Channels downloads the offered version that fits both limits without conversion", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "web-wechat-test-"));
    try {
      const selected = "https://finder.video.qq.com/small.mp4";
      const downloads: string[] = [];
      const fetch: CoreFetch = async (url, init, opts) => {
        if (url.endsWith("/findergetobjecturl")) return Response.json({
          videoUrl: "https://finder.video.qq.com/original.mp4",
          variants: [
            { videoUrl: "https://finder.video.qq.com/fast.mp4", height: 720, fps: 60 },
            { videoUrl: selected, height: 720, fps: 30 },
          ],
        });
        if (url.endsWith(".mp4")) {
          downloads.push(url);
          return new Response(new Uint8Array(3000).fill(5), { headers: { "content-type": "video/mp4" } });
        }
        return fetchOf()(url, init, opts);
      };
      const ctx: MediaCtx = {
        fetch, signal: new AbortController().signal, cancelled: () => false, blocked: () => mergeDomainLists(), tmpDir: tmp,
        freeBytes: async () => 100 * GiB, videoCap: videoCapBytes(undefined), written: new Set(),
      };
      const r = await viaWeChat(ctx, W2, { signIn: seam }, { maxHeight: 720, fps: 30 });
      expect(downloads).toEqual([selected]);
      expect(r.kind).toBe("saved");
      expect(r.kind === "saved" && r.settingsNotApplied).toBeUndefined();
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  });

  test("the version seam: of several versions, the best at or under what was asked is taken (a made-up two-version answer: the site route gives one today)", () => {
    const two: MediaVariant[] = [{ url: "https://v.example/1080", height: 1080, fps: 60 }, { url: "https://v.example/720", height: 720, fps: 30 }];
    const options = extractVariants({ data: { variants: [
      { videoUrl: "https://finder.video.qq.com/a.mp4", height: 1080, fps: 60 },
      { videoUrl: "https://finder.video.qq.com/b.mp4", height: 720, fps: 30 },
    ] } });
    expect(chooseVariant(options, { maxHeight: 720, fps: 30 })?.variant.url).toBe("https://finder.video.qq.com/b.mp4");
    expect(chooseVariant(options, { maxHeight: 360 })?.applied.maxHeight).toBe(false);
    expect(chooseVariant(two, { maxHeight: 720 })).toEqual({ variant: two[1], applied: { maxHeight: true, fps: false } });
    expect(chooseVariant(two, { maxHeight: 2160, fps: 60 })).toEqual({ variant: two[0], applied: { maxHeight: true, fps: true } });
    expect(chooseVariant(two, { maxHeight: 360 })?.variant).toEqual(two[1]); // nothing at or under: the smallest there is
    expect(chooseVariant(two, {})).toEqual({ variant: two[0], applied: { maxHeight: false, fps: false } });
    // What the site gives today: one address, no height: nothing can be applied.
    expect(extractVariants({ videoUrl: "https://finder.video.qq.com/x/stodownload?token=t" })).toEqual([{ url: "https://finder.video.qq.com/x/stodownload?token=t" }]);
    expect(chooseVariant([{ url: "https://v.example/only" }], { maxHeight: 720 })?.applied).toEqual({ maxHeight: false, fps: false });
  });

  test("the settings line names only what was not applied", () => {
    expect(settingsLine({ size: true, frameRate: true })).toBe("the size and frame-rate settings do not apply to this site; the full file was saved");
    expect(settingsLine({ size: true, audioCopied: true })).toBe("the size setting does not apply to this site");
    expect(settingsLine({ audioWhy: "no ffmpeg was given" })).toBe("audio only could not be applied (no ffmpeg was given); the full file was saved");
    expect(settingsLine({})).toBeUndefined();
  });
});

describe("the person's sign-in: only after a refusal, through the host's seam", () => {
  /** A dummy cookie value: the rows look for it in every answer, log line and leftover file. */
  const DUMMY = "PROBE_COOKIE_dummy123";
  const JAR = `# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSID\t${DUMMY}\n`;
  /** A sign-in seam that counts what it is asked; `cookies` answers `answer`. */
  const seamOf = (answer: () => Promise<{ kind: "jar"; jar: string; browser?: string } | { kind: "stopped"; text: string }> = async () => ({ kind: "jar", jar: JAR })) => {
    const asked = { cookies: [] as string[], signIn: [] as string[] };
    const seam: SignInSeam = {
      ...NOT_AVAILABLE_YET,
      cookies: async (url) => { asked.cookies.push(url); return answer(); },
      signIn: async (url, browser) => { asked.signIn.push(browser === undefined ? url : `${url} in ${browser}`); return "opened the sign-in page: sign in there, then call WebFetch again"; },
    };
    return { seam, asked };
  };
  /** Every file left under the host's temp folder, and whether any holds the dummy value. */
  const leftovers = (e: Env): { jars: string[]; dummyOnDisk: boolean } => {
    const all: string[] = [];
    const walk = (d: string): void => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else all.push(p); } };
    walk(e.tmp);
    return { jars: all.filter((f) => /signin-|cookies\.txt/.test(f)), dummyOnDisk: all.some((f) => readFileSync(f, "utf8").includes(DUMMY)) };
  };

  test("a video that needs no sign-in never reaches the cookie step, and neither does a failure that a sign-in changes nothing about", async () => {
    for (const cfg of [{ info: info() }, { infoExit: 1, infoStderr: "ERROR: Video unavailable\n" }, { infoExit: 1, infoStderr: "ERROR: weird breakage\n" }, { infoExit: 1, infoStderr: "ERROR: This video is DRM protected\n" }] as FakeConfig[]) {
      const { seam, asked } = seamOf();
      const e = setup(cfg, { signIn: seam });
      try {
        await e.call();
        expect(asked).toEqual({ cookies: [], signIn: [] });
        // No cookie flag (a folder's own name may hold the word, so the flags are matched, not the text).
        expect(e.fake.runs().every((r) => !r.args.includes("--cookies") && !r.args.includes("--cookies-from-browser"))).toBe(true);
      } finally { await done(e); }
    }
  });

  test("refused for want of sign-in at the info run: asked once, retried with the one jar, which is gone after and never said or logged", async () => {
    const { seam, asked } = seamOf();
    const e = setup({ info: info(), needsCookie: { at: "info", value: DUMMY } }, { signIn: seam });
    try {
      const r = await e.call();
      expect(asked).toEqual({ cookies: [YT], signIn: [] });
      expect(r.kind).toBe("saved");
      const runs = e.fake.runs();
      expect(runs.map((x) => x.signedIn)).toEqual([false, true, true]);
      expect(runs[0]!.args).not.toContain("--cookies");
      const jarPath = flag(runs[1]!.args, "--cookies")!;
      expect(jarPath.startsWith(e.tmp)).toBe(true);
      expect(existsSync(dirname(jarPath))).toBe(false);
      expect(leftovers(e)).toEqual({ jars: [], dummyOnDisk: false });
      expect(JSON.stringify(r)).not.toContain(DUMMY);
      expect(e.logged.join("\n")).not.toContain(DUMMY);
      expect(readFileSync(join(e.root, "fake", "fake-ytdlp.log"), "utf8")).not.toContain(DUMMY);
    } finally { await done(e); }
  });

  test("refused at the download itself: asked once there, the download carried on with the jar, the jar gone after", async () => {
    const { seam, asked } = seamOf();
    const e = setup({ info: info(), needsCookie: { at: "download", value: DUMMY } }, { signIn: seam });
    try {
      const r = await e.call();
      expect(asked.cookies).toEqual([YT]);
      expect(r.kind).toBe("saved");
      const dls = e.fake.downloads();
      expect(dls.map((x) => x.signedIn)).toEqual([false, true]);
      expect(dls[1]!.args).toContain("--continue");
      expect(leftovers(e)).toEqual({ jars: [], dummyOnDisk: false });
      expect(JSON.stringify(r)).not.toContain(DUMMY);
    } finally { await done(e); }
  });

  test("still refused with the person's cookies: the site's sign-in page is opened and the answer says to call again; the jar is gone", async () => {
    const { seam, asked } = seamOf(async () => ({ kind: "jar", jar: JAR.replace(DUMMY, "not-the-one"), browser: "chrome" }));
    const e = setup({ info: info(), needsCookie: { at: "info", value: DUMMY } }, { signIn: seam });
    try {
      const r = await e.call();
      expect(asked).toEqual({ cookies: [YT], signIn: [`${YT} in chrome`] });
      expect(said(r)).toContain("sign in there, then call WebFetch again");
      expect(e.fake.runs()).toHaveLength(2);
      expect(leftovers(e).jars).toEqual([]);
    } finally { await done(e); }
  });

  const HELD_BACK = "ERROR: [youtube] abc123: Unable to download API page: HTTP Error 429: Too Many Requests\n";
  test("held back (429 at the page, 403 at the video): once more with the person's cookies, asked once, the jar gone after", async () => {
    for (const [at, stderr] of [["info", HELD_BACK], ["download", "ERROR: unable to download video data: HTTP Error 403: Forbidden\n"]] as const) {
      const { seam, asked } = seamOf();
      const e = setup({ info: info(), needsCookie: { at, value: DUMMY, stderr } }, { signIn: seam });
      try {
        const r = await e.call();
        expect(r.kind).toBe("saved");
        expect(asked).toEqual({ cookies: [YT], signIn: [] });
        expect(e.fake.runs().map((x) => x.signedIn)).toEqual(at === "info" ? [false, true, true] : [false, false, true]);
        expect(leftovers(e)).toEqual({ jars: [], dummyOnDisk: false });
        expect(JSON.stringify(r)).not.toContain(DUMMY);
      } finally { await done(e); }
    }
  });

  test("held back with the person's cookies too: no third try and no sign-in page, and the answer says both were tried", async () => {
    const { seam, asked } = seamOf();
    const e = setup({ infoExit: 1, infoStderr: HELD_BACK }, { signIn: seam });
    try {
      expect(said(await e.call())).toBe("www.youtube.com refused to hand over the media for now, with the person's sign-in too (usually temporary: try again in a few minutes)");
      expect(asked).toEqual({ cookies: [YT], signIn: [] });
      expect(e.fake.runs()).toHaveLength(2);
      expect(leftovers(e).jars).toEqual([]);
    } finally { await done(e); }
  });

  test("held back and the browser can't be read: the answer says both, in the seam's own line", async () => {
    const { seam } = seamOf(async () => ({ kind: "stopped", text: "Chrome's cookies weren't read: nobody answered the system's question in time." }));
    const e = setup({ infoExit: 1, infoStderr: HELD_BACK }, { signIn: seam });
    try {
      expect(said(await e.call())).toBe("www.youtube.com refused to hand over the media for now (usually temporary: try again in a few minutes). Chrome's cookies weren't read: nobody answered the system's question in time.");
      expect(e.fake.runs()).toHaveLength(1);
    } finally { await done(e); }
  });

  test("a stop of the download ends the wait for the cookies at once; their late answer is dropped and no jar is written", async () => {
    let release: (v: { kind: "jar"; jar: string }) => void = () => {};
    const held = new Promise<{ kind: "jar"; jar: string }>((r) => { release = r; });
    const { seam, asked } = seamOf(() => held);
    const e = setup({ info: info(), needsCookie: { at: "info", value: DUMMY } }, { signIn: seam });
    try {
      const ac = new AbortController();
      const call = e.call(YT, {}, ac.signal);
      while (asked.cookies.length === 0) await new Promise((r) => setTimeout(r, 10));
      ac.abort();
      expect(await refusal(call)).toBe("stopped");
      const started = Date.now();
      await e.jobs.close(); // the job is stopped while the cookies are still being waited for (close gives up after 5 s)
      expect(Date.now() - started).toBeLessThan(2_000);
      release({ kind: "jar", jar: JAR });
      await new Promise((r) => setTimeout(r, 50));
      expect(e.fake.runs()).toHaveLength(1);
      expect(leftovers(e)).toEqual({ jars: [], dummyOnDisk: false });
    } finally { await done(e); }
  });

  test("the seam's plain line is the answer when it has no cookies to give, and nothing is retried", async () => {
    const { seam } = seamOf(async () => ({ kind: "stopped", text: "Chrome on Windows locks its cookies to itself (app-bound encryption), so they can't be read" }));
    const e = setup({ info: info(), needsCookie: { at: "info", value: DUMMY } }, { signIn: seam });
    try {
      expect(said(await e.call())).toContain("app-bound encryption");
      expect(e.fake.runs()).toHaveLength(1);
      expect(leftovers(e).jars).toEqual([]);
    } finally { await done(e); }
  });
});

describe("download jobs: one per address and options, in the background", () => {
  const HOLD: FakeConfig = { fileBytes: 5000, partBytes: 1000, hold: true };
  const PLAN = info({ requested_formats: [{ filesize: 5000 }] });
  // A manager with a short wait: the rows that need a job still going. Rows that need it to be over use a long one.
  const quick = { waitMs: 250 };
  const patient = { waitMs: 60_000 };
  const AGAIN = "Call WebFetch again with the same URL and options to keep waiting; it does not restart or lower the quality.";
  /** Waits for a condition the fake or the job makes true (on a slow machine that takes longer, never a fixed time). */
  const until = async (what: string, ok: () => boolean) => {
    for (let i = 0; i < 1500; i++) { if (ok()) return; await new Promise((r) => setTimeout(r, 10)); }
    throw new Error(`gave up waiting for ${what}`);
  };
  const partOf = (e: Env) => { const [f] = jobFolders(e); return f === undefined ? undefined : join(e.tmp, f, "Some_title-abc123.mp4.part"); };
  const partIs = (e: Env, n: number) => () => { const p = partOf(e); return p !== undefined && existsSync(p) && statSync(p).size === n; };
  /** What a caller does: asks again until the file comes. */
  const askUntilSaved = async (e: Env, want: Wanted = {}) => {
    let r = await e.call(YT, want);
    for (let i = 0; i < 100 && r.kind === "progress"; i++) r = await e.call(YT, want);
    return r;
  };

  row("a second call attaches to the running job: one launch, no restart; the first says started, the second still downloading", { info: PLAN, ...HOLD }, { jobs: quick }, async (e) => {
    const r1 = await e.call();
    // Either honest first answer: a progress line had arrived inside the quick wait, or (a slow runner) none had yet and only the bytes so far (none) are said.
    expect(said(r1)).toMatch(/^Download started: (0 bytes so far\.|[\d.]+ (bytes|KB) of 4\.9 KB \(\d+%\))/);
    expect(said(r1)).toContain(AGAIN);
    await until("the partial file to reach 1000 bytes", partIs(e, 1000));
    const r2 = await e.call();
    expect(said(r2)).toMatch(/^Still downloading: 1000 bytes of 4\.9 KB \(20%\)/);
    expect(said(r2)).toContain(AGAIN);
    expect(e.fake.downloads()).toHaveLength(1);
    expect(e.fake.runs().filter((r) => r.args.includes("-J"))).toHaveLength(1);
    e.fake.set({ info: PLAN, fileBytes: 5000 }); // let it go
    const r3 = await askUntilSaved(e);
    expect(statSync(fileOf(r3)).size).toBe(5000);
    expect(e.fake.downloads()).toHaveLength(1);
    // Handed back: the job's folder is gone, the file is in the temp folder.
    expect(jobFolders(e)).toEqual([]);
    expect(readdirSync(e.tmp).some((n) => n.endsWith("Some_title-abc123.mp4"))).toBe(true);
  });

  row("another set of options is another job; the same address and options is the same one", { info: PLAN, ...HOLD }, { jobs: quick }, async (e) => {
    await e.call();
    await until("the first download to start", () => e.fake.downloads().length === 1);
    await e.call(YT, { maxHeight: 720 });
    await until("the second download to start", () => e.fake.downloads().length === 2);
    await e.call(YT, {}); // the first job again
    expect(e.jobs.jobs.size).toBe(2);
    expect(e.fake.downloads()).toHaveLength(2);
  });

  row("a restart of the host continues the partial file: the new run is given --continue and the .part grows from its old size", { info: PLAN, ...HOLD }, { jobs: quick }, async (e) => {
    expect(said(await e.call())).toStartWith("Download started");
    await until("the partial file to reach 1000 bytes", partIs(e, 1000));
    const part = partOf(e)!;
    await e.restart(patient); // the host goes: its tool stops, its files stay
    expect(existsSync(part)).toBe(true);
    e.fake.set({ info: PLAN, fileBytes: 5000 });
    const r = await e.call();
    expect(statSync(fileOf(r)).size).toBe(5000);
    expect(e.fake.downloads()).toHaveLength(2);
    expect(e.fake.downloads()[1]!.args).toContain("--continue");
    expect(e.fake.resumes()).toEqual([0, 1000]);
    expect(jobFolders(e)).toEqual([]);
  });

  row("after a host empties its temp folder the same call starts again from zero and says it started", { info: PLAN, ...HOLD }, { jobs: quick }, async (e) => {
    expect(said(await e.call())).toStartWith("Download started");
    await until("the partial file to reach 1000 bytes", partIs(e, 1000));
    await e.restart();
    for (const n of readdirSync(e.tmp)) rmSync(join(e.tmp, n), { recursive: true, force: true });
    const r = await e.call();
    expect(said(r)).toStartWith("Download started");
    await until("the new download to start", () => e.fake.resumes().length === 2);
    expect(e.fake.resumes()).toEqual([0, 0]); // no .part to carry on from
    expect(e.fake.downloads()).toHaveLength(2);
  });

  row("the progress answer carries the rate and the time left", { info: info({ requested_formats: [{ filesize: 60_000_000 }] }), fileBytes: 60_000_000, stepBytes: 100_000, stepMs: 40 }, { jobs: { waitMs: 400 } }, async (e) => {
    let text = "";
    for (let i = 0; i < 40 && !/\/s/.test(text); i++) text = said(await e.call());
    expect(text).toMatch(/^(Download started|Still downloading): [\d.]+ (KB|MB) of 57\.2 MB \(\d+%\), [\d.]+ (KB|MB)\/s, about (under a minute|\d+ minutes?) left\. /);
    expect(text).toContain("it does not restart or lower the quality");
  });

  test("the hour clean-up removes exactly what was recorded, after an lstat and never through a link, and leaves what nobody recorded, with a log line", async () => {
    let clock = 5_000_000;
    const e = setup({ info: PLAN, ...HOLD }, { jobs: { ...quick, now: () => clock } });
    const outside = join(e.root, "outside.txt");
    writeFileSync(outside, "not the job's");
    try {
      expect(said(await e.call())).toStartWith("Download started");
      await until("the partial file to reach 1000 bytes", partIs(e, 1000));
      const dir = join(e.tmp, jobFolders(e)[0]!);
      await until("the job to record the file", () => existsSync(join(dir, JOB_RECORD_FILE)));
      writeFileSync(join(dir, "someone-elses.txt"), "kept");
      clock += 30 * 60_000;
      await e.jobs.sweep(); // half an hour: still there
      expect(readdirSync(dir).sort()).toEqual([JOB_RECORD_FILE, "Some_title-abc123.mp4.part", "someone-elses.txt"]);
      // A recorded path that has become a link to a file outside the job: the link goes, never what it points at.
      const { symlinkSync } = await import("node:fs");
      const recorded = join(dir, "Some_title-abc123.mp4");
      symlinkSync(outside, recorded);
      clock += 31 * 60_000;
      await e.jobs.sweep(); // an hour with no call for the key
      expect(readdirSync(dir)).toEqual(["someone-elses.txt"]);
      expect(readFileSync(outside, "utf8")).toBe("not the job's");
      expect(e.logged.some((l) => l.includes("was left"))).toBe(true);
      expect(e.jobs.jobs.size).toBe(0);
    } finally { await done(e); }
  });

  row("a job that gets no new byte for the stall limit is ended with where it got to, and keeps its partial for the next call", { info: PLAN, fileBytes: 5000, partBytes: 100, hold: true }, { jobs: { ...patient, stallMs: 1500 } }, async (e) => {
    expect(said(await e.call())).toMatch(/^no new data came for \d+ seconds?, so the download was ended at \d+ bytes/);
    expect(jobFolders(e)).toHaveLength(1); // the partial stays
    e.fake.set({ info: PLAN, fileBytes: 5000 });
    const again = await e.call(); // the next call carries on from it
    expect(statSync(fileOf(again)).size).toBe(5000);
    expect(e.fake.downloads()[1]!.args).toContain("--continue");
    expect(e.fake.resumes().at(-1)).toBeGreaterThan(0);
    expect(jobFolders(e)).toEqual([]);
  });

  row("the disk is looked at before a byte is fetched: a download that can't fit starts nothing", { info: PLAN, ...HOLD }, { free: 100, jobs: patient }, async (e) => {
    expect(said(await e.call())).toContain("needs 4.9 KB; 100 bytes free on the disk");
    expect(e.fake.downloads()).toHaveLength(0);
    expect(jobFolders(e)).toEqual([]);
  });

  row("with no size given the download starts anyway, and a disk that fills says how far it got", { info: info({ requested_formats: [{}], filesize: null, filesize_approx: null }), dlExit: 1, dlStderr: "ERROR: unable to write data: [Errno 28] No space left on device\n" }, { jobs: patient }, async (e) => {
    expect(said(await e.call())).toContain("the disk filled up at 0 bytes, so the download stopped");
    expect(e.fake.downloads()).toHaveLength(1);
  });

  row("a video that would leave under 2 GB free is refused before its download starts", { info: PLAN, fileBytes: 5000 }, { free: MIN_FREE_BYTES + 4000, jobs: patient }, async (e) => {
    expect(said(await e.call())).toContain("needs 4.9 KB, and 2.0 GB to stay free; 2.0 GB free on the disk, so it wasn't downloaded.");
    expect(e.fake.downloads()).toHaveLength(0);
    expect(jobFolders(e)).toEqual([]);
  });

  row("a video of no known size is refused when under 2 GB is free", { info: info({ requested_formats: null }), fileBytes: 5000 }, { free: MIN_FREE_BYTES - 1, jobs: patient }, async (e) => {
    expect(said(await e.call())).toBe("the disk has under 2.0 GB free, so the video wasn't downloaded");
    expect(e.fake.downloads()).toHaveLength(0);
  });

  const filling: Opts = { jobs: patient };
  row("a video's download is stopped when the disk goes under 2 GB free, and the next call carries it on", { info: PLAN, ...HOLD }, filling, async (e) => {
    const call = e.call();
    await until("the partial file to reach 1000 bytes", partIs(e, 1000));
    filling.free = MIN_FREE_BYTES - 1;
    expect(said(await call)).toBe("the disk would have under 2.0 GB free, so the download was stopped at 1000 bytes of 4.9 KB");
    filling.free = 100 * GiB;
    e.fake.set({ info: PLAN, fileBytes: 5000 });
    expect(statSync(fileOf(await e.call())).size).toBe(5000);
    expect(e.fake.resumes()).toEqual([0, 1000]);
  });

  // The parts of a video and its sound, of no known size: the merged file will take as much again as the parts hold.
  row("a video in parts is stopped while the disk still has the room their merge would take", { info: info({ requested_formats: [{ format_id: "137" }, { format_id: "140" }] }), ...HOLD, ext: "f137.mp4" }, { free: MIN_FREE_BYTES + 500, jobs: patient }, async (e) => {
    expect(said(await e.call())).toBe("the disk would have under 2.0 GB free, so the download was stopped at 1000 bytes");
  });

  row("two calls that wait on one job: the first takes the file, the other is told so", { info: PLAN, ...HOLD }, { jobs: patient }, async (e) => {
    const first = e.call();
    await until("the partial file to reach 1000 bytes", partIs(e, 1000));
    const second = e.call();
    e.fake.set({ info: PLAN, fileBytes: 5000 });
    const both = await Promise.all([first, second]);
    expect(both.filter((r) => r.kind === "saved")).toHaveLength(1);
    expect(said(both.find((r) => r.kind !== "saved")!)).toContain("took the finished file");
  });
});
