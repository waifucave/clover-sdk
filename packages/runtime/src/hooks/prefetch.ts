// How long the end of a tool round waits for the PreToolUse hooks it started early (engine.ts `prefetchGatingHooks`) and
// then aborted, because the round never reached their calls (a sibling stopped it) or was interrupted. Every shipped hook
// invoker settles at once on abort (the bridge rejects, a command hook is killed after its short grace); this bound is
// for one that does not (a host callback that ignores its signal answers only at its own timeout, which can be long).
export const PREFETCH_ABORT_GRACE_MS = 3_000;

/** Waits for every promise in `pending` to settle, but no longer than `graceMs`. True when all settled, false when the wait ran out. Never rejects. */
export async function settleWithin(pending: ReadonlyArray<Promise<unknown>>, graceMs: number): Promise<boolean> {
  if (pending.length === 0) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), graceMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([Promise.allSettled(pending).then(() => true as const), expired]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
