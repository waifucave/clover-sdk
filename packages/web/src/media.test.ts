// The media entry's saves: addresses and pages saved as files through a fake fetch, in a temp folder of the test's own.
// Moved from MOSS's web plugin with the code. There the rows went through MOSS's WebFetch tool; here they call the
// functions that tool calls (`saveResponse`, `viaDirect`, `findMedia`/`planPageMedia`/`savePageMedia`) with a context
// built as the tool builds it. The rows that only check the tool's own sentences stay MOSS's.
import { harness, isBun, type BunTestModule } from "./harness.test-support.ts";
import { expect } from "./expect.test-support.ts";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { basename, join } from "node:path";
import { makeFakeFfmpeg } from "./media-fake-ffmpeg.test-support.ts";
import { mergeDomainLists } from "./domains.ts";
import {
  checkAddress, describeSaved, fileDuration, findMedia, pageTitle, pickVariant, IMAGE_MAX_BYTES, JOB_RECORD_FILE, MIN_FREE_BYTES, JobManager, MediaError, planPageMedia, saveResponse, savePageMedia,
  videoCapBytes, videoLimitBytes, viaDirect, directFetch, jobHash, type CoreFetch, type MediaCtx, type MediaWords, type Saved, type VideoResult,
} from "./media/index.ts";

// @ts-ignore -- `bun:test` has no types under the Node-only configs (the fence, this package's own tsconfig); it is imported only under Bun.
const { describe, test } = await harness(isBun ? ((await import("bun:test")) as unknown as BunTestModule) : undefined);

const GiB = 1024 ** 3;
const MOSS_WORDS: MediaWords = { app: "MOSS", limitPlace: "the plugin's settings (Largest video WebFetch saves)" };

const bytes = (n: number, v = 7) => new Uint8Array(n).fill(v);
const ok = (body: BodyInit | Buffer | null, type: string, extra: Record<string, string> = {}) => new Response(Buffer.isBuffer(body) ? new Uint8Array(body) : body, { headers: { "content-type": type, ...extra } });
const html = (head: string, body = "<p>the post</p>") => `<html><head><title>Post</title>${head}</head><body>${body}</body></html>`;

interface Call { url: string; download: boolean }
interface Env {
  dir: string;
  calls: Call[];
  jobs: JobManager;
  ctx: MediaCtx;
  files(): string[];
}
interface Setup {
  table?: Record<string, () => Response>;
  fetch?: CoreFetch;
  free?: number;
  maxVideoMB?: unknown;
  blocked?: string[];
  jobs?: ConstructorParameters<typeof JobManager>[0];
  signal?: AbortSignal;
  words?: Partial<MediaWords>;
}

/** The context a host builds for one call (as MOSS's WebFetch does), over a fake fetch of a table of address -> answer. */
function setup(o: Setup = {}): Env {
  const dir = mkdtempSync(join(tmpdir(), "web-media-test-"));
  const calls: Call[] = [];
  const fetch: CoreFetch = o.fetch ?? (async (url, _init, opts) => {
    calls.push({ url, download: opts?.download === true });
    const make = o.table?.[url];
    return make === undefined ? new Response("nope", { status: 404, statusText: "Not Found" }) : make();
  });
  const jobs = new JobManager({ pollMs: 20, log: () => {}, ...o.jobs });
  const limit = videoLimitBytes(o.maxVideoMB);
  const ctx: MediaCtx = {
    fetch, signal: o.signal ?? new AbortController().signal, cancelled: () => o.signal?.aborted === true, blocked: () => mergeDomainLists(o.blocked),
    tmpDir: dir, freeBytes: async () => o.free ?? 100 * GiB, videoCap: videoCapBytes(o.maxVideoMB), ...(limit === undefined ? {} : { videoLimit: limit }),
    written: new Set(), ...(o.words === undefined ? {} : { words: o.words }),
  };
  return { dir, calls, jobs, ctx, files: () => readdirSync(dir) };
}
async function done(e: Env): Promise<void> {
  await e.jobs.close();
  rmSync(e.dir, { recursive: true, force: true });
}
/** A row with its own folder and job manager, both gone after it. */
function row(name: string, o: Setup | (() => Setup), fn: (e: Env) => Promise<void>): void {
  test(name, async () => {
    const e = setup(typeof o === "function" ? o() : o);
    try { await fn(e); } finally { await done(e); }
  });
}

/** An address saved the way a host saves a direct image or HLS address: fetched with `download: true`, then saved. */
async function saveAddress(e: Env, url: string): Promise<Saved> {
  return saveResponse(e.ctx, await e.ctx.fetch(url, { method: "GET", redirect: "follow", signal: e.ctx.signal, headers: { accept: "*/*" } }, { download: true }), url, "any");
}
async function refusal(p: Promise<unknown>): Promise<string> {
  try { await p; } catch (err) { return err instanceof Error ? err.message : String(err); }
  throw new Error("expected a refusal");
}
const direct = (e: Env, url: string, knownSize?: number, type = "video/mp4"): Promise<VideoResult> =>
  viaDirect(e.ctx, url, { kind: type.startsWith("audio/") ? "audio" : "video", type }, knownSize, { jobs: e.jobs });
const savedOf = (r: VideoResult): Saved => { if (r.kind !== "saved") throw new Error(`not saved: ${JSON.stringify(r)}`); return r.saved; };
const stoppedText = (r: VideoResult): string => (r.kind === "stopped" ? r.text : `(${r.kind})`);
/** A body that delivers `first` and then breaks, as a dropped connection does. */
const brokenAfter = (first: Uint8Array) => {
  let sent = false;
  return new ReadableStream<Uint8Array>({ pull(c) { if (!sent) { sent = true; c.enqueue(first); return; } c.error(new Error("connection reset")); } });
};
const pathOf = (l: { uri?: string }) => fileURLToPath(l.uri!);

