// The per-command sandbox across the embedded Worker (`spawnEmbeddedWorker`'s `sandboxFor`): the host's function answers
// on the host's thread, the Worker's engine applies the same floors and failure rules as in-process, and every descriptor
// an answer hands over is closed exactly once on every path (a late answer, a cancelled command, a terminated Worker, a
// host that throws, a host that times out, a malformed answer). Then the real path: a session started by the same
// `spawnEmbeddedWorker` a host uses, its Bash spawn given per-command settings (macOS: a deny the session's settings lack,
// under the real Seatbelt; Linux: a real outer stage with a ready byte), and a session-level launcher reaching a Worker's
// spawn too.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, closeSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query, WINTER_BRAND, type SdkMessage } from "@waifucave/clover-agent-sdk";
import { spawnEmbeddedWorker } from "./embedded-host.ts";
import type { EmbeddedWorkerMessage } from "./embedded-protocol.ts";
import { hostSandboxForLedger } from "./embedded-sandbox-for-host.ts";
import { workerSandboxForBridge } from "./embedded-sandbox-for-worker.ts";
import { launcherBwrapPath, type SandboxFor } from "./sandbox/launcher.ts";
import type { SandboxSettings } from "./sandbox/profile.ts";
import { isSandboxAvailable, linuxSandboxReady } from "./sandbox/spawn.ts";
import { createSessionReadState } from "./tools/read-state.ts";
import type { ToolExecutionContext } from "./tools/registry.ts";
import { perCommandSandbox } from "./tools/sandbox-run-inputs.ts";
import "./tools/impl/bash.ts";
import { attachPersonFloor } from "./sandbox/person-floor.ts";
import { getRegisteredTool } from "./tools/registry.ts";
import { perCommandEnded, withSandboxForEnded } from "./sandbox/launcher.ts";

const WORKER_ENTRY = join(import.meta.dir, "embedded-worker.ts");
const TEMP: string[] = [];
afterAll(() => { for (const d of TEMP.splice(0)) rmSync(d, { recursive: true, force: true }); });
const temp = (label: string): string => { const d = realpathSync(mkdtempSync(join(tmpdir(), `clover-sbbridge-${label}-`))); TEMP.push(d); return d; };
const isOpen = (fd: number): boolean => { try { fstatSync(fd); return true; } catch { return false; } };
const openFds = (): number => readdirSync("/dev/fd").length;
/** A descriptor the host hands over: a fresh file opened for this row. */
const handOver = (): number => { const f = join(temp("fd"), "held"); writeFileSync(f, "held"); return openSync(f, "r"); };
const ownedLauncher = (fd: number): SandboxSettings => ({ launcher: { outer: [{ argv: ["/bin/true"], fds: [fd] }], fdsOwned: true } }) as SandboxSettings;

function fakeCtx(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  const cwd = overrides.cwd ?? temp("cwd");
  return {
    cwd, home: "/home/test", sessionId: "s1", toolUseId: "tu-1",
    readState: createSessionReadState({ cwd: process.cwd() }), emitFrame: () => {}, permissions: { probeReadAccess: () => "silent" },
    tempDir: temp("tmp"), sandboxSettings: attachPersonFloor({}, { denyRead: [], denyWrite: [] }),
    session: { setCwd() {}, addBoundedRoot() {}, removeBoundedRoot() {}, setPermissionMode() {}, getBoundedRoots: () => [], getPermissionMode: () => "default", getSessionRoot: () => cwd, setSessionRoot() {} },
    ...overrides,
  } as ToolExecutionContext;
}

