// What a sandboxed foreground command costs on macOS, measured on a REAL Seatbelt with a real `log stream`, and
// printed (prefix `shell-cost `) so the macOS CI job's log carries the numbers. Every command is `true` in a temp
// folder this file made; nothing writes anywhere else, nothing opens an app or a window. The rows assert only that
// the commands worked: the numbers are a measurement, not a gate (a shared CI runner's timings vary too much).
//
// Skipped (visibly) where there is no Seatbelt or `log stream` is refused, as violations.darwin.test.ts is.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeConfig, WinterFrame } from "@waifucave/clover-agent-sdk";
import "../tools/impl/index.ts";
import { runEngine, type Provider } from "../engine.ts";
import { createInMemoryChannel } from "../protocol/channel.ts";
import { onProcessGroupChange } from "../process-groups.ts";
import { isSandboxAvailable, runCommand } from "./spawn.ts";
import { configureSharedViolationStreamForTest, setViolationMonitorSpawnersForTest } from "./violations.ts";

const logStreamWorks =
  isSandboxAvailable() &&
  spawnSync("/usr/bin/log", ["stream", "--timeout", "1", "--style", "ndjson", "--predicate", 'eventMessage == "winter-sbx-availability-probe"'], { timeout: 120_000 }).status === 0;
const t = test.skipIf(!logStreamWorks);

const N = 25;

// This file measures the shared stream against the per-command one: it turns the shared stream on whatever the default.
let restoreShared: () => void = () => {};
beforeAll(() => {
  restoreShared = configureSharedViolationStreamForTest({ enabled: true });
});
afterAll(() => restoreShared());

function dir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function stats(values: number[]): string {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
  return `n=${sorted.length} median=${at(0.5).toFixed(1)}ms p90=${at(0.9).toFixed(1)}ms min=${sorted[0]!.toFixed(1)}ms max=${sorted.at(-1)!.toFixed(1)}ms`;
}

function print(line: string): void {
  console.log(`shell-cost ${line}`);
}

/** Each command on a stream of its own (the design before the shared stream), for comparison in the same run. */
function perCommandStreams<T>(fn: () => Promise<T>): Promise<T> {
  const restore = configureSharedViolationStreamForTest({ enabled: false });
  return fn().finally(restore);
}

/** A stream spawner that refuses: the command runs with no monitor (what a run costs without the stream). */
function withoutMonitor<T>(fn: () => Promise<T>): Promise<T> {
  const restore = setViolationMonitorSpawnersForTest({
    stream() {
      throw new Error("no stream in this measurement");
    },
    canary() {},
  });
  return fn().finally(restore);
}

async function timeRunCommand(settings: { enabled?: boolean }, reportViolations: boolean): Promise<number> {
  const cwd = dir("l4-shell-cwd-");
  const started = performance.now();
  const result = await runCommand({ command: "true", cwd, env: { ...process.env, TMPDIR: cwd }, timeoutMs: 120_000, settings, reportViolations });
  const elapsed = performance.now() - started;
  expect(result.exitCode).toBe(0);
  return elapsed;
}

interface RoundTimes {
  /** generate() call i+1 minus generate() call i: one whole tool round as the model sees it. */
  round: number[];
  /** generate() call i+1 minus the tool-result frame of round i. */
  afterResult: number[];
  /** the last `command` group release before the result frame, relative to it (negative = before). */
  lastReleaseBeforeResult: number[];
}

async function toolRounds(sandbox: { enabled: boolean }): Promise<RoundTimes> {
  const cwd = dir("l4-shell-engine-");
  const generateAt: number[] = [];
  const resultAt: number[] = [];
  const releases: number[] = [];
  const unsubscribe = onProcessGroupChange((change) => {
    if (change.op === "remove") releases.push(performance.now());
  });
  let calls = 0;
  const provider: Provider = {
    async generate() {
      generateAt.push(performance.now());
      calls++;
      if (calls <= N) return { kind: "tool_use", calls: [{ id: `c${calls}`, name: "Bash", input: { command: "true" } }] };
      return { kind: "text", text: "done" };
    },
  };
  const { host, runtime } = createInMemoryChannel();
  const config = { sessionId: "l4-shell", cwd, model: "winter-test/echo", persistSession: false, permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true, sandbox } as unknown as RuntimeConfig;
  const done = runEngine({ config, input: runtime.input, output: runtime.output, provider });
  host.output.write({ type: "user", text: "go" });
  host.output.write({ type: "control_request", requestId: "end", subtype: "end_input", payload: undefined });
  for await (const frame of host.input as AsyncIterable<WinterFrame>) {
    if (frame.type === "data" && (frame as { message?: { type?: string } }).message?.type === "user") resultAt.push(performance.now());
  }
  await done;
  unsubscribe();
  expect(calls).toBe(N + 1);
  expect(resultAt.length).toBe(N);
  const times: RoundTimes = { round: [], afterResult: [], lastReleaseBeforeResult: [] };
  // Round 0 pays the session's first-use costs: left out.
  for (let i = 1; i < N; i++) {
    times.round.push(generateAt[i + 1]! - generateAt[i]!);
    times.afterResult.push(generateAt[i + 1]! - resultAt[i]!);
    const before = releases.filter((at) => at <= generateAt[i + 1]! && at >= generateAt[i]!);
    if (before.length > 0) times.lastReleaseBeforeResult.push(before.at(-1)! - resultAt[i]!);
  }
  return times;
}

