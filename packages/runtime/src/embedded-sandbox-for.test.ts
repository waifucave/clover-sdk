// The per-command sandbox across the embedded Worker (`spawnEmbeddedWorker`'s `sandboxFor`): the host's function answers
// on the host's thread, the Worker's engine applies the same floors and failure rules as in-process, and every descriptor
// an answer hands over is closed exactly once on every path (a late answer, a cancelled command, a terminated Worker, a
// host that throws, a host that times out, a malformed answer). Then the real path: a session started by the same
// `spawnEmbeddedWorker` a host uses, its Bash spawn given per-command settings (macOS: a deny the session's settings lack,
// under the real Seatbelt; Linux: a real outer stage with a ready byte), and a session-level launcher reaching a Worker's
// spawn too.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, closeSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
    tempDir: temp("tmp"), sandboxSettings: {},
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

  test("a Worker terminated with answers open: the host closes what it handed over, only where the number still names that file", async () => {
    const ended: SandboxSettings[] = [];
    const a = handOver(), b = handOver();
    const answers = [ownedLauncher(a), ownedLauncher(b)];
    const ledger = hostSandboxForLedger(async () => answers.shift()!, (s) => ended.push(s));
    const sent: number[] = [];
    ledger.request({ id: 1, call: { command: "x" } }, (r) => { sent.push(r.id); return true; });
    ledger.request({ id: 2, call: { command: "y" } }, (r) => { sent.push(r.id); return true; });
    await Bun.sleep(10);
    expect(sent).toEqual([1, 2]);
    // The Worker's runtime closed `b` after its spawn, and the process gave the number to another file meanwhile.
    closeSync(b);
    const other = join(temp("reuse"), "other");
    writeFileSync(other, "someone else's");
    const reused = openSync(other, "r");
    try {
      ledger.workerGone();
      expect(isOpen(a)).toBe(false); // still the handed-over file: closed by the host
      if (reused === b) expect(isOpen(reused)).toBe(true); // the same number, another file: left alone
      expect(ended.length).toBe(2);
      ledger.workerGone();
      expect(ended.length).toBe(2);
    } finally { if (isOpen(reused)) closeSync(reused); }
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

describe.skipIf(!(process.platform === "darwin" && isSandboxAvailable()))("the real path on macOS (real Seatbelt)", () => {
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
    const before = openFds();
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
    expect(openFds()).toBeLessThanOrEqual(before);
  }, 60_000);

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
