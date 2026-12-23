// A resumed session's task list, rebuilt from its own transcript (no file of its own). The rows live in memory
// (task-graph-store.ts), so a new process had none and answered "no such task" for ids the conversation still names. Every change
// is in the transcript already: a TaskCreate or TaskUpdate call with its input, and its result with the id and whether it was taken.
//
// * COMPACTION cuts what the model is sent, never the file, so the walk goes on past a boundary: its own parent is null, and
//   `logicalParentUuid` names the entry before it. The list is whole however often the conversation was compacted.
// * AN ABANDONED BRANCH (`resumeSessionAt`) stays out: the walk starts at the entry the session goes on from, as the messages do.
// * SUBAGENTS share their owner's list (a child's `ctx.sessionId` is the owning session's) but write their own transcripts: those
//   are read too, and the changes put in the order they were made. Only when a task tool is first used, so a resume that needs no
//   list reads nothing more.
//
// A call without a result, one that was refused, and a result in another program's words change nothing.
import type { SessionStoreEntry } from "@waifucave/clover-agent-sdk";
import { replayTasks, type TaskChange } from "./task-graph-store.ts";

interface Timed { at: string; change: TaskChange }
type Loose = Record<string, unknown>;
const isObject = (v: unknown): v is Loose => typeof v === "object" && v !== null && !Array.isArray(v);

/** The entries `leaf` (default: the last) goes on from, oldest first, over every compaction. */
function lineage(entries: readonly SessionStoreEntry[], leaf?: string): Loose[] {
  const chain = entries.filter((e) => typeof e.uuid === "string") as Loose[];
  const byUuid = new Map(chain.map((e) => [e["uuid"] as string, e] as const));
  const out: Loose[] = [];
  const seen = new Set<Loose>();
  let at = leaf === undefined ? chain.at(-1) : byUuid.get(leaf);
  while (at !== undefined && !seen.has(at)) {
    seen.add(at);
    out.push(at);
    const before = at["parentUuid"] ?? at["logicalParentUuid"];
    at = typeof before === "string" ? byUuid.get(before) : undefined;
  }
  return out.reverse();
}

function resultOf(block: Loose): Loose | undefined {
  if (block["is_error"] === true) return undefined;
  const c = block["content"];
  const text = typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => (isObject(b) && typeof b["text"] === "string" ? b["text"] : "")).join("") : "";
  try {
    const v: unknown = JSON.parse(text);
    return isObject(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** The changes to the task list one transcript holds, in the order they were taken. */
export function taskChangesOf(entries: readonly SessionStoreEntry[], leaf?: string): Timed[] {
  const calls = new Map<string, { name: string; input: Loose }>();
  const out: Timed[] = [];
  for (const e of lineage(entries, leaf)) {
    const content = isObject(e["message"]) ? e["message"]["content"] : undefined;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (!isObject(b)) continue;
      if (b["type"] === "tool_use" && (b["name"] === "TaskCreate" || b["name"] === "TaskUpdate") && typeof b["id"] === "string" && isObject(b["input"])) {
        calls.set(b["id"], { name: b["name"], input: b["input"] });
      } else if (b["type"] === "tool_result" && typeof b["tool_use_id"] === "string") {
        const call = calls.get(b["tool_use_id"]);
        if (call === undefined) continue;
        calls.delete(b["tool_use_id"]);
        const r = resultOf(b);
        if (r === undefined) continue;
        const at = typeof e["timestamp"] === "string" ? e["timestamp"] : "";
        // The input was checked by the tool before it answered as it did.
        if (call.name === "TaskCreate") {
          const id = isObject(r["task"]) ? r["task"]["id"] : undefined;
          if (typeof id === "string" && id !== "") out.push({ at, change: { kind: "create", id, input: call.input as never } });
        } else if (r["success"] === true) out.push({ at, change: { kind: "update", input: call.input as never } });
      }
    }
  }
  return out;
}

const waiting = new Map<string, () => Promise<void>>();
const running = new Map<string, Promise<void>>();

/** The session goes on from `entries`: its list is rebuilt from them, and from its subagents' transcripts, at the first use of one. */
export function restoreTasksLater(sessionId: string, entries: readonly SessionStoreEntry[], leaf: string | undefined, children: () => Promise<readonly SessionStoreEntry[][]>): void {
  const own = taskChangesOf(entries, leaf);
  running.delete(sessionId);
  waiting.set(sessionId, async () => {
    const theirs = await children().catch((): SessionStoreEntry[][] => []);
    // A stable sort: one transcript's own order holds where two times are the same.
    const all = [own, ...theirs.map((t) => taskChangesOf(t))].flat().sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    replayTasks(sessionId, all.map((t) => t.change));
  });
}

/** Before a task tool reads or changes the list: rebuilt once, if this session was resumed. */
export function tasksRestored(sessionId: string): Promise<void> {
  const start = waiting.get(sessionId);
  if (start !== undefined) {
    waiting.delete(sessionId);
    running.set(sessionId, start());
  }
  return running.get(sessionId) ?? Promise.resolve();
}
