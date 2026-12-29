// A session that stopped with background work open: the resumed model is told once which work is gone.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WINTER_BRAND, encodeFrame, query } from "@waifucave/clover-agent-sdk";
import type { Provider } from "../engine.ts";
import { inMemoryProcess } from "../testing.ts";
import { lostBackgroundWork } from "./lost-background-work.ts";
import type { DialectEntry } from "./resume.ts";

let n = 0;
let tip: string | null = null;
beforeEach(() => { n = 0; tip = null; });
/** The next entry of one straight conversation. */
function entry(type: string, extra: Partial<DialectEntry> & { content?: unknown } = {}): DialectEntry {
  const { content, ...rest } = extra;
  const e: DialectEntry = { type, uuid: `e${++n}`, parentUuid: tip, ...(content !== undefined ? { message: { role: type, content } } : {}), ...rest };
  tip = e.uuid;
  return e;
}
const call = (id: string, name: string, input: unknown): DialectEntry => entry("assistant", { content: [{ type: "tool_use", id, name, input }] });
const answer = (id: string, content: string): DialectEntry => entry("user", { content: [{ type: "tool_result", tool_use_id: id, content }] });
const launched = (id: string, agentId: string, taskId: string, description: string): DialectEntry[] => [call(id, "Agent", { description, prompt: "p" }), answer(id, JSON.stringify({ status: "async_launched", agentId, taskId, description }))];
const told = (entries: DialectEntry[]): string[] => lostBackgroundWork(entries).map((w) => w.taskId);

test("an agent, a command, a monitor, a workflow and a resumed agent that never reported are found, and named", () => {
  const found = lostBackgroundWork([
    entry("user", { content: "go" }),
    ...launched("c1", "agent-1", "t1", "look around"),
    call("c2", "Bash", { command: "sleep 9", run_in_background: true }), answer("c2", "background task t2 started\noutput_file: /x\nRead or grep that file"),
    call("c3", "Monitor", { description: "the log" }), answer("c3", '{"taskId":"t3","timeoutMs":1000}'),
    call("c4", "Workflow", {}), answer("c4", '{"status":"async_launched","taskId":"t4","workflowName":"ship"}'),
    call("c5", "SendMessage", { to: "agent-1", message: "again" }), answer("c5", '{"status":"resumed_and_delivered","messageId":"m","taskId":"t5"}'),
  ]);
  expect(found.map((w) => [w.taskId, /<summary>(.*?) had not reported back/.exec(w.notification)?.[1]])).toEqual([
    ["t1", 'Agent "look around"'], ["t2", 'Background command "sleep 9"'], ["t3", 'Monitor "the log"'], ["t4", 'Dynamic workflow "ship"'], ["t5", 'Agent "look around"'],
  ]);
});

test("work whose end the conversation already holds is not told: a report, a TaskStop, a finished TaskOutput; a monitor's event is no end", () => {
  const document = (id: string, status: string): string => `<task-notification>\n<task-id>${id}</task-id>${status}\n<summary>s</summary>\n</task-notification>`;
  expect(told([
    entry("user", { content: "go" }),
    ...launched("c1", "a1", "own-turn", "x"), ...launched("c2", "a2", "in-turn", "x"), ...launched("c3", "a3", "folded", "x"), ...launched("c4", "a4", "stopped", "x"), ...launched("c5", "a5", "read", "x"),
    call("c6", "Monitor", { description: "log" }), answer("c6", '{"taskId":"watch","timeoutMs":1000}'),
    entry("user", { content: `preamble\n\n${document("own-turn", "\n<status>completed</status>")}` }),
    entry("attachment", { attachment: { type: "task_notification", text: document("in-turn", "\n<status>failed</status>"), taskIds: ["in-turn"] } }),
    call("c7", "Read", {}), answer("c7", `text\n\n${document("folded", "\n<status>completed</status>")}`),
    call("c8", "TaskStop", { task_id: "stopped" }), answer("c8", '{"message":"stopped task stopped"}'),
    call("c9", "TaskOutput", { task_id: "read" }), answer("c9", "out\n[task status: completed]"),
    entry("attachment", { attachment: { type: "task_notification", text: document("watch", ""), taskIds: ["watch"] } }),
  ])).toEqual(["watch"]);
});