/** The two halves joined as the channel joins them, the host's answers delayed by `delayMs`. */
function joined(fn: SandboxFor, o: { delayMs?: number; ended?: (s: SandboxSettings) => void } = {}) {
  const toHost: EmbeddedWorkerMessage[] = [];
  const ledger = hostSandboxForLedger(fn, o.ended);
  let worker!: ReturnType<typeof workerSandboxForBridge>;
  const post = (m: EmbeddedWorkerMessage) => {
    toHost.push(m);
    if (m.kind === "sandbox-for-request") ledger.request(m, (reply) => { setTimeout(() => worker.answer(reply), o.delayMs ?? 0); return true; });
    if (m.kind === "sandbox-for-taken") ledger.taken(m);
    if (m.kind === "sandbox-for-ended") ledger.ended(m);
  };
  worker = workerSandboxForBridge(post, (fd) => closeSync(fd));
  return { worker, ledger, toHost, kinds: () => toHost.map((m) => m.kind) };
}

describe("the bridge: the same rules as in-process, the descriptors closed exactly once on every path", () => {
  test("an answer reaches the engine as data; its spawn's end reaches the host's sandboxForEnded once, with the host's own object", async () => {
    const ended: SandboxSettings[] = [];
    const given: SandboxSettings[] = [];
    const j = joined(async () => { const s = { filesystem: { allowWrite: ["/x"] } } as SandboxSettings; given.push(s); return s; }, { ended: (s) => ended.push(s) });
    const per = await perCommandSandbox(fakeCtx({ sandboxFor: j.worker.sandboxFor }), { command: "true", background: false });
    expect(per?.ok).toBe(true);
    expect(j.kinds()).toEqual(["sandbox-for-request", "sandbox-for-taken"]);
    // The engine's release of the spawn (here: the caller returned before spawning) ends it.
    const { perCommandEnded } = await import("./sandbox/launcher.ts");
    perCommandEnded((per as { settings: SandboxSettings }).settings);
    perCommandEnded((per as { settings: SandboxSettings }).settings);
    expect(j.kinds()).toEqual(["sandbox-for-request", "sandbox-for-taken", "sandbox-for-ended"]);
    expect(ended).toEqual(given);
    expect(ended[0]).toBe(given[0]!); // the very object the host returned
  });

  test("a host that times out: refused; its late answer's descriptor is closed when it comes, and its spawn ended", async () => {
    const fd = handOver();
    const before = openFds();
    const ended: SandboxSettings[] = [];
    const j = joined(async () => ownedLauncher(fd), { delayMs: 300, ended: (s) => ended.push(s) });
    const per = await perCommandSandbox(fakeCtx({ sandboxFor: j.worker.sandboxFor, sandboxForTimeoutMs: 50 }), { command: "true", background: false });
    expect(per).toEqual({ ok: false, reason: expect.stringContaining("did not answer in 0.05 s") });
    await Bun.sleep(500);
    expect(isOpen(fd)).toBe(false);
    expect(j.kinds()).toEqual(["sandbox-for-request", "sandbox-for-taken", "sandbox-for-ended"]);
    expect(ended.length).toBe(1);
    expect(openFds()).toBe(before - 1);
  });

  test("a host that throws: refused with its reason, nothing to close", async () => {
    const j = joined(async () => { throw new Error("host says no"); });
    const per = await perCommandSandbox(fakeCtx({ sandboxFor: j.worker.sandboxFor }), { command: "true", background: false });
    expect(per).toEqual({ ok: false, reason: expect.stringContaining("host says no") });
    expect(j.kinds()).toEqual(["sandbox-for-request"]);
  });

  test("a cancelled command: the open request refused at once; the answer that comes later is closed and ended, exactly once", async () => {
    const fd = handOver();
    const ended: SandboxSettings[] = [];
    const j = joined(async () => ownedLauncher(fd), { delayMs: 200, ended: (s) => ended.push(s) });
    const asked = perCommandSandbox(fakeCtx({ sandboxFor: j.worker.sandboxFor }), { command: "true", background: false });
    await Bun.sleep(20);
    j.worker.close("the session was cancelled");
    expect(await asked).toEqual({ ok: false, reason: expect.stringContaining("the session was cancelled") });
    await Bun.sleep(400);
    expect(isOpen(fd)).toBe(false);
    expect(j.kinds()).toEqual(["sandbox-for-request", "sandbox-for-taken", "sandbox-for-ended"]);
    expect(ended.length).toBe(1);
    // After close, nothing new is asked.
    expect(await perCommandSandbox(fakeCtx({ sandboxFor: j.worker.sandboxFor }), { command: "true", background: false })).toEqual({ ok: false, reason: expect.stringContaining("cancelled") });
  });

  test("a malformed answer: refused, the descriptors it names closed, its spawn ended", async () => {
    const fd = handOver();
    const j = joined(async () => ({ launcher: { fdsOwned: true, outer: [{ argv: [7], fds: [fd] }] } }) as unknown as SandboxSettings);
    const per = await perCommandSandbox(fakeCtx({ sandboxFor: j.worker.sandboxFor }), { command: "true", background: false });
    expect(per).toEqual({ ok: false, reason: expect.stringContaining("argv is not text") });
    expect(isOpen(fd)).toBe(false);
    expect(j.kinds()).toEqual(["sandbox-for-request", "sandbox-for-taken", "sandbox-for-ended"]);
  });

  test("an answer that turns the sandbox off: refused by the floors in the Worker, its descriptor closed, its spawn ended", async () => {
    const fd = handOver();
    const ended: SandboxSettings[] = [];
    const j = joined(async () => ({ ...ownedLauncher(fd), allowUnsandboxedCommands: true }) as SandboxSettings, { ended: (s) => ended.push(s) });
    const per = await perCommandSandbox(fakeCtx({ sandboxFor: j.worker.sandboxFor }), { command: "true", background: false });
    expect(per).toEqual({ ok: false, reason: expect.stringContaining("allowUnsandboxedCommands") });
    expect(isOpen(fd)).toBe(false);
    expect(ended.length).toBe(1);
  });

  test("a Worker terminated after it TOOK an answer: the host never closes it, even with the SAME file reopened onto the same number", async () => {
    const ended: SandboxSettings[] = [];
    const file = join(temp("same"), "held");
    writeFileSync(file, "held");
    const a = openSync(file, "r");
    const ledger = hostSandboxForLedger(async () => ownedLauncher(a), (s) => ended.push(s));
    ledger.request({ id: 1, call: { command: "x" } }, () => true);
    await Bun.sleep(10);
    ledger.taken({ id: 1 });
    // The Worker's runtime closed `a` right after its spawn; another session opens the very same file and gets the same number.
    closeSync(a);
    const reopened = openSync(file, "r");
    try {
      expect(reopened).toBe(a);
      ledger.workerGone(); // the session is killed while its command still runs
      expect(isOpen(reopened)).toBe(true);
      const buf = Buffer.alloc(4);
      expect(readSync(reopened, buf, 0, 4, 0)).toBe(4); // still usable
      expect(buf.toString()).toBe("held");
      expect(ended.length).toBe(1);
      ledger.workerGone();
      expect(ended.length).toBe(1);
    } finally { if (isOpen(reopened)) closeSync(reopened); }
  });

  test("a Worker terminated before it took an answer: the host closes exactly what it handed over, nothing else", async () => {
    const ended: SandboxSettings[] = [];
    const before = openFds();
    const b = handOver();
    const bystander = handOver();
    const ledger = hostSandboxForLedger(async () => ownedLauncher(b), (s) => ended.push(s));
    ledger.request({ id: 1, call: { command: "x" } }, () => true);
    await Bun.sleep(10);
    ledger.workerGone();
    expect(isOpen(b)).toBe(false);
    expect(isOpen(bystander)).toBe(true);
    expect(ended.length).toBe(1);
    closeSync(bystander);
    expect(openFds()).toBe(before);
  });

  test("the channel's own rules: an id the Worker never asked, a second answer, a repeated request id: ignored", async () => {
    const fd = handOver();
    const posts: EmbeddedWorkerMessage[] = [];
    const w = workerSandboxForBridge((m) => posts.push(m), (n) => closeSync(n));
    w.answer({ id: 99, settings: ownedLauncher(fd) });
    expect(isOpen(fd)).toBe(true); // never ours: its numbers are not closed here
    expect(posts).toEqual([]);
    closeSync(fd);
    let calls = 0;
    const ledger = hostSandboxForLedger(async () => { calls++; return {} as SandboxSettings; });
    ledger.request({ id: 1, call: {} }, () => true);
    ledger.request({ id: 1, call: {} }, () => true);
    ledger.request({ id: -3, call: {} }, () => true);
    await Bun.sleep(5);
    expect(calls).toBe(1);
  });
});

