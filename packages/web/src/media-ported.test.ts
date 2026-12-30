// The engine's own unit tests that apply here, ported from video-extract-mcp (MIT, copyright yanlingLabs 2026): the
// yt-dlp error classifier, the WeChat parsers, the range check and the partial-download rules, plus the two helpers
// this port changed (`run` and `fetchToFile`). Moved from MOSS's web plugin with the code.
import { harness, isBun, type BunTestModule } from "./harness.test-support.ts";
import { expect } from "./expect.test-support.ts";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyYtDlpError, rangePastEnd } from "./media/extract/resolve/ytdlp.ts";
import { businessFailure, classifyBusinessError, parseShareLink } from "./media/extract/resolve/wechat.ts";
import { applyRenewal } from "./media/extract/seam.ts";
import { STALE_PARTIAL_AGE_MS, discardPartial, partialPathFor, promotePartial, sweepStalePartials } from "./media/extract/util/partials.ts";
import { run } from "./media/extract/util/run.ts";
import { fetchToFile } from "./media/extract/util/download.ts";

// @ts-ignore -- `bun:test` has no types under the Node-only configs (the fence, this package's own tsconfig); it is imported only under Bun.
const { describe, test } = await harness(isBun ? ((await import("bun:test")) as unknown as BunTestModule) : undefined);

const mk = (p: string) => mkdtempSync(join(tmpdir(), p));

describe("classifyYtDlpError", () => {
  test("maps DRM, login walls, removed videos and unsupported addresses", () => {
    const drm = classifyYtDlpError("ERROR: This video is DRM protected");
    expect([drm.status, drm.reason]).toEqual(["unsupported", "drm_protected"]);
    expect(classifyYtDlpError("ERROR: Sign in to confirm your age").status).toBe("auth_required");
    expect(classifyYtDlpError("ERROR: Private video. Please sign in").status).toBe("auth_required");
    expect(classifyYtDlpError("ERROR: Video unavailable").status).toBe("not_found");
    const unsupported = classifyYtDlpError("ERROR: Unsupported URL: https://example.com/weird");
    expect([unsupported.status, unsupported.reason]).toEqual(["unsupported", "extractor_unsupported"]);
    expect(classifyYtDlpError("ERROR: some new breakage").status).toBe("extractor_failed");
  });

  test("a refused media transfer is temporary, not terminal; a bare ffmpeg exit is not called throttling", () => {
    expect(classifyYtDlpError("ERROR: unable to download video data: HTTP Error 403: Forbidden").status).toBe("rate_limited");
    expect(classifyYtDlpError("ERROR: ffmpeg exited with code 8").status).toBe("extractor_failed");
  });

  test("keeps the message readable when debug noise fills stderr", () => {
    const stderr = ["ERROR: something went genuinely wrong", ...Array.from({ length: 40 }, (_, i) => `[debug] noise line ${i} ${"x".repeat(40)}`), '  File "/x/YoutubeDL.py", line 1166, in report_error', "    self.trouble(message)"].join("\n");
    expect(classifyYtDlpError(stderr).message).toContain("something went genuinely wrong");
  });
});

describe("WeChat helpers (pure logic, no network)", () => {
  test("parseShareLink takes the share id from a /sph/<id> link and rejects other sites", () => {
    expect(parseShareLink("https://weixin.qq.com/sph/Azf0g96b4P")?.shareId).toBe("Azf0g96b4P");
    expect(parseShareLink("https://channels.weixin.qq.com/finder-preview/pages/sph?id=Zz9")?.shareId).toBe("Zz9");
    expect(parseShareLink("https://youtube.com/watch?v=x")).toBeNull();
  });

  test("classifyBusinessError and businessFailure", () => {
    expect(classifyBusinessError({}, 401)).toBe("auth");
    expect(classifyBusinessError({ code: 0, msg: "success", data: {} }, 200)).toBeNull();
    expect(classifyBusinessError({ msg: "视频不存在" }, 200)).toBe("not_found");
    expect(businessFailure("auth")?.status).toBe("auth_expired");
    expect(businessFailure("not_found")?.status).toBe("not_found");
    const u = businessFailure("unsupported");
    expect([u?.status, u?.reason]).toEqual(["unsupported", "unsupported_link"]);
    expect(businessFailure(null)).toBeNull();
  });

  test("a renewal's Set-Cookie replaces the value, a deletion never drops it", () => {
    expect(applyRenewal("hy_token=old; hy_user=u", ["hy_token=new; Path=/", "hy_user=; Max-Age=0"])).toBe("hy_token=new; hy_user=u");
    expect(applyRenewal("a=1", ["b=bad\nvalue"])).toBe("a=1");
  });
});

