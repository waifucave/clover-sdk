import type { WinterFrame } from "@waifucave/clover-agent-sdk";
export interface FrameSink { write(f: WinterFrame): void; end(): void; }
export type FrameSource = AsyncIterable<WinterFrame>;
export interface Duplex { input: FrameSource; output: FrameSink; }

// Generic so the byte-level transport (winter-agent-runtime/testing's inMemoryProcess, Task 2) can
// reuse the identical backpressure-safe queue semantics for raw string chunks — one queue
// implementation, two instantiations (WinterFrame here, string over there), never two hand-rolled
// copies (WS-04 §1: one framing code path for both transports).
export class Queue<T> implements AsyncIterable<T> {
  private buf: T[] = []; private resolvers: Array<(r: IteratorResult<T>) => void> = []; private ended = false;
  write(v: T) { const r = this.resolvers.shift(); if (r) r({ value: v, done: false }); else this.buf.push(v); }
  end() { this.ended = true; for (const r of this.resolvers.splice(0)) r({ value: undefined as never, done: true }); }
  /** The values written but not yet read, oldest first. A copy: changing it changes nothing here. */
  pending(): T[] { return [...this.buf]; }
  /** Drops these values if they are still waiting to be read (one already read is untouched); answers how many were dropped. */
  remove(values: ReadonlySet<T>): number { const before = this.buf.length; this.buf = this.buf.filter((v) => !values.has(v)); return before - this.buf.length; }
  /** Puts values taken with `remove` back at the HEAD, in order (they were the oldest). For a reader that is mid-item, never one waiting on `write`. */
  restore(values: readonly T[]) { this.buf.unshift(...values); }
  async *[Symbol.asyncIterator]() {
    while (true) {
      if (this.buf.length) { yield this.buf.shift()!; continue; }
      if (this.ended) return;
      const res = await new Promise<IteratorResult<T>>((resolve) => this.resolvers.push(resolve));
      if (res.done) return; yield res.value;
    }
  }
}

/**
 * A `Queue` that also knows which values are still WAITING for their reader to finish starting them: written, and
 * neither marked `started` nor removed. A value the reader has already taken (or is being handed) but not yet marked
 * stays waiting, so `firstWaiting()` names the value the reader is on or will take next. The engine's user-envelope
 * queue: an interrupt that arrives while no turn is running ends the turn of `firstWaiting()`.
 */
export class StartTrackingQueue<T> extends Queue<T> {
  private waiting: T[] = [];
  override write(v: T) { this.waiting.push(v); super.write(v); }
  override remove(values: ReadonlySet<T>): number {
    const before = new Set(this.pending());
    const dropped = super.remove(values);
    if (dropped > 0) this.waiting = this.waiting.filter((v) => !(values.has(v) && before.has(v)));
    return dropped;
  }
  override restore(values: readonly T[]) { this.waiting.unshift(...values); super.restore(values); }
  /** The reader has started this value: it is no longer waiting. */
  started(v: T) { const i = this.waiting.indexOf(v); if (i >= 0) this.waiting.splice(i, 1); }
  /** The oldest value still waiting, or `undefined`. */
  firstWaiting(): T | undefined { return this.waiting[0]; }
}

// DRIVING A RAW `runEngine` OVER THIS CHANNEL (P4 fix wave, KNOWN item 6 -- a note, not a change):
// a test that wires `runEngine({input: runtime.input, output: runtime.output})` to this pair MUST
// write BOTH an initial `{type:"user"}` envelope AND a `{type:"control_request", subtype:"end_input"}`
// on `host.output`. Without the user frame the engine's turn loop never starts; without `end_input`
// the pump's `userFrames` queue is never ended, so the loop never exits, `runEngine`'s promise never
// resolves, and a `for await` over `host.input` never completes -- the test HANGS with no error and
// no output, which reads like a deadlock in the code under test rather than a missing frame. Every
// harness in this repo that drives a raw engine (subagents/child-engine.test.ts's `driveParent`,
// store/resume.test.ts's `runOneEnvelope`, engine.test.ts's own drivers) writes both, in that order;
// copy one of them rather than hand-rolling a third.
export function createInMemoryChannel(): { host: Duplex; runtime: Duplex } {
  const hostToRuntime = new Queue<WinterFrame>(); const runtimeToHost = new Queue<WinterFrame>();
  return {
    host: { input: runtimeToHost, output: hostToRuntime },
    runtime: { input: hostToRuntime, output: runtimeToHost },
  };
}
