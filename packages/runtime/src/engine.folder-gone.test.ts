// The session's working folder is removed, and one model message then holds several calls written for it: none of them
// runs in another folder, the session moves once, after the message's last call, and one answer says where it is now.
// Through the real engine and the real tools (sandbox off: this is about the folder, not the sandbox).
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ControlRequestFrame, RuntimeConfig } from "@waifucave/clover-agent-sdk";
import { createInMemoryChannel } from "./protocol/channel.ts";
import { runEngine, type Provider, type ProviderTurn } from "./engine.ts";

type Call = { id: string; name: string; input: Record<string, unknown> };
type Result = { type: string; tool_use_id: string; content: string; is_error?: boolean };

/** Runs one message after another (each a list of calls); answers every call's result, and which calls a person was asked about. */
async function runMessages(dir: string, messages: Call[][]): Promise<{ results: Map<string, Result>; asked: string[] }> {
  const { host, runtime } = createInMemoryChannel();
  const turns: ProviderTurn[] = [...messages.map((calls) => ({ kind: "tool_use" as const, calls })), { kind: "text", text: "done" }];
  let i = 0;
  let last: readonly unknown[] = [];
  const provider: Provider = {
    async generate(input) {
      last = [...input.messages];
      return turns[Math.min(i++, turns.length - 1)]!;
    },
  };
  const config: RuntimeConfig = { sessionId: "folder-gone", cwd: dir, model: "winter-test/echo", sandbox: { enabled: false } };
  const done = runEngine({ config, input: runtime.input, output: runtime.output, provider });
  host.output.write({ type: "user", text: "go" });
  host.output.write({ type: "control_request", requestId: "end", subtype: "end_input", payload: undefined });
  const asked: string[] = [];
  for await (const f of host.input) {
    if (f.type !== "control_request") continue;
    const cf = f as ControlRequestFrame;
    if (cf.subtype !== "permission") continue;
    asked.push((cf.payload as { toolUseID: string }).toolUseID);
    host.output.write({ type: "control_response", requestId: cf.requestId, ok: true, payload: { behavior: "allow" } });
  }
  await done;
  const results = new Map<string, Result>();
  for (const m of last as Array<{ content: unknown }>) {
    if (Array.isArray(m.content)) for (const b of m.content as Result[]) if (b.type === "tool_result") results.set(b.tool_use_id, b);
  }
  return { results, asked };
}

const withProject = async (body: (dir: string, sub: string) => Promise<void>): Promise<void> => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "winter-folder-gone-")));
  try {
    mkdirSync(join(dir, "sub"));
    await body(dir, join(dir, "sub"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

/** Leaves the session in `sub`, which its own command then removed. */
const leaveInRemovedFolder: Call[][] = [[{ id: "cd", name: "Bash", input: { command: "cd sub" } }], [{ id: "rm", name: "Bash", input: { command: "rmdir ../sub" } }]];

const count = (results: Map<string, Result>, text: string): number => [...results.values()].filter((r) => r.content.includes(text)).length;

test("two Bash calls in one message: neither runs, the session moves once, and one answer says where it is now", () =>
  withProject(async (dir, sub) => {
    const { results, asked } = await runMessages(dir, [
      ...leaveInRemovedFolder,
      [{ id: "b1", name: "Bash", input: { command: "touch one.txt" } }, { id: "b2", name: "Bash", input: { command: "touch two.txt" } }],
      [{ id: "after", name: "Bash", input: { command: "touch three.txt; pwd" } }],
    ]);
    expect(results.get("b1")).toMatchObject({ is_error: true, content: `Error: the working folder '${sub}' no longer exists, so the command was not run. The working folder is now '${dir}'. Run the command again from there if it still applies.` });
    expect(results.get("b2")).toMatchObject({ is_error: true, content: `Error: the working folder '${sub}' no longer exists, so the command was not run.` });
    expect(count(results, "The working folder is now")).toBe(1);
    expect(existsSync(join(dir, "one.txt"))).toBe(false);
    expect(existsSync(join(dir, "two.txt"))).toBe(false);
    // Nobody is asked about a call that is not going to run.
    expect(asked).not.toContain("b2");
    expect(results.get("after")?.content).toContain(dir);
    expect(existsSync(join(dir, "three.txt"))).toBe(true);
  }));

test("Bash, then a Write with a relative path, in one message: the file is written nowhere", () =>
  withProject(async (dir, sub) => {
    const { results } = await runMessages(dir, [
      ...leaveInRemovedFolder,
      [{ id: "b1", name: "Bash", input: { command: "touch one.txt" } }, { id: "w1", name: "Write", input: { file_path: "notes.txt", content: "x" } }],
    ]);
    expect(results.get("w1")).toMatchObject({ is_error: true, content: `Error: the working folder '${sub}' no longer exists, so the call was not run.` });
    expect(existsSync(join(dir, "notes.txt"))).toBe(false);
    expect(existsSync(sub)).toBe(false);
  }));

test("a call of that message that does not depend on the working folder runs", () =>
  withProject(async (dir) => {
    const file = join(dir, "absolute.txt");
    const { results } = await runMessages(dir, [
      ...leaveInRemovedFolder,
      [{ id: "b1", name: "Bash", input: { command: "touch one.txt" } }, { id: "w1", name: "Write", input: { file_path: file, content: "x" } }, { id: "b2", name: "Bash", input: { command: "touch two.txt", workdir: dir } }],
    ]);
    expect(results.get("w1")?.is_error).toBeUndefined();
    expect(existsSync(file)).toBe(true);
    expect(results.get("b2")?.is_error).toBeUndefined();
    expect(existsSync(join(dir, "two.txt"))).toBe(true);
  }));

test("two read-only Bash calls, which run side by side, are both refused and one says where the session is", () =>
  withProject(async (dir) => {
    const { results } = await runMessages(dir, [
      ...leaveInRemovedFolder,
      [{ id: "b1", name: "Bash", input: { command: "ls" } }, { id: "b2", name: "Bash", input: { command: "pwd" } }],
    ]);
    expect(count(results, "no longer exists")).toBe(2);
    expect(count(results, "The working folder is now")).toBe(1);
  }));
