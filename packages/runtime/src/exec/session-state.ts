// What the `exec` script keeps per SESSION, in this process's memory: the locks, the `store`/`load` values, the cards
// open on nested calls, the attached computer and the count of scripts running. A session and its subagents share one
// entry (a subagent runs under its parent's session id). An engine restart clears all of it.

import { ExecLocks } from "./lock.ts";
import { EXEC_STORE_MAX_SESSION_BYTES, EXEC_STORE_MAX_VALUE_BYTES } from "./bounds.ts";

type CardListener = (toolUseId: string, open: boolean) => void;

export class ExecSessionState {
  readonly locks = new ExecLocks();
  /** Committed `store` values, as their JSON text. */
  private readonly values = new Map<string, string>();
  private bytes = 0;
  private readonly openCards = new Map<string, number>();
  private readonly cardListeners = new Set<CardListener>();
  /** Lower-cased name of the attached computer, set by the host; `undefined` = none. */
  attachedComputer: string | undefined;
  liveScripts = 0;

  /** The JSON text of a committed value, or `undefined`. */
  load(key: string): string | undefined {
    return this.values.get(key);
  }

  /** Checks one value against the caps. Returns the refusal line, or `undefined`. */
  checkValue(key: string, json: string, pending: ReadonlyMap<string, string>): string | undefined {
    const size = Buffer.byteLength(json, "utf8");
    if (size > EXEC_STORE_MAX_VALUE_BYTES) return `store("${key}"): the value is ${size} bytes; one value may be at most ${EXEC_STORE_MAX_VALUE_BYTES} bytes (1 MiB)`;
    let total = this.bytes;
    const merged = new Map(pending);
    merged.set(key, json);
    for (const [k, v] of merged) total += Buffer.byteLength(v, "utf8") - Buffer.byteLength(this.values.get(k) ?? "", "utf8");
    if (total > EXEC_STORE_MAX_SESSION_BYTES) return `store("${key}"): the session would hold ${total} bytes; a session may hold at most ${EXEC_STORE_MAX_SESSION_BYTES} bytes (8 MiB)`;
    return undefined;
  }

  /** Commits a script's writes (a script that ended normally, or on an uncaught throw). */
  commit(writes: ReadonlyMap<string, string>): void {
    for (const [key, json] of writes) {
      this.bytes += Buffer.byteLength(json, "utf8") - Buffer.byteLength(this.values.get(key) ?? "", "utf8");
      this.values.set(key, json);
    }
  }

  /** A card for `toolUseId` opened or closed (the runtime's own prompt, or the host's notice). */
  card(toolUseId: string, open: boolean): void {
    const count = (this.openCards.get(toolUseId) ?? 0) + (open ? 1 : -1);
    if (count > 0) this.openCards.set(toolUseId, count);
    else this.openCards.delete(toolUseId);
    for (const listener of this.cardListeners) listener(toolUseId, open);
  }

  cardOpen(toolUseId: string): boolean {
    return (this.openCards.get(toolUseId) ?? 0) > 0;
  }

  onCard(listener: CardListener): () => void {
    this.cardListeners.add(listener);
    return () => this.cardListeners.delete(listener);
  }
}

const sessions = new Map<string, ExecSessionState>();

export function execSessionState(sessionId: string): ExecSessionState {
  let state = sessions.get(sessionId);
  if (state === undefined) {
    state = new ExecSessionState();
    sessions.set(sessionId, state);
  }
  return state;
}

/** Drops a session's entry (its engine ended). */
export function dropExecSessionState(sessionId: string): void {
  sessions.delete(sessionId);
}