// A small MP4: ftyp, then moov (mvhd: timescale 1000, 10000 units = 10 s) and mdat in either order.
const box = (type: string, ...payload: Uint8Array[]) => {
  const len = payload.reduce((n, p) => n + p.length, 0);
  const b = Buffer.alloc(8 + len);
  b.writeUInt32BE(8 + len, 0);
  b.write(type, 4, "latin1");
  let at = 8;
  for (const p of payload) { b.set(p, at); at += p.length; }
  return b;
};
function mp4(moovFirst: boolean): Buffer {
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(1000, 12);
  mvhd.writeUInt32BE(10_000, 16);
  const ftyp = box("ftyp", Buffer.from("isom\0\0\0\0isom", "latin1"));
  const moov = box("moov", box("mvhd", mvhd.subarray(0, 100 - 8)));
  const mdat = box("mdat", bytes(5000));
  return Buffer.concat(moovFirst ? [ftyp, moov, mdat] : [ftyp, mdat, moov]);
}
// A WebM: EBML header, Segment (unknown size) holding Info (TimecodeScale 1 ms, Duration 12500 ticks = 12.5 s).
const el = (id: number[], payload: Buffer) => Buffer.concat([Buffer.from(id), Buffer.from([0x80 | payload.length]), payload]);
function webm(): Buffer {
  const dur = Buffer.alloc(8);
  dur.writeDoubleBE(12_500);
  const info = el([0x15, 0x49, 0xa9, 0x66], Buffer.concat([el([0x2a, 0xd7, 0xb1], Buffer.from([0x0f, 0x42, 0x40])), el([0x44, 0x89], dur)]));
  const header = el([0x1a, 0x45, 0xdf, 0xa3], el([0x42, 0x82], Buffer.from("webm")));
  const segment = Buffer.concat([Buffer.from([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]), info, Buffer.from([0x1f, 0x43, 0xb6, 0x75, 0x80])]);
  return Buffer.concat([header, segment]);
}

describe("the checks every media address passes before any request", () => {
  test("an http address is upgraded to https; credentials, a one-label host and another scheme are refused", () => {
    const up = checkAddress("http://img.example/a.jpg", "https://post.example/", []);
    expect(up.ok && up.url.href).toBe("https://img.example/a.jpg");
    const rel = checkAddress("/m/a.jpg", "https://post.example/p/1", []);
    expect(rel.ok && rel.url.href).toBe("https://post.example/m/a.jpg");
    for (const [raw, why] of [["https://u:p@img.example/a.jpg", "embedded-credentials"], ["https://intranet/a.jpg", "single-label-hostname"], ["ftp://img.example/a.jpg", "isn't an https address"], ["not a url", "isn't a web address"]] as const) {
      const r = checkAddress(raw, "about:blank", []);
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toContain(why);
    }
  });

  test("the shipped dangerous-domain list holds as well as the host's own", () => {
    const r = checkAddress("https://cdn.evil.example/a.jpg", "https://post.example/", ["evil.example"]);
    expect(!r.ok && r.reason).toBe("is on the list of domains WebFetch never fetches (cdn.evil.example)");
  });

  row("a save is refused when the temp folder's disk would have under 2 GB free after it, before a byte is written", { free: MIN_FREE_BYTES + 500, table: { "https://img.example/a.png": () => ok(bytes(1000), "image/png", { "content-length": "1000" }) } }, async (e) => {
    expect(await refusal(saveAddress(e, "https://img.example/a.png"))).toBe("the temp folder's disk would have under 2.0 GB free after it");
    expect(e.files()).toEqual([]);
  });
});

