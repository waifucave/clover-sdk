// A finished agent that a message starts again reports to its parent once per resumed run, through whole sessions:
// a real query(), the real Agent and SendMessage tools, the real store, and a scripted model.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WINTER_BRAND, query } from "@waifucave/clover-agent-sdk";
import type { Provider, ProviderMessage, ProviderTurn } from "../engine.ts";
import { inMemoryProcess } from "../testing.ts";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "winter-resume-report-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const textOf = (message: ProviderMessage | undefined): string =>
  message === undefined ? "" : typeof message.content === "string" ? message.content : message.content.map((b) => (b.type === "text" ? b.text : b.type === "tool_result" ? (typeof b.content === "string" ? b.content : JSON.stringify(b.content)) : "")).join("\n");
/** Every agent report the model holds, as the report's text. */
const reportsIn = (messages: ProviderMessage[]): string[] => [...messages.map(textOf).join("\n").matchAll(/<task-notification>[\s\S]*?<\/task-notification>/g)].map((m) => m[0]);

interface Session {
  /** What the parent's model was last sent. */
  history: ProviderMessage[];
  frames: Array<Record<string, unknown>>;
  agentId: string;
  /** Every id a task_started frame named, in order, and every id a task_notification frame named. */
  started: string[];
  notified: string[];
  turns: number;
}

/** One session: each step's prompt is sent once `ready` of the step before it holds. */
async function run(steps: Array<{ prompt: (s: Session) => string; ready?: (s: Session) => boolean }>, opts: { resume?: string; sessionId?: string; agentId?: string; onParentTurn?: (s: Session, latest: string) => Promise<ProviderTurn | undefined> } = {}): Promise<Session> {
  const s: Session = { history: [], frames: [], agentId: opts.agentId ?? "", started: [], notified: [], turns: 0 };
  const provider: Provider = {
    async generate(request): Promise<ProviderTurn> {
      if ((s.turns += 1) > 60) throw new Error("the script does not end");
      const first = textOf(request.messages.find((m) => m.role === "user" && textOf(m).includes("CHILD")));
      const latest = textOf(request.messages.filter((m) => m.role === "user").at(-1));
      if (first !== "" && !request.messages.some((m) => textOf(m).includes("START"))) {
        const body = [...latest.matchAll(/(CHILD[\w-]*|AGAIN[\w-]*)/g)].at(-1)![1]!;
        await Bun.sleep(30);
        return { kind: "text", text: `report on ${body}` };
      }
      s.history = structuredClone(request.messages);
      const custom = await opts.onParentTurn?.(s, textOf(request.messages.at(-1)));
      if (custom !== undefined) return custom;
      const called = (id: string): boolean => JSON.stringify(request.messages).includes(`"${id}"`);
      if (latest.includes("START") && !called("call-agent")) return { kind: "tool_use", calls: [{ id: "call-agent", name: "Agent", input: { description: "probe the thing", prompt: "CHILD-first", run_in_background: true } }] };
      const again = /SEND (\S+)/.exec(latest)?.[1];
      if (again !== undefined && !called(`call-${again}`)) return { kind: "tool_use", calls: [{ id: `call-${again}`, name: "SendMessage", input: { to: s.agentId, message: again } }] };
      return { kind: "text", text: "noted" };
    },
  };
  async function* prompts(): AsyncGenerator<string> {
    for (const step of steps) {
      yield step.prompt(s);
      for (let i = 0; i < 400 && step.ready?.(s) === false; i++) await Bun.sleep(10);
    }
  }
  for await (const message of query({
    prompt: prompts(),
    options: {
      brand: WINTER_BRAND, cwd: root, model: "winter-test/scripted", settingSources: [], permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true,
      env: { WINTER_HOME: root }, stderr() {},
      ...(opts.resume !== undefined ? { resume: opts.resume } : {}), ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
      spawnClaudeCodeProcess: (spawn) => inMemoryProcess(spawn.args, provider, undefined, { WINTER_HOME: root, HOME: root }),
    },
  })) {
    const m = message as unknown as Record<string, unknown>;
    s.frames.push(m);
    if (m["subtype"] === "task_started") s.started.push(String(m["task_id"]));
    if (m["subtype"] === "task_notification") s.notified.push(String(m["task_id"]));
    const launched = /\\?"agentId\\?":\\?"([^"\\]+)/.exec(JSON.stringify(m));
    if (s.agentId === "" && launched !== null) s.agentId = launched[1]!;
  }
  return s;
}