describe("shell-cost: what a sandboxed foreground command costs (real Seatbelt, real log stream)", () => {
  t(
    "runCommand('true'): unsandboxed, sandboxed without a stream, sandboxed with the violations stream (first and warm)",
    async () => {
      const firstOwn = await perCommandStreams(() => timeRunCommand({}, true));
      print(`runCommand sandboxed+own stream (before) first: ${firstOwn.toFixed(1)}ms`);
      configureSharedViolationStreamForTest({})(); // no shared stream left by an earlier row: this one starts it
      const first = await timeRunCommand({}, true);
      print(`runCommand sandboxed+shared stream first: ${first.toFixed(1)}ms`);
      const runs: Record<string, number[]> = { unsandboxed: [], "sandboxed, no stream": [], "sandboxed+own stream (before)": [], "sandboxed+shared stream warm": [] };
      // One mode at a time: turning the shared stream off and on stops it, so interleaving would make every "warm" run cold.
      for (let i = 0; i < N; i++) runs.unsandboxed!.push(await timeRunCommand({ enabled: false }, true));
      for (let i = 0; i < N; i++) runs["sandboxed, no stream"]!.push(await timeRunCommand({}, false));
      await perCommandStreams(async () => {
        for (let i = 0; i < N; i++) runs["sandboxed+own stream (before)"]!.push(await timeRunCommand({}, true));
      });
      print(`runCommand sandboxed+shared stream first after a switch: ${(await timeRunCommand({}, true)).toFixed(1)}ms`);
      for (let i = 0; i < N; i++) runs["sandboxed+shared stream warm"]!.push(await timeRunCommand({}, true));
      for (const [name, values] of Object.entries(runs)) print(`runCommand ${name}: ${stats(values)}`);
    },
    300_000,
  );

  t(
    "a Bash tool round of `true` through the engine: sandbox off, sandboxed without a stream, sandboxed with the stream",
    async () => {
      const modes: Array<[string, () => Promise<RoundTimes>]> = [
        ["sandbox off", () => toolRounds({ enabled: false })],
        ["sandboxed, no stream", () => withoutMonitor(() => toolRounds({ enabled: true }))],
        ["sandboxed+own stream (before)", () => perCommandStreams(() => toolRounds({ enabled: true }))],
        ["sandboxed+shared stream", () => toolRounds({ enabled: true })],
      ];
      for (const [name, run] of modes) {
        const times = await run();
        print(`tool round ${name}: ${stats(times.round)}`);
        print(`result->next request ${name}: ${stats(times.afterResult)}`);
        if (times.lastReleaseBeforeResult.length > 0) print(`last group release relative to result frame ${name}: ${stats(times.lastReleaseBeforeResult)}`);
      }
    },
    300_000,
  );

  t(
    "what the shared stream costs while it waits: its CPU time over 10 s idle",
    async () => {
      configureSharedViolationStreamForTest({})();
      await timeRunCommand({}, true);
      const ps = () => spawnSync("/bin/ps", ["-axo", "pid=,ppid=,time=,command="], { encoding: "utf8" }).stdout.split("\n").map((l) => /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(l)).find((m) => m !== null && Number(m[2]) === process.pid && m[4]!.includes("log stream") && m[4]!.includes("winter-sbx-"));
      const before = ps();
      expect(before).toBeDefined();
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      const after = ps();
      expect(after?.[1]).toBe(before![1]);
      print(`shared stream idle: cpu time ${before![3]} after its first command, ${after![3]} after 10 s idle (pid ${before![1]})`);
      configureSharedViolationStreamForTest({})();
    },
    60_000,
  );

  t(
    "where a sandboxed command's own time goes: sandbox-exec with the real profile vs bash alone (spawnSync), and the rest",
    async () => {
      const cwd = dir("l4-shell-cwd-");
      const result = await runCommand({ command: "true", cwd, env: { ...process.env, TMPDIR: cwd }, timeoutMs: 120_000, settings: {} });
      expect(result.exitCode).toBe(0);
      const profile = result.profile!;
      const timed = (file: string, args: string[]) => {
        const started = performance.now();
        const run = spawnSync(file, args, { cwd, env: { ...process.env, TMPDIR: cwd } });
        expect(run.status).toBe(0);
        return performance.now() - started;
      };
      const bashAlone: number[] = [];
      const underSeatbelt: number[] = [];
      for (let i = 0; i < N; i++) {
        bashAlone.push(timed("/bin/bash", ["-c", "true"]));
        underSeatbelt.push(timed("/usr/bin/sandbox-exec", ["-p", profile, "/bin/bash", "-c", "true"]));
      }
      print(`spawnSync bash -c true: ${stats(bashAlone)}`);
      print(`spawnSync sandbox-exec -p <the real profile, ${profile.length} chars> bash -c true: ${stats(underSeatbelt)}`);
    },
    120_000,
  );
});
