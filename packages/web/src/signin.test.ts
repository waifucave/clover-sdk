// The sign-in entry on fakes: a fake runner that stands in for yt-dlp, plutil and the openers (nothing outside the test
// runs; no browser, profile, Keychain or account is read), a fake announcement, made-up jars with dummy values, and a
// temp folder of the test's own.
//
// The first rows are MOSS's sign-in plugin's own, with their expected lines unchanged, run through the few lines of
// wrapper that plugin becomes (`cookies`, `signIn`, `exportCookies` below, with MOSS's names and staged yt-dlp).
import { harness, isBun, type BunTestModule } from "./harness.test-support.ts";
import { expect } from "./expect.test-support.ts";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as signin from "./signin/index.ts";
import {
  browserOrder, CHROMIUM, openSiteSignIn, parseJar, readFailure, readSiteCookies, refusedSite, signInSeam, siteCookies, sweepJars, tempFiles, toJar,
  runLocally, whatOf, WeChatSession, type Browser, type Files, type Outside,
} from "./signin/index.ts";
import { businessFailure, viaWeChat, videoCapBytes, type CoreFetch, type MediaCtx, type SessionCheck } from "./media/index.ts";
import { readPost } from "./media/index.ts";
import { mergeDomainLists } from "./domains.ts";

// @ts-ignore -- `bun:test` has no types under the Node-only configs (the fence, this package's own tsconfig); it is imported only under Bun.
const { describe, test, before, after } = await harness(isBun ? ((await import("bun:test")) as unknown as BunTestModule) : undefined);
const HERE = dirname(fileURLToPath(import.meta.url));

/** A dummy cookie value for the site asked about, and one for another site in the same jar. */
const DUMMY = "PROBE_COOKIE_dummy123";
const OTHER = "OTHER_SITE_dummy456";
const YT = "https://www.youtube.com/watch?v=abc123";
const JAR = [
  "# Netscape HTTP Cookie File",
  `.youtube.com\tTRUE\t/\tTRUE\t0\tSID\t${DUMMY}`,
  `#HttpOnly_accounts.youtube.com\tFALSE\t/\tTRUE\t0\tLSID\tls-${DUMMY}`,
  `.google.com\tTRUE\t/\tTRUE\t0\tNID\t${OTHER}`,
  `.bank.example\tTRUE\t/\tTRUE\t0\tsession\t${OTHER}`,
  `.youtube.com\tTRUE\t/\tTRUE\t1\tOLD\texpired`,
].join("\n");

let root: string;
before(() => {
  root = mkdtempSync(join(tmpdir(), "web-signin-test-"));
});
after(() => {
  rmSync(root, { recursive: true, force: true });
});
/** Each row its own folder under `root`, so "no jar is left" looks at that row's alone. */
const fresh = (): string => mkdtempSync(join(root, "row-"));

type Step = { program: string; args: readonly string[] };
/** A fake runner: yt-dlp writes `jars[browser]` to its `--cookies` file, or says what `said[browser]` holds; a browser
 *  in neither has no store here. */
function fakeOutside(o: { def?: string; jars?: Partial<Record<Browser, string>>; said?: Partial<Record<Browser, string>> } = {}) {
  const steps: Step[] = [];
  const events: string[] = [];
  const outside: Outside = async (program, args) => {
    steps.push({ program, args });
    if (program === "plutil") {
      events.push("plutil");
      if (o.def === undefined) return { code: 1, stdout: "", stderr: "file does not exist" };
      return { code: 0, stdout: JSON.stringify({ LSHandlers: [{ LSHandlerURLScheme: "https", LSHandlerRoleAll: o.def }] }), stderr: "" };
    }
    if (program === "reg" || program === "xdg-settings") {
      events.push(program);
      return { code: 1, stdout: "", stderr: "" };
    }
    if (program.startsWith("staged:")) {
      const b = args[args.indexOf("--cookies-from-browser") + 1] as Browser;
      events.push(`read:${b}`);
      const jar = o.jars?.[b];
      if (jar !== undefined) {
        writeFileSync(args[args.indexOf("--cookies") + 1]!, jar);
        return { code: 2, stdout: "", stderr: "yt-dlp: error: You must provide at least one URL." };
      }
      return { code: 1, stdout: "", stderr: o.said?.[b] ?? `ERROR: could not find ${b} cookies database in "/somewhere"` };
    }
    events.push(`${program}:${args.join(" ")}`);
    return { code: 0, stdout: "", stderr: "" };
  };
  return { outside, steps, events };
}