test("attempt counts the spawns of ONE call: two engines' calls in one process with the same provider-chosen toolUseId each start at 0", async () => {
  const seen: number[] = [];
  const fn: SandboxFor = async (c) => { seen.push(c.attempt); return { filesystem: { allowWrite: [] } } as unknown as SandboxSettings; };
  // Each tool call gets its own context (the registry builds one per call): here two sessions' calls, one id.
  const one = fakeCtx({ sandboxFor: fn, toolUseId: "call_0" });
  const other = fakeCtx({ sandboxFor: fn, toolUseId: "call_0", sessionId: "s2" });
  await perCommandSandbox(one, { command: "true", background: false });
  await perCommandSandbox(one, { command: "true", background: false }); // a retry of the same call
  await perCommandSandbox(other, { command: "true", background: false });
  expect(seen).toEqual([0, 1, 0]);
});

describe("the end of a spawn, in process", () => {
  test("a host that returns ONE settings object for two commands: the second is refused with a plain reason, the first still ends once", async () => {
    const ended: SandboxSettings[] = [];
    const shared = { filesystem: { allowWrite: [] } } as unknown as SandboxSettings;
    const fn = withSandboxForEnded(async () => shared, (s) => ended.push(s));
    const first = await perCommandSandbox(fakeCtx({ sandboxFor: fn }), { command: "true", background: false });
    expect(first?.ok).toBe(true);
    const second = await perCommandSandbox(fakeCtx({ sandboxFor: fn }), { command: "true", background: false });
    expect(second).toEqual({ ok: false, reason: expect.stringContaining("returned the same settings object") });
    perCommandEnded((first as { settings: SandboxSettings }).settings);
    expect(ended).toEqual([shared]);
  });

  test("Bash: a throw after the host's answer and before the spawn still ends the spawn and closes its descriptors", async () => {
    const fd = handOver();
    const ended: SandboxSettings[] = [];
    let answered = false;
    const ctx = fakeCtx({ sandboxFor: withSandboxForEnded(async () => { answered = true; return { filesystem: { allowWrite: [] }, launcher: { outer: [{ argv: ["/bin/true"], fds: [fd] }], fdsOwned: true } } as unknown as SandboxSettings; }, (s) => ended.push(s)) });
    // `tempDir` after the answer: read once when the answer's inputs are drawn (perCommandSandbox spreads the context), then
    // by Bash's foreground set-up (its cwd capture file), which throws here: the stretch between the answer and `runCommand`.
    const tempDir = ctx.tempDir;
    let readsAfter = 0;
    Object.defineProperty(ctx, "tempDir", { get() { if (answered && ++readsAfter >= 2) throw new Error("set-up failed"); return tempDir; } });
    await expect(getRegisteredTool("Bash")!.executor!.execute({ command: "echo never", description: "x" }, ctx)).rejects.toThrow("set-up failed");
    expect(isOpen(fd)).toBe(false);
    expect(ended.length).toBe(1);
  });
});

