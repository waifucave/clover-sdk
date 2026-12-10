// What a sandboxed foreground command costs on macOS, measured on a REAL Seatbelt with a real `log stream`, and
// printed (prefix `shell-cost `) so the macOS CI job's log carries the numbers. Every command is `true` in a temp
// folder this file made; nothing writes anywhere else, nothing opens an app or a window. The rows assert only that
// the commands worked: the numbers are a measurement, not a gate (a shared CI runner's timings vary too much).
//
// Skipped (visibly) where there is no Seatbelt or `log stream` is refused, as violations.darwin.test.ts is.
import { describe, expect, test } from "bun:test";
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
import { setViolationMonitorSpawnersForTest } from "./violations.ts";

const logStreamWorks =
  isSandboxAvailable() &&
  spawnSync("/usr/bin/log", ["stream", "--timeout", "1", "--style", "ndjson", "--predicate", 'eventMessage == "winter-sbx-availability-probe"'], { timeout: 120_000 }).status === 0;
const t = test.skipIf(!logStreamWorks);

const N = 25;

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
  const cwd = dir("shell-cost-cwd-");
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
  const cwd = dir("shell-cost-engine-");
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
  const config = { sessionId: "shell-cost", cwd, model: "winter-test/echo", persistSession: false, permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true, sandbox } as unknown as RuntimeConfig;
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
    "runCommand('true'): unsandboxed, sandboxed without a stream, sandboxed with the violations stream",
    async () => {
      print(`runCommand sandboxed+stream first: ${(await timeRunCommand({}, true)).toFixed(1)}ms`);
      const runs: Record<string, number[]> = { unsandboxed: [], "sandboxed, no stream": [], "sandboxed+stream": [] };
      for (let i = 0; i < N; i++) {
        runs.unsandboxed!.push(await timeRunCommand({ enabled: false }, true));
        runs["sandboxed, no stream"]!.push(await timeRunCommand({}, false));
        runs["sandboxed+stream"]!.push(await timeRunCommand({}, true));
      }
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
        ["sandboxed+stream", () => toolRounds({ enabled: true })],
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
    "where a sandboxed command's own time goes: sandbox-exec with the real profile vs bash alone (spawnSync), and the rest",
    async () => {
      const cwd = dir("shell-cost-cwd-");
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
