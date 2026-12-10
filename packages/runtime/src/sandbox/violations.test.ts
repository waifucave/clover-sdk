// The `<sandbox_violations>` mechanism, platform-free: the profile tagging, the log-line parsing and
// attribution, the block's bounds, and the streams' lifecycle against a FAKE `log stream`: the
// per-command stream (readiness only on the echoed canary, the ready timeout, an abort, the drain window
// and cap, the read cap, the process-group ledger) and the realm's shared one (routing by full tag,
// concurrency, per-command caps, the idle window, the lifetime hand-over, the fallback). The real-`sandbox-exec` + real-`log stream` proof lives in
// violations.darwin.test.ts.
import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { liveProcessGroups } from "../process-groups.ts";
import { buildSeatbeltProfile } from "./profile.ts";
import {
  configureSharedViolationStreamForTest,
  formatSandboxViolations,
  logStreamArgsFor,
  newSandboxViolationTag,
  parseSandboxViolations,
  SandboxViolationCollector,
  setViolationMonitorSpawnersForTest,
  sharedLogStreamArgsFor,
  drainCanaryFor,
  VIOLATION_DRAIN_ECHO_TIMEOUT_MS,
  startViolationMonitor,
  tagSeatbeltDenials,
  VIOLATION_BLOCK_MAX_BYTES,
  VIOLATION_BLOCK_MAX_LINES,
  VIOLATION_DRAIN_CAP_MS,
  VIOLATION_DRAIN_QUIET_MS,
  VIOLATION_READ_MAX_BYTES,
  VIOLATION_TRACKED_MAX_LINES,
  type ViolationStreamProcess,
} from "./violations.ts";

const TAG = "winter-sbx-0123456789abcdef";
const MODIFIER = ` (with message "${TAG}")`;

/** Top-level forms of an SBPL profile, by the same quote-aware reading the tagger uses (test-side copy). */
function topLevelForms(profile: string): string[] {
  const forms: string[] = [];
  let depth = 0;
  let start = -1;
  for (let i = 0; i < profile.length; i++) {
    const ch = profile[i];
    if (ch === '"') {
      i++;
      while (i < profile.length && profile[i] !== '"') i += profile[i] === "\\" ? 2 : 1;
      continue;
    }
    if (ch === "(") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0) forms.push(profile.slice(start, i + 1));
    }
  }
  return forms;
}

describe("tagSeatbeltDenials", () => {
  test("every top-level deny form of a real Bash profile gets exactly one modifier; nothing else changes", () => {
    const profile = buildSeatbeltProfile({
      cwd: "/private/tmp/proj (with parens)",
      writableRoots: ["/private/tmp/scratch"],
      denyWritePaths: ["/private/tmp/proj (with parens)/secret \"quoted\""],
      denyReadPaths: ["/private/tmp/other"],
      denyWriteRegexes: ["^/private/tmp/proj/(.*/)?\\.env$"],
      denyWriteGlobFixedPrefixes: ["/private/tmp/proj"],
      allowNetwork: false,
      home: "/Users/someone",
      darwinUserTempDir: "/private/var/folders/xx/T",
    });
    const tagged = tagSeatbeltDenials(profile, TAG);
    expect(tagged).toBeDefined();
    // Removing every modifier gives the original back, byte for byte.
    expect(tagged!.split(MODIFIER).join("")).toBe(profile);
    const before = topLevelForms(profile);
    const after = topLevelForms(tagged!);
    expect(after).toHaveLength(before.length);
    for (let i = 0; i < before.length; i++) {
      if (before[i]!.startsWith("(deny")) expect(after[i]).toBe(`${before[i]!.slice(0, -1)}${MODIFIER})`);
      else expect(after[i]).toBe(before[i]!);
    }
    expect(after.some((f) => f.startsWith("(deny default"))).toBe(true);
    expect(after.filter((f) => f.startsWith("(deny")).every((f) => f.endsWith(`${MODIFIER})`))).toBe(true);
    expect(tagged).toContain(`(deny default${MODIFIER})`);
    expect(tagged).toContain(`(deny network*${MODIFIER})`);
  });

  test("a multi-line deny form is tagged at its own closing parenthesis; parentheses inside string and regex literals are not forms", () => {
    const profile = '(version 1)\n(deny default)\n(deny file-write-unlink\n  (literal "/a (b) \\"q\\"")\n  (regex #"^/x/(.*/)?y$"))\n(allow file-read*)\n';
    expect(tagSeatbeltDenials(profile, TAG)).toBe(
      `(version 1)\n(deny default${MODIFIER})\n(deny file-write-unlink\n  (literal "/a (b) \\"q\\"")\n  (regex #"^/x/(.*/)?y$")${MODIFIER})\n(allow file-read*)\n`,
    );
  });

  test("a comment is copied, never read as forms; a form merely starting with `deny...` is not a deny", () => {
    const profile = '; (deny nothing)\n(denyish x)\n(deny network*)\n';
    expect(tagSeatbeltDenials(profile, TAG)).toBe(`; (deny nothing)\n(denyish x)\n(deny network*${MODIFIER})\n`);
  });

  test("a regex literal is RAW, as Seatbelt reads it: parentheses and backslashes inside it are copied, and a `\\\"` inside it means untagged", () => {
    expect(tagSeatbeltDenials('(deny file-read* (regex #"^/a\\(b\\)/(.*)$"))', TAG)).toBe(`(deny file-read* (regex #"^/a\\(b\\)/(.*)$")${MODIFIER})`);
    // Seatbelt ends `#"...` at the first quote, so this profile does not mean what its builder meant.
    expect(tagSeatbeltDenials('(deny file-read* (regex #"^/a\\"b$"))', TAG)).toBeUndefined();
    expect(tagSeatbeltDenials('(deny file-read* (regex #"^/never-closed', TAG)).toBeUndefined();
  });

  test("a builder profile whose regexes hold a quote is tagged: they are plain strings now, never `#\"...\\\"`", () => {
    // Before the fix this profile carried `(regex #"^/Users/some\"one/...")` lines: Seatbelt refused it
    // (exit 65) and this tagger returned undefined for it.
    const profile = buildSeatbeltProfile({
      cwd: '/private/tmp/q"uo\\te (x);y é',
      denyWriteRegexes: ['^/private/tmp/q"uo\\\\te \\(x\\);y é/(.*/)?\\.key(/.*)?$'],
      allowNetwork: false,
      home: '/Users/some"one',
      darwinUserTempDir: "/private/var/folders/xx/T",
    });
    expect(profile).toContain('(regex "');
    const tagged = tagSeatbeltDenials(profile, TAG);
    expect(tagged).toBeDefined();
    expect(tagged!.split(MODIFIER).join("")).toBe(profile);
    const before = topLevelForms(profile);
    const after = topLevelForms(tagged!);
    expect(after).toHaveLength(before.length);
    for (let i = 0; i < before.length; i++) {
      if (before[i]!.startsWith("(deny")) expect(after[i]).toBe(`${before[i]!.slice(0, -1)}${MODIFIER})`);
      else expect(after[i]).toBe(before[i]!);
    }
    expect(after.some((f) => f.startsWith("(deny file-read* (regex \"^/Users/some\\\"one/") && f.endsWith(`${MODIFIER})`))).toBe(true);
  });

  test("fails closed to UNTAGGED: an unbalanced profile, an unterminated literal, or a tag that is not a plain token", () => {
    expect(tagSeatbeltDenials("(deny default", TAG)).toBeUndefined();
    expect(tagSeatbeltDenials("(deny default))", TAG)).toBeUndefined();
    expect(tagSeatbeltDenials('(deny file-read* (literal "/x))', TAG)).toBeUndefined();
    expect(tagSeatbeltDenials("(deny default)", 'x") (allow default')).toBeUndefined();
    expect(tagSeatbeltDenials("(deny default)", "")).toBeUndefined();
  });

  test("fresh tags are distinct plain tokens", () => {
    const a = newSandboxViolationTag();
    const b = newSandboxViolationTag();
    expect(a).not.toBe(b);
    expect(a).toMatch(/^winter-sbx-[0-9a-f]{16}-[0-9a-f]{12}$/);
    expect(b.slice(-13)).toBe(a.slice(-13)); // one realm part per realm: what its shared stream filters on
    expect(tagSeatbeltDenials("(deny default)", a)).toBe(`(deny default (with message "${a}"))`);
  });
});