describe("rangePastEnd", () => {
  test("only objects when the start is at or past the end of a known duration", () => {
    expect(rangePastEnd(23, 19)).toMatch(/starts at 23s, but the video is only 19s long/);
    expect(rangePastEnd(19, 19)).not.toBeNull();
    expect(rangePastEnd(10, 19)).toBeNull();
    expect(rangePastEnd(23, 0)).toBeNull();
    expect(rangePastEnd(23, undefined)).toBeNull();
    expect(rangePastEnd(undefined, 19)).toBeNull();
  });
});

function aged(dir: string, name: string, ageMs: number): string {
  const p = join(dir, name);
  writeFileSync(p, "x");
  const when = new Date(Date.now() - ageMs);
  utimesSync(p, when, when);
  return p;
}
const ANCIENT = STALE_PARTIAL_AGE_MS * 10;

describe("partial downloads", () => {
  test("a partial's name is unique per call and promoting leaves nothing behind", () => {
    const dir = mk("web-partial-");
    const out = join(dir, "source.mp4");
    const a = partialPathFor(out);
    expect(a).not.toBe(partialPathFor(out));
    expect(a.endsWith(".part") && a.startsWith(`${out}.`)).toBe(true);
    writeFileSync(a, "bytes");
    promotePartial(a, out);
    expect(readdirSync(dir)).toEqual(["source.mp4"]);
    rmSync(dir, { recursive: true });
  });

  test("a sweep never removes a file the caller owns (a foreign .part included), and takes the litter of a killed run", () => {
    const dir = mk("web-sweep-");
    const mine = ["lecture.mp4.part", "Firefox-download.mkv.part", "manifest.json", "source.mp4", "source.en.vtt", "work.mp4"].map((n) => aged(dir, n, ANCIENT));
    aged(dir, "source.mp4.1234-1.part", ANCIENT);
    aged(dir, "source.f137.mp4.part-Frag12", ANCIENT);
    aged(dir, "source.f137.mp4.ytdl", ANCIENT);
    aged(dir, "source.faud-English.mp4", ANCIENT);
    aged(dir, "source.temp.mp4", ANCIENT);
    expect(sweepStalePartials(dir)).toBe(5);
    for (const f of mine) expect(existsSync(f)).toBe(true);
    rmSync(dir, { recursive: true });
  });

  test("a live download is never touched, the age gate can't be lowered, and nothing recurses", () => {
    const dir = mk("web-live-");
    const live = aged(dir, "source.mp4.999-1.part", 60_000);
    const dead = aged(dir, "source.mp4.111-1.part", ANCIENT);
    mkdirSync(join(dir, "video-1"));
    const nested = aged(join(dir, "video-1"), "source.mp4.7-1.part", ANCIENT);
    expect((sweepStalePartials as (d: string, ms?: number) => number)(dir, 0)).toBe(1);
    expect(existsSync(live) && existsSync(nested) && !existsSync(dead)).toBe(true);
    expect(sweepStalePartials(join(tmpdir(), "web-absent-dir-xyz"))).toBe(0);
    rmSync(dir, { recursive: true });
  });

  test("discardPartial removes one exact path and tolerates it being gone", () => {
    const dir = mk("web-discard-");
    const p = join(dir, "source.mp4.4-1.part");
    writeFileSync(p, "x");
    discardPartial(p);
    expect(existsSync(p)).toBe(false);
    expect(() => discardPartial(p)).not.toThrow();
    rmSync(dir, { recursive: true });
  });
});

