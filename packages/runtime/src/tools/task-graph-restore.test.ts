// A resumed session's task list (task-graph-restore.ts). `resetTaskGraphStoreForTest` stands for the new process: it empties the
// memory the rows live in. Every home is a fresh temp folder.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compatibilityKeys, encodeFrame, WinterCompatibilitySessionStore, type RuntimeConfig, type SessionStoreEntry } from "@waifucave/clover-agent-sdk";
import type { ContentBlock, Provider } from "../engine.ts";
import { childTranscriptSubpath, claudeCompactBoundaryEntry, resolveEngineSession } from "../store/dialect.ts";
import { inMemoryProcess } from "../testing.ts";
import { getTask, listTasks, resetTaskGraphStoreForTest } from "./task-graph-store.ts";
import { taskChangesOf, tasksRestored } from "./task-graph-restore.ts";

const CWD = "/winter-fixture";
const homes: string[] = [];
const home = (): string => { const h = mkdtempSync(join(tmpdir(), "winter-tasks-")); homes.push(h); return h; };
afterEach(() => { resetTaskGraphStoreForTest(); for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true }); });

/** One run of the engine on `config`: `steps` are the model's rounds, each given the results so far, newest last. */
async function run(h: string, config: RuntimeConfig, steps: ((results: Record<string, any>[]) => { name: string; input: unknown }[])[]): Promise<Record<string, any>[]> {
  const results: Record<string, any>[] = [];
  let n = 0;
  const provider: Provider = { async generate({ messages }) {
    const last = messages.at(-1)!;
    if (n > 0 && Array.isArray(last.content)) for (const b of last.content as ContentBlock[]) if (b.type === "tool_result") results.push(JSON.parse(b.content as string));
    const calls = steps[n]?.(results);
    n++;
    return calls === undefined ? { kind: "text", text: "done" } : { kind: "tool_use", calls: calls.map((c, i) => ({ id: `${crypto.randomUUID()}-${i}`, ...c })) };
  } } as Provider;
  const proc = inMemoryProcess(["--config-json", JSON.stringify(config)], provider, undefined, { WINTER_HOME: h });
  proc.stdin.write(encodeFrame({ type: "user", text: "go" }));
  proc.stdin.write(encodeFrame({ type: "control_request", requestId: "r1", subtype: "end_input", payload: undefined }));
  for await (const _ of proc.stdout) { /* to its end */ }
  await proc.exited;
  return results;
}
const config = (sessionId: string, more: Partial<RuntimeConfig> = {}): RuntimeConfig => ({ sessionId, cwd: CWD, model: "winter-test/echo", settingSources: [], autoMemory: { enabled: false }, ...more });
const create = (subject: string, more: object = {}) => ({ name: "TaskCreate", input: { subject, description: `${subject} it`, ...more } });
const update = (taskId: string, more: object) => ({ name: "TaskUpdate", input: { taskId, ...more } });

test("a list with open, finished and deleted tasks is the same after a resume, ids included, and goes on from there", async () => {
  const h = home();
  const id = crypto.randomUUID();
  const made = await run(h, config(id), [
    () => [create("Build", { activeForm: "Building", metadata: { a: 1 } }), create("Test"), create("Ship")],
    ([a, b, c]) => [update(a!.task.id, { status: "completed", owner: "me", metadata: { b: 2 } }), update(b!.task.id, { status: "deleted" }), update(c!.task.id, { addBlockedBy: [a!.task.id], subject: "Ship it" })],
    ([a]) => [update(a!.task.id, { addBlocks: ["no-such-task"], subject: "not taken" })],
  ]);
  const ids = made.slice(0, 3).map((r) => r.task.id as string);
  expect(made.at(-1)!.success).toBe(false);
  const before = [listTasks(id), ids.map((t) => getTask(id, t))];
  expect(before[0]).toMatchObject([{ id: ids[0], status: "completed", owner: "me" }, { id: ids[2], subject: "Ship it", status: "pending", blockedBy: [ids[0]] }]);

  resetTaskGraphStoreForTest();
  const again = await run(h, config(crypto.randomUUID(), { resume: id }), [
    () => [{ name: "TaskList", input: {} }],
    () => [update(ids[2]!, { status: "in_progress" })],
  ]);
  expect(again[0]).toEqual({ tasks: before[0] });
  expect(again[1]).toMatchObject({ success: true, statusChange: { from: "pending", to: "in_progress" } });

  // What the resumed run changed is there after the next resume too.
  resetTaskGraphStoreForTest();
  await run(h, config(crypto.randomUUID(), { resume: id }), [() => [{ name: "TaskList", input: {} }]]);
  expect(ids.map((t) => getTask(id, t))).toEqual([before[1]![0], before[1]![1], { ...before[1]![2], status: "in_progress" }] as never);
});