// Shapes measured from the unified log on macOS 26 (paths sanitised): `eventMessage` is the kernel's
// report, then a newline, then the profile's `(with message ...)` text.
const m = (body: string, tag = TAG) => `${body}\n${tag}`;

describe("parseSandboxViolations", () => {
  test("only this tag's reports count; pid and duplicate-report prefixes go; repeats collapse in order", () => {
    const lines = parseSandboxViolations(
      [
        m("Sandbox: open(65502) deny(1) mach-lookup com.apple.lsd.mapdb"),
        m("Sandbox: open(65502) deny(1) mach-lookup com.apple.lsd.modifydb"),
        m("409 duplicate reports for Sandbox: open(65502) deny(1) mach-lookup com.apple.lsd.modifydb"),
        m("Sandbox: bash(65499) deny(1) file-write-create /private/var/folders/xx/T/proj/denied/x.txt"),
        m("Sandbox: nc(65549) deny(1) network-outbound remote:*:9"),
        m("1 duplicate report for Sandbox: nc(65550) deny(1) network-outbound remote:*:9"),
        // Another command's denial (a different tag), and an untagged report: never this command's.
        m("Sandbox: bash(1) deny(1) file-write-create /elsewhere", "winter-sbx-ffffffffffffffff"),
        "Sandbox: bash(2) deny(1) file-write-create /untagged",
        // `log` logs its own invocation, predicate included -- no newline-tag suffix, never a denial.
        `log run noninteractively, parent: 1 (bun), args: '/usr/bin/log' 'show' '--predicate' 'eventMessage ENDSWITH "${TAG}"'`,
      ],
      TAG,
    );
    expect(lines).toEqual([
      "open deny(1) mach-lookup com.apple.lsd.mapdb",
      "open deny(1) mach-lookup com.apple.lsd.modifydb",
      "bash deny(1) file-write-create /private/var/folders/xx/T/proj/denied/x.txt",
      "nc deny(1) network-outbound remote:*:9",
    ]);
  });

  test("the measured start-up denials every sandboxed process makes are dropped -- a failure with only those has no violations", () => {
    const baseline = [
      'Sandbox: bash(1) deny(1) file-ioctl path:/dev/dtracehelper ioctl-command:(_IO "h" 4)',
      "Sandbox: bash(1) deny(1) file-write-data /dev/tty",
      "Sandbox: bash(1) deny(1) ipc-posix-shm-read-data apple.shm.notification_center",
      "3 duplicate reports for Sandbox: bash(1) deny(1) ipc-posix-shm-read-data apple.shm.notification_center",
      "Sandbox: git(2) deny(1) mach-lookup com.apple.system.opendirectoryd.libinfo",
      "Sandbox: git(2) deny(1) mach-lookup com.apple.system.opendirectoryd.membership",
      "Sandbox: git(2) deny(1) mach-lookup com.apple.logd",
      "Sandbox: open(3) deny(1) mach-lookup com.apple.diagnosticd",
      "Sandbox: open(3) deny(1) mach-lookup com.apple.analyticsd",
    ].map((b) => m(b));
    expect(parseSandboxViolations(baseline, TAG)).toEqual([]);
    expect(parseSandboxViolations([...baseline, m("Sandbox: open(3) deny(1) mach-lookup com.apple.lsd.mapdb")], TAG)).toEqual(["open deny(1) mach-lookup com.apple.lsd.mapdb"]);
  });

  test("a process name with spaces or parentheses keeps its name; anything not shaped like a denial report is ignored", () => {
    expect(
      parseSandboxViolations(
        [
          m("Sandbox: Google Chrome Helper (Renderer)(77) deny(1) mach-lookup com.apple.windowserver.active"),
          m("Sandbox: something unexpected"),
          m(""),
        ],
        TAG,
      ),
    ).toEqual(["Google Chrome Helper (Renderer) deny(1) mach-lookup com.apple.windowserver.active"]);
  });
});

