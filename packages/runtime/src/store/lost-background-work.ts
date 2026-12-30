// Which background work the model still waits for though nothing is left to report it.
//
// Background agents and commands belong to the process: when that ends (a crash, a signal, a host that closed the
// session) their reports never come, while the conversation still says "you will be notified". On a resume this reads
// the stored conversation for work that was STARTED and never REPORTED, and the engine tells the model once, with the
// first prompt, in the document every other end of a task is told in. That document is stored with the conversation like
// any other, and a later resume finds it there: nothing is told twice, and nothing new is stored.
//
// Read from what the tools answered when they started the work: an agent or a workflow (`async_launched` with its
// `taskId`), a background command, a monitor, and an agent that SendMessage started again. Work a script started
// (`exec`), or the processes a command left behind, is not named in one fixed form and is not found.
import { renderTaskNotification, xmlEscape } from "../subagents/notification-queue.ts";
import type { DialectEntry } from "./resume.ts";

export interface LostBackgroundWork {
  taskId: string;
  /** The `<task-notification>` document for the model. */
  notification: string;
}

type Block = Record<string, unknown>;
const isRecord = (v: unknown): v is Block => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

/** The conversation from its start to its last entry, compactions included, with every tool result of a parallel batch. */
function wholeLineage(entries: readonly DialectEntry[], file: readonly DialectEntry[]): DialectEntry[] {
  const byUuid = new Map(file.map((e) => [e.uuid, e] as const));
  const onIt = new Set<string>();
  let cursor = entries.at(-1);
  while (cursor !== undefined && !onIt.has(cursor.uuid)) {
    onIt.add(cursor.uuid);
    const before: string | null | undefined = cursor.parentUuid ?? cursor.logicalParentUuid; // a compaction boundary keeps its predecessor apart
    cursor = typeof before === "string" ? byUuid.get(before) : undefined;
  }
  return file.filter((e) => onIt.has(e.uuid) || (e.type === "user" && e.parentUuid !== null && onIt.has(e.parentUuid) && blocksOf(e).some((b) => b["type"] === "tool_result")));
}

const blocksOf = (e: DialectEntry): Block[] => (Array.isArray(e.message?.content) ? (e.message.content as unknown[]).filter(isRecord) : []);

function resultText(block: Block): string {
  const content = block["content"];
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.flatMap((b: unknown) => (isRecord(b) && typeof b["text"] === "string" ? [b["text"]] : [])).join("\n") : "";
}

function jsonObject(text: string): Block | undefined {
  if (!text.startsWith("{")) return undefined;
  try {
    // A notice may be folded in behind the tool's own answer; the answer is the first line.
    const value: unknown = JSON.parse(text.split("\n", 1)[0]!);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

interface Started {
  what: string;
  kind: "agent" | "other";
  toolUseId: string;
  agentId?: string;
}

export function lostBackgroundWork(entries: readonly DialectEntry[], file: readonly DialectEntry[] = entries): LostBackgroundWork[] {
  const calls = new Map<string, { name: string; input: Block }>();
  const agents = new Map<string, string>(); // agentId -> what its first launch called it
  const open = new Map<string, Started>();
  const closeReported = (text: string): void => {
    // An end always carries a status; a monitor's event does not.
    for (const [document] of text.matchAll(/<task-notification>[\s\S]*?<\/task-notification>/g)) {
      const id = /<task-id>([^<]+)<\/task-id>/.exec(document)?.[1];
      if (id !== undefined && /\n<status>/.test(document)) open.delete(id);
    }
  };
  for (const e of wholeLineage(entries, file)) {
    if (e.type === "attachment") {
      if (typeof e.attachment?.["text"] === "string") closeReported(e.attachment["text"]);
      continue;
    }
    if (typeof e.message?.content === "string") closeReported(e.message.content);
    for (const block of blocksOf(e)) {
      if (block["type"] === "tool_use" && typeof block["id"] === "string") {
        calls.set(block["id"], { name: String(block["name"]), input: isRecord(block["input"]) ? block["input"] : {} });
      } else if (block["type"] === "text" && typeof block["text"] === "string") {
        closeReported(block["text"]);
      } else if (block["type"] === "tool_result" && typeof block["tool_use_id"] === "string") {
        const toolUseId = block["tool_use_id"];
        const call = calls.get(toolUseId);
        const text = resultText(block);
        closeReported(text);
        if (call === undefined || block["is_error"] === true || block["error"] === true) continue;
        const { name, input } = call;
        const answer = jsonObject(text);
        const taskId = str(answer?.["taskId"]);
        if (answer?.["status"] === "async_launched" && taskId !== undefined && answer["error"] === undefined) {
          const agentId = str(answer["agentId"]);
          const what = str(answer["description"]) ?? str(answer["workflowName"]) ?? taskId;
          if (agentId !== undefined) agents.set(agentId, what);
          open.set(taskId, agentId !== undefined ? { what: `Agent "${what}"`, kind: "agent", toolUseId, agentId } : { what: `Dynamic workflow "${what}"`, kind: "other", toolUseId });
        } else if (answer?.["status"] === "resumed_and_delivered" && taskId !== undefined) {
          const agentId = str(input["to"]);
          open.set(taskId, { what: `Agent "${agents.get(agentId ?? "") ?? agentId ?? taskId}"`, kind: "agent", toolUseId, ...(agentId !== undefined ? { agentId } : {}) });
        } else if (name === "Monitor" && taskId !== undefined) {
          open.set(taskId, { what: `Monitor "${str(input["description"]) ?? taskId}"`, kind: "other", toolUseId });
        } else if (name === "TaskStop") {
          const stopped = str(input["task_id"]) ?? str(input["shell_id"]);
          if (stopped !== undefined) open.delete(stopped);
        } else if (name === "TaskOutput") {
          const read = str(input["task_id"]);
          if (read !== undefined && /^\[task status: (?:completed|failed|stopped)\]$/m.test(text)) open.delete(read);
        } else if (input["run_in_background"] === true) {
          // Only the call that asked for it, and only its answer's first line: any tool can show a text with this line in it.
          const command = /^background task (\S+) started(?:\n|$)/.exec(text)?.[1];
          if (command !== undefined) open.set(command, { what: `Background command "${str(input["description"]) ?? str(input["command"]) ?? command}"`, kind: "other", toolUseId });
        }
      }
    }
  }
  return [...open].map(([taskId, work]) => ({
    taskId,
    notification: renderTaskNotification({
      taskId: xmlEscape(taskId),
      toolUseId: xmlEscape(work.toolUseId),
      status: "stopped",
      summary: xmlEscape(
        `${work.what} had not reported back when this session last stopped. ` +
          (work.kind === "agent" ? "It ended with the session, and no report will come." : "This session no longer follows it, and no report will come."),
      ),
      ...(work.agentId !== undefined ? { body: `\n<note>To start it again, use SendMessage with to set to ${xmlEscape(work.agentId)}.</note>` } : {}),
    }),
  }));
}