// ---- MOSS's sign-in plugin as a wrapper around the entry (what its src/ and host/ become) ----
const MOSS = { app: "MOSS", tool: "WebFetch" };
const ytDlpProgram = (platform: NodeJS.Platform): string => `staged:${platform === "darwin" ? "bin/yt-dlp/yt-dlp_macos" : `bin/yt-dlp/yt-dlp${platform === "win32" ? ".exe" : ""}`}`;
const exportCookies = (url: string, o: { platform: NodeJS.Platform; outside: Outside; files: Files; nowSec: number; order: readonly Browser[] }) =>
  signin.exportCookies(url, { ...o, ytDlp: ytDlpProgram(o.platform), words: MOSS });
interface SignInContext { session?: string; api: { outside?: { run: Outside }; conversation?: { note(session: string, n: { label: string; text: string }): Promise<void> } } }
let machine: { platform: NodeJS.Platform; nowSec(): number; files: Files } = { platform: "darwin", nowSec: () => 1_000_000, files: tempFiles(tmpdir()) };
const base = (ctx: SignInContext) => ({ ...machine, ...(ctx.api.outside === undefined ? {} : { outside: ctx.api.outside.run }), ytDlp: ytDlpProgram(machine.platform), words: MOSS });
const cookies = (args: unknown, ctx: SignInContext) => {
  const note = ctx.api.conversation?.note;
  const s = ctx.session;
  return readSiteCookies((args as { url?: unknown } | null)?.url, base(ctx), s === undefined || note === undefined ? undefined : (text) => note(s, { label: "Sign-in", text }));
};
const signIn = (args: unknown, ctx: SignInContext) => openSiteSignIn((args as { url?: unknown }).url, (args as { browser?: unknown }).browser, base(ctx));
// ----

const useMachine = (platform: NodeJS.Platform, dir: string) => { machine = { platform, nowSec: () => 1_000_000, files: tempFiles(dir) }; };
const ctxOf = (outside: Outside, events: string[], session: string | null = "s1") => {
  const notes: string[] = [];
  const ctx: SignInContext = {
    ...(session === null ? {} : { session }),
    api: {
      outside: { run: (p, a, opts) => outside(p, a ?? [], opts) },
      conversation: { note: async (_s, n) => { events.push("note"); notes.push(n.text); } },
    },
  };
  return { ctx, notes };
};

describe("which browsers are read: at most one that may ask for the Keychain", () => {
  test("the default browser when yt-dlp reads it; Safari, Firefox or not known: Firefox, then the Chrome family", () => {
    expect(browserOrder("chrome")).toEqual(["chrome"]);
    expect(browserOrder("edge")).toEqual(["edge"]);
    expect(browserOrder("firefox")).toEqual(["firefox"]);
    for (const d of ["safari", undefined] as const) expect(browserOrder(d)).toEqual(["firefox", ...CHROMIUM]);
    expect(browserOrder("safari")).not.toContain("safari" as never);
  });

  test("it stops at the first Chrome-family browser that is there, whatever came of reading it", async () => {
    const dir = fresh();
    const { outside, events } = fakeOutside({ said: { brave: "ERROR: Failed to decrypt with the Keychain: user canceled" }, jars: { edge: JAR } });
    const got = await exportCookies(YT, { platform: "darwin", outside, files: tempFiles(dir), nowSec: 1_000_000, order: browserOrder("safari") });
    expect(events).toEqual(["read:firefox", "read:chrome", "read:brave"]);
    expect(got).toEqual({ kind: "failed", text: "Brave's cookies couldn't be read: the system's question to let MOSS read them was declined." });
  });

  test("Firefox with nothing for the site goes on to the first Chrome-family browser that is there, and no further", async () => {
    const dir = fresh();
    const { outside, events } = fakeOutside({ jars: { firefox: "# Netscape HTTP Cookie File\n.other.example\tTRUE\t/\tFALSE\t0\ta\tb\n", chrome: JAR, brave: JAR } });
    const got = await exportCookies(YT, { platform: "linux", outside, files: tempFiles(dir), nowSec: 1_000_000, order: browserOrder(undefined) });
    expect(events).toEqual(["read:firefox", "read:chrome"]);
    expect(got.kind).toBe("jar");
  });

  test("yt-dlp is the program the host names: the entry runs no copy of its own", async () => {
    const dir = fresh();
    const { outside, steps } = fakeOutside({ jars: { firefox: JAR } });
    await signin.exportCookies(YT, { platform: "linux", outside, files: tempFiles(dir), nowSec: 1_000_000, order: ["firefox"], ytDlp: "staged:host-named-yt-dlp" });
    expect(steps.map((s) => s.program)).toEqual(["staged:host-named-yt-dlp"]);
  });
});

