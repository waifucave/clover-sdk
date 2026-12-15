// THE name table of the `exec` script (one place). A nested name is only the model's spelling inside a script: every
// call is translated here to today's tool and today's input BEFORE it reaches the door, so permission rules, hooks,
// read rules, saved allow rules, per-tool block/ask/allow, events and the transcript all see today's identity.
//
// Where Codex has the tool (github.com/openai/codex at f03392deb3fbe16306b951378896e81e5c55b6e4) its name is used:
// `exec_command`, `write_stdin`, `apply_patch`, `view_image`. The others are ours, in the same style.

/** The registered name of the runtime's `apply_patch` tool (lane E1b). Until it is registered, the nested slot says so. */
export const APPLY_PATCH_TOOL = "apply_patch";

/** Today's shell tool. */
export const SHELL_TOOL = "Bash";

/** `write_stdin`: the runtime tool of the same name (nested-only, like apply_patch). */
export const WRITE_STDIN_TOOL = "write_stdin";

/** Tools no session advertises that a script may still call. */
export const NESTED_ONLY_TOOLS: readonly string[] = [APPLY_PATCH_TOOL, WRITE_STDIN_TOOL];

/** A translated call: today's tool and today's input, or a refusal line. */
export type Translated = { ok: true; tool: string; input: Record<string, unknown> } | { ok: false; error: string };

export interface NestedSpec {
  /** The name inside a script. */
  name: string;
  /** Today's registered tool it runs as; `undefined` = not available yet. */
  tool: string | undefined;
  /** One line for `ALL_TOOLS`. */
  line: string;
  /** Input as the script spells it -> today's input. */
  translate(input: Record<string, unknown>): Translated;
  /** How the result reaches the script: plain text (default), the shell's structured value, or an image handle. */
  result?: "text" | "shell" | "image" | "patch" | "json";
}

const pick = (input: Record<string, unknown>, map: Record<string, string>): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const [from, to] of Object.entries(map)) if (input[from] !== undefined) out[to] = input[from];
  return out;
};

const unknownKeys = (name: string, input: Record<string, unknown>, known: readonly string[]): string | undefined => {
  const extra = Object.keys(input).filter((k) => !known.includes(k));
  return extra.length === 0 ? undefined : `${name}: unknown argument${extra.length > 1 ? "s" : ""} ${extra.map((k) => JSON.stringify(k)).join(", ")} (describe_tool("${name}") shows its input)`;
};

const fixed = (name: string, tool: string, map: Record<string, string>, line: string, result?: NestedSpec["result"]): NestedSpec => ({
  name,
  tool,
  line,
  ...(result !== undefined ? { result } : {}),
  translate(input) {
    const bad = unknownKeys(name, input, Object.keys(map));
    return bad !== undefined ? { ok: false, error: bad } : { ok: true, tool, input: pick(input, map) };
  },
});

