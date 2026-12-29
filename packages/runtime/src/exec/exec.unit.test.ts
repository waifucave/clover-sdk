// The `exec` tool's parts without an engine: the manual and its budget, the name table, the input, the script's
// compile (the last-value print), and where it is offered.
import { describe, expect, test } from "bun:test";
import { EXEC_DEFAULT_TIMEOUT_MS, EXEC_MANUAL_TOKEN_BUDGET, EXEC_MAX_TIMEOUT_MS } from "./bounds.ts";
import { parseExecInput } from "./cell.ts";
import { compileExecScript } from "./cell-worker.ts";
import { FIXED_SHAPES, MANUAL_CHARS_PER_TOKEN, execManual } from "./manual.ts";
import { APPLY_PATCH_TOOL, FIXED_NESTED, nestedTable } from "./names.ts";
import { ExecSessionState } from "./session-state.ts";

const tokens = (text: string): number => Math.ceil(text.length / MANUAL_CHARS_PER_TOKEN);

describe("exec manual", () => {
  test("the manual alone is inside its budget, and names every basic tool with its shape", () => {
    const manual = execManual();
    console.log(`exec manual: ${tokens(manual)} tokens (chars/4) of ${EXEC_MANUAL_TOKEN_BUDGET}`);
    expect(tokens(manual)).toBeLessThanOrEqual(EXEC_MANUAL_TOKEN_BUDGET);
    for (const name of ["exec_command", "write_stdin", "apply_patch", "view_image", "read_file", "write_file", "edit_file", "find_files", "search_files"]) {
      expect(manual).toContain(`- ${name}(`);
    }
  });

  test("the manual says nothing of other computers by itself; the host's note is where it is said", () => {
    expect(execManual()).not.toMatch(/computer/i);
    const note = "list_places() lists the places; attach_place({place}) moves the session there.";
    expect(execManual([], note)).toContain(note);
  });

  test("with a long list of other tools it stays inside the budget and counts the rest", () => {
    const others = Array.from({ length: 400 }, (_, i) => ({ name: `mcp__server__tool_${i}`, line: "Does one thing to one kind of record and returns what it changed." }));
    const manual = execManual(others);
    expect(tokens(manual)).toBeLessThanOrEqual(EXEC_MANUAL_TOKEN_BUDGET);
    expect(manual).toContain("- mcp__server__tool_0: Does one thing");
    expect(manual).toMatch(/- and \d+ more: see ALL_TOOLS$/);
  });

  test("the host's note appears and counts toward the budget", () => {
    // Longer than one row of the list, so counting it always costs the list a row.
    const note = "In this session every path means the attached computer: a relative one starts in its home folder, and one that starts with / is on its own disk.";
    const others = Array.from({ length: 400 }, (_, i) => ({ name: `mcp__server__tool_${i}`, line: "Does one thing to one kind of record and returns what it changed." }));
    const without = execManual(others);
    const withNote = execManual(others, note);
    expect(withNote).toContain(`\n\n${note}\n\nOther tools in this session:`);
    expect(tokens(withNote)).toBeLessThanOrEqual(EXEC_MANUAL_TOKEN_BUDGET);
    const listed = (text: string): number => (text.match(/^- mcp__server__tool_/gm) ?? []).length;
    expect(listed(withNote)).toBeLessThan(listed(without));
    expect(execManual([], note).endsWith(note)).toBe(true);
  });

  test("a short list is listed whole", () => {
    const manual = execManual([{ name: "web_fetch", line: "Fetch a page." }]);
    expect(manual.endsWith("Other tools in this session:\n- web_fetch: Fetch a page.")).toBe(true);
  });
});