const reported = (n: number) => (s: Session): boolean => reportsIn(s.history).length >= n;

test("an agent resumed once, and then again, reports to its parent once for each run, in the shape of its first report", async () => {
  const s = await run([
    { prompt: () => "START", ready: reported(1) },
    { prompt: () => "SEND AGAIN-one", ready: reported(2) },
    { prompt: () => "SEND AGAIN-two", ready: reported(3) },
    { prompt: () => "the end" },
  ]);
  const reports = reportsIn(s.history);
  expect(reports.map((r) => /<result>(.*)<\/result>/.exec(r)?.[1])).toEqual(["report on CHILD-first", "report on AGAIN-one", "report on AGAIN-two"]);
  // The same document each time but for what is that run's own.
  const shape = (r: string): string => r.replace(/<task-id>.*?<\/task-id>/, "<task-id/>").replace(/<output-file>.*?<\/output-file>/, "<output-file/>").replace(/<result>.*?<\/result>/, "<result/>").replace(/<took>.*?<\/took>/, "<took/>").replace(/<tokens>.*?<\/tokens>/, "<tokens/>");
  expect(new Set(reports.map(shape)).size).toBe(1);
  expect(reports[0]).toContain('<summary>Agent "probe the thing" finished</summary>');
  // Each run is a task of its own, started and ended once.
  expect(new Set(s.started).size).toBe(3);
  expect(s.notified).toEqual(s.started);
  // SendMessage's answer names the task.
  const sent = s.history.map(textOf).join("\n").match(/\{"status":"resumed_and_delivered"[^}]*\}/g)!.map((o) => (JSON.parse(o) as { taskId: string }).taskId);
  expect(sent).toEqual(s.started.slice(1));
}, 20_000);

test("an agent whose resumed run ends while its parent is in a turn reports inside that turn, once", async () => {
  let turns = 0;
  const s = await run([
    { prompt: () => "START", ready: reported(1) },
    { prompt: () => "SEND AGAIN-midturn", ready: reported(2) },
    { prompt: () => "the end" },
  ], {
    onParentTurn: async (session, latest) => {
      if (!latest.includes("resumed_and_delivered") || turns++ > 0) return undefined;
      for (let i = 0; i < 300 && session.notified.length < 2; i++) await Bun.sleep(10); // the parent is busy until the run is over
      return { kind: "tool_use", calls: [{ id: "call-read", name: "Read", input: { file_path: join(root, "nothing") } }] };
    },
  });
  expect(reportsIn(s.history).filter((r) => r.includes("report on AGAIN-midturn"))).toHaveLength(1);
  // It came with the Read's result: no turn was started for it.
  const at = s.history.findIndex((m) => textOf(m).includes("report on AGAIN-midturn"));
  expect(textOf(s.history[at])).toContain("inside a turn the user's own message started");
}, 20_000);

test("an agent resumed after its parent session was itself resumed reports to the resumed parent, once", async () => {
  const sessionId = crypto.randomUUID();
  const first = await run([{ prompt: () => "START", ready: reported(1) }], { sessionId });
  expect(first.agentId).not.toBe("");
  const s = await run([
    { prompt: () => "SEND AGAIN-later", ready: reported(2) },
    { prompt: () => "the end" },
  ], { resume: sessionId, agentId: first.agentId });
  const reports = reportsIn(s.history);
  expect(reports.filter((r) => r.includes("report on AGAIN-later"))).toHaveLength(1);
  expect(reports.at(-1)).toContain('<summary>Agent "probe the thing" finished</summary>');
  expect(s.started).toHaveLength(1);
  expect(s.notified).toEqual(s.started);
}, 20_000);
