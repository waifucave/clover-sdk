// 0.0.110 (`hook_batch`): the L4-HOOKS measurement. A Read call's hooks as an embedded host's bot registers them --
// three PreToolUse and two PostToolUse callbacks -- run through the runtime's real runner and bridge and
// the SDK's real host handlers, joined by a real MessageChannel (structured clone and an event-loop turn
// per frame, as an embedded Worker's postMessage), one request per callback versus one `hook_batch` per
// event; then again with every frame the host receives waiting one timer turn first (a host whose main
// thread is busy with other work). Printed, never asserted on time: host round trips per call and the runtime's time per round
// (both events' runHooks, end to end), median and p90 over N rounds after a warm-up. What IS asserted is
// the round-trip count, which no slow runner can change.
import { expect, test } from "bun:test";
import type { HookJSONOutput } from "@waifucave/clover-agent-sdk";
import { openSession } from "../hooks/hook-batch.test-support.ts";
import type { RunHooksCallInfo } from "../hooks/runner.ts";

const N = 40;
const WARMUP = 5;
const READ: RunHooksCallInfo = { toolUseID: "call-1", toolName: "Read", input: { file_path: "/tmp/a" } };
const POST: RunHooksCallInfo = { ...READ, payload: { tool_response: "file text" } };

// The shapes a bot's own checks answer with: nothing to say, a plain allow, a note for the model.
const preAllow = async (): Promise<HookJSONOutput> => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } });
const quiet = async (): Promise<HookJSONOutput> => ({});
const note = async (): Promise<HookJSONOutput> => ({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "seen" } });

function quantile(sorted: number[], q: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
}

async function measure(hostTurn: boolean): Promise<void> {
  const host = hostTurn ? "message-channel+host-timer-turn" : "message-channel";
  const summary: Record<string, { trips: number; median: number; p90: number }> = {};
  for (const batch of [false, true]) {
    const s = openSession({
      hop: "message-channel",
      hostTurn,
      batch,
      hooks: { PreToolUse: [{ hooks: [quiet, preAllow, quiet] }], PostToolUse: [{ hooks: [note, quiet] }] },
    });
    const times: number[] = [];
    for (let i = 0; i < WARMUP + N; i += 1) {
      const t0 = performance.now();
      await s.run("PreToolUse", READ);
      await s.run("PostToolUse", POST);
      if (i >= WARMUP) times.push(performance.now() - t0);
    }
    s.close();
    const trips = (s.counts.hook + s.counts.hook_batch) / (WARMUP + N);
    times.sort((a, b) => a - b);
    const mode = batch ? "batched" : "one-by-one";
    summary[mode] = { trips, median: quantile(times, 0.5), p90: quantile(times, 0.9) };
    console.log(`L4-HOOKS mode=${mode} host=${host} platform=${process.platform}-${process.arch} N=${N} round-trips/call=${trips} runtime-ms/round median=${summary[mode]!.median.toFixed(3)} p90=${summary[mode]!.p90.toFixed(3)}`);
  }
  console.log(`L4-HOOKS host=${host} speedup median=${(summary["one-by-one"]!.median / summary["batched"]!.median).toFixed(2)}x p90=${(summary["one-by-one"]!.p90 / summary["batched"]!.p90).toFixed(2)}x`);
  expect(summary["one-by-one"]!.trips).toBe(5);
  expect(summary["batched"]!.trips).toBe(2);
}

test("L4-HOOKS: 3 PreToolUse + 2 PostToolUse callbacks of a Read, one request per callback vs one hook_batch per event", async () => {
  await measure(false);
  await measure(true);
});