describe("the one site's cookies", () => {
  test("only the asked site's cookies leave, expired ones dropped, written back as a jar yt-dlp reads", () => {
    const mine = siteCookies(parseJar(JAR), YT, 1_000_000);
    expect(mine.map((c) => c.name).sort()).toEqual(["LSID", "SID"]);
    const jar = toJar(mine);
    expect(jar).toContain(DUMMY);
    expect(jar).not.toContain(OTHER);
    expect(jar).toContain("#HttpOnly_accounts.youtube.com\tFALSE");
    expect(parseJar(jar).map((c) => c.name).sort()).toEqual(["LSID", "SID"]);
    expect(siteCookies(parseJar(".com\tTRUE\t/\tFALSE\t0\tx\ty\n.co.uk\tTRUE\t/\tFALSE\t0\tx\ty\n"), "https://bbc.co.uk/v", 0)).toEqual([]);
    // A short or old address takes the site's own cookies: youtu.be is YouTube's, twitter.com is X's.
    expect(siteCookies(parseJar(JAR), "https://youtu.be/abc123", 1_000_000).map((c) => c.name).sort()).toEqual(["LSID", "SID"]);
    expect(siteCookies(parseJar(`.x.com\tTRUE\t/\tTRUE\t0\tauth_token\t${DUMMY}\n`), "https://twitter.com/a/status/1", 0)).toHaveLength(1);
  });
});