// THE REAL PATH: a session in a Worker, exactly as a host starts one.
function sessionEnv(home: string): Record<string, string> {
  return { PATH: process.env.PATH ?? "/usr/bin:/bin", WINTER_HOME: home, WINTER_DISABLE_GIT_INSTRUCTIONS: "1" };
}
async function bashInWorker(o: { cwd: string; command: string; sandboxFor?: SandboxFor; ended?: (s: SandboxSettings) => void; sandbox?: Record<string, unknown> }): Promise<{ result: string; isError: boolean }> {
  const messages: SdkMessage[] = [];
  for await (const m of query({
    prompt: `CALL Bash ${JSON.stringify({ command: o.command })}`,
    options: {
      model: "winter-test/calls", cwd: o.cwd, env: sessionEnv(temp("home")), allowedTools: ["Bash"],
      ...(o.sandbox !== undefined ? { sandbox: o.sandbox } : {}),
      spawnClaudeCodeProcess: (spawn) => spawnEmbeddedWorker({ workerEntry: WORKER_ENTRY, spawn, ...(o.sandboxFor ? { sandboxFor: o.sandboxFor } : {}), ...(o.ended ? { sandboxForEnded: o.ended } : {}) }),
    } as Parameters<typeof query>[0]["options"],
  })) messages.push(m);
  const result = messages.find((m) => (m as { type?: string }).type === "result") as { result?: string } | undefined;
  const parsed = JSON.parse(result?.result ?? "[]") as Array<{ name: string; isError: boolean; content: string }>;
  return { result: parsed[0]?.content ?? "", isError: parsed[0]?.isError ?? true };
}