describe("SandboxViolationCollector", () => {
  test(`keeps at most ${VIOLATION_TRACKED_MAX_LINES} distinct denials and says when it stopped`, () => {
    const collector = new SandboxViolationCollector(TAG);
    for (let i = 0; i < VIOLATION_TRACKED_MAX_LINES + 5; i++) expect(collector.add(m(`Sandbox: bash(1) deny(1) file-write-create /x/${i}`))).toBe(true);
    expect(collector.add(m("Sandbox: bash(1) deny(1) file-write-data /dev/tty"))).toBe(true); // baseline is still this command's activity
    expect(collector.add(m("Sandbox: bash(1) deny(1) file-write-create /x/0", "winter-sbx-ffffffffffffffff"))).toBe(false);
    const report = collector.report();
    expect(report.lines).toHaveLength(VIOLATION_TRACKED_MAX_LINES);
    expect(report.truncated).toBe(true);
  });
});

describe("formatSandboxViolations", () => {
  const all = (lines: string[]) => ({ lines, truncated: false });

  test("claude's shape; no lines, no block", () => {
    expect(formatSandboxViolations(all([]))).toBe("");
    expect(formatSandboxViolations({ lines: [], truncated: true })).toBe("");
    expect(formatSandboxViolations(all(["open deny(1) mach-lookup com.apple.lsd.mapdb"]))).toBe(
      "<sandbox_violations>\nopen deny(1) mach-lookup com.apple.lsd.mapdb\n</sandbox_violations>",
    );
  });

  test(`at most ${VIOLATION_BLOCK_MAX_LINES} lines, the rest counted exactly`, () => {
    const lines = Array.from({ length: VIOLATION_BLOCK_MAX_LINES + 7 }, (_, i) => `bash deny(1) file-write-create /x/${i}`);
    const block = formatSandboxViolations(all(lines)).split("\n");
    expect(block[0]).toBe("<sandbox_violations>");
    expect(block.at(-1)).toBe("</sandbox_violations>");
    expect(block.slice(1, -2)).toEqual(lines.slice(0, VIOLATION_BLOCK_MAX_LINES));
    expect(block.at(-2)).toBe("… 7 more denials");
  });

  test(`at most ${VIOLATION_BLOCK_MAX_BYTES} bytes of lines, the rest counted exactly`, () => {
    const lines = Array.from({ length: 5 }, (_, i) => `bash deny(1) file-write-create /${String(i).repeat(1500)}`);
    const block = formatSandboxViolations(all(lines));
    const kept = block.split("\n").slice(1, -2);
    expect(kept).toEqual(lines.slice(0, 2));
    expect(Buffer.byteLength(kept.join("\n"), "utf8")).toBeLessThanOrEqual(VIOLATION_BLOCK_MAX_BYTES);
    expect(block.endsWith("… 3 more denials\n</sandbox_violations>")).toBe(true);
  });

  test("when reading stopped at its own cap the count is a floor, never a claim of completeness", () => {
    const lines = Array.from({ length: VIOLATION_BLOCK_MAX_LINES + 2 }, (_, i) => `bash deny(1) file-write-create /x/${i}`);
    expect(formatSandboxViolations({ lines, truncated: true }).split("\n").at(-2)).toBe("… at least 2 more denials");
    expect(formatSandboxViolations({ lines: lines.slice(0, 1), truncated: true }).split("\n").at(-2)).toBe("… more denials were not read");
  });
});

// --- the per-command stream, against a fake `log stream` ------------------------------------------

class FakeStream extends EventEmitter implements ViolationStreamProcess {
  static nextPid = 900_000;
  readonly pid = FakeStream.nextPid++;
  readonly stdout = new PassThrough();
  killedWith: NodeJS.Signals | number | undefined;
  closed = false;
  readonly args: readonly string[];
  constructor(args: readonly string[]) {
    super();
    this.args = args;
  }
  kill(signal?: NodeJS.Signals | number): boolean {
    this.killedWith = signal ?? "SIGTERM";
    this.close();
    return true;
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    setImmediate(() => {
      this.stdout.end();
      this.emit("close");
    });
  }
  line(eventMessage: string): void {
    if (!this.closed) this.stdout.write(`${JSON.stringify({ eventMessage, senderImagePath: "/System/Library/Extensions/Sandbox.kext/Contents/MacOS/Sandbox" })}\n`);
  }
}

