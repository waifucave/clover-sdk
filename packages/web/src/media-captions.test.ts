// A video's transcript by every way the site gives one: which track is read, the second try, the next track, the
// person's sign-in, a translation, and what is said when none of them gives any. The info and the answers are made up in
// the shape of recorded ones (yt-dlp's field names; YouTube's addresses, where a machine translation has a `tlang`).
import { harness, isBun, type BunTestModule } from "./harness.test-support.ts";
import { expect } from "./expect.test-support.ts";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeDomainLists } from "./domains.ts";
import { captionTrack, captionTracks, JobManager, NOT_AVAILABLE_YET, videoCapBytes, videoDocument, viaYtDlp, type CaptionInfo, type CoreFetch, type MediaCtx, type SignInSeam, type SiteCookies, type WebDocument } from "./media/index.ts";
import { makeFake, type Fake, type FakeConfig } from "./media-fake-ytdlp.test-support.ts";

// @ts-ignore -- `bun:test` has no types under the Node-only configs (the fence, this package's own tsconfig); it is imported only under Bun.
const { describe, test } = await harness(isBun ? ((await import("bun:test")) as unknown as BunTestModule) : undefined);

const YT = "https://www.youtube.com/watch?v=abc123";
const at = (query: string) => `https://www.youtube.com/api/timedtext?v=abc123&${query}`;
const HEARD = at("kind=asr&lang=en-US&fmt=vtt"), ENGLISH = at("kind=asr&lang=en-US&fmt=vtt&tlang=en"), FRENCH = at("kind=asr&lang=en-US&fmt=vtt&tlang=fr");
const vtt = (words: string) => `WEBVTT\n\n00:00:00.000 --> 00:00:02.000\n${words}\n`;
const track = (url: string, ext = "vtt") => [{ ext: "json3", url: `${url}&other` }, { ext, url }];
/** As YouTube lists a video spoken in en-US: some 170 machine translations and, under `en-orig`, the one it heard. */
const AUTOMATIC = { aa: track(at("kind=asr&lang=en-US&fmt=vtt&tlang=aa")), en: track(ENGLISH), "en-orig": track(HEARD), fr: track(FRENCH) };
const INFO = { _type: "video", id: "abc123", title: "A video", extractor_key: "Youtube", webpage_url: YT, language: "en-US", subtitles: {}, automatic_captions: AUTOMATIC };

const DUMMY = "PROBE_COOKIE_dummy123";
const JAR = `# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSID\t${DUMMY}\n`;
const refusal = (status: number, headers: Record<string, string> = {}) => () => new Response("held back", { status, headers });
const file = (words: string) => () => new Response(vtt(words));
type Answers = Record<string, (() => Response) | (() => Response)[]>;

interface World {
  fake: Fake;
  tmp: string;
  /** The captions addresses asked for, in order, and what the person was asked. */
  asked: string[];
  person: string[];
  doc(): Promise<WebDocument>;
  save(want?: { audioOnly?: boolean }): ReturnType<typeof viaYtDlp>;
}

/** Runs `fn` over a fake yt-dlp and a site that gives `answers` in turn (the last one again and again). */
async function world(cfg: FakeConfig, answers: Answers, o: { cookies?: () => Promise<SiteCookies>; deadlineAt?: number }, fn: (w: World) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "web-captions-test-"));
  const tmp = join(root, "tmp");
  mkdirSync(tmp, { recursive: true });
  const fake = makeFake(join(root, "fake"), cfg);
  const jobs = new JobManager({ pollMs: 20, log: () => {} });
  const asked: string[] = [], person: string[] = [];
  const left = new Map(Object.entries(answers).map(([url, a]) => [url, Array.isArray(a) ? [...a] : [a]]));
  const fetch: CoreFetch = async (url) => {
    asked.push(url);
    const queue = left.get(url);
    if (queue === undefined) return new Response("nope", { status: 404 });
    return (queue.length > 1 ? queue.shift()! : queue[0]!)();
  };
  const signIn: SignInSeam | undefined = o.cookies === undefined ? undefined : {
    ...NOT_AVAILABLE_YET,
    cookies: (url, what) => { person.push(`${what}: ${url}`); return o.cookies!(); },
    signIn: async () => { person.push("sign-in page"); return "opened the sign-in page"; },
  };
  const ctx = (): MediaCtx => ({
    fetch, signal: new AbortController().signal, cancelled: () => false, blocked: () => mergeDomainLists(), tmpDir: tmp, freeBytes: async () => 1e12, askedUrl: YT,
    videoCap: videoCapBytes(undefined), written: new Set(), ...(o.deadlineAt === undefined ? {} : { deadlineAt: o.deadlineAt }),
  });
  const how = {
    programs: () => ({ ytDlp: fake.exe, jsRuntime: { kind: "deno" as const, path: "/staged/deno" }, ffmpegDir: "/staged/ffmpeg" }),
    env: fake.env, interpreter: process.execPath, ...(signIn === undefined ? {} : { signIn }),
  };
  try {
    await fn({
      fake, tmp, asked, person,
      async doc() {
        const d = await videoDocument(ctx(), YT, { ...how, comments: false, captionRetryMs: 1 });
        if (d === undefined || "stopped" in d) throw new Error(`no document: ${JSON.stringify(d)}`);
        return d;
      },
      save: (want = {}) => viaYtDlp(ctx(), YT, want, { ...how, jobs, document: { comments: false, captionRetryMs: 1 } }),
    });
    // Whatever came of it, nothing of the person's and no half file is left.
    expect(readdirSync(tmp).filter((n) => /^(signin|captions)-/.test(n))).toEqual([]);
  } finally {
    await jobs.close();
    rmSync(root, { recursive: true, force: true });
  }
}
const row = (name: string, cfg: FakeConfig, answers: Answers, fn: (w: World) => Promise<void>, o: Parameters<typeof world>[2] = {}): void => { test(name, () => world(cfg, answers, o, fn)); };
const SOUND = ". Its sound can be saved with video {audioOnly: true}";
/** Why there was no document. */
const stopped = (w: World): Promise<string> => w.doc().then(() => "a document", (e: unknown) => String(e));
const jar = async (): Promise<SiteCookies> => ({ kind: "jar", jar: JAR, browser: "firefox" });