describe("a media address", () => {
  row("a direct image is saved and linked", { table: { "https://img.example/cat.png": () => ok(bytes(300), "image/png", { "content-length": "300" }) } }, async (e) => {
    const s = await saveAddress(e, "https://img.example/cat.png");
    expect(s.link).toMatchObject({ type: "resource_link", mimeType: "image/png" });
    expect(s.link.name).toMatch(/^cat-[0-9a-f]{8}\.png$/);
    expect(pathOf(s.link).startsWith(e.dir)).toBe(true);
    expect(readFileSync(pathOf(s.link)).length).toBe(300);
    expect(describeSaved(s)).toContain("image, image/png, 300 bytes");
    expect(e.calls).toEqual([{ url: "https://img.example/cat.png", download: true }]);
  });

  row("settings asked for on a direct file: the full file is saved, and the result says the settings did not apply", { table: { "https://v.example/clip.mp4": () => ok(mp4(true), "video/mp4") } }, async (e) => {
    const r = await viaDirect(e.ctx, "https://v.example/clip.mp4", { kind: "video", type: "video/mp4" }, undefined, { jobs: e.jobs }, { maxHeight: 480, fps: 30 });
    expect(r.kind === "saved" && r.settingsNotApplied).toBe("the size and frame-rate settings do not apply to this site; the full file was saved");
    const plain = await direct(e, "https://v.example/clip.mp4");
    expect(plain.kind === "saved" && "settingsNotApplied" in plain).toBe(false);
  });

  row("audio only on a direct file: the sound track is copied out with the host's ffmpeg (stream copy), the video file removed", { table: { "https://v.example/clip.mp4": () => ok(mp4(true), "video/mp4") } }, async (e) => {
    const ff = makeFakeFfmpeg(join(e.dir, "..", `${basename(e.dir)}-ff`), { codec: "aac" });
    try {
      const r = await viaDirect(e.ctx, "https://v.example/clip.mp4", { kind: "video", type: "video/mp4" }, undefined,
        { jobs: e.jobs, programs: () => ({ ytDlp: "/none", jsRuntime: { kind: "deno", path: "/none" }, ffmpegDir: ff.dir }), interpreter: process.execPath, env: ff.env }, { audioOnly: true });
      const s = savedOf(r);
      expect([s.kind, s.type]).toEqual(["audio", "audio/mp4"]);
      expect(s.link.name.endsWith(".m4a")).toBe(true);
      expect(r.kind === "saved" && "settingsNotApplied" in r).toBe(false);
      const [args] = ff.runs();
      for (const x of ["-vn", "-c:a", "copy", "-map", "0:a:0"]) expect(args).toContain(x);
      expect(args!.join(" ")).not.toMatch(/libmp3lame|-b:a|-c:a (?!copy)/);
      expect(e.files().filter((f) => f.endsWith(".mp4"))).toEqual([]); // the video file is gone
      expect(e.files().filter((f) => f.endsWith(".m4a"))).toHaveLength(1);
      expect([...e.ctx.written].every((f) => f.endsWith(".m4a"))).toBe(true);
    } finally { rmSync(ff.dir, { recursive: true, force: true }); }
  });

  row("audio only with no ffmpeg given: the full file is kept, and the result says why", { table: { "https://v.example/clip.mp4": () => ok(mp4(true), "video/mp4") } }, async (e) => {
    const r = await viaDirect(e.ctx, "https://v.example/clip.mp4", { kind: "video", type: "video/mp4" }, undefined, { jobs: e.jobs }, { audioOnly: true });
    expect(savedOf(r).kind).toBe("video");
    expect(r.kind === "saved" && r.settingsNotApplied).toBe("audio only could not be applied (no ffmpeg was given); the full file was saved");
  });

  row("audio only with a folder that holds no ffprobe: the full file is kept, and the result says why", { table: { "https://v.example/clip.mp4": () => ok(mp4(true), "video/mp4") } }, async (e) => {
    const r = await viaDirect(e.ctx, "https://v.example/clip.mp4", { kind: "video", type: "video/mp4" }, undefined,
      { jobs: e.jobs, programs: () => ({ ytDlp: "/none", jsRuntime: { kind: "deno", path: "/none" }, ffmpegDir: join(e.dir, "no-such-folder") }) }, { audioOnly: true });
    expect(savedOf(r).kind).toBe("video");
    expect(r.kind === "saved" && r.settingsNotApplied).toBe("audio only could not be applied (ffprobe could not be started); the full file was saved");
    expect(e.files().filter((f) => f.endsWith(".mp4"))).toHaveLength(1);
  });

  row("audio only on a file with no sound track: the full file is kept, and the result says so", { table: { "https://v.example/clip.mp4": () => ok(mp4(true), "video/mp4") } }, async (e) => {
    const ff = makeFakeFfmpeg(join(e.dir, "..", `${basename(e.dir)}-ff`), { codec: "" });
    try {
      const r = await viaDirect(e.ctx, "https://v.example/clip.mp4", { kind: "video", type: "video/mp4" }, undefined,
        { jobs: e.jobs, programs: () => ({ ytDlp: "/none", jsRuntime: { kind: "deno", path: "/none" }, ffmpegDir: ff.dir }), interpreter: process.execPath, env: ff.env }, { audioOnly: true, maxHeight: 480 });
      expect(savedOf(r).kind).toBe("video");
      expect(r.kind === "saved" && r.settingsNotApplied).toBe("the size setting does not apply to this site; audio only could not be applied (the file has no sound track); the full file was saved");
      expect(ff.runs()).toEqual([]); // nothing to copy: ffmpeg never ran
    } finally { rmSync(ff.dir, { recursive: true, force: true }); }
  });

  row("a direct video is fetched with download: true", { table: { "https://v.example/clip.mp4": () => ok(mp4(true), "video/mp4") } }, async (e) => {
    const s = savedOf(await direct(e, "https://v.example/clip.mp4"));
    expect(e.calls.map((c) => c.download)).toEqual([true]);
    expect(describeSaved(s)).toContain("video, video/mp4");
    expect(describeSaved(s)).toContain("0:10 long");
  });

  row("a requestMaxMs of half a minute or less, or one that is no number, still saves the file", { table: { "https://v.example/clip.mp4": () => ok(mp4(true), "video/mp4") } }, async (e) => {
    for (const requestMaxMs of [20_000, Number.NaN]) {
      const r = await viaDirect(e.ctx, "https://v.example/clip.mp4", { kind: "video", type: "video/mp4" }, undefined, { jobs: e.jobs, requestMaxMs });
      expect(savedOf(r).kind).toBe("video");
    }
  });

  row("a video whose size passes the person's limit is refused before a byte is fetched", { maxVideoMB: 1 }, async (e) => {
    const r = await direct(e, "https://v.example/big.mp4", 5 * 1024 * 1024);
    expect(stoppedText(r)).toContain("5.0 MB, over the 1.0 MB limit set in the settings");
    expect(e.calls).toEqual([]);
    expect(e.files()).toEqual([]);
  });

  row("the host's own words for where the limit is set come back as it gave them", { maxVideoMB: 1, words: MOSS_WORDS }, async (e) => {
    const r = await direct(e, "https://v.example/big.mp4", 5 * 1024 * 1024);
    expect(stoppedText(r)).toBe("it is 5.0 MB, over the 1.0 MB limit set in the plugin's settings (Largest video WebFetch saves), so it wasn't saved");
  });

  test("a saved file whose Content-Length passes the cap is refused before reading", async () => {
    let pulled = 0;
    const body = () => new ReadableStream<Uint8Array>({ pull(c) { pulled += 1; c.enqueue(bytes(1024)); } });
    const e = setup({ maxVideoMB: 1, table: { "https://v.example/big.mp4": () => new Response(body(), { headers: { "content-type": "video/mp4", "content-length": String(5 * 1024 * 1024) } }) } });
    try {
      expect(await refusal(saveAddress(e, "https://v.example/big.mp4"))).toContain("5.0 MB, over the 1.0 MB limit");
      expect(pulled).toBeLessThanOrEqual(2); // the streams' own first fill; nothing was read from them
      expect(e.files()).toEqual([]);
    } finally { await done(e); }
  });

  test("one without Content-Length stops at the cap and leaves no file", async () => {
    let pulls = 0;
    const body = () => new ReadableStream<Uint8Array>({ pull(c) { pulls += 1; if (pulls > 50) { c.close(); return; } c.enqueue(bytes(300 * 1024)); } });
    const e = setup({ maxVideoMB: 1, table: { "https://v.example/endless.mp4": () => new Response(body(), { headers: { "content-type": "video/mp4" } }) } });
    try {
      expect(stoppedText(await direct(e, "https://v.example/endless.mp4"))).toContain("past the 1.0 MB limit");
      expect(pulls).toBeLessThan(10);
      expect(e.files()).toEqual([]);
    } finally { await done(e); }
  });

  test("a body longer than the size the server said stops there and leaves no file", async () => {
    let pulls = 0;
    const body = () => new ReadableStream<Uint8Array>({ pull(c) { pulls += 1; if (pulls > 50) { c.close(); return; } c.enqueue(bytes(300 * 1024)); } });
    const e = setup({ fetch: async () => new Response(body(), { status: 206, headers: { "content-type": "video/mp4", "content-range": "bytes 0-9999/10000" } }) });
    try {
      expect(stoppedText(await direct(e, "https://v.example/long.mp4", 10_000))).toContain("not the 9.8 KB the server said");
      expect(pulls).toBeLessThan(10);
      expect(e.files()).toEqual([]);
    } finally { await done(e); }
  });

  row("an image is held to 25 MB", { table: { "https://img.example/huge.jpg": () => ok(bytes(10), "image/jpeg", { "content-length": String(IMAGE_MAX_BYTES + 1) }) } }, async (e) => {
    expect(await refusal(saveAddress(e, "https://img.example/huge.jpg"))).toContain("over the 25.0 MB limit");
    expect(e.files()).toEqual([]);
  });

  row("a video that wouldn't fit is refused before a byte is fetched, naming the size and the free space", { free: 1000 }, async (e) => {
    expect(stoppedText(await direct(e, "https://v.example/clip.mp4", 5300))).toContain("needs 5.2 KB; 1000 bytes free on the disk");
    expect(e.calls.filter((c) => c.download)).toEqual([]);
    expect(e.files()).toEqual([]);
  });

  test("a direct link over two Range requests is one whole file, saved as the bytes the server holds", async () => {
    const whole = mp4(true);
    const ranges: string[] = [];
    const fetch: CoreFetch = async (_url, init, opts) => {
      if (opts?.download !== true) return ok(whole, "video/mp4", { "content-length": String(whole.length) });
      const range = new Headers(init?.headers).get("range") ?? "";
      ranges.push(range);
      const [a, b] = /bytes=(\d+)-(\d+)/.exec(range)!.slice(1).map(Number) as [number, number];
      const end = Math.min(b, whole.length - 1);
      return new Response(new Uint8Array(whole.subarray(a, end + 1)), { status: 206, headers: { "content-type": "video/mp4", "content-range": `bytes ${a}-${end}/${whole.length}`, "content-length": String(end - a + 1) } });
    };
    const e = setup({ fetch, jobs: { rangeBytes: 3000 } });
    try {
      const s = savedOf(await direct(e, "https://v.example/clip.mp4", whole.length));
      expect(ranges).toEqual([`bytes=0-2999`, `bytes=3000-5999`]);
      expect(readFileSync(pathOf(s.link)).equals(whole)).toBe(true);
      expect(describeSaved(s)).toContain("0:10 long");
      expect(e.files().filter((n) => n.startsWith("job-"))).toEqual([]);
    } finally { await done(e); }
  });

  test("a request that ends early is carried on by the next one; a body cut short on a server that takes no range is refused, not kept", async () => {
    const whole = mp4(true);
    let requests = 0;
    const cutting: CoreFetch = async (_url, init) => {
      requests += 1;
      const [a, b] = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get("range") ?? "")!.slice(1).map(Number) as [number, number];
      const end = Math.min(b, whole.length - 1);
      const slice = new Uint8Array(whole.subarray(a, end + 1));
      // The first request's connection breaks after 1500 bytes.
      const body = requests === 1 ? brokenAfter(slice.subarray(0, 1500)) : slice;
      return new Response(body, { status: 206, headers: { "content-type": "video/mp4", "content-range": `bytes ${a}-${end}/${whole.length}` } });
    };
    const e = setup({ fetch: cutting, jobs: { rangeBytes: 4000 } });
    try {
      expect(readFileSync(pathOf(savedOf(await direct(e, "https://v.example/cut.mp4", whole.length)).link)).equals(whole)).toBe(true);
      // A server that answers 200 to a range and then breaks: nothing is passed off as whole.
      e.ctx.fetch = async () => new Response(brokenAfter(whole.subarray(0, 2000)), { status: 200, headers: { "content-type": "video/mp4" } });
      const r2 = await direct(e, "https://v.example/nocut.mp4");
      expect(stoppedText(r2)).toContain("this server doesn't answer a range, so the file can't be carried on");
    } finally { await done(e); }
  });

  test("a server that answers a different range than asked is not appended to the file, and nothing is passed off as whole", async () => {
    const whole = mp4(true);
    // Whatever is asked, it answers the first 3000 bytes again.
    const fetch: CoreFetch = async () => new Response(new Uint8Array(whole.subarray(0, 3000)), { status: 206, headers: { "content-type": "video/mp4", "content-range": `bytes 0-2999/${whole.length}` } });
    const e = setup({ fetch, jobs: { rangeBytes: 3000 } });
    try {
      const r = await direct(e, "https://v.example/wrong.mp4", whole.length);
      expect(stoppedText(r)).toContain("answered a different part of the file than the one asked for (it began at 0 bytes, not at 2.9 KB)");
      // What was kept is the 3000 bytes it had, never more (the next call asks again from there).
      const [folder] = e.files();
      expect(statSync(join(e.dir, folder!, "wrong.mp4.part")).size).toBe(3000);
    } finally { await done(e); }
  });

  row("a direct link that would leave under 2 GB free is refused before a byte is fetched, its size known or not", { free: MIN_FREE_BYTES + 4000, table: { "https://v.example/clip.mp4": () => ok(mp4(true), "video/mp4") } }, async (e) => {
    expect(stoppedText(await direct(e, "https://v.example/clip.mp4", 5300))).toBe("it needs 5.2 KB, and 2.0 GB to stay free; 2.0 GB free on the disk, so it wasn't downloaded");
    e.ctx.freeBytes = async () => MIN_FREE_BYTES - 1;
    expect(stoppedText(await direct(e, "https://v.example/clip.mp4"))).toBe("the disk has under 2.0 GB free, so it wasn't downloaded");
    expect(e.calls).toEqual([]);
    expect(e.files()).toEqual([]);
  });

  test("a direct link's download is stopped when the disk goes under 2 GB free, and what came is kept for the next call", async () => {
    const MiB = 1024 * 1024, size = 200 * MiB;
    let free = 100 * GiB;
    let pulls = 0;
    const fetch: CoreFetch = async () => new Response(new ReadableStream<Uint8Array>({ pull(c) { if (++pulls === 10) free = 1 * GiB; c.enqueue(new Uint8Array(MiB)); } }), { status: 206, headers: { "content-type": "video/mp4", "content-range": `bytes 0-${size - 1}/${size}` } });
    const e = setup({ fetch });
    e.ctx.freeBytes = async () => free;
    try {
      expect(stoppedText(await direct(e, "https://v.example/clip.mp4"))).toBe("the disk has under 2.0 GB free, so the download was stopped at 64.0 MB of 200.0 MB");
      const [folder] = e.files();
      expect(statSync(join(e.dir, folder!, "clip.mp4.part")).size).toBe(64 * MiB);
    } finally { await done(e); }
  });

  test("a server that ignores Range and has more than 2 GiB to send is refused plainly, naming the size", async () => {
    let downloads = 0;
    const fetch: CoreFetch = async (_url, _init, opts) => {
      if (opts?.download === true) downloads += 1;
      return new Response(new ReadableStream<Uint8Array>({ pull() { return new Promise(() => {}); } }), { status: 200, headers: { "content-type": "video/mp4", "content-length": String(3 * GiB) } });
    };
    const e = setup({ fetch });
    try {
      expect(stoppedText(await direct(e, "https://v.example/huge.mp4"))).toContain("the server sends the whole of its 3.0 GB file in one go (it doesn't answer a range)");
      expect(downloads).toBe(1);
      expect(e.files()).toEqual([]);
    } finally { await done(e); }
  });

  test("a call that is cancelled leaves its download going in the job's own folder; the idle hour removes it", async () => {
    let clock = 1_000_000;
    const ac = new AbortController();
    let sent = 0;
    const body = () => new ReadableStream<Uint8Array>({ pull(c) { sent += 1; if (sent === 1) { c.enqueue(bytes(1000)); return; } return new Promise(() => {}); } });
    const e = setup({ signal: ac.signal, jobs: { now: () => clock }, table: { "https://v.example/slow.mp4": () => new Response(body(), { headers: { "content-type": "video/mp4" } }) } });
    try {
      const call = direct(e, "https://v.example/slow.mp4");
      for (let i = 0; i < 100 && sent < 2; i++) await new Promise((r) => setTimeout(r, 10));
      ac.abort();
      expect(await refusal(call)).toBe("stopped");
      const [folder, ...rest] = e.files();
      expect(rest).toEqual([]);
      expect(folder).toMatch(/^job-[0-9a-f]{24}$/);
      for (let i = 0; i < 500 && readdirSync(join(e.dir, folder!)).length < 2; i++) await new Promise((r) => setTimeout(r, 10));
      expect(readdirSync(join(e.dir, folder!)).sort()).toEqual([JOB_RECORD_FILE, "slow.mp4.part"]);
      clock += 61 * 60_000;
      await e.jobs.sweep();
      expect(e.files()).toEqual([]);
    } finally { await done(e); }
  });

  test("a cancelled call's refusal is a MediaError", async () => {
    const ac = new AbortController();
    const e = setup({ signal: ac.signal, fetch: (_url, init) => new Promise((_res, rej) => init?.signal?.addEventListener("abort", () => rej(new Error("gone")), { once: true })) });
    try {
      const call = direct(e, "https://v.example/hang.mp4").then(() => undefined, (err: unknown) => err);
      setTimeout(() => ac.abort(), 50);
      const err = await call;
      expect(err instanceof MediaError).toBe(true);
      expect((err as Error).message).toBe("stopped");
    } finally { await done(e); }
  });

  row("directFetch with a requestMs that is no positive number, or too long for a timer, still saves the file", { table: { "https://v.example/clip.mp4": () => ok(mp4(true), "video/mp4") } }, async (e) => {
    for (const requestMs of [-5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const r = await e.jobs.call(jobHash("direct", `https://v.example/clip.mp4#${requestMs}`), e.dir, (job) => directFetch(job, "https://v.example/clip.mp4", {
        fetch: e.ctx.fetch, freeBytes: e.ctx.freeBytes, videoLimit: undefined, type: "video/mp4", mediaKind: "video", knownSize: undefined, rangeBytes: e.jobs.rangeBytes, requestMs,
      }), { signal: e.ctx.signal });
      expect(r.done && r.settled.ok && r.settled.value.kind).toBe("saved");
    }
  });

  test("a job manager's waitMs too long for a timer still waits, and a pollMs that is no positive number is the default", async () => {
    const e = setup({ jobs: { waitMs: 2 ** 31, pollMs: Number.NaN }, table: { "https://v.example/clip.mp4": () => new Response(new ReadableStream<Uint8Array>({ async pull(c) { await new Promise((r) => setTimeout(r, 200)); c.enqueue(mp4(true)); c.close(); } }), { headers: { "content-type": "video/mp4" } }) } });
    try {
      expect((await direct(e, "https://v.example/clip.mp4")).kind).toBe("saved");
      expect(e.jobs.waitMs).toBe(2 ** 31 - 1);
      expect(e.jobs.pollMs).toBe(new JobManager().pollMs);
    } finally { await done(e); }
  });

  test("a job manager's waitMs of 0 answers at once with the progress; a negative or NaN one is the default", async () => {
    const body = () => new ReadableStream<Uint8Array>({ pull(c) { c.enqueue(bytes(10)); return new Promise(() => {}); } });
    const e = setup({ jobs: { waitMs: 0 }, table: { "https://v.example/slow.mp4": () => new Response(body(), { headers: { "content-type": "video/mp4" } }) } });
    try {
      expect(e.jobs.waitMs).toBe(0);
      const r = await direct(e, "https://v.example/slow.mp4");
      expect(r.kind === "progress" && r.text).toMatch(/^Download started/);
      for (const waitMs of [-1, Number.NaN]) expect(new JobManager({ waitMs }).waitMs).toBe(new JobManager().waitMs);
    } finally { await done(e); }
  });

  test("a call's wait ends the call, not the download", async () => {
    const body = () => new ReadableStream<Uint8Array>({ pull(c) { c.enqueue(bytes(10)); return new Promise(() => {}); } });
    const e = setup({ jobs: { waitMs: 150 }, table: { "https://v.example/stall.mp4": () => new Response(body(), { headers: { "content-type": "video/mp4" } }) } });
    try {
      const r = await direct(e, "https://v.example/stall.mp4");
      expect(r.kind).toBe("progress");
      expect(r.kind === "progress" && r.text).toMatch(/^Download started/);
      expect(e.jobs.jobs.size).toBe(1);
    } finally { await done(e); }
  });

  test("maxVideoMB is no limit by default; a number is the person's own limit, and the 2 GiB of one request still holds a direct save", () => {
    const GiB2 = 2 * GiB;
    expect(videoLimitBytes(undefined)).toBeUndefined();
    expect(videoLimitBytes(0)).toBeUndefined();
    expect(videoLimitBytes(-3)).toBeUndefined();
    expect(videoLimitBytes("512")).toBe(512 * 1024 * 1024);
    expect(videoLimitBytes(99_999)).toBe(99_999 * 1024 * 1024);
    expect(videoCapBytes(undefined)).toBe(GiB2);
    expect(videoCapBytes(0)).toBe(GiB2);
    expect(videoCapBytes("512")).toBe(512 * 1024 * 1024);
    expect(videoCapBytes(99_999)).toBe(GiB2);
    expect(videoCapBytes(99_999, GiB)).toBe(GiB);
  });
});