/** A fake `log` whose header arrives at once and which echoes canary number `echoOn` (1-based), or every canary (`echoAll`), after `delayMs`. */
function fakeLog(opts: { echoOn?: number; echoAll?: boolean; delayMs?: number; header?: boolean } = {}) {
  const streams: FakeStream[] = [];
  let canaries = 0;
  const restore = setViolationMonitorSpawnersForTest({
    stream(args) {
      const stream = new FakeStream(args);
      streams.push(stream);
      if (opts.header !== false) setImmediate(() => stream.stdout.write('Filtering the log data using "..."\n'));
      return stream;
    },
    canary(message) {
      canaries++;
      if (opts.echoAll === true || (opts.echoOn !== undefined && canaries === opts.echoOn)) {
        const target = streams.find((s) => s.args.at(-1)!.includes(`"${message}"`)) ?? streams.at(-1)!;
        setTimeout(() => target.line(message), opts.delayMs ?? 0);
      }
    },
  });
  return { streams, canaries: () => canaries, restore };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("startViolationMonitor", () => {
  test("the stream's header is NOT readiness: the command may start only once a canary came back -- re-sent until one does", async () => {
    const log = fakeLog({ echoOn: 3 });
    try {
      const started = performance.now();
      const monitor = await startViolationMonitor(TAG, { lifetimeSeconds: 7 });
      expect(monitor).toBeDefined();
      expect(log.canaries()).toBeGreaterThanOrEqual(3); // the first two were never echoed
      expect(performance.now() - started).toBeGreaterThanOrEqual(90);
      expect(log.streams[0]!.args).toEqual(logStreamArgsFor(TAG, 7));
      monitor!.stop();
      expect(log.streams[0]!.killedWith).toBe("SIGKILL");
    } finally {
      log.restore();
    }
  });

  test("no canary within the ready timeout, an abort, a stream that dies, or a failing spawn: undefined, and nothing left running", async () => {
    let log = fakeLog({});
    try {
      expect(await startViolationMonitor(TAG, { lifetimeSeconds: 7, readyTimeoutMs: 80 })).toBeUndefined();
      expect(log.streams[0]!.killedWith).toBe("SIGKILL");
    } finally {
      log.restore();
    }
    log = fakeLog({});
    try {
      const turn = new AbortController();
      const pending = startViolationMonitor(TAG, { lifetimeSeconds: 7, readyTimeoutMs: 5_000, signal: turn.signal });
      setTimeout(() => turn.abort(), 20);
      const started = performance.now();
      expect(await pending).toBeUndefined();
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(log.streams[0]!.killedWith).toBe("SIGKILL");
      expect(await startViolationMonitor(TAG, { lifetimeSeconds: 7, signal: turn.signal })).toBeUndefined(); // already aborted: no stream at all
      expect(log.streams).toHaveLength(1);
    } finally {
      log.restore();
    }
    log = fakeLog({});
    try {
      const pending = startViolationMonitor(TAG, { lifetimeSeconds: 7, readyTimeoutMs: 5_000 });
      setTimeout(() => log.streams[0]!.close(), 20); // `log` refused (non-admin) and exited
      expect(await pending).toBeUndefined();
    } finally {
      log.restore();
    }
    const restore = setViolationMonitorSpawnersForTest({
      stream() {
        throw new Error("spawn failed");
      },
      canary() {},
    });
    try {
      expect(await startViolationMonitor(TAG, { lifetimeSeconds: 7 })).toBeUndefined();
    } finally {
      restore();
    }
    expect(await startViolationMonitor("not a tag!", { lifetimeSeconds: 7 })).toBeUndefined();
  });

  test("the stream is in the process-group ledger exactly while it lives", async () => {
    const log = fakeLog({ echoOn: 1 });
    try {
      const monitor = await startViolationMonitor(TAG, { lifetimeSeconds: 7 });
      const pid = log.streams[0]!.pid;
      expect(liveProcessGroups().some((g) => g.pgid === pid)).toBe(true);
      monitor!.stop();
      await sleep(20);
      expect(liveProcessGroups().some((g) => g.pgid === pid)).toBe(false);
    } finally {
      log.restore();
    }
  });

  test(`drain: waits while this command's lines keep coming (${VIOLATION_DRAIN_QUIET_MS} ms quiet), never past ${VIOLATION_DRAIN_CAP_MS} ms, then kills`, async () => {
    const log = fakeLog({ echoOn: 1 });
    try {
      const monitor = await startViolationMonitor(TAG, { lifetimeSeconds: 7 });
      const stream = log.streams[0]!;
      stream.line(m("Sandbox: bash(1) deny(1) file-write-create /a"));
      stream.line(m("Sandbox: bash(1) deny(1) file-write-create /other", "winter-sbx-ffffffffffffffff"));
      // Quiet window: one late line at +60 ms extends it; done ~100 ms after that.
      setTimeout(() => stream.line(m("Sandbox: bash(1) deny(1) file-write-create /late")), 60);
      const started = performance.now();
      const report = await monitor!.drain();
      const took = performance.now() - started;
      expect(report).toEqual({ lines: ["bash deny(1) file-write-create /a", "bash deny(1) file-write-create /late"], truncated: false });
      expect(took).toBeGreaterThanOrEqual(150);
      expect(took).toBeLessThan(VIOLATION_DRAIN_CAP_MS + 100);
      expect(stream.killedWith).toBe("SIGKILL");
      expect(await monitor!.drain()).toEqual(report); // idempotent
    } finally {
      log.restore();
    }
  });

  test("drain is hard-capped even while denials keep arriving", async () => {
    const log = fakeLog({ echoOn: 1 });
    try {
      const monitor = await startViolationMonitor(TAG, { lifetimeSeconds: 7 });
      const stream = log.streams[0]!;
      let n = 0;
      const storm = setInterval(() => stream.line(m(`Sandbox: open(1) deny(1) mach-lookup com.apple.lsd.modifydb ${n++}`)), 10);
      const started = performance.now();
      await monitor!.drain();
      clearInterval(storm);
      expect(performance.now() - started).toBeLessThan(VIOLATION_DRAIN_CAP_MS + 100);
    } finally {
      log.restore();
    }
  });

  test(`reading stops at ${VIOLATION_READ_MAX_BYTES} bytes: the stream is killed and the report says it is incomplete`, async () => {
    const log = fakeLog({ echoOn: 1 });
    try {
      const monitor = await startViolationMonitor(TAG, { lifetimeSeconds: 7 });
      const stream = log.streams[0]!;
      stream.line(m("Sandbox: open(1) deny(1) mach-lookup com.apple.lsd.mapdb"));
      const filler = m(`Sandbox: open(1) deny(1) mach-lookup com.apple.lsd.modifydb ${"x".repeat(4_000)}`);
      for (let written = 0; written <= VIOLATION_READ_MAX_BYTES; written += filler.length) stream.line(filler);
      await sleep(20);
      expect(stream.killedWith).toBe("SIGKILL");
      const report = await monitor!.drain();
      expect(report.truncated).toBe(true);
      expect(report.lines[0]).toBe("open deny(1) mach-lookup com.apple.lsd.mapdb");
    } finally {
      log.restore();
    }
  });

  test("the stream's own lifetime and filter: --timeout, this tag, the canary, diagnosticd dropped in logd", () => {
    const args = logStreamArgsFor(TAG, 12.2);
    expect(args.slice(0, 6)).toEqual(["stream", "--style", "ndjson", "--no-backtrace", "--timeout", "13"]);
    expect(args.at(-1)).toBe(
      `(sender == "Sandbox" AND eventMessage ENDSWITH "${TAG}" AND NOT (eventMessage CONTAINS "mach-lookup com.apple.diagnosticd")) OR eventMessage == "${TAG}-ready"`,
    );
  });
});

describe("the shared stream (one per realm, a tag from newSandboxViolationTag)", () => {
  const denied = (path: string, tag: string) => m(`Sandbox: bash(1) deny(1) file-write-create ${path}`, tag);
  /** The idle window and lifetime shortened so a row waits milliseconds, not minutes; restored after. */
  function shared(config: { idleMs?: number; lifetimeSeconds?: number } = {}, log: Parameters<typeof fakeLog>[0] = { echoAll: true }) {
    const fake = fakeLog(log);
    const restoreConfig = configureSharedViolationStreamForTest({ enabled: true, idleMs: 60_000, lifetimeSeconds: 300, ...config });
    return {
      ...fake,
      restore() {
        restoreConfig();
        fake.restore();
      },
    };
  }

  test("commands in a row share one confirmed stream: the second starts with no new stream and no new canary", async () => {
    const log = shared();
    try {
      const a = newSandboxViolationTag();
      const first = await startViolationMonitor(a, { lifetimeSeconds: 125 });
      expect(first).toBeDefined();
      expect(log.streams).toHaveLength(1);
      const canaries = log.canaries();
      expect(canaries).toBeGreaterThanOrEqual(1);
      const args = log.streams[0]!.args;
      const canary = /eventMessage == "([^"]+)"/.exec(args.at(-1)!)![1]!;
      expect(args).toEqual(sharedLogStreamArgsFor(a.slice(-12), canary, 300));
      first!.stop();
      const started = performance.now();
      const second = await startViolationMonitor(newSandboxViolationTag(), { lifetimeSeconds: 125 });
      expect(performance.now() - started).toBeLessThan(20);
      expect(second).toBeDefined();
      expect(log.streams).toHaveLength(1);
      expect(log.canaries()).toBe(canaries);
      expect(log.streams[0]!.killedWith).toBeUndefined();
      second!.stop();
    } finally {
      log.restore();
    }
  });

  test("the filter: this realm's tags only (ENDSWITH its realm part), the stream's own canary, this realm's drain canaries, diagnosticd dropped in logd", () => {
    expect(sharedLogStreamArgsFor("a1b2c3d4e5f6", "winter-sbx-00-ready", 301.5)).toEqual([
      "stream",
      "--style",
      "ndjson",
      "--no-backtrace",
      "--timeout",
      "302",
      "--predicate",
      `(sender == "Sandbox" AND eventMessage ENDSWITH "-a1b2c3d4e5f6" AND NOT (eventMessage CONTAINS "mach-lookup com.apple.diagnosticd")) OR eventMessage == "winter-sbx-00-ready" OR (eventMessage BEGINSWITH "drain-winter-sbx-" AND eventMessage ENDSWITH "-a1b2c3d4e5f6")`,
    ]);
  });

  test("a denial of command 1 is in command 1's report and not in command 2's", async () => {
    const log = shared();
    try {
      const a = newSandboxViolationTag();
      const one = await startViolationMonitor(a, { lifetimeSeconds: 125 });
      log.streams[0]!.line(denied("/one", a));
      const first = await one!.drain();
      expect(first.lines).toEqual(["bash deny(1) file-write-create /one"]);
      const b = newSandboxViolationTag();
      const two = await startViolationMonitor(b, { lifetimeSeconds: 125 });
      log.streams[0]!.line(denied("/one-again", a)); // command 1 is over: its line (a process it left) is dropped
      log.streams[0]!.line(denied("/two", b));
      const second = await two!.drain();
      expect(second.lines).toEqual(["bash deny(1) file-write-create /two"]);
      expect(log.streams).toHaveLength(1);
    } finally {
      log.restore();
    }
  });

  test("two concurrent commands each get only their own denials, and both start on ONE stream start", async () => {
    const log = shared();
    try {
      const a = newSandboxViolationTag();
      const b = newSandboxViolationTag();
      const [one, two] = await Promise.all([startViolationMonitor(a, { lifetimeSeconds: 125 }), startViolationMonitor(b, { lifetimeSeconds: 125 })]);
      expect(log.streams).toHaveLength(1);
      const stream = log.streams[0]!;
      stream.line(denied("/a1", a));
      stream.line(denied("/b1", b));
      stream.line(m("Sandbox: bash(1) deny(1) file-write-create /a1", `${a.slice(0, -12)}ffffffffffff`)); // same command part, another realm: not theirs
      stream.line(denied("/a2", a));
      const [reportA, reportB] = await Promise.all([one!.drain(), two!.drain()]);
      expect(reportA.lines).toEqual(["bash deny(1) file-write-create /a1", "bash deny(1) file-write-create /a2"]);
      expect(reportB.lines).toEqual(["bash deny(1) file-write-create /b1"]);
    } finally {
      log.restore();
    }
  });

  test("baseline denials are still dropped, and drain keeps its quiet window and cap per command", async () => {
    const log = shared();
    try {
      const a = newSandboxViolationTag();
      const b = newSandboxViolationTag();
      const one = await startViolationMonitor(a, { lifetimeSeconds: 125 });
      const two = await startViolationMonitor(b, { lifetimeSeconds: 125 });
      const stream = log.streams[0]!;
      stream.line(m("Sandbox: bash(1) deny(1) mach-lookup com.apple.system.opendirectoryd.libinfo", a));
      stream.line(m("Sandbox: bash(1) deny(1) file-ioctl path:/dev/dtracehelper fd:3", a));
      setTimeout(() => stream.line(denied("/late", a)), 60);
      // Another command's lines keep coming: they never extend this command's quiet window.
      const storm = setInterval(() => stream.line(denied("/b-storm", b)), 10);
      const started = performance.now();
      const report = await one!.drain();
      const took = performance.now() - started;
      clearInterval(storm);
      expect(report).toEqual({ lines: ["bash deny(1) file-write-create /late"], truncated: false });
      expect(took).toBeGreaterThanOrEqual(150);
      expect(took).toBeLessThan(VIOLATION_DRAIN_CAP_MS + 100);
      const own = setInterval(() => stream.line(m(`Sandbox: open(1) deny(1) mach-lookup com.apple.lsd.modifydb ${performance.now()}`, b)), 10);
      const capped = performance.now();
      await two!.drain();
      clearInterval(own);
      expect(performance.now() - capped).toBeLessThan(VIOLATION_DRAIN_CAP_MS + 100);
    } finally {
      log.restore();
    }
  });

  test(`a command's read cap (${VIOLATION_READ_MAX_BYTES} bytes) is its own: its report is incomplete, the other command's is whole, and the stream stops when both are done`, async () => {
    const log = shared();
    try {
      const a = newSandboxViolationTag();
      const b = newSandboxViolationTag();
      const one = await startViolationMonitor(a, { lifetimeSeconds: 125 });
      const two = await startViolationMonitor(b, { lifetimeSeconds: 125 });
      const stream = log.streams[0]!;
      stream.line(m("Sandbox: open(1) deny(1) mach-lookup com.apple.lsd.mapdb", a));
      const filler = m(`Sandbox: open(1) deny(1) mach-lookup com.apple.lsd.modifydb ${"x".repeat(4_000)}`, a);
      for (let written = 0; written <= VIOLATION_READ_MAX_BYTES; written += filler.length) stream.line(filler);
      stream.line(denied("/b", b));
      await sleep(20);
      const reportA = await one!.drain();
      expect(reportA.truncated).toBe(true);
      expect(reportA.lines[0]).toBe("open deny(1) mach-lookup com.apple.lsd.mapdb");
      expect(stream.killedWith).toBeUndefined(); // command 2 still reads
      const reportB = await two!.drain();
      expect(reportB).toEqual({ lines: ["bash deny(1) file-write-create /b"], truncated: false });
      await sleep(20);
      expect(stream.killedWith).toBe("SIGKILL");
      // The next command gets a fresh stream.
      const three = await startViolationMonitor(newSandboxViolationTag(), { lifetimeSeconds: 125 });
      expect(log.streams).toHaveLength(2);
      three!.stop();
    } finally {
      log.restore();
    }
  });

  test("the idle window: a command inside it reuses the stream; none, and the stream is killed and leaves the ledger", async () => {
    const log = shared({ idleMs: 80 });
    try {
      const one = await startViolationMonitor(newSandboxViolationTag(), { lifetimeSeconds: 125 });
      const pid = log.streams[0]!.pid;
      expect(liveProcessGroups().some((g) => g.pgid === pid)).toBe(true);
      one!.stop();
      await sleep(40);
      const two = await startViolationMonitor(newSandboxViolationTag(), { lifetimeSeconds: 125 });
      expect(log.streams).toHaveLength(1);
      await sleep(100); // a command running past the window keeps the stream
      expect(log.streams[0]!.killedWith).toBeUndefined();
      two!.stop();
      await sleep(40);
      expect(log.streams[0]!.killedWith).toBeUndefined();
      // Due 80 ms after the stop; a loaded runner may fire the timer and the close a little later: waited for, bounded.
      for (let waited = 0; waited < 2_000 && (log.streams[0]!.killedWith === undefined || liveProcessGroups().some((g) => g.pgid === pid)); waited += 20) await sleep(20);
      expect(log.streams[0]!.killedWith).toBe("SIGKILL");
      expect(liveProcessGroups().some((g) => g.pgid === pid)).toBe(false);
      const three = await startViolationMonitor(newSandboxViolationTag(), { lifetimeSeconds: 125 });
      expect(log.streams).toHaveLength(2);
      three!.stop();
    } finally {
      log.restore();
    }
  });

  test("a command that would outlive the stream's --timeout gets a fresh stream; the old one stops when its own command is done", async () => {
    const log = shared({ lifetimeSeconds: 10 });
    try {
      const one = await startViolationMonitor(newSandboxViolationTag(), { lifetimeSeconds: 8 });
      expect(log.streams[0]!.args).toContain("10");
      const longer = await startViolationMonitor(newSandboxViolationTag(), { lifetimeSeconds: 125 });
      expect(log.streams).toHaveLength(2);
      expect(log.streams[1]!.args.slice(4, 6)).toEqual(["--timeout", "125"]);
      expect(log.streams[0]!.killedWith).toBeUndefined();
      one!.stop();
      await sleep(10);
      expect(log.streams[0]!.killedWith).toBe("SIGKILL");
      longer!.stop();
    } finally {
      log.restore();
    }
  });

  test("a shared stream that dies before it confirms: that command falls back to its own stream within the same budget, and the next ones go straight to their own", async () => {
    const log = shared({}, {});
    try {
      const a = newSandboxViolationTag();
      const pending = startViolationMonitor(a, { lifetimeSeconds: 125, readyTimeoutMs: 2_000 });
      await sleep(10);
      expect(log.streams).toHaveLength(1);
      log.streams[0]!.close(); // the shared `log` exited
      await sleep(10);
      // The fallback: a stream of this command alone, filtered on its full tag.
      expect(log.streams).toHaveLength(2);
      expect(log.streams[1]!.args).toEqual(logStreamArgsFor(a, 125));
      log.streams[1]!.line(`${a}-ready`);
      const monitor = await pending;
      expect(monitor).toBeDefined();
      log.streams[1]!.line(denied("/x", a));
      expect((await monitor!.drain()).lines).toEqual(["bash deny(1) file-write-create /x"]);
      expect(log.streams[1]!.killedWith).toBe("SIGKILL");
      // Inside the retry window: straight to a command's own stream.
      const b = newSandboxViolationTag();
      const next = startViolationMonitor(b, { lifetimeSeconds: 125, readyTimeoutMs: 2_000 });
      await sleep(10);
      expect(log.streams).toHaveLength(3);
      expect(log.streams[2]!.args).toEqual(logStreamArgsFor(b, 125));
      log.streams[2]!.line(`${b}-ready`);
      (await next)!.stop();
    } finally {
      log.restore();
    }
  });

  test("a shared stream that never confirms: the command runs unreported after the ONE budget (no second wait), and nothing is left running", async () => {
    const log = shared({}, {});
    try {
      const started = performance.now();
      expect(await startViolationMonitor(newSandboxViolationTag(), { lifetimeSeconds: 125, readyTimeoutMs: 80 })).toBeUndefined();
      expect(performance.now() - started).toBeLessThan(400);
      expect(log.streams).toHaveLength(1);
      expect(log.streams[0]!.killedWith).toBe("SIGKILL");
    } finally {
      log.restore();
    }
    const failing = setViolationMonitorSpawnersForTest({
      stream() {
        throw new Error("spawn failed");
      },
      canary() {},
    });
    try {
      expect(await startViolationMonitor(newSandboxViolationTag(), { lifetimeSeconds: 125 })).toBeUndefined();
    } finally {
      failing();
    }
  });

  test("one command's abort while the stream confirms leaves it for the others", async () => {
    const log = shared({}, { echoAll: true, delayMs: 60 });
    try {
      const turn = new AbortController();
      const aborted = startViolationMonitor(newSandboxViolationTag(), { lifetimeSeconds: 125, signal: turn.signal });
      const other = startViolationMonitor(newSandboxViolationTag(), { lifetimeSeconds: 125 });
      setTimeout(() => turn.abort(), 10);
      expect(await aborted).toBeUndefined();
      const monitor = await other;
      expect(monitor).toBeDefined();
      expect(log.streams).toHaveLength(1);
      expect(log.streams[0]!.killedWith).toBeUndefined();
      monitor!.stop();
    } finally {
      log.restore();
    }
  });

  test("a stream that dies mid-command ends that command's drain at once with what it read; the next command starts a new one", async () => {
    const log = shared();
    try {
      const a = newSandboxViolationTag();
      const one = await startViolationMonitor(a, { lifetimeSeconds: 125 });
      log.streams[0]!.line(denied("/a", a));
      await sleep(5);
      log.streams[0]!.close();
      await sleep(5);
      expect((await one!.drain()).lines).toEqual(["bash deny(1) file-write-create /a"]);
      const two = await startViolationMonitor(newSandboxViolationTag(), { lifetimeSeconds: 125 });
      expect(two).toBeDefined();
      expect(log.streams).toHaveLength(2);
      two!.stop();
    } finally {
      log.restore();
    }
  });

  test("turned off (the test seam), every command uses its own stream as before", async () => {
    const log = fakeLog({ echoAll: true });
    const restore = configureSharedViolationStreamForTest({ enabled: false });
    try {
      const a = newSandboxViolationTag();
      const one = await startViolationMonitor(a, { lifetimeSeconds: 125 });
      expect(log.streams[0]!.args).toEqual(logStreamArgsFor(a, 125));
      one!.stop();
      expect(log.streams[0]!.killedWith).toBe("SIGKILL");
    } finally {
      restore();
      log.restore();
    }
  });
});

