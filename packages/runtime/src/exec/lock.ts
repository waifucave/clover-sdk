// The per-computer lock of the `exec` script (Codex's rule made per computer): on one key, commands and reads run
// together (the shared side), and a write (Write, Edit, apply_patch, NotebookEdit) runs alone (the exclusive side).
// Calls on different keys never wait for each other.
//
// ORDER. A nested call takes its key's GATE TURN first (one call's checks at a time per key, in arrival order), then
// its side of the lock, both BEFORE its checks: the host answers routed work inside its hook, so the lock must cover
// the checks too. The gate turn is let go as soon as the call is ready to run (or was refused); the lock is held until
// the call is done. A waiter is granted strictly in arrival order, so two writes to one file land in call order.

import { getRegisteredTool } from "../tools/registry.ts";
import { concurrentCallAllows } from "../tools/concurrency.ts";

export type LockSide = "shared" | "exclusive";

/** The tools that take the exclusive side: today's file writers and the patch tool. */
export const EXCLUSIVE_TOOLS: ReadonlySet<string> = new Set(["Write", "Edit", "NotebookEdit", "apply_patch"]);

export interface LockClaim {
  key: string;
  side: LockSide;
}

/**
 * Which key and side a call takes. `computerKey` is the computer it lands on, already lower-cased
 * (`lower(input.computer ?? attachedComputer ?? localName)`).
 * - Write, Edit, NotebookEdit, apply_patch: the computer's exclusive side.
 * - An MCP or host tool its server marks read-only (or concurrency-safe, or per-call concurrent for THIS
 *   call's `input`): the computer's shared side.
 * - Any other MCP or host tool: alone within its own server only (`server:<name>`, exclusive).
 * - Everything else (commands, reads, searches, web): the computer's shared side.
 */
export function lockClaimFor(tool: string, computerKey: string, mcpServer: string | undefined, input?: unknown): LockClaim {
  if (EXCLUSIVE_TOOLS.has(tool)) return { key: computerKey, side: "exclusive" };
  const descriptor = getRegisteredTool(tool)?.descriptor;
  const external = descriptor !== undefined && (descriptor.source === "mcp" || descriptor.source === "sdk" || descriptor.source === "plugin");
  if (external) {
    if (descriptor.annotations?.readOnlyHint === true || descriptor.concurrencySafe === true) return { key: computerKey, side: "shared" };
    // A host's per-call answer, judged on this call's real input exactly as the scheduler judges it.
    if (descriptor.concurrentCall !== undefined && concurrentCallAllows(descriptor.concurrentCall, input)) return { key: computerKey, side: "shared" };
    return { key: `server:${mcpServer ?? tool}`, side: "exclusive" };
  }
  return { key: computerKey, side: "shared" };
}

/** The computer key: the call's own `computer`, else the attached computer, else this computer; compared lower-cased. */
export function computerKeyFor(input: unknown, attachedComputer: string | undefined, localName: string | undefined): string {
  const named = typeof input === "object" && input !== null ? (input as { computer?: unknown }).computer : undefined;
  const raw = typeof named === "string" && named.trim() !== "" ? named : attachedComputer ?? localName ?? "local";
  return raw.trim().toLowerCase();
}

/** A queued lock wait ended by its script's stop: the call never started. */
export class LockWaitStopped extends Error {
  constructor() {
    super("the script stopped before this call started");
  }
}

interface Waiter {
  side: LockSide;
  grant: () => void;
}

class FairRwLock {
  private readers = 0;
  private writer = false;
  private readonly queue: Waiter[] = [];

  /** Waits for the side; a `signal` that fires while still queued leaves the queue and rejects with `LockWaitStopped`. */
  acquire(side: LockSide, signal?: AbortSignal): Promise<() => void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted === true) {
        reject(new LockWaitStopped());
        return;
      }
      const onAbort = (): void => {
        const at = this.queue.indexOf(waiter);
        if (at < 0) return;
        this.queue.splice(at, 1);
        reject(new LockWaitStopped());
        // A waiter that left the head may let the next ones in.
        this.pump();
      };
      const waiter: Waiter = {
        side,
        grant: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve(this.releaser(side));
        },
      };
      this.queue.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pump();
    });
  }

  idle(): boolean {
    return this.readers === 0 && !this.writer && this.queue.length === 0;
  }

  private releaser(side: LockSide): () => void {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      if (side === "exclusive") this.writer = false;
      else this.readers--;
      this.pump();
    };
  }

  private pump(): void {
    while (this.queue.length > 0) {
      const head = this.queue[0]!;
      if (head.side === "exclusive") {
        if (this.writer || this.readers > 0) return;
        this.writer = true;
      } else {
        if (this.writer) return;
        this.readers++;
      }
      this.queue.shift();
      head.grant();
    }
  }
}

interface KeyState {
  gate: FairRwLock;
  lock: FairRwLock;
}

/** One session's locks (the session and its subagents share it). */
export class ExecLocks {
  private readonly keys = new Map<string, KeyState>();

  /** Takes the gate turn, then the lock side. Returns the two releases: `gateDone` (call ready or refused) and `done`. */
  async enter(claim: LockClaim, signal?: AbortSignal): Promise<{ gateDone: () => void; done: () => void }> {
    const state = this.state(claim.key);
    const tidy = (): void => {
      if (state.gate.idle() && state.lock.idle()) this.keys.delete(claim.key);
    };
    let gateRelease: () => void;
    let lockRelease: () => void;
    try {
      gateRelease = await state.gate.acquire("exclusive", signal);
    } catch (err) {
      tidy();
      throw err;
    }
    try {
      lockRelease = await state.lock.acquire(claim.side, signal);
    } catch (err) {
      gateRelease();
      tidy();
      throw err;
    }
    let gateFreed = false;
    const gateDone = (): void => {
      if (gateFreed) return;
      gateFreed = true;
      gateRelease();
    };
    return {
      gateDone,
      done: () => {
        gateDone();
        lockRelease();
        tidy();
      },
    };
  }

  private state(key: string): KeyState {
    let state = this.keys.get(key);
    if (state === undefined) {
      state = { gate: new FairRwLock(), lock: new FairRwLock() };
      this.keys.set(key, state);
    }
    return state;
  }
}