test("a transcript without tasks gives none", async () => {
  const h = home();
  const id = crypto.randomUUID();
  await run(h, config(id), []);
  expect((await run(h, config(crypto.randomUUID(), { resume: id }), [() => [{ name: "TaskList", input: {} }]]))[0]).toEqual({ tasks: [] });
});

// ── transcripts written by hand: one entry per line, `at` its second ──
const entry = (uuid: string, parentUuid: string | null, at: number, role: "user" | "assistant", content: unknown): SessionStoreEntry =>
  ({ type: role, uuid, parentUuid, timestamp: new Date(at * 1000).toISOString(), message: { role, content } });
const call = (id: string, name: string, input: object) => [{ type: "tool_use", id, name, input }];
const result = (id: string, r: unknown) => [{ type: "tool_result", tool_use_id: id, content: JSON.stringify(r) }];
const made = (id: string) => result(`c-${id}`, { task: { id, subject: id } });
const makes = (id: string) => call(`c-${id}`, "TaskCreate", { subject: id, description: id });

async function resumed(h: string, id: string, more: Partial<RuntimeConfig> = {}): Promise<string[]> {
  await resolveEngineSession({ config: config(crypto.randomUUID(), { resume: id, ...more }), resolveWinterHome: () => h, env: {} });
  await tasksRestored(id);
  return listTasks(id).map((t) => `${t.id} ${t.status}`);
}

test("a compacted conversation keeps its list: tasks from before one compaction and before another, changed after both", async () => {
  const h = home();
  const id = crypto.randomUUID();
  const boundary = (after: string): SessionStoreEntry => ({ ...claudeCompactBoundaryEntry({ trigger: "auto", preTokens: 1, logicalParentUuid: after, ctx: { sessionId: id, cwd: CWD } as never }) }) as never;
  const one = boundary("a2");
  const two = boundary("b2");
  await new WinterCompatibilitySessionStore({ winterHome: h }).append({ projectKey: compatibilityKeys(CWD).transcriptProjectKey, sessionId: id }, [
    entry("a1", null, 1, "assistant", makes("first")), entry("a2", "a1", 2, "user", made("first")),
    one, entry("b0", one.uuid as string, 3, "user", "the summary"),
    entry("b1", "b0", 4, "assistant", makes("second")), entry("b2", "b1", 5, "user", made("second")),
    two, entry("d0", two.uuid as string, 6, "user", "the summary"),
    entry("d1", "d0", 7, "assistant", call("u1", "TaskUpdate", { taskId: "first", status: "completed" })), entry("d2", "d1", 8, "user", result("u1", { success: true, taskId: "first", updatedFields: ["status"] })),
  ]);
  expect(await resumed(h, id)).toEqual(["first completed", "second pending"]);
});

test("a subagent's tasks are in its owner's list, in the order the changes were made", async () => {
  const h = home();
  const id = crypto.randomUUID();
  const store = new WinterCompatibilitySessionStore({ winterHome: h });
  const key = { projectKey: compatibilityKeys(CWD).transcriptProjectKey, sessionId: id };
  await store.append(key, [
    entry("a1", null, 1, "assistant", makes("mine")), entry("a2", "a1", 2, "user", made("mine")),
    entry("a3", "a2", 5, "assistant", call("u1", "TaskUpdate", { taskId: "theirs", status: "completed" })), entry("a4", "a3", 6, "user", result("u1", { success: true, taskId: "theirs", updatedFields: ["status"] })),
    entry("a5", "a4", 7, "assistant", makes("last")), entry("a6", "a5", 8, "user", made("last")),
  ]);
  await store.append({ ...key, subpath: childTranscriptSubpath("k1") }, [entry("k1", null, 3, "assistant", makes("theirs")), entry("k2", "k1", 4, "user", made("theirs"))]);
  expect(await resumed(h, id)).toEqual(["mine pending", "theirs completed", "last pending"]);
});

test("tasks of a branch the session left aren't in its list, and a call that was refused or never answered changes nothing", () => {
  const entries = [
    entry("a1", null, 1, "assistant", makes("kept")), entry("a2", "a1", 2, "user", made("kept")),
    entry("x1", "a2", 3, "assistant", makes("left")), entry("x2", "x1", 4, "user", made("left")),
    entry("b1", "a2", 5, "assistant", [...makes("refused"), ...makes("unanswered")]), entry("b2", "b1", 6, "user", [{ type: "tool_result", tool_use_id: "c-refused", is_error: true, content: "Error: no" }]),
  ];
  expect(taskChangesOf(entries).map((c) => (c.change.kind === "create" ? c.change.id : ""))).toEqual(["kept"]);
  expect(taskChangesOf(entries, "x2").map((c) => (c.change.kind === "create" ? c.change.id : ""))).toEqual(["kept", "left"]);
});
