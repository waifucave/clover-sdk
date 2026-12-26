// The `exec` tool's description: the model's whole manual for doing work (D1). The basic tools carry full input and
// result shapes; every other tool is found in ALL_TOOLS (name and one line) and `describe_tool(name)`.
// Budget: EXEC_MANUAL_TOKEN_BUDGET in the runtime's chars/4 estimate, held by exec/manual.test.ts.

import { EXEC_DEFAULT_MAX_OUTPUT_CHARS, EXEC_DEFAULT_TIMEOUT_MS, EXEC_MANUAL_TOKEN_BUDGET, EXEC_MAX_TIMEOUT_MS, EXEC_STORE_MAX_SESSION_BYTES, EXEC_STORE_MAX_VALUE_BYTES } from "./bounds.ts";

/** The runtime's token estimate (mcp/output-cap.ts): characters / 4. */
export const MANUAL_CHARS_PER_TOKEN = 4;

const obj = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({ type: "object", properties, required, additionalProperties: false });
const str = (description?: string) => (description === undefined ? { type: "string" } : { type: "string", description });
const num = (description?: string) => (description === undefined ? { type: "number" } : { type: "number", description });
const bool = (description?: string) => (description === undefined ? { type: "boolean" } : { type: "boolean", description });
const computer = str("a computer's name; default: the attached one");

/** The input shapes of the basic tools, as a script spells them (`describe_tool` returns these). */
export const FIXED_SHAPES: Record<string, Record<string, unknown>> = {
  exec_command: obj({ cmd: str(), workdir: str(), timeout: num("ms, foreground default 2 min and max 10 min, background unlimited unless set and then max 2 hours"), run_in_background: bool(), description: str(), computer }, ["cmd"]),
  write_stdin: obj({ task_id: str(), chars: str("empty: only read what it printed"), eof: bool("then end its input"), yield_time_ms: num("wait for its answer, default 1000, at most 10000") }, ["task_id"]),
  apply_patch: obj({ patch: str(), computer }, ["patch"]),
  view_image: obj({ path: str(), computer }, ["path"]),
  read_file: obj({ path: str(), offset: num(), limit: num(), pages: str(), computer }, ["path"]),
  write_file: obj({ path: str(), content: str(), computer }, ["path", "content"]),
  edit_file: obj({ path: str(), old: str(), new: str(), replace_all: bool(), computer }, ["path", "old", "new"]),
  find_files: obj({ pattern: str(), path: str(), computer }, ["pattern"]),
  search_files: obj(
    { pattern: str(), path: str(), glob: str(), type: str(), output_mode: str("content | files_with_matches | count"), context: num(), ignore_case: bool(), line_numbers: bool(), head_limit: num(), multiline: bool(), computer },
    ["pattern"],
  ),
  list_computers: obj({}),
  attach_computer: obj({ computer: str() }, ["computer"]),
  transfer_files: obj({ from: str("computer:path"), to: str("computer:path"), move: bool() }, ["from", "to"]),
};

const minutes = (ms: number): number => Math.round(ms / 60_000);

/**
 * The manual. One text for every model family. `others`: the session's other callable tools (name and one line),
 * listed after the basic ones while the whole stays inside EXEC_MANUAL_TOKEN_BUDGET; the rest are counted. `note`: the
 * host's own line (RuntimeConfig.execManualNote), placed before that list and counted in the budget.
 */
export function execManual(others: ReadonlyArray<{ name: string; line: string }> = [], note?: string): string {
  const trimmed = note?.trim();
  const base = trimmed !== undefined && trimmed !== "" ? `${baseManual()}\n\n${trimmed}` : baseManual();
  if (others.length === 0) return base;
  const budget = EXEC_MANUAL_TOKEN_BUDGET * MANUAL_CHARS_PER_TOKEN;
  let out = `${base}\n\nOther tools in this session:`;
  for (let i = 0; i < others.length; i++) {
    const row = `\n- ${others[i]!.name}: ${others[i]!.line}`;
    const rest = others.length - i;
    const tail = `\n- and ${rest} more: see ALL_TOOLS`;
    if (out.length + row.length + (rest > 1 ? tail.length : 0) > budget) return out + tail;
    out += row;
  }
  return out;
}