describe("a page with media", () => {
  const VID = "https://cdn.example/v/post.mp4";
  const pageMedia = (e: Env, page: string, base: string, mode: "auto" | "all" = "auto") =>
    savePageMedia(e.ctx, planPageMedia(findMedia(page, mode === "all"), base, mode, e.ctx.blocked(), e.ctx.words), mode);

  row("a page with og:video saves the video", { table: { [VID]: () => ok(mp4(false), "video/mp4") } }, async (e) => {
    const { saved, notes } = await pageMedia(e, html(`<meta property="og:video" content="${VID}"><meta property="og:video:type" content="video/mp4">`), "https://post.example/p/1");
    expect(notes).toEqual([]);
    expect(saved).toHaveLength(1);
    expect(describeSaved(saved[0]!)).toContain("video, video/mp4");
    expect(e.calls.find((c) => c.url === VID)?.download).toBe(true);
  });

  row("a page with og:image saves up to 4 images", () => {
    const table: Record<string, () => Response> = {};
    for (let n = 1; n <= 6; n++) table[`https://cdn.example/i${n}.jpg`] = () => ok(bytes(50 + n), "image/jpeg");
    return { table };
  }, async (e) => {
    const tags = [1, 2, 3, 4, 5, 6].map((n) => `<meta property="og:image" content="https://cdn.example/i${n}.jpg">`).join("");
    const { saved } = await pageMedia(e, html(tags), "https://post.example/p/2");
    expect(saved).toHaveLength(4);
    expect(e.files()).toHaveLength(4);
  });

  row("JSON-LD media and twitter:image are found, and a repeated address is saved once", {
    table: {
      "https://post.example/m/a.webm": () => ok(webm(), "video/webm"),
      "https://post.example/m/x.png": () => ok(bytes(9), "image/png"),
      "https://post.example/m/y.png": () => ok(bytes(9), "image/png"),
    },
  }, async (e) => {
    const ld = JSON.stringify({ "@graph": [{ "@type": "VideoObject", contentUrl: "/m/a.webm", encodingFormat: "video/webm" }, { "@type": "NewsArticle", image: ["/m/x.png", { url: "/m/y.png" }] }] });
    const { saved } = await pageMedia(e, html(`<meta name="twitter:image" content="/m/x.png"><script type="application/ld+json">${ld}</script>`), "https://post.example/p/3");
    expect(saved).toHaveLength(3);
    expect(saved.map(describeSaved).join("\n")).toContain("0:13 long");
  });

  test("media none plans the addresses and fetches nothing", () => {
    const plan = planPageMedia(findMedia(html(`<meta property="og:video" content="${VID}"><meta property="og:image" content="https://cdn.example/a.jpg">`), false), "https://post.example/p/4", "none", mergeDomainLists());
    expect(plan.video.map((u) => u.href)).toEqual([VID]);
    expect(plan.image.map((u) => u.href)).toEqual(["https://cdn.example/a.jpg"]);
  });

  row("a blocked media domain is refused before any request, and said so in the host's words", { blocked: ["evil.example"] }, async (e) => {
    const page = html(`<meta property="og:image" content="https://evil.example/a.jpg">`);
    const { saved, notes } = await pageMedia(e, page, "https://post.example/p/5");
    expect(saved).toEqual([]);
    expect(notes).toEqual(["https://evil.example/a.jpg was not saved: it is on the list of domains WebFetch never fetches (evil.example)."]);
    expect(e.calls.some((c) => c.url.includes("evil.example"))).toBe(false);
    const moss = planPageMedia(findMedia(page, false), "https://post.example/p/5", "auto", e.ctx.blocked(), MOSS_WORDS);
    expect(moss.refused).toEqual([{ raw: "https://evil.example/a.jpg", why: "is on the list of domains MOSS never fetches (evil.example)" }]);
  });

  row("an og:video that is an embed page is not downloaded", {}, async (e) => {
    const { saved, notes } = await pageMedia(e, html(`<meta property="og:video" content="https://player.example/embed/1"><meta property="og:video:type" content="text/html">`), "https://post.example/p/6");
    expect(e.calls.some((c) => c.url.includes("player.example"))).toBe(false);
    expect(saved).toEqual([]);
    expect(notes.join("\n")).toContain("a player page");
  });

  row("an og:video with no type that answers with a page is not saved, and says why", { table: { "https://player.example/e/2": () => ok("<html></html>", "text/html") } }, async (e) => {
    const { saved, notes } = await pageMedia(e, html(`<meta property="og:video" content="https://player.example/e/2">`), "https://post.example/p/7");
    expect(notes.join("\n")).toContain("was not saved: is text/html, not a video file");
    expect(saved).toEqual([]);
    expect(e.files()).toEqual([]);
  });

  test("a page with no media declares none", () => {
    const found = findMedia(html(""), true);
    expect(found).toEqual({ candidates: [], skipped: [] });
  });

  row("media all also saves what main holds, the largest srcset entry, up to 10 images", () => {
    const table: Record<string, () => Response> = {
      "https://post.example/og.jpg": () => ok(bytes(4), "image/jpeg"),
      "https://post.example/v.mp4": () => ok(mp4(true), "video/mp4"),
    };
    for (let n = 0; n < 12; n++) table[`https://post.example/s${n}-big.jpg`] = () => ok(bytes(4), "image/jpeg");
    return { table };
  }, async (e) => {
    const imgs = Array.from({ length: 12 }, (_, n) => `<img src="/s${n}.jpg" srcset="/s${n}-small.jpg 320w, /s${n}-big.jpg 1280w">`).join("");
    const page = html(`<meta property="og:image" content="/og.jpg">`, `<main><video src="/v.mp4"></video>${imgs}</main>`);
    expect((await pageMedia(e, page, "https://post.example/p/8")).saved).toHaveLength(1);
    expect((await pageMedia(e, page, "https://post.example/p/8", "all")).saved).toHaveLength(11);
    expect(e.calls.some((c) => c.url.endsWith("-small.jpg"))).toBe(false);
  });
});