describe("which track is read", () => {
  const names = (i: CaptionInfo) => captionTracks(i).map((t) => `${t.lang}${t.automatic ? " auto" : ""}${t.translated ? " translated" : ""}`);

  test("the language spoken before any machine translation of it, by its family: en-US finds en-orig, not en", () => {
    expect(names(INFO)).toEqual(["en-orig auto", "en auto translated", "aa auto translated", "fr auto translated"]);
    expect(captionTrack(INFO)).toEqual({ url: HEARD, lang: "en-orig", automatic: true });
  });

  test("what a person wrote before what the site heard; the very language before another of its family", () => {
    expect(names({ ...INFO, subtitles: { "en-GB": track("https://c.example/gb"), "en-US": track("https://c.example/us") } }).slice(0, 3)).toEqual(["en-US", "en-GB", "en-orig auto"]);
  });

  test("a person's translation comes after the language spoken, and first when there is nothing else", () => {
    const subtitles = { de: track("https://c.example/de"), en: track("https://c.example/en") };
    expect(names({ language: "ja", subtitles, automatic_captions: { "ja-orig": track("https://c.example/ja") } })).toEqual(["ja-orig auto", "en translated", "de translated"]);
    expect(names({ language: "ja", subtitles })).toEqual(["en translated", "de translated"]);
  });

  test("a site that doesn't say its language: the one it heard tells; else a person's, English first", () => {
    expect(names({ subtitles: { fr: track("https://c.example/fr") }, automatic_captions: { "pt-orig": track("https://c.example/pt") } })).toEqual(["pt-orig auto", "fr translated"]);
    expect(names({ subtitles: { fr: track("https://c.example/fr"), en: track("https://c.example/en") } })).toEqual(["en", "fr"]);
  });

  test("one file under two names is one track; the chat and formats no one here reads are none; a SubRip file and one handed over whole are", () => {
    expect(names({ language: "en", automatic_captions: { en: track(HEARD), "en-orig": track(HEARD) } })).toHaveLength(1);
    expect(names({ subtitles: { live_chat: [{ ext: "vtt", url: "https://c.example/chat" }], en: [{ ext: "json3", url: "https://c.example/j" }] } })).toEqual([]);
    expect(captionTracks({ subtitles: { en: track("https://c.example/en.srt", "srt"), zh: [{ ext: "srt", data: vtt("ni hao") }] } }).map((t) => [t.lang, t.data !== undefined])).toEqual([["en", false], ["zh", true]]);
  });
});