test("a text that only shows how a background command starts is no command", () => {
  const shown = "background task t9 started\noutput_file: /x";
  expect(told([
    entry("user", { content: "go" }),
    call("c1", "Read", { file_path: "/log" }), answer("c1", shown),
    call("c2", "Bash", { command: "cat /log" }), answer("c2", shown),
    call("c3", "Bash", { command: "sleep 9", run_in_background: true }), answer("c3", "background task t3 started\noutput_file: /y"),
  ])).toEqual(["t3"]);
});

test("work started before a compaction is still found, and work of a branch that was left is not", () => {
  const start = [entry("user", { content: "go" }), ...launched("c1", "a1", "before", "x")];
  const at = tip;
  const boundary = entry("system", { subtype: "compact_boundary", logicalParentUuid: at!, parentUuid: null });
  const compacted = [...start, boundary, entry("user", { content: "summary", isCompactSummary: true })];
  expect(told(compacted)).toEqual(["before"]);
  const left = launched("c2", "a2", "left", "x");
  tip = compacted.at(-1)!.uuid;
  expect(told([...compacted, ...left, entry("user", { content: "another way" })])).toEqual(["before"]);
});

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "winter-lost-work-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

test("after SIGTERM the resumed session's model is told with its first prompt what is gone, and never again", async () => {
  const sessionId = crypto.randomUUID();
  const main = fileURLToPath(new URL("../main.ts", import.meta.url));
  const config = { brand: WINTER_BRAND, sessionId, cwd: root, model: "winter-test/calls", permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true, settingSources: [], sandbox: { enabled: false } };
  const child = Bun.spawn([process.execPath, main, "--run", "--config-json", JSON.stringify(config)], { stdin: "pipe", stdout: "ignore", stderr: "ignore", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, WINTER_HOME: root, WINTER_DISABLE_GIT_INSTRUCTIONS: "1" } });
  const file = (): string => {
    const dir = join(root, "projects");
    const project = existsSync(dir) ? readdirSync(dir)[0] : undefined;
    const path = project === undefined ? "" : join(dir, project, `${sessionId}.jsonl`);
    return existsSync(path) ? readFileSync(path, "utf8") : "";
  };
  try {
    child.stdin.write(encodeFrame({ type: "user", text: `CALL Bash ${JSON.stringify({ command: "sleep 300", description: "a long wait", run_in_background: true })}` }));
    child.stdin.flush();
    for (let i = 0; i < 1_000 && !/background task \S+ started/.test(file()); i++) await Bun.sleep(10);
    expect(file()).toMatch(/background task \S+ started/);
  } finally {
    child.kill("SIGTERM");
    await child.exited;
  }

  const resumed = async (prompt: string): Promise<{ requests: string[]; results: number }> => {
    const requests: string[] = [];
    const provider: Provider = { async generate(request) { requests.push(JSON.stringify(request.messages)); return { kind: "text", text: "understood" }; } };
    let results = 0;
    for await (const m of query({ prompt, options: { brand: WINTER_BRAND, cwd: root, model: "winter-test/scripted", settingSources: [], resume: sessionId, env: { WINTER_HOME: root }, spawnClaudeCodeProcess: (s) => inMemoryProcess(s.args, provider, undefined, { WINTER_HOME: root, HOME: root }) } })) {
      if ((m as { type: string }).type === "result") results += 1;
    }
    return { requests, results };
  };
  const says = 'Background command \\"a long wait\\" had not reported back when this session last stopped';
  const first = await resumed("what now?");
  expect(first.results).toBe(1);
  expect(first.requests).toHaveLength(1); // with the prompt, no turn of its own
  expect(first.requests[0]!.split(says)).toHaveLength(2);
  const second = await resumed("and now?");
  expect(second.requests[0]!.split(says)).toHaveLength(2); // the one it was told, from the stored conversation
}, 30_000);