describe("a long page or playlist", () => {
  test("a page of many tags that never close, and a playlist of many variant lines, are read in ordinary time", () => {
    const started = Date.now();
    for (const piece of ["<meta ", "<title>", "<script type=application/ld+json>", "<main><img "]) {
      const page = piece.repeat(50_000);
      expect(findMedia(page, true)).toEqual({ candidates: [], skipped: [] });
      expect(pageTitle(page)).toBeUndefined();
    }
    const closed = `${"<meta ".repeat(50_000)}><title>The page</title><meta property="og:image" content="https://cdn.example/a.jpg">`;
    expect(pageTitle(closed)).toBe("The page");
    expect(findMedia(closed, false).candidates).toEqual([{ kind: "image", raw: "https://cdn.example/a.jpg", declared: true }]);
    expect(pickVariant(`#EXTM3U\n${"#EXT-X-STREAM-INF:BANDWIDTH=1\n".repeat(30_000)}#EXT-X-STREAM-INF:BANDWIDTH=2\nlast.m3u8\n`, "https://s.example/")).toEqual({ url: "https://s.example/last.m3u8", bandwidth: 2 });
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("HLS", () => {
  const MASTER = [
    "#EXTM3U",
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="en",URI="audio.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=5000000,AUDIO="aud"', "hi.m3u8",
    "#EXT-X-STREAM-INF:BANDWIDTH=2000000", "mid.m3u8",
    "#EXT-X-STREAM-INF:BANDWIDTH=900000", "low.m3u8",
  ].join("\n");
  const HLS = "application/vnd.apple.mpegurl";
  const seg = (v: number) => () => ok(bytes(10, v), "video/mp2t");

  row("a TS HLS playlist is joined in order, from the best variant that carries its audio", {
    table: {
      "https://s.example/master.m3u8": () => ok(MASTER, HLS),
      "https://s.example/mid.m3u8": () => ok("#EXTM3U\n#EXTINF:4.0,\nseg1.ts\n#EXTINF:4.0,\nseg2.ts\n#EXTINF:3.5,\nseg3.ts\n#EXT-X-ENDLIST\n", HLS),
      "https://s.example/seg1.ts": seg(1), "https://s.example/seg2.ts": seg(2), "https://s.example/seg3.ts": seg(3),
    },
  }, async (e) => {
    const s = await saveAddress(e, "https://s.example/master.m3u8");
    expect(s.link.name.endsWith(".ts")).toBe(true);
    expect([...readFileSync(pathOf(s.link))]).toEqual([...bytes(10, 1), ...bytes(10, 2), ...bytes(10, 3)]);
    expect(e.calls.some((c) => c.url.endsWith("hi.m3u8"))).toBe(false);
    expect(e.calls.filter((c) => c.url.endsWith(".ts")).every((c) => c.download)).toBe(true);
    expect(describeSaved(s)).toContain("0:12 long");
  });

  row("an fMP4 playlist starts with its map", {
    table: {
      "https://s.example/f.m3u8": () => ok('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2.0,\na.m4s\n#EXTINF:2.0,\nb.m4s\n#EXT-X-ENDLIST\n', HLS),
      "https://s.example/init.mp4": () => ok(bytes(4, 9), "video/mp4"),
      "https://s.example/a.m4s": () => ok(bytes(4, 1), "video/iso.segment"),
      "https://s.example/b.m4s": () => ok(bytes(4, 2), "video/iso.segment"),
    },
  }, async (e) => {
    const s = await saveAddress(e, "https://s.example/f.m3u8");
    expect(s.link.name.endsWith(".mp4")).toBe(true);
    expect([...readFileSync(pathOf(s.link))]).toEqual([...bytes(4, 9), ...bytes(4, 1), ...bytes(4, 2)]);
  });

  row("an encrypted playlist is refused", { table: { "https://s.example/e.m3u8": () => ok('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXTINF:2.0,\na.ts\n#EXT-X-ENDLIST\n', HLS) } }, async (e) => {
    expect(await refusal(saveAddress(e, "https://s.example/e.m3u8"))).toContain("it is encrypted");
    expect(e.files()).toEqual([]);
  });

  row("an HLS playlist with EXT-X-KEY METHOD=NONE is joined", {
    table: {
      "https://s.example/n.m3u8": () => ok("#EXTM3U\n#EXT-X-KEY:METHOD=NONE\n#EXTINF:2.0,\na.ts\n#EXTINF:2.0,\nb.ts\n#EXT-X-ENDLIST\n", HLS),
      "https://s.example/a.ts": seg(1), "https://s.example/b.ts": seg(2),
    },
  }, async (e) => {
    expect([...readFileSync(pathOf((await saveAddress(e, "https://s.example/n.m3u8")).link))]).toEqual([...bytes(10, 1), ...bytes(10, 2)]);
  });

  row("a live playlist is refused", { table: { "https://s.example/live.m3u8": () => ok("#EXTM3U\n#EXTINF:2.0,\na.ts\n", "text/plain") } }, async (e) => {
    expect(await refusal(saveAddress(e, "https://s.example/live.m3u8"))).toContain("live stream");
  });

  row("a stream whose every variant keeps audio apart says so", {
    table: { "https://s.example/m.m3u8": () => ok(['#EXTM3U', '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",URI="a.m3u8"', '#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a"', "v.m3u8"].join("\n"), HLS) },
  }, async (e) => {
    expect(await refusal(saveAddress(e, "https://s.example/m.m3u8"))).toContain("separate stream");
  });

  row("a segment on a blocked domain stops the save before it is asked for, and leaves no file", {
    blocked: ["evil.example"],
    table: { "https://s.example/b.m3u8": () => ok("#EXTM3U\n#EXTINF:2.0,\nhttps://evil.example/a.ts\n#EXT-X-ENDLIST\n", HLS) },
  }, async (e) => {
    const why = await refusal(saveAddress(e, "https://s.example/b.m3u8"));
    expect(why).toContain("is on the list of domains WebFetch never fetches (evil.example)");
    expect(e.calls.some((c) => c.url.includes("evil.example"))).toBe(false);
    expect(e.files()).toEqual([]);
  });

  test("a refusal is a MediaError, whose text goes to the model as it stands", async () => {
    const e = setup({ table: { "https://s.example/live.m3u8": () => ok("#EXTM3U\n#EXTINF:2.0,\na.ts\n", "text/plain") } });
    try {
      let err: unknown;
      try { await saveAddress(e, "https://s.example/live.m3u8"); } catch (x) { err = x; }
      expect(err instanceof MediaError).toBe(true);
    } finally { await done(e); }
  });
});

describe("durations", () => {
  row("the mp4 duration is read (moov at the start and at the end)", {}, async (e) => {
    const a = join(e.dir, "a.mp4");
    const b = join(e.dir, "b.mp4");
    writeFileSync(a, mp4(true));
    writeFileSync(b, mp4(false));
    expect(await fileDuration(a)).toBe(10);
    expect(await fileDuration(b)).toBe(10);
  });

  row("the webm duration is read", {}, async (e) => {
    const f = join(e.dir, "c.webm");
    writeFileSync(f, webm());
    expect(await fileDuration(f)).toBe(12.5);
  });

  row("an mp4 with a version-1 (64-bit) mvhd gives its duration", {}, async (e) => {
    const mvhd = Buffer.alloc(120);
    mvhd.writeUInt8(1, 0);
    mvhd.writeUInt32BE(600, 20); // timescale
    mvhd.writeBigUInt64BE(6000n * 3n, 24); // 30 s
    const f = join(e.dir, "v1.mp4");
    writeFileSync(f, Buffer.concat([box("ftyp", Buffer.from("isom\0\0\0\0isom", "latin1")), box("moov", box("mvhd", mvhd))]));
    expect(await fileDuration(f)).toBe(30);
  });

  test("a truncated or malformed mp4/webm gives no duration and no error, and the file is still saved", async () => {
    const cut = mp4(true).subarray(0, 40);
    const badWebm = webm().subarray(0, 20);
    const e = setup({ table: { "https://v.example/cut.mp4": () => ok(cut, "video/mp4"), "https://v.example/cut.webm": () => ok(badWebm, "video/webm") } });
    try {
      writeFileSync(join(e.dir, "t.mp4"), cut);
      writeFileSync(join(e.dir, "t.webm"), badWebm);
      expect(await fileDuration(join(e.dir, "t.mp4"))).toBeUndefined();
      expect(await fileDuration(join(e.dir, "t.webm"))).toBeUndefined();
      for (const n of ["cut.mp4", "cut.webm"]) {
        const s = await saveAddress(e, `https://v.example/${n}`);
        expect(existsSync(pathOf(s.link))).toBe(true);
        expect(describeSaved(s)).not.toContain("long");
      }
    } finally { await done(e); }
  });

  row("a file with no header it knows has no duration", {}, async (e) => {
    const f = join(e.dir, "d.bin");
    writeFileSync(f, bytes(100));
    expect(await fileDuration(f)).toBeUndefined();
    expect(existsSync(f)).toBe(true);
  });
});