describe("exec name table", () => {
  const table = nestedTable([
    { registered: "Bash", description: "Run a command.", inputSchema: {} },
    { registered: "Read", description: "Read a file.", inputSchema: {} },
    { registered: "Write", description: "Write a file.", inputSchema: {} },
    { registered: "Edit", description: "Edit a file.", inputSchema: {} },
    { registered: "Glob", description: "Find files.", inputSchema: {} },
    { registered: "Grep", description: "Search.", inputSchema: {} },
    { registered: "WebFetch", description: "Fetch a page.\nMore.", inputSchema: {} },
    { registered: "mcp__github__create_issue", description: "Create an issue.", inputSchema: {} },
    { registered: "Agent", description: "Start an agent.", inputSchema: {} },
    { registered: "exec", description: "Scripts.", inputSchema: {} },
    { registered: "apply_patch", description: "Patch.", inputSchema: {} },
    { registered: "write_stdin", description: "Input.", inputSchema: {} },
  ]);
  const translate = (name: string, input: Record<string, unknown>) => table.get(name)!.spec.translate(input);

  test("the basic tools translate to today's tool and input", () => {
    expect(translate("exec_command", { cmd: "ls", timeout: 1000 })).toEqual({ ok: true, tool: "Bash", input: { command: "ls", timeout: 1000 } });
    expect(translate("read_file", { path: "a", offset: 2 })).toEqual({ ok: true, tool: "Read", input: { file_path: "a", offset: 2 } });
    expect(translate("write_file", { path: "a", content: "x" })).toEqual({ ok: true, tool: "Write", input: { file_path: "a", content: "x" } });
    expect(translate("edit_file", { path: "a", old: "x", new: "y" })).toEqual({ ok: true, tool: "Edit", input: { file_path: "a", old_string: "x", new_string: "y" } });
    expect(translate("search_files", { pattern: "p", ignore_case: true, line_numbers: true })).toEqual({ ok: true, tool: "Grep", input: { pattern: "p", "-i": true, "-n": true } });
  });

  test("an unknown argument is refused, naming it", () => {
    expect(translate("read_file", { path: "a", bogus: 1 })).toEqual({ ok: false, error: 'read_file: unknown argument "bogus" (describe_tool("read_file") shows its input)' });
  });

  test("no basic tool takes a computer: the field is refused by name, and no shape declares it", () => {
    const inputs: Record<string, Record<string, unknown>> = {
      exec_command: { cmd: "ls" }, apply_patch: { patch: "p" }, view_image: { path: "a.png" }, read_file: { path: "a" }, write_file: { path: "a", content: "x" },
      edit_file: { path: "a", old: "x", new: "y" }, find_files: { pattern: "*" }, search_files: { pattern: "p" },
    };
    for (const [name, input] of Object.entries(inputs)) {
      expect(translate(name, input).ok).toBe(true);
      expect(translate(name, { ...input, computer: "studio" })).toEqual({ ok: false, error: `${name}: unknown argument "computer" (describe_tool("${name}") shows its input)` });
      expect(Object.keys(FIXED_SHAPES[name]!.properties as object)).not.toContain("computer");
    }
    expect(Object.keys(FIXED_SHAPES).sort()).toEqual(FIXED_NESTED.map((s) => s.name).sort());
  });

  test("workdir passes through; a background command gets an input pipe; write_stdin is the runtime's tool", () => {
    expect(translate("exec_command", { cmd: "ls", workdir: "sub" })).toEqual({ ok: true, tool: "Bash", input: { command: "ls", workdir: "sub" } });
    expect(translate("exec_command", { cmd: "cat", run_in_background: true })).toEqual({ ok: true, tool: "Bash", input: { command: "cat", run_in_background: true, interactive: true } });
    expect(translate("write_stdin", { task_id: "t", chars: "y" })).toEqual({ ok: true, tool: "write_stdin", input: { task_id: "t", chars: "y" } });
  });

  test("other tools keep a snake_case or MCP name; exec and the agent tools are not callable", () => {
    expect(table.has("web_fetch")).toBe(true);
    expect(table.get("web_fetch")!.line).toBe("Fetch a page.");
    expect(table.has("mcp__github__create_issue")).toBe(true);
    for (const name of ["exec", "agent", "Agent", "bash", "read", "write", "edit", "glob", "grep"]) expect(table.has(name)).toBe(false);
  });

  test("apply_patch is one constant, the nested name and today's tool alike", () => {
    expect(FIXED_NESTED.find((s) => s.name === APPLY_PATCH_TOOL)?.tool).toBe(APPLY_PATCH_TOOL);
  });
});

