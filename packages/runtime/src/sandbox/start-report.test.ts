// What the sandbox decided at a command's start (`RunCommandStartReport`: the write roots it could not hold, the folders it hid from reads) reaches `onSpawned` on every path:
// a local spawn, and a command run through the host Code broker (the host's report, carried on its start reply and kept only in the runtime's own shape).
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOST_CODE_PROCESS_SUBTYPES as operations, type HostCodeProcessStart, type HostCodeProcessStartReply } from "@waifucave/clover-agent-sdk";
import { computeDenyPaths } from "../tools/sandbox-run-inputs.ts";
import { createHostCodeProcessRegistration, type HostCodeCanonicalContext } from "./host-code-broker.ts";
import { installHostCodeProcessClient, type HostCodeProcessClient } from "./host-code-process.ts";
import { setPatternWalkBudgetForTest } from "./linux-bwrap.ts";
import type { SandboxSettings } from "./profile.ts";
import { createFixtureHostOutput } from "./fixtures/host-output.ts";
import { linuxSandboxReady, runCommand, type RunCommandStartReport } from "./spawn.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });
const temp = (l: string): string => { const d = realpathSync(mkdtempSync(join(tmpdir(), `clover-srep-${l}-`))); cleanup.push(() => rmSync(d, { recursive: true, force: true })); return d; };
const bwrap = process.platform === "linux" && linuxSandboxReady();
const skipBwrap = !bwrap && !(process.env.CLOVER_REQUIRE_SANDBOX === "1" && process.platform === "linux");

describe("through the host Code broker, the runtime side", () => {
  test("the host's start report reaches `onSpawned`, kept only in the runtime's shape (a wrong-typed field is dropped)", async () => {
    const dir = temp("client");
    const handle = { id: "h1", generationId: "generation", sessionId: "s", toolUseId: "t", pid: 4242 };
    const sent = {
      notWritable: ["/w/a", 7],
      unfinishedReadWalks: [
        { folder: "/w", patterns: ["^/w/(.*/)?\\.env(/.*)?$"], masked: ["/w/big", "/w/zz"], by: ["entries"], collapsed: ["/w/big"], extra: "kept out" },
        { folder: "/x", patterns: ["p"], masked: "not a list" },
        { folder: "/y", patterns: ["p"], masked: [], by: ["sometimes"] },
      ],
      other: "dropped",
    };
    const client: HostCodeProcessClient = {
      start: async () => ({ handle, posture: "sandboxed", startReport: sent }) as unknown as HostCodeProcessStartReply,
      poll: async () => ({ handle, events: [], exit: { code: 0, signal: null, timedOut: false, aborted: false, streamKilled: false } }),
      write: async () => {},
      signal: async () => {},
      release: async () => {},
    };
    cleanup.push(installHostCodeProcessClient({ generationId: "generation", client }));
    let got: RunCommandStartReport | undefined;
    await runCommand({ command: "true", cwd: dir, env: {}, timeoutMs: 5_000, settings: {} as SandboxSettings, hostCodeScope: { sessionId: "s", toolUseId: "t" },
      onSpawned: (i: { startReport?: RunCommandStartReport }) => { got = i.startReport; } } as never);
    expect(got).toEqual({ unfinishedReadWalks: [{ folder: "/w", patterns: ["^/w/(.*/)?\\.env(/.*)?$"], masked: ["/w/big", "/w/zz"], by: ["entries"], collapsed: ["/w/big"] }] });
  });
});

describe.skipIf(skipBwrap)("through the host Code broker, on real bubblewrap", () => {
  test("the broker's start reply carries the folders its sandbox hid from reads, and the runtime's `onSpawned` gets them", async () => {
    const dir = temp("broker");
    for (let i = 0; i < 300; i++) mkdirSync(join(dir, `d${String(i).padStart(4, "0")}`));
    writeFileSync(join(dir, ".env"), "SECRET");
    const control = temp("control");
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: ["/**/.env"] } } } as never);
    const canonical = (request: HostCodeProcessStart): HostCodeCanonicalContext => ({ scope: { generationId: "generation", sessionId: request.sessionId, toolUseId: request.toolUseId },
      floor: { denyReadPaths: [control], denyWritePaths: [control] }, commandOptions: { cwd: dir, env: { PATH: "/bin:/usr/bin", HOME: dir }, settings: {} as SandboxSettings, timeoutMs: 20_000, ...d } } as unknown as HostCodeCanonicalContext);
    const registration = createHostCodeProcessRegistration({ createOutputTransport: createFixtureHostOutput, generationId: "generation", resolveCurrentContext: async (request) => canonical(request) });
    cleanup.push(() => registration.stopAll());
    const context = { signal: new AbortController().signal, callerSessionId: "parent", generationId: "generation" };
    const client: HostCodeProcessClient = {
      start: (request, signal) => registration.handle(operations.start, request, { ...context, ...(signal ? { signal } : {}) }) as Promise<HostCodeProcessStartReply>,
      poll: (handle, afterSequence) => registration.handle(operations.poll, { handle, afterSequence, maxBytes: 65536, maxWaitMs: 30000 }, context) as never,
      write: async (payload) => { await registration.handle(operations.write, payload, context); },
      signal: async (handle, signal) => { await registration.handle(operations.signal, { handle, signal }, context); },
      release: async (handle, afterSequence) => { await registration.handle(operations.release, { handle, afterSequence }, context); },
    };
    cleanup.push(installHostCodeProcessClient({ generationId: "generation", client }));
    setPatternWalkBudgetForTest({ maxVisited: 50, maxMs: 60_000 });
    let got: RunCommandStartReport | undefined;
    try {
      await runCommand({ command: "true", cwd: dir, env: {}, timeoutMs: 20_000, settings: {} as SandboxSettings, hostCodeScope: { sessionId: "child-session", toolUseId: "active-call" },
        onSpawned: (i: { startReport?: RunCommandStartReport }) => { got = i.startReport; } } as never);
    } finally { setPatternWalkBudgetForTest(undefined); }
    const masked = (got?.unfinishedReadWalks ?? []).flatMap((u) => u.masked);
    console.log(`start-report [broker]: walks=${(got?.unfinishedReadWalks ?? []).length} masked=${masked.length} notWritable=${(got?.notWritable ?? []).length}`);
    expect(masked.length).toBeGreaterThan(0);
    expect(masked.every((m) => m.startsWith(`${dir}/`))).toBe(true);
  }, 60_000);
});
