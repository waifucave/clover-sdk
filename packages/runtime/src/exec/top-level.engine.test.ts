// The default mode's top level (E1c) through the real engine: what the model is offered and under which names, and
// that a call in a wire name runs as today's tool everywhere the person's settings and the host can see it.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dataMessages, hookRequest, makeDir, runExec } from "./exec.test-support.ts";
import { dropExecSessionState } from "./session-state.ts";
import { TOP_LEVEL_TOOLS, topLevelRows, wireNameProblem } from "./top-level.ts";

let dir: string;
let cleanup: () => void;
beforeEach(() => {
  ({ dir, cleanup } = makeDir());
  dropExecSessionState("s-exec");
});
afterEach(() => cleanup());

const offered = (run: Awaited<ReturnType<typeof runExec>>): Array<{ name: string; wireGroup?: string }> =>
  (run.requests[0]!.tools ?? []).map((t) => ({ name: t.name, ...(t.wireGroup !== undefined ? { wireGroup: t.wireGroup } : {}) }));

describe("the default mode's top level", () => {
  test("with exec on, the model is offered only top-level tools, each as group__tool with its group; no work tool, no ToolSearch", async () => {
    const run = await runExec({ cwd: dir, rounds: [] });
    const tools = offered(run);
    const names = tools.map((t) => t.name);
    expect(names).toContain("functions__exec");
    for (const t of tools) {
      expect(wireNameProblem(t.name)).toBeUndefined();
      expect(t.wireGroup).toBe(t.name.split("__")[0]);
    }
    for (const work of ["Bash", "Read", "Write", "Edit", "Glob", "Grep", "WebFetch", "ToolSearch", "exec"]) expect(names).not.toContain(work);
    const wireNames = new Set(Object.values(TOP_LEVEL_TOOLS));
    for (const name of names) expect(wireNames.has(name)).toBe(true);
  });

  test("with exec off, nothing is renamed and the work tools are offered as today", async () => {
    const run = await runExec({ cwd: dir, execTool: false, rounds: [] });
    const names = offered(run).map((t) => t.name);
    expect(names).toContain("Bash");
    expect(names.some((n) => n.includes("__") && !n.startsWith("mcp__"))).toBe(false);
    expect(offered(run).some((t) => t.wireGroup !== undefined)).toBe(false);
  });

  test("a call made as functions__exec runs exec; the host's frames, the hooks and the history the engine keeps use today's name", async () => {
    const hooked: string[] = [];
    const run = await runExec({
      cwd: dir,
      hooks: { PreToolUse: [{ hookCount: 1, source: "sdk", matcher: "exec" }] },
      rounds: [{ call: { name: "functions__exec", input: { code: 'await tools.write_file({path: "w.txt", content: "w"}); text("done")' } } }],
      onFrame: (f, host) => {
        const req = hookRequest(f);
        if (req === undefined || req.event !== "PreToolUse") return;
        if (req.toolUseID !== undefined) hooked.push(req.toolUseID);
        host.answer(req.requestId, { hookSpecificOutput: { hookEventName: "PreToolUse" } });
      },
    });
    expect(run.resultText(1)).toBe("done");
    expect(existsSync(join(dir, "w.txt"))).toBe(true);
    expect(hooked).toContain("call_1");
    const uses = dataMessages(run.frames)
      .filter((m) => m.type === "assistant" && (m.parent_tool_use_id === undefined || m.parent_tool_use_id === null))
      .flatMap((m) => ((m.message as { content: Array<{ type: string; name?: string }> }).content ?? []).filter((b) => b.type === "tool_use").map((b) => b.name));
    expect(uses).toEqual(["exec"]);
    // The next request carries the call in its wire name again.
    expect(JSON.stringify(run.requests[1]!.messages)).toContain('"name":"functions__exec"');
  });

  test("what the session keeps (every frame the host stores, the provider-state record included) holds today's names only", async () => {
    const run = await runExec({
      cwd: dir,
      rounds: [{ call: { name: "functions__exec", input: { code: 'text("kept")' } } }],
    });
    expect(run.resultText(1)).toBe("kept");
    const kept = JSON.stringify(run.frames);
    expect(kept).not.toContain("functions__");
    expect(kept).not.toContain("collaboration__");
  });

  test("a work tool called directly is refused and points to exec", async () => {
    const run = await runExec({ cwd: dir, rounds: [{ call: { name: "Bash", input: { command: "touch x.txt" } } }] });
    expect(run.resultText(1)).toContain("is called inside exec");
    expect(existsSync(join(dir, "x.txt"))).toBe(false);
  });

  test("with exec on but denied, the session keeps today's tools: a direct Read works", async () => {
    writeFileSync(join(dir, "r.txt"), "readable\n");
    const run = await runExec({ cwd: dir, disallowedTools: ["exec"], rounds: [{ call: { name: "Read", input: { file_path: join(dir, "r.txt") } } }] });
    const names = offered(run).map((t) => t.name);
    expect(names).toContain("Read");
    expect(names).not.toContain("functions__exec");
    expect(run.resultIsError(1)).toBe(false);
    expect(run.resultText(1)).toContain("readable");
  });

  test("a host row puts its tool at the top level under its wire name", async () => {
    const run = await runExec({ cwd: dir, topLevelNames: { WebFetch: "functions__web_fetch" }, rounds: [] });
    expect(offered(run)).toContainEqual({ name: "functions__web_fetch", wireGroup: "functions" });
  });
});

describe("the top-level list", () => {
  test("a wire name with a dot, in the wrong shape or taken by another tool is dropped", () => {
    expect(wireNameProblem("functions.exec")).toContain("dot");
    expect(wireNameProblem("Exec")).toBeDefined();
    expect(wireNameProblem(`functions__${"x".repeat(60)}`)).toContain("64");
    const rows = topLevelRows({ WebFetch: "functions.web_fetch", WebSearch: "functions__exec" });
    expect(rows.has("WebFetch")).toBe(false);
    expect(rows.has("WebSearch")).toBe(false);
    expect(rows.get("exec")).toBe("functions__exec");
  });

  test("the agreed names", () => {
    expect([TOP_LEVEL_TOOLS.exec, TOP_LEVEL_TOOLS.TaskStop, TOP_LEVEL_TOOLS.AskUserQuestion, TOP_LEVEL_TOOLS.Agent, TOP_LEVEL_TOOLS.SendMessage, TOP_LEVEL_TOOLS.ListAgents]).toEqual([
      "functions__exec",
      "functions__stop_task",
      "functions__request_user_input",
      "collaboration__spawn_agent",
      "collaboration__send_message",
      "collaboration__list_agents",
    ]);
    for (const nested of ["TaskList", "TaskGet", "Advisor"]) expect(nested in TOP_LEVEL_TOOLS).toBe(false);
    expect([TOP_LEVEL_TOOLS.EnterPlanMode, TOP_LEVEL_TOOLS.ExitPlanMode, TOP_LEVEL_TOOLS.TodoWrite, TOP_LEVEL_TOOLS.StructuredOutput, TOP_LEVEL_TOOLS.Skill]).toEqual([
      "functions__enter_plan_mode",
      "functions__exit_plan_mode",
      "functions__update_plan",
      "functions__structured_output",
      "functions__skill",
    ]);
  });
});