function baseManual(): string {
  return `Run a JavaScript script that does the work. This is how you read, search, edit and run commands: everything is a call inside the script. Top-level await works. The script runs to its end before you go on.

Input: {code, texts?, timeout?, max_output?}
- code: the script.
- texts: optional named strings (lower-case names), read-only in the script as texts.<name>. Put a long literal (a patch, a file body) here instead of inside code: it is then escaped once, not twice.
- timeout: ms; default ${minutes(EXEC_DEFAULT_TIMEOUT_MS)} min, at most ${minutes(EXEC_MAX_TIMEOUT_MS)}. The clock does not run while a card waits for the person. Long work goes into a background command, not into a long script.
- max_output: characters of output returned (default ${EXEC_DEFAULT_MAX_OUTPUT_CHARS}); over it the whole output goes to a file and you get its path, head and tail.
An optional first line \`// @exec: {"timeout": ms, "max_output": n}\` sets the same two.

You get back only what the script prints. If it printed nothing, the value of a one-expression script, of its last line, or of a return is printed. So one action is one line:
  await tools.read_file({path: "src/app.ts"})

In the script:
- tools.<name>(input) -> Promise. A failed call throws its tool's own error text; catch it or the script ends. Steps already done stay done.
- ALL_TOOLS: [{name, description}] of every tool you can call. describe_tool(name) -> its input shape.
- text(...values): print. console.log does the same.
- image(handle or path): show a picture to you. audio(path): the same for sound. A model that cannot take it gets one line with the path.
- notify(value): the person sees it at once; you get it in order with the rest of the output.
- store(key, value) / load(key): JSON values kept for this session in memory (${EXEC_STORE_MAX_VALUE_BYTES / 1024 / 1024} MiB a value, ${EXEC_STORE_MAX_SESSION_BYTES / 1024 / 1024} MiB in all). A restart clears them; a script stopped at its time limit keeps none of its writes.
- exit(): end now; what was printed comes back. setTimeout / clearTimeout work within the time limit.
- No files, network or processes except through tools. No exec inside exec, no agent tools inside a script.

Parallel: Promise.all runs calls together. On one computer, commands and reads run together; apply_patch, write_file and edit_file run alone, in the order the script called them. Calls on different computers never wait for each other.

Basic tools (every tool also takes computer: a computer's name; default the attached one):
- exec_command({cmd, workdir?, timeout?, run_in_background?, description?}) -> {output, exit_code, wall_time_seconds}. A non-zero exit_code is a result, not a throw. workdir: the folder this one command runs in (relative to the session's folder); it does not move the session's folder. Foreground timeout is in ms (default 2 min, max 10 min). With run_in_background, omit timeout for no time limit or set it in milliseconds up to 2 hours. With run_in_background: true -> {task_id, output_file} at once; the script goes on, the command can take input through write_stdin, and you get a notification when it ends.
- write_stdin({task_id, chars?, eof?, yield_time_ms?}) -> {output, running, status}: only for a background command a script's exec_command started. Writes chars to its input (none: just read); eof: true then ends its input, so a command like sort or wc can finish (later writes are refused). Returns what it printed, waiting up to yield_time_ms (default 1000, at most 10000).
- apply_patch(patch text, or {patch}) -> {changed: [paths]}. Format:
  *** Begin Patch
  *** Add File: path            (then lines starting with +)
  *** Delete File: path
  *** Update File: path
  *** Move to: new/path         (optional, right after Update File)
  @@ optional context line
   unchanged line
  -removed line
  +added line
  *** End Patch
  Every hunk is checked before any file is written; if one does not apply, nothing is written and the error names it.
- view_image({path}) -> {image, path}; pass it to image().
The tools below return plain text:
- read_file({path, offset?, limit?, pages?}) -> text with numbered lines (offset: first line, limit: line count; pages: "1-5" for a PDF).
- write_file({path, content}) -> confirmation text. Writes the whole file.
- edit_file({path, old, new, replace_all?}) -> confirmation text. old must match exactly and once, unless replace_all.
- find_files({pattern, path?}) -> matching paths, one a line, newest first ("**/*.ts").
- search_files({pattern, path?, glob?, type?, output_mode?, context?, ignore_case?, line_numbers?, head_limit?, multiline?}) -> matches (ripgrep regex; output_mode: files_with_matches (default), content, count).
- list_computers() -> each of the person's computers, whether it is online and whether it is the current one.
- attach_computer({computer}) -> the computer and its starting folder; it holds for the following calls and turns.
- transfer_files({from, to, move?}) -> copy (or move) between two computers' paths ("computer:path"); it never overwrites.
Every other tool is in ALL_TOOLS, named like web_fetch or mcp__<server>__<tool>; describe_tool(name) gives its input.

Examples:
  const r = await tools.exec_command({cmd: "npm test"}); text(r.exit_code, r.output)
  await tools.apply_patch(texts.patch)
  const [a, b] = await Promise.all([tools.read_file({path: "a.ts"}), tools.read_file({path: "b.ts"})]); text(a, b)`;
}

/** The `exec` tool's input schema. */
export const EXEC_INPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    code: { type: "string", description: "The JavaScript script." },
    texts: { type: "object", additionalProperties: { type: "string" }, description: "Named texts beside the code, read as texts.<name>." },
    timeout: { type: "number", description: "ms; default 2 min, at most 15 min." },
    max_output: { type: "number", description: "Characters of output returned inline." },
  },
  required: ["code"],
};
