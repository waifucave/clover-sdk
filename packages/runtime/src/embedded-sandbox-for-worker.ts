// THE WORKER'S HALF OF THE PER-COMMAND SANDBOX BRIDGE (`EngineOptions.sandboxFor` across the embedded Worker). The engine
// inside the Worker gets a `sandboxFor` that posts `sandbox-for-request {id, call}` to the host and resolves with the
// host's `sandbox-for-answer` for that id. Everything the in-process path enforces stays HERE, on the Worker's side, so a
// slow, dead or lying host can only REFUSE a command: the engine's own `perCommandSandbox` runs the timeout timer and the
// floors in this realm (a throw, a timeout, an answer that turns the sandbox off: refused, never the session's settings);
// this module adds what the channel needs:
//   * only an answer for an id this Worker asked and is still waiting on is taken; a malformed one is a refusal;
//   * an answer for an id the Worker gave up on (the session cancelled or ending) has its owned descriptors closed here,
//     once, and its spawn ended;
//   * every answer taken is acknowledged (`sandbox-for-taken`): from then on its descriptors are the Worker's (the
//     runtime's `fdsOwned` rule closes them), and the host never closes a taken answer's, not even when the Worker dies.
//     So `taken` is posted BEFORE this Worker closes anything of that answer;
//   * the end of each answered spawn is posted once (`sandbox-for-ended`), keyed by the host-made id, never by the model's.
import type { EmbeddedWorkerMessage } from "./embedded-protocol.ts";
import { closeOwnedLauncherFds, onPerCommandEnd, type SandboxFor, type SandboxForCall } from "./sandbox/launcher.ts";
import type { SandboxSettings } from "./sandbox/profile.ts";

/** The most requests one Worker has open with its host at once. */
export const SANDBOX_FOR_IN_FLIGHT_MAX = 64;

type Slot = { state: "pending"; resolve(s: SandboxSettings): void; reject(e: Error): void } | { state: "abandoned" } | { state: "done" };

/** Why an answer can't be used as settings, or undefined. A data check only: the floors are the engine's. */
export function sandboxAnswerProblem(s: unknown): string | undefined {
  if (s === null || typeof s !== "object" || Array.isArray(s)) return "is not a settings object";
  const l = (s as { launcher?: unknown }).launcher;
  if (l === undefined) return undefined;
  if (l === null || typeof l !== "object" || Array.isArray(l)) return "has a launcher that is not an object";
  for (const side of ["outer", "inner"] as const) {
    const stages = (l as Record<string, unknown>)[side];
    if (stages === undefined) continue;
    if (!Array.isArray(stages)) return `has launcher.${side} that is not a list`;
    for (const st of stages as unknown[]) {
      if (st === null || typeof st !== "object") return `has a launcher.${side} stage that is not an object`;
      const { argv, fds, ready } = st as { argv?: unknown; fds?: unknown; ready?: unknown };
      if (!Array.isArray(argv) || argv.some((a) => typeof a !== "string")) return `has a launcher.${side} stage whose argv is not text`;
      if (fds !== undefined && (!Array.isArray(fds) || fds.some((fd) => !Number.isSafeInteger(fd) || (fd as number) < 0))) return `has a launcher.${side} stage whose fds are not descriptor numbers`;
      if (ready !== undefined && typeof ready !== "boolean") return `has a launcher.${side} stage whose ready is not true or false`;
    }
  }
  return undefined;
}

/** The descriptor numbers of an answer's launcher the runtime would own, read defensively (an answer that failed the check). */
function ownedNumbers(s: unknown): number[] {
  const l = (s as { launcher?: { fdsOwned?: unknown; outer?: unknown; inner?: unknown } } | null)?.launcher;
  if (l === undefined || l === null || typeof l !== "object" || l.fdsOwned !== true) return [];
  const stages = [...(Array.isArray(l.outer) ? l.outer : []), ...(Array.isArray(l.inner) ? l.inner : [])] as Array<{ fds?: unknown }>;
  return [...new Set(stages.flatMap((st) => (st !== null && typeof st === "object" && Array.isArray(st.fds) ? st.fds.filter((fd): fd is number => Number.isSafeInteger(fd) && (fd as number) >= 0) : [])))];
}