/** This process's open descriptors: number → what it is (Linux: its /proc link; macOS: the number only). */
function openSet(): Map<string, string> {
  const dir = process.platform === "linux" ? "/proc/self/fd" : "/dev/fd";
  const out = new Map<string, string>();
  for (const n of readdirSync(dir)) {
    let what = "";
    if (process.platform === "linux") { try { what = readlinkSync(`${dir}/${n}`); } catch { continue; } }
    out.set(n, what);
  }
  return out;
}
/** macOS: what this process's descriptors `nums` are, from `lsof` on its OWN pid (type and name), for the log only. */
function namedHere(nums: string[]): Map<string, string> {
  const out = new Map<string, string>();
  if (process.platform !== "darwin" || nums.length === 0) return out;
  const r = Bun.spawnSync(["/usr/sbin/lsof", "-nP", "-a", "-p", String(process.pid), "-d", nums.join(","), "-Fftn"], { stdout: "pipe", stderr: "ignore" });
  let fd = "", type = "";
  for (const line of r.stdout.toString().split("\n")) {
    if (line.startsWith("f")) { fd = line.slice(1); type = ""; }
    else if (line.startsWith("t")) { type = line.slice(1); if (fd !== "") out.set(fd, type); }
    else if (line.startsWith("n") && fd !== "") out.set(fd, `${type} ${line.slice(1)}`.trim());
  }
  return out;
}
const extrasOf = (now: Map<string, string>, before: Map<string, string>) => {
  const extra = [...now].filter(([n, w]) => before.get(n) !== w);
  const named = namedHere(extra.filter(([, w]) => w === "").map(([n]) => n));
  return extra.map(([n, w]) => `${n}->${w || named.get(n) || "?"}`);
};

/**
 * What the loop's counts mean: NO GROWTH, not two equal samples. The count read as each answer is asked moves by one
 * from command to command on macOS (13 and 14 in turn on CI, 9 and 10 locally: a descriptor of the Worker's or of Bun's
 * that comes and goes, named in the log line while live), and the extra one can fall in any ten (a max of the last ten
 * against a max of the first ten failed locally on `…,10,10,9,9,9`; a min against a min failed on CI when the last ten
 * all read 15 and the first ten held a 14). What a leak of one per command does is climb by about ten from the first ten
 * to the last: so the row asserts that the LOWEST count of the last ten is not above the HIGHEST of the first ten (a
 * leak of one per command breaks it; a descriptor that comes and goes never does), and that every count stays within a
 * fixed bound (6) of the count before the Worker started.
 */