describe("the transcript, without anyone's sign-in", () => {
  row("the site holds its translations back and gives the original: that one is read, and nothing else is asked for", { info: INFO }, { [ENGLISH]: refusal(429), [HEARD]: file("Hello there.") }, async (w) => {
    const d = await w.doc();
    expect(d.markdown).toContain("## Transcript (en, automatic captions)\n\nHello there.");
    expect(d.facts.transcript).toBe(true);
    expect(d.facts.notes).toEqual([]);
    expect(w.asked).toEqual([HEARD]);
  });

  row("held back once, then given: a second try after a moment", { info: INFO }, { [HEARD]: [refusal(429), file("Second time.")] }, async (w) => {
    expect((await w.doc()).markdown).toContain("Second time.");
    expect(w.asked).toEqual([HEARD, HEARD]);
  });

  row("a fault of the site's or the network's gets its second try too", { info: INFO }, { [HEARD]: [() => { throw new Error("connection reset"); }, file("Back again.")] }, async (w) => {
    expect((await w.doc()).markdown).toContain("Back again.");
  });

  row("the next track when the first gives none: refused, gone, empty, or a page instead of captions", { info: { ...INFO, subtitles: { "en-US": track("https://c.example/us"), "en-GB": track("https://c.example/gb") } } }, { "https://c.example/us": refusal(404), "https://c.example/gb": () => new Response(""), [HEARD]: file("Third.") }, async (w) => {
    const d = await w.doc();
    expect(d.markdown).toContain("## Transcript (en, automatic captions)\n\nThird.");
    expect(w.asked).toEqual(["https://c.example/us", "https://c.example/gb", HEARD]);
  });

  row("a site that asks for a long wait isn't asked again", { info: { ...INFO, automatic_captions: { "en-orig": track(HEARD) } } }, { [HEARD]: refusal(429, { "retry-after": "3600" }) }, async (w) => {
    expect((await w.doc()).facts.notes).toEqual([`the captions could not be read. Tried: the automatic captions in en (the site answered 429)${SOUND}`]);
    expect(w.asked).toEqual([HEARD]);
  });

  row("the original can't be had: one translation, and it is said to be one; never the whole list", { info: INFO }, { [HEARD]: refusal(500), [ENGLISH]: file("Translated words."), [FRENCH]: file("Des mots.") }, async (w) => {
    const d = await w.doc();
    expect(d.markdown).toContain("## Transcript (en, automatic captions, translated)\n\nTranslated words.");
    expect(d.facts.notes).toEqual(["the transcript is a translation. Tried before it: the automatic captions in en (the site answered 500, twice)"]);
    expect(w.asked).toEqual([HEARD, HEARD, ENGLISH]);
  });

  row("nothing by any way: the note says what was tried and that the sound can be had", { info: INFO }, { [HEARD]: refusal(429), [ENGLISH]: refusal(429) }, async (w) => {
    const d = await w.doc();
    expect(d.facts.transcript).toBe(false);
    expect(d.facts.notes).toEqual([`the captions could not be read. Tried: the automatic captions in en (the site answered 429, twice); the site's translation in en (the site answered 429, twice)${SOUND}`]);
    expect(w.asked).toHaveLength(4);
    expect(w.fake.captionRuns()).toEqual([]);
  });

  row("captions that come in pieces are put together by yt-dlp, with nobody's cookies", { info: { ...INFO, language: "en", automatic_captions: {}, subtitles: { en: [{ ext: "vtt", protocol: "m3u8_native", url: "https://c.example/subs/en.m3u8" }] } }, captions: { en: vtt("In pieces.") } }, {}, async (w) => {
    expect((await w.doc()).markdown).toContain("## Transcript (en, captions)\n\nIn pieces.");
    const [run] = w.fake.captionRuns();
    expect(run!.args).not.toContain("--cookies");
    expect(run!.args).toContain("--skip-download");
    expect(run!.args.slice(-2)).toEqual(["--", YT]);
    expect(w.asked).toEqual([]);
  });
});