describe("run and fetchToFile", () => {
  test("run answers output and exit code, runs no shell, and a program that can't start rejects", async () => {
    const r = await run(process.execPath, ["-e", "console.log('a b'); console.error('e'); process.exit(3)"]);
    expect([r.stdout.trim(), r.stderr.trim(), r.code]).toEqual(["a b", "e", 3]);
    const shellish = await run(process.execPath, ["-e", "console.log(process.argv[1])", "x; echo hacked"]);
    expect(shellish.stdout.trim()).toBe("x; echo hacked");
    await expect(run(join(tmpdir(), "no-such-program-xyz"), [])).rejects.toBeDefined();
  });

  test("run stops its own child on a timeout and on its signal, and keeps output to a cap", async () => {
    const slow = ["-e", "setTimeout(()=>{}, 60000)"];
    const t = await run(process.execPath, slow, { timeoutMs: 200 });
    expect(t.code).not.toBe(0);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    const started = Date.now();
    const a = await run(process.execPath, slow, { signal: ac.signal });
    expect(a.code).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
    const big = await run(process.execPath, ["-e", "console.log('y'.repeat(100000))"], { maxBytes: 1000 });
    expect(big.stdout.length).toBe(1000);
    expect(big.truncated).toBe(true);
  });

  test("run answers when the child it stopped is gone, though a program that child started still holds its output", async () => {
    const script = "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 8000)'], { stdio: 'inherit' }); setTimeout(()=>{}, 60000)";
    const started = Date.now();
    const t = await run(process.execPath, ["-e", script], { timeoutMs: 500 });
    expect(t.code).not.toBe(0);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 500);
    const a = await run(process.execPath, ["-e", script], { signal: ac.signal });
    expect(a.code).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(6_000);
  });

  test("run answers a child it stopped with what it had written, though its end is seen before its output is read", async () => {
    // Node looks for every ended child when any one ends: while the first child's output keeps this process busy, the
    // second writes and is stopped, and its end is then seen before its pipe is. (Bun looks at the pipe first.)
    const busy = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    const ac = new AbortController();
    const first = run(process.execPath, ["-e", "process.stdout.write('a')"], { onStdout: () => { busy(1_500); ac.abort(); busy(300); } });
    const second = run(process.execPath, ["-e", "setTimeout(() => process.stdout.write('b'.repeat(30000) + 'END'), 400); setTimeout(()=>{}, 60000)"], { signal: ac.signal });
    busy(300);
    const [, r] = await Promise.all([first, second]);
    expect(r.code).not.toBe(0);
    expect([r.stdout.length, r.stdout.slice(-3)]).toEqual([30_003, "END"]);
  });

  test("run answers a child it stopped within a moment, though a program that child started keeps writing", async () => {
    const chatter = "setInterval(() => process.stdout.write('x'), 5); setTimeout(() => process.exit(), 8000)";
    const script = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(chatter)}], { stdio: 'inherit' }); setTimeout(()=>{}, 60000)`;
    const started = Date.now();
    const r = await run(process.execPath, ["-e", script], { timeoutMs: 1_000 });
    expect(r.code).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(6_000);
  });

  test("run with a timeout too long for a timer runs to its end", async () => {
    const r = await run(process.execPath, ["-e", "setTimeout(() => console.log('done'), 300)"], { timeoutMs: 2 ** 31 });
    expect([r.stdout.trim(), r.code]).toEqual(["done", 0]);
  });

  test("fetchToFile writes a 2xx body, reports a non-2xx status without touching the file, and uses the download form", async () => {
    const dir = mk("web-dl-");
    const seen: (boolean | undefined)[] = [];
    const fetchFn = async (url: string, _init?: RequestInit, opts?: { download?: boolean }) => {
      seen.push(opts?.download);
      return url.endsWith("/ok") ? new Response("hello") : new Response("no", { status: 403 });
    };
    expect(await fetchToFile(fetchFn, "https://x.example/ok", join(dir, "a"))).toEqual({ ok: true, status: 200 });
    expect(await fetchToFile(fetchFn, "https://x.example/no", join(dir, "b"))).toEqual({ ok: false, status: 403 });
    expect(existsSync(join(dir, "b"))).toBe(false);
    expect(seen).toEqual([true, true]);
    rmSync(dir, { recursive: true });
  });
});