function expectNoGrowth(r: { before: Map<string, string>; counts: number[] }): void {
  const first = Math.max(...r.counts.slice(0, 10)), last = Math.min(...r.counts.slice(-10));
  expect(last, `per-command ${r.counts.join(",")}`).toBeLessThanOrEqual(first);
  for (const c of r.counts) expect(c - r.before.size, `per-command ${r.counts.join(",")} before ${r.before.size}`).toBeLessThanOrEqual(6);
}

/**
 * THE DESCRIPTOR LOOP: `n` sandboxed commands in ONE Worker session, each given per-command settings that hand over a
 * descriptor (`fdsOwned`). The count is read as each command's answer is asked (the one before it has ended), and again
 * once the Worker has CLOSED (`exited` settled). A per-command leak grows the count by a fixed amount each time; a Worker's
 * own event loop shows only while it lives. Everything is printed, so the CI log names what is open.
 */
async function descriptorLoop(n: number, settingsFor: (fd: number | undefined) => SandboxSettings, hand: boolean) {
  // The diagnostic's own `lsof` (a Bun.spawnSync) leaves Bun a kqueue of its own for good, the first time this process
  // spawns synchronously: made here, before the count, so the log's naming never shows up as "left once closed".
  namedHere(["0"]);
  const before = openSet();
  const counts: number[] = [];
  const handed: number[] = [];
  let ends = 0;
  let proc: ReturnType<typeof spawnEmbeddedWorker> | undefined;
  const prompt = Array.from({ length: n }, (_, i) => `CALL Bash ${JSON.stringify({ command: `echo loop-${i}` })}`).join("\n");
  const messages: SdkMessage[] = [];
  for await (const m of query({
    prompt,
    options: {
      model: "winter-test/calls", cwd: temp("loop-cwd"), env: sessionEnv(temp("home")), allowedTools: ["Bash"],
      spawnClaudeCodeProcess: (spawn) => (proc = spawnEmbeddedWorker({ workerEntry: WORKER_ENTRY, spawn, sandboxForEnded: () => { ends++; }, sandboxFor: async () => {
        counts.push(openSet().size);
        if (!hand) return settingsFor(undefined);
        const fd = handOver();
        handed.push(fd);
        return settingsFor(fd);
      } })),
    } as Parameters<typeof query>[0]["options"],
  })) messages.push(m);
  const whileLive = openSet();
  const liveExtras = extrasOf(whileLive, before); // named NOW, while the Worker still holds them
  await proc!.exited;
  const after = openSet();
  const result = messages.find((m) => (m as { type?: string }).type === "result") as { result?: string } | undefined;
  const parsed = JSON.parse(result?.result ?? "[]") as Array<{ isError: boolean; content: string }>;
  console.log(`[fd loop ${process.platform}] before=${before.size} per-command=${counts.join(",")} live-after=${whileLive.size} closed=${after.size} state=${proc!.state}`);
  console.log(`[fd loop ${process.platform}] extra while live: ${liveExtras.join(" ") || "none"}`);
  console.log(`[fd loop ${process.platform}] extra once closed: ${extrasOf(after, before).join(" ") || "none"}`);
  return { before, counts, after, handed, ends, parsed };
}

