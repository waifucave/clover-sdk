import { describe, expect, test } from "bun:test";
import { PREFETCH_ABORT_GRACE_MS, settleWithin } from "./prefetch.ts";

describe("settleWithin: the bounded wait for prefetched hooks the round aborted", () => {
  test("the grace is a few seconds", () => {
    expect(PREFETCH_ABORT_GRACE_MS).toBeGreaterThanOrEqual(1_000);
    expect(PREFETCH_ABORT_GRACE_MS).toBeLessThanOrEqual(10_000);
  });

  test("nothing pending, or everything settling (a rejection included), returns true without waiting for the grace", async () => {
    expect(await settleWithin([], 60_000)).toBe(true);
    const started = performance.now();
    expect(await settleWithin([Promise.resolve(1), Promise.reject(new Error("hook failed")), new Promise((r) => setTimeout(r, 5))], 60_000)).toBe(true);
    expect(performance.now() - started).toBeLessThan(30_000); // far below the 60 s grace: it did not wait it out
  });

  test("a hook that never settles (it ignores the abort) holds the wait only for the grace, then it is left to finish detached", async () => {
    let lateAnswerSeen = false;
    const neverSettles = new Promise<void>((resolve) => setTimeout(() => { lateAnswerSeen = true; resolve(); }, 400));
    const ignoresAbort = new Promise<never>(() => {});
    const started = performance.now();
    expect(await settleWithin([neverSettles, ignoresAbort], 40)).toBe(false);
    const waited = performance.now() - started;
    expect(waited).toBeGreaterThanOrEqual(30);
    // It returned at the grace, not at the slow hook's 400 ms: the slow one is still running.
    expect(lateAnswerSeen).toBe(false);
    await neverSettles;
    expect(lateAnswerSeen).toBe(true);
  });
});