describe("cookies(): a plain line first, the jar gone after, never another site's cookies", () => {
  test("the note comes before any browser is read; the answer holds only the site's cookies; no jar is left", async () => {
    const dir = fresh();
    useMachine("darwin", dir);
    const { outside, events } = fakeOutside({ def: "com.google.chrome", jars: { chrome: JAR } });
    const { ctx, notes } = ctxOf(outside, events);
    const r = await cookies({ url: YT }, ctx);
    // The note before any call outside the sandbox: before the default browser is looked up, before any read.
    expect(events).toEqual(["note", "plutil", "read:chrome"]);
    expect(notes[0]).toBe("youtube.com refused this video without your sign-in. MOSS reads this one site's cookies from your browser and doesn't keep them; your computer may ask once for access to the browser's saved keys.");
    expect("jar" in r && r.jar.includes(DUMMY)).toBe(true);
    expect(JSON.stringify(r)).not.toContain(OTHER);
    expect(readdirSync(dir)).toEqual([]);
    expect(notes.join("\n")).not.toContain(DUMMY);
  });

  test("with no conversation to say it in, nothing is read", async () => {
    useMachine("darwin", fresh());
    const { outside, events } = fakeOutside({ def: "com.google.chrome", jars: { chrome: JAR } });
    const { ctx } = ctxOf(outside, events, null);
    const r = await cookies({ url: YT }, ctx);
    expect(events).toEqual([]); // nothing ran outside the sandbox
    expect("text" in r && r.text).toContain("call WebFetch again");
  });

  test("a failed read answers a plain line, never yt-dlp's own words, and leaves no jar", async () => {
    const dir = fresh();
    useMachine("darwin", dir);
    const secret = `Traceback ... ${DUMMY} ... Keychain password prompt denied`;
    const { outside, events } = fakeOutside({ def: "com.google.chrome", said: { chrome: secret } });
    const { ctx } = ctxOf(outside, events);
    const r = await cookies({ url: YT }, ctx);
    expect(r).toEqual({ text: "Chrome's cookies couldn't be read: the system's question to let MOSS read them was declined." });
    expect(readdirSync(dir)).toEqual([]);
  });

  test("Windows app-bound encryption gives the plain line", async () => {
    useMachine("win32", fresh());
    expect(readFailure("chrome", "win32", "ERROR: Failed to decrypt cookie (v20 app-bound encryption)", false)).toContain("app-bound encryption");
    const { outside, events } = fakeOutside({ said: { firefox: "ERROR: could not find firefox cookies database", chrome: "ERROR: failed to decrypt: v20 cookies are app-bound" } });
    const { ctx } = ctxOf(outside, events);
    const r = await cookies({ url: YT }, ctx);
    expect("text" in r && r.text).toContain("Chrome on Windows locks its cookies to itself (app-bound encryption)");
    expect(events.filter((e) => e.startsWith("read:"))).toEqual(["read:firefox", "read:chrome"]);
  });

  test("Safari as the default: Firefox and the Chrome family are tried, Safari never", async () => {
    useMachine("darwin", fresh());
    const { outside, events, steps } = fakeOutside({ def: "com.apple.safari" });
    const { ctx } = ctxOf(outside, events);
    const r = await cookies({ url: YT }, ctx);
    expect(steps.some((s) => s.args.includes("safari"))).toBe(false);
    expect("text" in r && r.text).toContain("Safari, whose cookies MOSS doesn't read");
  });

  test("whatever the default browser, no program is asked for Safari's store or for Full Disk Access, and the note that announces the key question comes first", async () => {
    for (const def of ["com.apple.safari", "com.google.chrome", "org.mozilla.firefox", undefined]) {
      useMachine("darwin", fresh());
      const { outside, events, steps } = fakeOutside({ ...(def === undefined ? {} : { def }), jars: { chrome: JAR, firefox: JAR } });
      const { ctx, notes } = ctxOf(outside, events);
      await cookies({ url: YT }, ctx);
      expect(events[0]).toBe("note");
      expect(notes[0]).toContain("your computer may ask once for access to the browser's saved keys");
      const asked = steps.map((s) => `${s.program} ${s.args.join(" ")}`.toLowerCase()).join("\n");
      expect(asked).not.toContain("safari");
      expect(asked).not.toContain("full disk");
      expect(asked).not.toContain("privacy");
    }
  });

  test("a browser MOSS reads with no sign-in for the site: the site's sign-in page opens in it, and the answer says to call again", async () => {
    const dir = fresh();
    useMachine("darwin", dir);
    const { outside, events } = fakeOutside({ def: "com.apple.safari", jars: { firefox: "# Netscape HTTP Cookie File\n.other.example\tTRUE\t/\tFALSE\t0\ta\tb\n" } });
    const { ctx } = ctxOf(outside, events);
    const r = await cookies({ url: YT }, ctx);
    expect(events.filter((e) => !e.startsWith("read:"))).toEqual(["note", "plutil", `open:-b org.mozilla.firefox ${refusedSite(YT).signInUrl}`]);
    expect("text" in r && r.text).toContain("Firefox has none for it. MOSS opened YouTube's sign-in page");
    expect("text" in r && r.text).toContain("then call WebFetch again with the same address");
    expect(readdirSync(dir)).toEqual([]);
  });

  test("captions alone, in a browser with no sign-in for the site: the line says so and no page is opened", async () => {
    const dir = fresh();
    const { outside, events } = fakeOutside({ def: "org.mozilla.firefox", jars: { firefox: "# Netscape HTTP Cookie File\n.other.example\tTRUE\t/\tFALSE\t0\ta\tb\n" } });
    const said: string[] = [];
    const seam = signInSeam({ platform: "darwin", outside, files: tempFiles(dir), nowSec: () => 1_000_000, ytDlp: "staged:yt", words: MOSS, announce: async (t) => { said.push(t); } });
    expect(await seam.cookies!(YT, "captions")).toEqual({ kind: "stopped", text: "youtube.com refused this video's captions without the person's sign-in, and Firefox has none for it: once they sign in to youtube.com there, call WebFetch again with the same address." });
    expect(said[0]).toContain("youtube.com refused this video's captions without your sign-in.");
    expect(events.filter((e) => e.startsWith("open:"))).toEqual([]);
  });

  test("a jar a stopped host half left behind is removed at start", () => {
    const dir = fresh();
    const left = mkdtempSync(join(dir, "jar-"));
    writeFileSync(join(left, "cookies.txt"), DUMMY);
    sweepJars(dir);
    expect(existsSync(left)).toBe(false);
  });
});