describe.skipIf(!(process.platform === "darwin" && isSandboxAvailable()))("the real path on macOS (real Seatbelt)", () => {
  test("the descriptor loop: 20 per-command Seatbelt runs in one Worker; no growth per command, and none left once the Worker has closed", async () => {
    // macOS has no launcher stages (they are Linux's), so no descriptor is handed over here: what is measured is the
    // bridge and the per-command Seatbelt path themselves.
    const r = await descriptorLoop(20, () => ({ filesystem: { allowWrite: [], denyRead: [temp("loop-hidden")] } }) as unknown as SandboxSettings, false);
    expect(r.parsed.length).toBe(20);
    expect(r.parsed.every((x) => !x.isError && x.content.includes("loop-")), JSON.stringify(r.parsed.slice(0, 2))).toBe(true);
    expect(r.ends).toBe(20);
    expectNoGrowth(r); // no growth from command to command
    expect(r.after.size).toBeLessThanOrEqual(r.before.size); // and nothing left once the Worker has closed
  }, 120_000);

  test("a Worker session's Bash gets a per-command deny its session's settings lack; the spawn's end reaches the host once", async () => {
    const cwd = temp("mac-cwd");
    const secret = join(temp("mac-secret"), "inside");
    mkdirSync(secret);
    writeFileSync(join(secret, "token.txt"), "TOKEN-SBBRIDGE");
    const command = `cat ${secret}/token.txt; echo "cat=$?"`;
    // Control: the session's own settings read it.
    expect((await bashInWorker({ cwd, command })).result).toContain("TOKEN-SBBRIDGE");
    const ended: SandboxSettings[] = [];
    const given: SandboxSettings[] = [];
    const r = await bashInWorker({ cwd, command, sandboxFor: async () => { const s = { filesystem: { denyRead: [secret] } } as SandboxSettings; given.push(s); return s; }, ended: (s) => ended.push(s) });
    expect(r.result, JSON.stringify(r)).not.toContain("TOKEN-SBBRIDGE");
    expect(r.result).not.toMatch(/cat=0/);
    expect(r.result, JSON.stringify(r)).toMatch(/cat=[1-9]/); // the command RAN (a refused run would hold no `cat=` at all)
    expect(given.length).toBe(1);
    expect(ended).toEqual(given);
    expect(ended[0]).toBe(given[0]!);
  }, 60_000);

  test("a host whose function throws refuses the command in the Worker; it never runs with the session's settings", async () => {
    const cwd = temp("mac-throw");
    const r = await bashInWorker({ cwd, command: `touch ${cwd}/ran`, sandboxFor: async () => { throw new Error("no answer for you"); } });
    expect(r.result).toContain("no answer for you");
    expect(existsSync(join(cwd, "ran"))).toBe(false);
  }, 60_000);
});