describe("refused: the person's sign-in, once", () => {
  const HELD = { [HEARD]: refusal(429), [ENGLISH]: refusal(429) };
  const NEEDS = { at: "captions" as const, value: DUMMY, stderr: "ERROR: Unable to download video subtitles for 'en-orig': HTTP Error 429: Too Many Requests\n" };

  row("the one track is read as the person, and the note says so; no cookie is in the document", { info: INFO, needsCookie: NEEDS, captions: { "en-orig": vtt("As the person.") } }, HELD, async (w) => {
    const d = await w.doc();
    expect(d.markdown).toContain("## Transcript (en, automatic captions)\n\nAs the person.");
    expect(d.facts.notes).toEqual(["the captions were read with the person's sign-in from firefox, after the site refused them without it"]);
    expect(w.person).toEqual([`captions: ${YT}`]);
    const runs = w.fake.captionRuns();
    expect(runs.map((r) => r.signedIn)).toEqual([true]);
    expect(runs[0]!.args).toContain("--write-auto-subs");
    expect(runs[0]!.args[runs[0]!.args.indexOf("--sub-langs") + 1]).toBe("en-orig");
    expect(JSON.stringify(d)).not.toContain(DUMMY);
    expect(w.asked).toEqual([HEARD, HEARD]);
  }, { cookies: jar });

  row("refused with it too: no third try and no sign-in page, and the note says both were tried", { info: INFO, needsCookie: { ...NEEDS, value: "another" } }, HELD, async (w) => {
    expect((await w.doc()).facts.notes).toEqual([`the captions could not be read. Tried: the automatic captions in en (the site answered 429, twice); the same with the person's sign-in (refused); the site's translation in en (the site answered 429, twice)${SOUND}`]);
    expect(w.person).toEqual([`captions: ${YT}`]);
    expect(w.fake.captionRuns()).toHaveLength(1);
  }, { cookies: jar });

  row("the person's browser can't be read: the note says why, in the seam's line", { info: INFO }, HELD, async (w) => {
    expect((await w.doc()).facts.notes[0]).toContain("; the person's sign-in (Firefox's cookies couldn't be read while Firefox holds them; closing Firefox and calling again may work);");
    expect(w.fake.captionRuns()).toEqual([]);
  }, { cookies: async () => ({ kind: "stopped", text: "Firefox's cookies couldn't be read while Firefox holds them; closing Firefox and calling again may work." }) });

  row("a missing file or a fault is no refusal: nobody is asked", { info: INFO }, { [HEARD]: refusal(503), [ENGLISH]: refusal(404) }, async (w) => {
    await w.doc();
    expect(w.person).toEqual([]);
  }, { cookies: jar });

  row("no answer from the person before the call ends: the document still comes, without the transcript", { info: INFO }, HELD, async (w) => {
    const d = await w.doc();
    expect(d.markdown).toContain("# A video");
    expect(d.facts.notes[0]).toContain("the person's sign-in (this call's time ran out)");
  }, { cookies: () => new Promise<SiteCookies>(() => {}), deadlineAt: Date.now() + 10_000 });

  row("the video's page refused, by a wall or by a 429: read as the person, asked once for the page and its captions", { info: INFO, needsCookie: { at: "info", value: DUMMY, stderr: "ERROR: HTTP Error 429: Too Many Requests\n" }, captions: { "en-orig": vtt("Both.") } }, HELD, async (w) => {
    expect((await w.doc()).markdown).toContain("Both.");
    expect(w.person).toEqual([`video: ${YT}`]);
    expect(w.fake.runs().map((r) => r.signedIn)).toEqual([false, true, true]);
  }, { cookies: jar });

  test("the page refused with the person's sign-in too: a wall opens the sign-in page, a 429 doesn't; without a sign-in the refusal is the answer", async () => {
    for (const [stderr, page] of [["ERROR: Sign in to confirm you're not a bot\n", true], ["ERROR: HTTP Error 429: Too Many Requests\n", false]] as const) {
      await world({ infoExit: 1, infoStderr: stderr }, {}, { cookies: jar }, async (w) => {
        expect(await stopped(w)).toContain(page ? "opened the sign-in page" : "with the person's sign-in too");
        expect(w.person).toEqual([`video: ${YT}`, ...(page ? ["sign-in page"] : [])]);
        expect(w.fake.runs()).toHaveLength(2);
      });
    }
    await world({ infoExit: 1, infoStderr: "ERROR: HTTP Error 429: Too Many Requests\n" }, {}, {}, async (w) => {
      expect(await stopped(w)).toContain("yt-dlp could not read this video: ERROR: HTTP Error 429");
    });
  });
});

describe("beside a video that is saved", () => {
  row("the captions are asked for while the video downloads, not after it", { info: INFO, fileBytes: 2000, partBytes: 1000, hold: true }, { [HEARD]: file("Early.") }, async (w) => {
    const saving = w.save();
    for (let i = 0; i < 1000 && w.asked.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(w.asked).toEqual([HEARD]);
    w.fake.set({ info: INFO, fileBytes: 2000 });
    const r = await saving;
    expect(r.kind === "saved" && r.document?.markdown).toContain("Early.");
    expect(w.asked).toEqual([HEARD]);
  });

  row("the video and its captions both refused: the person is asked once for both", { info: INFO, needsCookie: { at: "download", value: DUMMY, stderr: "ERROR: HTTP Error 403: Forbidden\n" }, captions: { "en-orig": vtt("For both.") } }, { [HEARD]: refusal(429) }, async (w) => {
    const r = await w.save();
    expect(r.kind).toBe("saved");
    expect(r.kind === "saved" && r.document?.markdown).toContain("For both.");
    expect(w.person).toEqual([`video: ${YT}`]);
    expect(w.fake.captionRuns().map((x) => x.signedIn)).toEqual([true]);
  }, { cookies: jar });

  row("the sound alone was asked for: the note doesn't point to it again", { info: { ...INFO, automatic_captions: {} }, ext: "m4a" }, {}, async (w) => {
    const r = await w.save({ audioOnly: true });
    expect(r.kind === "saved" && r.document?.facts.notes).toEqual(["the video has no captions, so there is no transcript"]);
  });
});