describe("the shared stream turned off", () => {
  test("every command starts a stream of its own, filtered on its full tag, and killed when it is done", async () => {
    const log = fakeLog({ echoAll: true });
    const restoreConfig = configureSharedViolationStreamForTest({ enabled: false });
    try {
      const a = newSandboxViolationTag();
      const b = newSandboxViolationTag();
      const one = await startViolationMonitor(a, { lifetimeSeconds: 125 });
      log.streams[0]!.line(m("Sandbox: bash(1) deny(1) file-write-create /a", a));
      expect((await one!.drain()).lines).toEqual(["bash deny(1) file-write-create /a"]);
      expect(log.streams[0]!.killedWith).toBe("SIGKILL");
      const two = await startViolationMonitor(b, { lifetimeSeconds: 125 });
      two!.stop();
      expect(log.streams).toHaveLength(2);
      expect(log.streams[0]!.args).toEqual(logStreamArgsFor(a, 125));
      expect(log.streams[1]!.args).toEqual(logStreamArgsFor(b, 125));
      expect(log.streams[1]!.killedWith).toBe("SIGKILL");
    } finally {
      restoreConfig();
      log.restore();
    }
  });
});

describe("a failed command on the shared stream waits for its own canary echo before draining", () => {
  const denied = (path: string, tag: string) => m(`Sandbox: bash(1) deny(1) file-write-create ${path}`, tag);

  test("its drain canary goes out first; a denial that arrives late but before the echo is in its report", async () => {
    const sent: string[] = [];
    const streams: FakeStream[] = [];
    let echoDrainAfterMs = 0;
    const restoreSpawners = setViolationMonitorSpawnersForTest({
      stream(args) {
        const stream = new FakeStream(args);
        streams.push(stream);
        setImmediate(() => stream.stdout.write("header\n"));
        return stream;
      },
      canary(message) {
        sent.push(message);
        setTimeout(() => streams.at(-1)!.line(message), message.startsWith("drain-") ? echoDrainAfterMs : 0);
      },
    });
    const restoreConfig = configureSharedViolationStreamForTest({ enabled: true, idleMs: 60_000 });
    try {
      const a = newSandboxViolationTag();
      const monitor = await startViolationMonitor(a, { lifetimeSeconds: 125 });
      echoDrainAfterMs = 250;
      const started = performance.now();
      // The command's denial comes 200 ms after its drain began (past the 100 ms quiet window), before the echo.
      setTimeout(() => streams[0]!.line(denied("/late", a)), 200);
      const report = await monitor!.drain();
      expect(report.lines).toEqual(["bash deny(1) file-write-create /late"]);
      expect(sent.filter((c) => c === drainCanaryFor(a)).length).toBeGreaterThanOrEqual(1);
      expect(performance.now() - started).toBeGreaterThanOrEqual(250 + VIOLATION_DRAIN_QUIET_MS - 5);
    } finally {
      restoreConfig();
      restoreSpawners();
    }
  });

  test("a successful command sends no drain canary", async () => {
    const log = fakeLog({ echoAll: true });
    const restoreConfig = configureSharedViolationStreamForTest({ enabled: true, idleMs: 60_000 });
    try {
      const monitor = await startViolationMonitor(newSandboxViolationTag(), { lifetimeSeconds: 125 });
      const before = log.canaries();
      monitor!.stop();
      await sleep(120);
      expect(log.canaries()).toBe(before);
    } finally {
      restoreConfig();
      log.restore();
    }
  });

  test(`no echo in ${VIOLATION_DRAIN_ECHO_TIMEOUT_MS} ms: the drain goes on as it would have, with what it has, bounded`, async () => {
    const streams: FakeStream[] = [];
    const restoreSpawners = setViolationMonitorSpawnersForTest({
      stream(args) {
        const stream = new FakeStream(args);
        streams.push(stream);
        setImmediate(() => stream.stdout.write("header\n"));
        return stream;
      },
      canary(message) {
        if (!message.startsWith("drain-")) setTimeout(() => streams.at(-1)!.line(message), 0); // the drain canary is never echoed
      },
    });
    const restoreConfig = configureSharedViolationStreamForTest({ enabled: true, idleMs: 60_000 });
    try {
      const a = newSandboxViolationTag();
      const monitor = await startViolationMonitor(a, { lifetimeSeconds: 125 });
      streams[0]!.line(denied("/a", a));
      const started = performance.now();
      const report = await monitor!.drain();
      const took = performance.now() - started;
      expect(report).toEqual({ lines: ["bash deny(1) file-write-create /a"], truncated: false });
      expect(took).toBeGreaterThanOrEqual(VIOLATION_DRAIN_ECHO_TIMEOUT_MS - 5);
      expect(took).toBeLessThan(VIOLATION_DRAIN_ECHO_TIMEOUT_MS + VIOLATION_DRAIN_CAP_MS + 150);
    } finally {
      restoreConfig();
      restoreSpawners();
    }
  });
});

describe("the default", () => {
  test("commands of this realm share one stream, with no seam set", async () => {
    const log = fakeLog({ echoAll: true });
    try {
      const one = await startViolationMonitor(newSandboxViolationTag(), { lifetimeSeconds: 125 });
      one!.stop();
      const two = await startViolationMonitor(newSandboxViolationTag(), { lifetimeSeconds: 125 });
      two!.stop();
      expect(log.streams).toHaveLength(1);
      expect(log.streams[0]!.args.at(-1)).toContain('OR eventMessage == "');
      expect(log.streams[0]!.killedWith).toBeUndefined();
    } finally {
      log.restore();
    }
  });
});
