// THE HOST'S HALF OF THE PER-COMMAND SANDBOX BRIDGE. Imported by `embedded-host.ts` on the daemon's MAIN thread: nothing
// here may import the runtime's graph (see embedded-protocol.ts's header), only node:fs.
//
// What it keeps, per Worker: every request the Worker made (its id, once), and every answer the host gave, with the
// identity (device and inode) of each descriptor the answer hands over, until that answer's spawn is over:
//   * `sandbox-for-ended {id}` from that Worker: the host's `sandboxForEnded(settings)` is called once, and the record goes
//     (the Worker's runtime closed the descriptors: `fdsOwned`);
//   * `sandbox-for-taken {id}` from that Worker: from then on the answer's descriptors are the WORKER's (its runtime closes
//     them right after the spawn), and the host NEVER closes them, whatever happens later. The Worker posts `taken` before
//     it closes anything, and one Worker's messages arrive in order, so an answer the host has not seen taken is still
//     the host's to close;
//   * the Worker is gone with answers open (terminated, crashed, exited): each answer NOT taken has its descriptors closed
//     HERE (and, as a second guard, only where the number still names the very file handed over: device and inode), and
//     every open answer's `sandboxForEnded` is called. A taken answer's descriptors are never touched: a number the
//     Worker closed may already name another session's descriptor, even the same file reopened.
//     Accepted cost: a Worker that dies in the few milliseconds between `taken` and its own post-spawn close leaks
//     those descriptors (until the process ends), rather than risk closing a descriptor that is someone else's now.
// Only the Worker this ledger belongs to can post to it (its own `onmessage`); an id it never asked, or one already
// answered or ended, is ignored.
import { closeSync, fstatSync } from "node:fs";
import type { SandboxSettings } from "./sandbox/profile.ts";
import type { SandboxFor, SandboxForCall } from "./sandbox/launcher.ts";

/** The most requests the host serves for one Worker at once (the Worker keeps the same bound). */
export const HOST_SANDBOX_FOR_IN_FLIGHT_MAX = 64;

interface Held { fd: number; dev: number; ino: number }
interface Answer { settings: SandboxSettings; held: Held[]; taken: boolean }

function ownedFds(s: SandboxSettings): number[] {
  const l = s.launcher;
  if (l === undefined || l.fdsOwned !== true) return [];
  return [...new Set([...(l.outer ?? []), ...(l.inner ?? [])].flatMap((st) => st.fds ?? []))];
}

function identityOf(fd: number): Held | undefined {
  try { const st = fstatSync(fd); return { fd, dev: st.dev, ino: st.ino }; } catch { return undefined; }
}

/** Closes `h` only while its number still names the file that was handed over. */
function closeIfSame(h: Held): void {
  const now = identityOf(h.fd);
  if (now === undefined || now.dev !== h.dev || now.ino !== h.ino) return;
  try { closeSync(h.fd); } catch { /* already closed */ }
}

export interface HostSandboxForLedger {
  /** A `sandbox-for-request` from this Worker. `answer` posts the reply (false: it could not be posted). */
  request(message: { id: unknown; call: unknown }, answer: (reply: { id: number; settings?: SandboxSettings; error?: string }) => boolean): void;
  /** A `sandbox-for-taken` from this Worker: the answer's descriptors are the Worker's from now on; the host never closes them. */
  taken(message: { id: unknown }): void;
  /** A `sandbox-for-ended` from this Worker. */
  ended(message: { id: unknown }): void;
  /** The Worker is gone: every answer still open is closed (identity-checked) and ended. */
  workerGone(): void;
}

export function hostSandboxForLedger(fn: SandboxFor, ended?: (settings: SandboxSettings) => void, log?: (line: string) => void): HostSandboxForLedger {
  const asked = new Set<number>();
  let inFlight = 0;
  let gone = false;
  const open = new Map<number, Answer>();

  const finish = (a: Answer, closeHeld: boolean) => {
    if (closeHeld) for (const h of a.held) closeIfSame(h);
    try { ended?.(a.settings); } catch (err) { log?.(`sandboxForEnded threw: ${err instanceof Error ? err.message : String(err)}`); }
  };

  return {
    request(message, answer) {
      const id = message.id;
      if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 || asked.has(id)) return;
      asked.add(id);
      if (gone) return;
      if (inFlight >= HOST_SANDBOX_FOR_IN_FLIGHT_MAX) { answer({ id, error: "too many per-command sandbox requests open with the host" }); return; }
      const c = (message.call ?? {}) as Partial<SandboxForCall>;
      const call: SandboxForCall = {
        ...(typeof c.toolUseId === "string" ? { toolUseId: c.toolUseId } : {}),
        command: typeof c.command === "string" ? c.command : "", cwd: typeof c.cwd === "string" ? c.cwd : "",
        background: c.background === true, attempt: typeof c.attempt === "number" && Number.isSafeInteger(c.attempt) ? c.attempt : 0,
      };
      inFlight++;
      let pending: Promise<SandboxSettings>;
      try { pending = Promise.resolve(fn(call)); } catch (err) { pending = Promise.reject(err); }
      pending.then((settings) => {
        inFlight--;
        if (settings === null || typeof settings !== "object") { answer({ id, error: "the host's per-command sandbox returned nothing" }); return; }
        const a: Answer = { settings, held: ownedFds(settings).flatMap((fd) => { const h = identityOf(fd); return h === undefined ? [] : [h]; }), taken: false };
        // The Worker went while the host was deciding: nothing will take it.
        if (gone) { finish(a, true); return; }
        open.set(id, a);
        if (!answer({ id, settings })) {
          // It couldn't be posted (not data, or the channel closed): the Worker never got it.
          open.delete(id);
          finish(a, true);
          answer({ id, error: "the host's answer could not be sent to the session" });
        }
      }, (err: unknown) => {
        inFlight--;
        answer({ id, error: `the host's per-command sandbox failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 500) });
      });
    },
    taken(message) {
      const a = typeof message.id === "number" ? open.get(message.id) : undefined;
      if (a !== undefined) a.taken = true; // the Worker's now: the host never closes these
    },
    ended(message) {
      const id = message.id;
      if (typeof id !== "number") return;
      const a = open.get(id);
      if (a === undefined) return;
      open.delete(id);
      finish(a, false);
    },
    workerGone() {
      if (gone) return;
      gone = true;
      for (const [id, a] of open) { open.delete(id); finish(a, !a.taken); }
    },
  };
}