export interface WorkerSandboxForBridge {
  /** What the engine is given as `EngineOptions.sandboxFor`. */
  sandboxFor: SandboxFor;
  /** A `sandbox-for-answer` from the host. */
  answer(message: { id: unknown; settings?: unknown; error?: unknown }): void;
  /** The session is cancelled or ending: every request still open is refused, and an answer that arrives for one later is closed. */
  close(reason: string): void;
}

export function workerSandboxForBridge(post: (message: EmbeddedWorkerMessage) => void, closeFd: (fd: number) => void): WorkerSandboxForBridge {
  let next = 1;
  let closedReason: string | undefined;
  const slots = new Map<number, Slot>();
  const openCount = () => [...slots.values()].filter((s) => s.state === "pending").length;

  const sandboxFor: SandboxFor = (call: SandboxForCall) => new Promise<SandboxSettings>((resolve, reject) => {
    if (closedReason !== undefined) { reject(new Error(closedReason)); return; }
    if (openCount() >= SANDBOX_FOR_IN_FLIGHT_MAX) { reject(new Error("too many per-command sandbox requests open with the host")); return; }
    const id = next++;
    slots.set(id, { state: "pending", resolve, reject });
    // The call as plain data (it is the model's, untrusted: the host must not key authority on it).
    post({ kind: "sandbox-for-request", id, call: {
      ...(typeof call.toolUseId === "string" ? { toolUseId: call.toolUseId } : {}),
      command: String(call.command), cwd: String(call.cwd), background: call.background === true, attempt: Number.isSafeInteger(call.attempt) ? call.attempt : 0,
    } });
  });

  const closeNumbers = (s: unknown) => {
    for (const fd of ownedNumbers(s)) { try { closeFd(fd); } catch { /* already closed */ } }
  };

  const answer: WorkerSandboxForBridge["answer"] = (m) => {
    const id = m.id;
    // Only an id this Worker made: anything else names no request of ours, and its numbers are never closed here.
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 || id >= next) return;
    const slot = slots.get(id);
    if (slot === undefined || slot.state === "done") return; // a second answer for one id: the first stands
    const hasSettings = m.settings !== undefined && m.error === undefined;
    // From here the answer's descriptors are the Worker's (said before anything can fail).
    if (hasSettings) post({ kind: "sandbox-for-taken", id });
    if (slot.state === "abandoned") {
      slots.set(id, { state: "done" });
      if (hasSettings) {
        if (sandboxAnswerProblem(m.settings) === undefined) closeOwnedLauncherFds((m.settings as SandboxSettings).launcher);
        else closeNumbers(m.settings);
        post({ kind: "sandbox-for-ended", id });
      }
      return;
    }
    slots.set(id, { state: "done" });
    if (!hasSettings) {
      slot.reject(new Error(typeof m.error === "string" && m.error !== "" ? m.error.slice(0, 500) : "the host gave no answer"));
      return;
    }
    const problem = sandboxAnswerProblem(m.settings);
    if (problem !== undefined) {
      closeNumbers(m.settings);
      post({ kind: "sandbox-for-ended", id });
      slot.reject(new Error(`the host's answer ${problem}`));
      return;
    }
    const settings = m.settings as SandboxSettings;
    onPerCommandEnd(settings, () => post({ kind: "sandbox-for-ended", id }));
    slot.resolve(settings);
  };

  const close: WorkerSandboxForBridge["close"] = (reason) => {
    if (closedReason === undefined) closedReason = reason;
    for (const [id, slot] of slots) {
      if (slot.state !== "pending") continue;
      slots.set(id, { state: "abandoned" });
      slot.reject(new Error(reason));
    }
  };

  return { sandboxFor, answer, close };
}