describe("exec input", () => {
  test("defaults and bounds", () => {
    const ok = parseExecInput({ code: "1" });
    expect(ok.ok && ok.timeoutMs).toBe(EXEC_DEFAULT_TIMEOUT_MS);
    const most = parseExecInput({ code: "1", timeout: EXEC_MAX_TIMEOUT_MS });
    expect(most.ok && most.timeoutMs).toBe(EXEC_MAX_TIMEOUT_MS);
    expect(parseExecInput({ code: "1", timeout: EXEC_MAX_TIMEOUT_MS + 1 }).ok).toBe(false);
  });

  test("the first-line pragma sets the time limit and output cap", () => {
    const parsed = parseExecInput({ code: '// @exec: {"timeout": 5000, "max_output": 1234}\ntext(1)' });
    expect(parsed.ok && [parsed.timeoutMs, parsed.maxOutput]).toEqual([5000, 1234]);
  });

  test("a missing code and an upper-case text name are refused", () => {
    expect(parseExecInput({}).ok).toBe(false);
    expect(parseExecInput({ code: "1", texts: { Body: "x" } }).ok).toBe(false);
  });
});

describe("exec script compile (the last-value print)", () => {
  const run = async (source: string, scope: unknown[] = []): Promise<unknown> => compileExecScript(source)(...scope);

  test("a one-expression script returns its value", async () => {
    expect(await run("1 + 2")).toBe(3);
  });

  test("a script's last line is its value", async () => {
    expect(await run("const a = 2;\nconst b = 3;\na * b")).toBe(6);
  });

  test("a script ending in a statement returns nothing", async () => {
    expect(await run("const a = 2;\nif (a) { void a }")).toBeUndefined();
  });

  test("an explicit return wins", async () => {
    expect(await run("return 7")).toBe(7);
  });

  test("dynamic import is refused", () => {
    expect(() => compileExecScript('await import("node:fs")')).toThrow();
  });
});

describe("exec store: the session's cap", () => {
  const mib = (n: number): string => JSON.stringify("x".repeat(n * 1024 * 1024 - 64));

  test("two scripts that each fit on their own cannot both commit past 8 MiB: the second's writes are not kept", () => {
    const state = new ExecSessionState();
    const a = new Map<string, string>();
    const b = new Map<string, string>();
    for (let i = 0; i < 5; i++) {
      expect(state.checkValue(`a${i}`, mib(1), a)).toBeUndefined();
      a.set(`a${i}`, mib(1));
      expect(state.checkValue(`b${i}`, mib(1), b)).toBeUndefined();
      b.set(`b${i}`, mib(1));
    }
    expect(state.commit(a)).toBeUndefined();
    expect(state.commit(b)).toContain("were not kept");
    expect(state.load("a0")).toBeDefined();
    expect(state.load("b0")).toBeUndefined();
  });

  test("key bytes count toward the cap", () => {
    const state = new ExecSessionState();
    const value = JSON.stringify("x".repeat(1024 * 1024 - 2));
    const writes = new Map<string, string>();
    for (let i = 0; i < 7; i++) writes.set(`k${i}`, value);
    expect(state.commit(writes)).toBeUndefined();
    // 7 values of exactly 1 MiB plus their keys: another full 1 MiB value no longer fits.
    expect(state.checkValue("last", value, new Map())).toContain("8 MiB");
  });
});