describe("signIn(): the site's sign-in page in the person's browser", () => {
  test("opens the known sign-in page and says to call again; an unknown site's home page", async () => {
    useMachine("darwin", fresh());
    const { outside, events } = fakeOutside();
    const { ctx } = ctxOf(outside, events);
    const r = await signIn({ url: YT }, ctx);
    expect(events).toEqual(["plutil", `open:${refusedSite(YT).signInUrl}`]);
    expect(r.text).toContain("sign in there, then call WebFetch again");
    // The browser the cookies came from, when it isn't the default, on a Mac.
    events.length = 0;
    await signIn({ url: YT, browser: "chrome" }, ctx);
    expect(events).toEqual(["plutil", `open:-b com.google.chrome ${refusedSite(YT).signInUrl}`]);
    events.length = 0;
    await signIn({ url: YT, browser: "/Applications/Evil.app" }, ctx);
    expect(events).toEqual(["plutil", `open:${refusedSite(YT).signInUrl}`]);
    expect(refusedSite("http://video.example/v/1").signInUrl).toBe("https://video.example/");
  });
});

describe("the seam a host gets from the entry", () => {
  test("the media entry's yt-dlp path asks it only after the refusal, and the jar's value is in no answer", async () => {
    const dir = fresh();
    const { outside, events } = fakeOutside({ def: "com.google.chrome", jars: { chrome: JAR } });
    const said: string[] = [];
    const seam = signInSeam({ platform: "darwin", outside, files: tempFiles(dir), nowSec: () => 1_000_000, ytDlp: "staged:yt", words: MOSS, announce: async (t) => { events.push("note"); said.push(t); } });
    const got = await seam.cookies!(YT);
    expect(events).toEqual(["note", "plutil", "read:chrome"]);
    expect(got.kind === "jar" && got.jar.includes(DUMMY) && !got.jar.includes(OTHER)).toBe(true);
    expect(got.kind === "jar" && got.browser).toBe("chrome");
    expect(await seam.signIn!(YT, "chrome")).toContain("sign in there, then call WebFetch again");
    expect(said.join("\n")).not.toContain(DUMMY);
    expect(readdirSync(dir)).toEqual([]);
    // No announcement hook: nothing is read.
    const quiet = fakeOutside({ jars: { chrome: JAR } });
    const r = await signInSeam({ platform: "darwin", outside: quiet.outside, files: tempFiles(dir), nowSec: () => 0, ytDlp: "staged:yt" }).cookies!(YT);
    expect([r.kind, quiet.events]).toEqual(["stopped", []]);
  });

  test("the first line says what is being fetched: a post, a page, a video", async () => {
    const said: string[] = [];
    const { outside } = fakeOutside({ def: "com.google.chrome", jars: { chrome: JAR } });
    const seam = signInSeam({ platform: "darwin", outside, files: tempFiles(fresh()), nowSec: () => 1_000_000, ytDlp: "staged:yt", words: MOSS, announce: async (t) => { said.push(t); } });
    await seam.cookies!("https://www.reddit.com/r/example/comments/abc123/a_post/");
    await seam.cookies!("https://news.example/story/1");
    await seam.cookies!(YT);
    await seam.cookies!("https://news.example/clip/1", "video");
    expect(said.map((t) => /refused this (\w+) without/.exec(t)?.[1])).toEqual(["post", "page", "video", "video"]);
    expect(whatOf("https://bsky.app/profile/someone.example/post/3abc")).toBe("post");
  });

  test("runLocally runs a program directly and says when the time limit stopped it", async () => {
    const r = await runLocally(process.execPath, ["-e", "process.stdout.write('out'); process.stderr.write('err'); process.exit(3)"]);
    expect(r).toEqual({ code: 3, stdout: "out", stderr: "err" });
    const slow = await runLocally(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { timeoutMs: 300 });
    expect(slow.timedOut).toBe(true);
    let threw = false;
    try { await runLocally(join(fresh(), "no-such-program"), []); } catch { threw = true; }
    expect(threw).toBe(true);
  });

  test("the root and media entries never import the sign-in entry", () => {
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
    const outside = walk(HERE).filter((f) => f.endsWith(".ts") && !f.includes(`${join(HERE, "signin")}`) && !f.endsWith(".test.ts") && !f.endsWith(".test-support.ts"));
    expect(outside.length > 20).toBe(true);
    const importers = outside.filter((f) => /(?:\bfrom|\bimport)\s*\(?\s*["'][^"']*signin[^"']*["']/.test(readFileSync(f, "utf8")));
    expect(importers).toEqual([]);
  });
});

describe("WeChat Channels' yuanbao session", () => {
  const YB_JAR = [
    "# Netscape HTTP Cookie File",
    `.yuanbao.tencent.com\tTRUE\t/\tTRUE\t0\thy_token\ttok-${DUMMY}`,
    `.yuanbao.tencent.com\tTRUE\t/\tTRUE\t0\thy_user\tuser-1`,
    `.qq.com\tTRUE\t/\tTRUE\t0\tuin\t${OTHER}`,
  ].join("\n");
  const session = (o: { outside?: Outside; check?: (h: string) => Promise<SessionCheck>; configured?: string | null; announce?: (t: string) => Promise<void>; fetch?: CoreFetch; dir: string }) =>
    new WeChatSession({
      platform: "darwin", files: tempFiles(o.dir), nowSec: () => 1_000_000, ytDlp: "staged:yt", words: MOSS,
      fetch: o.fetch ?? (async () => new Response("{}")),
      ...(o.outside === undefined ? {} : { outside: o.outside }),
      ...(o.check === undefined ? {} : { check: o.check }),
      ...(o.announce === undefined ? {} : { announce: o.announce }),
      configured: () => o.configured ?? null,
    });

  test("yuanbao rejecting the session partway through says so, and that the person has to sign in again", () => {
    expect(businessFailure("auth")?.message).toBe("yuanbao rejected the WeChat session partway through resolving: the person has to sign in to yuanbao.tencent.com again.");
  });

  test("acquire(false) never reads the browser: with nothing configured it is refused", async () => {
    const dir = fresh();
    const { outside, events } = fakeOutside({ def: "com.google.chrome", jars: { chrome: YB_JAR } });
    const s = session({ outside, dir, announce: async () => { events.push("note"); } });
    const r = await s.acquire(false);
    expect([r.ok, events]).toEqual([false, []]);
    expect(s.readsBrowser).toBe(true);
  });

  test("acquire(true): the note first, one read, only yuanbao's cookies in the header, remembered in memory for the next call", async () => {
    const dir = fresh();
    const { outside, events } = fakeOutside({ def: "com.google.chrome", jars: { chrome: YB_JAR } });
    const checked: string[] = [];
    const s = session({ outside, dir, announce: async () => { events.push("note"); }, check: async (h) => { checked.push(h); return { state: "valid", header: h }; } });
    const r = await s.acquire(true);
    expect(events).toEqual(["note", "plutil", "read:chrome"]);
    expect(r.ok && r.cred.origin).toBe("browser:chrome");
    expect(r.ok && r.cred.header).toBe(`hy_token=tok-${DUMMY}; hy_user=user-1`);
    expect(checked.join("\n")).not.toContain(OTHER);
    const again = await s.acquire(true);
    expect(again.ok).toBe(true);
    expect(events).toEqual(["note", "plutil", "read:chrome"]); // the browser is not read again
    expect(readdirSync(dir)).toEqual([]);
  });

  test("no announcement hook: the browser is not read; no session there: yuanbao opens in that browser and the answer says to call again", async () => {
    const dir = fresh();
    const a = fakeOutside({ def: "com.google.chrome", jars: { chrome: YB_JAR } });
    const r1 = await session({ outside: a.outside, dir }).acquire(true);
    expect([r1.ok, a.events]).toEqual([false, []]);
    const b = fakeOutside({ def: "com.google.chrome", jars: { chrome: "# Netscape HTTP Cookie File\n.other.example\tTRUE\t/\tFALSE\t0\ta\tb\n" } });
    const r2 = await session({ outside: b.outside, dir, announce: async () => { b.events.push("note"); } }).acquire(true);
    expect(b.events).toEqual(["note", "plutil", "read:chrome", "open:https://yuanbao.tencent.com/"]);
    expect(!r2.ok && r2.failure.message).toBe("WeChat Channels needs the person's yuanbao.tencent.com sign-in, and Chrome has none that works. MOSS opened https://yuanbao.tencent.com/ in Chrome: ask them to sign in there (the WeChat QR code, or a phone number), then call WebFetch again with the same address.");
  });

  test("the media entry asks the browser only when there is no session it may use without it (here: none configured); every yuanbao call goes through the session's fetch, the download through the public one with no Cookie", async () => {
    const dir = fresh();
    const { outside, events } = fakeOutside({ def: "com.google.chrome", jars: { chrome: YB_JAR } });
    const sessionCalls: { url: string; cookie: string | null }[] = [];
    const sessionFetch: CoreFetch = async (url, init) => {
      sessionCalls.push({ url, cookie: new Headers(init?.headers).get("cookie") });
      if (url.endsWith("/api/getuserinfo")) return new Response(JSON.stringify({ name: "someone" }));
      if (url.endsWith("/api/weixin/get_parse_result")) return new Response(JSON.stringify({ code: 0, msg: "success", data: { wx_export_id: "export/ABC", desc: "A channel video" } }));
      if (url.endsWith("/api/findergetobjecturl")) return new Response(JSON.stringify({ videoUrl: "https://finder.video.qq.com/x/stodownload?token=t" }));
      return new Response("nope", { status: 404 });
    };
    const publicCalls: { url: string; cookie: string | null }[] = [];
    const publicFetch: CoreFetch = async (url, init) => {
      publicCalls.push({ url, cookie: new Headers(init?.headers).get("cookie") });
      return url.startsWith("https://finder.video.qq.com/") ? new Response(new Uint8Array(3000).fill(5), { headers: { "content-type": "video/mp4" } }) : new Response("nope", { status: 404 });
    };
    const s = session({ outside, dir, fetch: sessionFetch, announce: async () => { events.push("note"); } });
    const seam = signInSeam({ platform: "darwin", outside, files: tempFiles(dir), nowSec: () => 1_000_000, ytDlp: "staged:yt", words: MOSS, wechat: s });
    const tmp = fresh();
    const ctx: MediaCtx = { fetch: publicFetch, signal: new AbortController().signal, cancelled: () => false, blocked: () => mergeDomainLists(), tmpDir: tmp, freeBytes: async () => 1e12, videoCap: videoCapBytes(undefined), written: new Set() };
    const r = await viaWeChat(ctx, "https://weixin.qq.com/sph/abc", { signIn: seam });
    expect(r.kind).toBe("saved");
    expect(events).toEqual(["note", "plutil", "read:chrome"]);
    expect(sessionCalls.every((c) => new URL(c.url).hostname === "yuanbao.tencent.com")).toBe(true);
    expect(sessionCalls.map((c) => new URL(c.url).pathname)).toEqual(["/api/getuserinfo", "/api/weixin/get_parse_result", "/api/findergetobjecturl"]);
    expect(sessionCalls.every((c) => c.cookie === `hy_token=tok-${DUMMY}; hy_user=user-1`)).toBe(true);
    expect(publicCalls).toEqual([{ url: "https://finder.video.qq.com/x/stodownload?token=t", cookie: null }]);
    expect(JSON.stringify(r)).not.toContain(DUMMY);
  });
});

describe("Reddit with the person's cookies, after Reddit refused without them", () => {
  // CONSTRUCTED, not recorded: Reddit's post JSON in its documented listing shape (an anonymous reader gets 403, so no
  // answer could be recorded without an account). Not proven against Reddit: that needs a signed-in check.
  const LISTING = JSON.stringify([
    { kind: "Listing", data: { children: [{ kind: "t3", data: { title: "A post title", author: "poster", subreddit: "example", selftext: "The body.", score: 42, num_comments: 3, created_utc: 1_700_000_000, permalink: "/r/example/comments/abc123/a_post/", preview: { images: [{ source: { url: "https://preview.redd.it/pic.jpg?width=640" } }] } } }] } },
    { kind: "Listing", data: { children: [
      { kind: "t1", data: { author: "first", body: "A comment.", score: 5, created_utc: 1_700_000_100, replies: { kind: "Listing", data: { children: [{ kind: "t1", data: { author: "second", body: "A reply.", score: 1, created_utc: 1_700_000_200, replies: "" } }] } } } },
      { kind: "more", data: { count: 1 } },
    ] } },
  ]);
  const POST = "https://www.reddit.com/r/example/comments/abc123/a_post/";
  const RJAR = `# Netscape HTTP Cookie File\n.reddit.com\tTRUE\t/\tTRUE\t0\treddit_session\t${DUMMY}\n`;
  const OEMBED = () => new Response(JSON.stringify({ title: "A post title", author_name: "poster", html: `<a href="${POST}">x</a>` }));

  const setup = (o: { anon: number; signed?: number; jar?: boolean }) => {
    const order: string[] = [];
    const fetch: CoreFetch = async (url) => {
      order.push(`public ${new URL(url).pathname}`);
      if (url.includes("/oembed")) return OEMBED();
      return new Response(o.anon === 200 ? LISTING : "blocked", { status: o.anon });
    };
    const cookieFetch: CoreFetch = async (url, init) => {
      order.push(`cookie ${new URL(url).pathname} ${new Headers(init?.headers).get("cookie") === `reddit_session=${DUMMY}` ? "with-jar" : "WRONG"}`);
      return new Response(o.signed === 200 ? LISTING : "no", { status: o.signed ?? 403 });
    };
    const seam = { cookies: async (url: string) => { order.push(`seam ${url}`); return o.jar === false ? { kind: "stopped" as const, text: "the person has no browser here" } : { kind: "jar" as const, jar: RJAR, browser: "firefox" }; }, cookieFetch };
    return { order, ctx: { fetch, signal: new AbortController().signal, blocked: () => mergeDomainLists(), signIn: seam, nowSec: () => 1_000_000 } };
  };

  test("no refusal: the seam is never asked", async () => {
    const { order, ctx } = setup({ anon: 200 });
    const doc = await readPost(ctx, POST);
    expect(order).toEqual(["public /comments/abc123.json"]);
    expect(doc?.markdown).toContain("The body.");
  });

  test("a refusal: the seam is asked once, the same request retried once with the jar; the post, its body and comments come back, and the value is nowhere in them", async () => {
    const { order, ctx } = setup({ anon: 403, signed: 200 });
    const doc = await readPost(ctx, POST);
    expect(order).toEqual(["public /comments/abc123.json", `seam ${POST}`, "cookie /comments/abc123.json with-jar"]);
    expect(doc?.markdown).toContain("# A post title");
    expect(doc?.markdown).toContain("> The body.");
    expect(doc?.markdown).toContain("![Picture 1](https://preview.redd.it/pic.jpg?width=640)");
    expect(doc?.markdown).toContain("A reply.");
    expect(doc?.facts.comments).toEqual({ included: 1, replies: 1, total: 3 });
    expect(JSON.stringify(doc)).not.toContain(DUMMY);
  });

  test("refused again with the jar, or no jar: the public answer, with why the sign-in was not used, and no value", async () => {
    for (const o of [{ anon: 403, signed: 403 }, { anon: 403, jar: false }]) {
      const { order, ctx } = setup(o);
      const doc = await readPost(ctx, POST);
      expect(order.filter((s) => s.startsWith("seam"))).toHaveLength(1);
      expect(doc?.facts.notes.some((n) => n.startsWith("the person's sign-in was not used:"))).toBe(true);
      expect(doc?.markdown).toContain("Reddit shows this post's text, score and comments only to a signed-in reader.");
      expect(JSON.stringify(doc)).not.toContain(DUMMY);
    }
  });

  test("a cookie request that throws with the value in its message: a fixed line, and the value nowhere", async () => {
    const { order, ctx } = setup({ anon: 403 });
    const leaky: CoreFetch = async () => { throw new TypeError(`bad header value reddit_session=${DUMMY}`); };
    const doc = await readPost({ ...ctx, signIn: { cookies: ctx.signIn.cookies, cookieFetch: leaky } }, POST);
    expect(order.filter((s) => s.startsWith("seam"))).toHaveLength(1);
    expect(doc?.facts.notes).toContain("the person's sign-in was not used: the request with the person's cookies failed");
    expect(JSON.stringify(doc)).not.toContain(DUMMY);
  });

  test("a rate limit is not a refusal: the seam is not asked", async () => {
    const { order, ctx } = setup({ anon: 429, signed: 200 });
    await readPost(ctx, POST);
    expect(order.some((s) => s.startsWith("seam"))).toBe(false);
  });

  test("no cookie fetch from the host: the post JSON is not asked and the seam never is", async () => {
    const { order, ctx } = setup({ anon: 403, signed: 200 });
    const doc = await readPost({ ...ctx, signIn: { cookies: ctx.signIn.cookies } }, POST);
    expect(order).toEqual(["public /oembed"]);
    expect(doc?.facts.title).toBe("A post title");
  });

  test("X never asks the seam: no request it may make uses the person's cookies", async () => {
    const asked: string[] = [];
    const fetch: CoreFetch = async () => new Response("Not Found", { status: 404 });
    await readPost({ fetch, signal: new AbortController().signal, blocked: () => mergeDomainLists(), signIn: { cookies: async (u) => { asked.push(u); return { kind: "stopped", text: "x" }; }, cookieFetch: fetch } }, "https://x.com/someone/status/20").catch(() => undefined);
    expect(asked).toEqual([]);
  });
});