/** A stage program that writes `mark` to `log`, then its ready byte, then execs what follows its own `--`. */
function stage(dir: string, name: string, log: string, mark: string, ready: boolean): string {
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\necho ${mark} >> ${log}\n${ready ? 'r=$2; shift 2; printf x >&$r\n' : ""}while [ "$1" != "--" ]; do shift; done; shift\nexec "$@"\n`);
  chmodSync(p, 0o755);
  return p;
}
function stagesWorld() {
  const base = temp("linux");
  chmodSync(base, 0o755);
  const work = join(base, "work"), stages = join(base, "stages");
  mkdirSync(work); mkdirSync(stages);
  chmodSync(stages, 0o755);
  return { base, work, stages, log: join(work, "stages.log") };
}

describe.skipIf(!(process.platform === "linux" && linuxSandboxReady()))("the real path on Linux (bubblewrap)", () => {
  test("a Worker session's Bash runs through the host's per-command outer stage with a ready byte; the handed-over descriptor is closed; the end reaches the host", async () => {
    const w = stagesWorld();
    const outer = stage(w.stages, "outer.sh", w.log, "outer-ran", true);
    const ended: SandboxSettings[] = [];
    const fds: number[] = [];
    const r = await bashInWorker({
      cwd: w.work, command: "echo command-ran",
      sandboxFor: async () => {
        const fd = handOver();
        fds.push(fd);
        return { filesystem: { allowWrite: [w.work] }, launcher: { outer: [{ argv: [outer, "--ready", "{ready}", "{fd:0}"], fds: [fd], ready: true }], bwrap: launcherBwrapPath(), fdsOwned: true } } as SandboxSettings;
      },
      ended: (s) => ended.push(s),
    });
    expect(r.result, JSON.stringify(r)).toContain("command-ran");
    expect(readFileSync(w.log, "utf8")).toContain("outer-ran");
    expect(fds.length).toBe(1);
    expect(isOpen(fds[0]!)).toBe(false);
    expect(ended.length).toBe(1);
    // No descriptor of the handed-over file is left open anywhere in this process. (A count of the whole process's
    // descriptors is no measure here: the Worker session's own runtime keeps a few of its own after it ends, CI saw +4.)
    const held = readdirSync("/proc/self/fd").flatMap((n) => { try { return [readlinkSync(`/proc/self/fd/${n}`)]; } catch { return []; } }).filter((t) => t.includes("clover-sbbridge-fd-"));
    expect(held).toEqual([]);
  }, 60_000);

  test("the descriptor loop: 20 commands in one Worker through an outer stage with a ready byte and a handed-over descriptor; no growth per command, none left once the Worker has closed", async () => {
    const w = stagesWorld();
    const outer = stage(w.stages, "outer.sh", w.log, "outer-ran", true);
    const r = await descriptorLoop(20, (fd) => ({ filesystem: { allowWrite: [w.work] }, launcher: { outer: [{ argv: [outer, "--ready", "{ready}", "{fd:0}"], fds: [fd!], ready: true }], bwrap: launcherBwrapPath(), fdsOwned: true } }) as SandboxSettings, true);
    expect(r.parsed.length).toBe(20);
    expect(r.parsed.every((x) => !x.isError && x.content.includes("loop-")), JSON.stringify(r.parsed.slice(0, 2))).toBe(true);
    expect(r.ends).toBe(20);
    expect(readFileSync(w.log, "utf8").split("\n").filter((l) => l === "outer-ran").length).toBe(20);
    const heldNow = [...r.after.values()].filter((t) => t.includes("clover-sbbridge-fd-"));
    expect(heldNow).toEqual([]); // every handed-over descriptor closed
    expectNoGrowth(r); // no growth from command to command
    expect(extrasOf(r.after, r.before)).toEqual([]); // nothing left once the Worker has closed
  }, 120_000);

  test("a SESSION-level launcher reaches a Worker's spawns too: its inner stage runs beside the command", async () => {
    const w = stagesWorld();
    const inner = stage(w.stages, "inner.sh", w.log, "inner-ran", false);
    const r = await bashInWorker({ cwd: w.work, command: "echo with-inner", sandbox: { filesystem: { allowWrite: [w.work] }, launcher: { inner: [{ argv: [inner] }] } } });
    expect(r.result, JSON.stringify(r)).toContain("with-inner");
    expect(readFileSync(w.log, "utf8")).toContain("inner-ran");
  }, 60_000);
});

test("the start message names the host's per-command sandbox only when the host gave a function", () => {
  const starts: unknown[] = [];
  const fake = { postMessage: (m: unknown) => starts.push(m), terminate() {}, addEventListener() {}, onmessage: null, onerror: null } as unknown as Worker;
  spawnEmbeddedWorker({ workerEntry: WORKER_ENTRY, spawn: { command: "winter", args: ["--run", "--config-json", JSON.stringify({ brand: WINTER_BRAND })], cwd: "/", env: {} }, createWorker: () => fake });
  spawnEmbeddedWorker({ workerEntry: WORKER_ENTRY, spawn: { command: "winter", args: [], cwd: "/", env: {} }, createWorker: () => fake, sandboxFor: async () => ({}) as SandboxSettings, sandboxForTimeoutMs: 2500 });
  expect((starts[0] as { sandboxFor?: unknown }).sandboxFor).toBeUndefined();
  expect((starts[1] as { sandboxFor?: unknown }).sandboxFor).toEqual({ timeoutMs: 2500 });
});

test("the renderers a host tests its own settings with are on ./testing only, never the main entries", async () => {
  const testing = await import("./testing.ts") as Record<string, unknown>;
  expect(typeof testing.buildSeatbeltProfile).toBe("function");
  expect(typeof testing.buildBwrapPlan).toBe("function");
  const main = await import("./index.ts") as Record<string, unknown>;
  const host = await import("./embedded-host.ts") as Record<string, unknown>;
  for (const entry of [main, host]) {
    expect(entry.buildSeatbeltProfile).toBeUndefined();
    expect(entry.buildBwrapPlan).toBeUndefined();
  }
});
