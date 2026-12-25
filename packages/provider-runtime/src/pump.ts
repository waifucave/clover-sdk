// Events of a request that isn't answered yet, told when they happen.
//
// `withRetry`'s callback is synchronous and fires while an adapter's generator is suspended waiting for that very `withRetry`, so the generator cannot
// `yield` from it. Kept back until the request ends, every retry would be told after the attempt that answered: a person with no connection sees nothing
// for as long as the retries take. This runs the work and a queue side by side, so a retry reaches the consumer before its wait is over (capture (G):
// the frame precedes its own delay).
import type { ProviderEvent } from "./types.ts";

/**
 * Runs `work` and yields what it emits, at once; returns its value, or throws what it threw, after the last event.
 *
 * `abandoned`: the consumer stopped reading before the work was over. What it still does then is for nobody: end it there.
 */
export async function* pumpProviderEvents<T>(work: (emit: (event: ProviderEvent) => void) => Promise<T>, abandoned?: () => void): AsyncGenerator<ProviderEvent, T> {
  const queue: ProviderEvent[] = [];
  let wake: (() => void) | undefined;
  const ring = (): void => {
    const w = wake;
    wake = undefined;
    w?.();
  };
  const emit = (event: ProviderEvent): void => {
    queue.push(event);
    ring();
  };
  let settled: { ok: true; value: T } | { ok: false; error: unknown } | undefined;
  // The rejection is CAPTURED rather than left floating: an unhandled rejection here would be
  // attributed to whichever test happens to be running when it lands.
  const running = work(emit).then(
    (value) => {
      settled = { ok: true, value };
      ring();
    },
    (error: unknown) => {
      settled = { ok: false, error };
      ring();
    },
  );
  try {
    for (;;) {
      while (queue.length > 0) yield queue.shift()!;
      if (settled !== undefined) break;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  } finally {
    if (settled === undefined) abandoned?.();
  }
  await running;
  if (!settled.ok) throw settled.error;
  return settled.value;
}