/** The fixed rows: the basic tools, fully described in the manual. */
export const FIXED_NESTED: readonly NestedSpec[] = [
  {
    name: "exec_command",
    tool: SHELL_TOOL,
    line: "Run a shell command; returns {output, exit_code}, or {task_id, output_file} with run_in_background.",
    result: "shell",
    translate(input) {
      const bad = unknownKeys("exec_command", input, ["cmd", "workdir", "timeout", "run_in_background", "description", "computer"]);
      if (bad !== undefined) return { ok: false, error: bad };
      if (typeof input.cmd !== "string" || input.cmd.length === 0) return { ok: false, error: 'exec_command: "cmd" is required and must be a non-empty string' };
      // A background command from a script gets an input pipe, for write_stdin.
      const interactive = input.run_in_background === true ? { interactive: true } : {};
      return { ok: true, tool: SHELL_TOOL, input: { command: input.cmd, ...pick(input, { workdir: "workdir", timeout: "timeout", run_in_background: "run_in_background", description: "description", computer: "computer" }), ...interactive } };
    },
  },
  fixed("write_stdin", WRITE_STDIN_TOOL, { task_id: "task_id", chars: "chars", eof: "eof", yield_time_ms: "yield_time_ms" }, "Send input to a background command this script's exec_command started; returns {output, running, status}.", "json"),
  {
    name: "apply_patch",
    tool: APPLY_PATCH_TOOL,
    line: "Apply a patch in the apply_patch format (Add, Delete, Update, Move); returns {changed: [paths]}.",
    result: "patch",
    translate(input) {
      if (typeof input === "string") return { ok: true, tool: APPLY_PATCH_TOOL, input: { patch: input } };
      const bad = unknownKeys("apply_patch", input, ["patch", "computer"]);
      if (bad !== undefined) return { ok: false, error: bad };
      if (typeof input.patch !== "string") return { ok: false, error: 'apply_patch: pass the patch text, or {patch: "<text>"}' };
      return { ok: true, tool: APPLY_PATCH_TOOL, input: pick(input, { patch: "patch", computer: "computer" }) };
    },
  },
  fixed("view_image", "Read", { path: "file_path", computer: "computer" }, "Load an image file for image(); returns an image handle.", "image"),
  fixed("read_file", "Read", { path: "file_path", offset: "offset", limit: "limit", pages: "pages", computer: "computer" }, "Read a text file (numbered lines), a PDF's pages or a notebook."),
  fixed("write_file", "Write", { path: "file_path", content: "content", computer: "computer" }, "Write a whole file."),
  fixed("edit_file", "Edit", { path: "file_path", old: "old_string", new: "new_string", replace_all: "replace_all", computer: "computer" }, "Replace exact text in a file."),
  fixed("find_files", "Glob", { pattern: "pattern", path: "path", computer: "computer" }, "Find files by glob pattern, newest first."),
  fixed(
    "search_files",
    "Grep",
    { pattern: "pattern", path: "path", glob: "glob", type: "type", output_mode: "output_mode", context: "context", ignore_case: "-i", line_numbers: "-n", head_limit: "head_limit", multiline: "multiline", computer: "computer" },
    "Search file contents by regular expression (ripgrep).",
  ),
];
/** The registered tools a script never reaches: they talk to the person, structure the turn, or are a script engine of their own. */
export const TOP_LEVEL_ONLY: ReadonlySet<string> = new Set([
  "exec",
  "Agent",
  "SendMessage",
  "ListAgents",
  "TaskStop",
  "AskUserQuestion",
  "ToolSearch",
  "EnterPlanMode",
  "ExitPlanMode",
  "TodoWrite",
  "TaskCreate",
  "TaskUpdate",
  "TaskList",
  "TaskGet",
  "StructuredOutput",
  "Workflow",
  "REPL",
  "Skill",
  "EnterWorktree",
  "ExitWorktree",
  "EndConversation",
  "ProposeGoal",
  "ProposeSkills",
  "ScheduleWakeup",
  "WaitForMcpServers",
  "RefreshMcpTools",
  "ReadNotifications",
  "Advisor",
  "js",
  "js_reset",
]);

/** Today's tools the fixed rows already cover: not listed a second time under a generic name. */
const COVERED: ReadonlySet<string> = new Set(["Bash", "Read", "Write", "Edit", "Glob", "Grep", "PowerShell", APPLY_PATCH_TOOL, WRITE_STDIN_TOOL]);

/** `CronCreate` -> `cron_create`; an `mcp__server__tool` name and a name already in snake case stay as they are. */
export function snakeName(registered: string): string {
  if (registered.startsWith("mcp__") || /^[a-z0-9_]+$/.test(registered)) return registered;
  return registered
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9_]/g, "_")
    .toLowerCase();
}

export interface CallableTool {
  /** Today's registered name. */
  registered: string;
  description: string;
  inputSchema: unknown;
}

export interface NestedEntry {
  name: string;
  line: string;
  spec: NestedSpec;
}

/** The script's callable list for a session's tools: the fixed rows first, then every other tool under its nested name. */
export function nestedTable(tools: readonly CallableTool[]): Map<string, NestedEntry> {
  const table = new Map<string, NestedEntry>();
  const present = new Set(tools.map((t) => t.registered));
  for (const spec of FIXED_NESTED) {
    // A fixed row is listed when its tool is there, and always for the slots that say "not available yet".
    if (spec.tool === undefined || present.has(spec.tool)) table.set(spec.name, { name: spec.name, line: spec.line, spec });
  }
  for (const tool of tools) {
    if (TOP_LEVEL_ONLY.has(tool.registered) || COVERED.has(tool.registered)) continue;
    const name = snakeName(tool.registered);
    if (table.has(name)) continue;
    const line = firstLine(tool.description);
    table.set(name, {
      name,
      line,
      spec: { name, tool: tool.registered, line, translate: (input) => ({ ok: true, tool: tool.registered, input }) },
    });
  }
  return table;
}

function firstLine(text: string): string {
  const line = (text.split("\n").find((l) => l.trim() !== "") ?? "").trim();
  return line.length > 160 ? `${line.slice(0, 159)}…` : line;
}
