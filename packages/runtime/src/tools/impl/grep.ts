import { guestToolUnsupported } from "../../guest/file-session.ts";
import { hostCodePathAllowed, readAllowBelow } from "../../sandbox/host-code-protection.ts";
// WS-06 §3.1 "Grep" -- the real executor (Phase 3, Lane A / Task 4). Registers over the stub
// descriptors/grep.ts already put in the registry.
//
// *** T8 SCHEMA-SWEEP NOTE (flag in task-4-report.md) ***
// The INPUT flag surface is pinned verbatim and implemented in full. The RESULT shape ("structured
// result: mode, files, content/counts, applied limit/offset") is prose-only; this file's own
// `GrepResult`/`GrepContentRow` types (below) are the chosen minimal-honest JSON shape, always
// returned as `ToolResultPayload.output` (JSON.stringify'd -- there is no ambiguity with a "plain
// text" result the way Read has, since Grep's result was never going to be plain text). Judgment
// calls made here, none pinned anywhere in scope:
//   - `output_mode` DEFAULT: "files_with_matches" (this task's own recollection of Claude Code's
//     real Grep tool default; WS-06 pins the enum, not the default).
//   - `line` (the JSON row's line-number field) is present ONLY when `-n` is truthy -- otherwise
//     omitted entirely, giving `-n` an observable effect on the STRUCTURED shape too (not just on
//     an imagined "-n:42:text" textual prefix that a JSON result has no use for).
//   - `-C`/`context` are equivalent context-radius inputs; when both `-B`/`-A` (directional) AND
//     `-C`/`context` (radius) are given, `-B`/`-A` win for their own direction. When both `-C` and
//     `context` are given, `-C` wins (arbitrary tie-break, documented here).
//   - `head_limit` counts ROWS OF THE ACTIVE MODE, INCLUDING context rows in content mode (not just
//     match rows) -- the literal reading of "counts rows," matching a plain line-based head/tail.
//   - `-o` in content mode: one row per match (text = matched substring) instead of one row per
//     matching line (text = full line). Ignored in files_with_matches/count (spec: "context/line-
//     number options only matter for content" -- read as covering `-o` too, since it has no
//     meaning without per-row text).
//   - `count` mode counts DISTINCT MATCHING LINES per file (ripgrep's own `--count` default), not
//     total match occurrences (`--count-matches`) -- there is no separate flag for the latter in
//     this pinned schema.
//   - `multiline` scans the WHOLE FILE as one string (flags "gs", `s`=dotAll so `.` crosses
//     newlines) and reports one row per match, `line` = the match's STARTING line. Context (-B/-A/
//     -C/context) is NOT composed with `multiline` in this implementation (accepted without error,
//     silently inert) -- a deliberate scope cut, not an oversight; composing whole-file regex
//     matches with per-line context windows is a real feature with real edge cases (overlapping
//     multi-line matches, context rows that are themselves inside another match's span) that this
//     lane chose not to gold-plate. Flagged for T8/whichever task next touches Grep.
//   - File/row ORDER: alphabetical by absolute path (files_with_matches/count), then by ascending
//     line index within a file (content) -- ripgrep's own real traversal order is filesystem/OS-
//     dependent and therefore untestable; alphabetical is deterministic and pinned by tests here.
//   - `type` names an intentionally SMALL, hand-rolled extension map (not ripgrep's real ~700-type
//     registry) -- an unrecognized `type` errors, naming the supported set.
//   - Per-file size cap AND wall-clock scan deadline are BOTH internal-only (the schema is pinned
//     law, no new input field): a pattern length cap (1000 chars); a disclosed per-file byte cap
//     (`GREP_MAX_FILE_BYTES`, mirrors read.ts's own `IMAGE_MAX_BYTES` pattern -- a named, documented
//     threshold, not a silent one) that SKIPS an oversized file outright, checked via `statSync`
//     BEFORE any read -- fix-round-1 finding: the original version read+`.toString("utf8")`'d every
//     candidate file unconditionally, so an oversized file's failure mode was whatever exception
//     that produced, silently swallowed by the per-file `catch { continue; }` and never reflected
//     anywhere in the result (a scan that silently dropped a huge candidate file read as "complete"
//     to the caller). Skips are now counted in `skippedOversized` and force `truncated: true` --
//     the result is honestly incomplete, not silently wrong. A wall-clock scan deadline (5s) that
//     halts scanning further FILES BETWEEN iterations of the main per-candidate-file loop, also
//     forcing `truncated: true`.
//     NEITHER mechanism is a general ReDoS defense, despite the earlier header wording here (also a
//     fix-round-1 correction) -- the deadline bounds neither `discoverCandidateFiles` itself (the
//     initial file-listing walk, unbounded) nor a single pathological regex evaluation against one
//     already-read file's content: a catastrophic-backtracking `pattern` run via `.test()`/
//     `.matchAll()` inside `scanFileLineByLine`/`scanFileMultiline` can still hang past the
//     deadline, since the deadline is only checked BETWEEN whole files, never inside one. The
//     pattern-length cap is the only actual ReDoS-adjacent mitigation, and it is a weak one (bounds
//     pattern size, not worst-case engine behavior on a given input).
//   - Binary files (a NUL byte in the first 8000 bytes) are silently skipped, matching common
//     grep/ripgrep default behavior -- including when directly named via `path` (a directly-named
//     file bypasses gitignore/hidden-file rules, per spec, but binary detection is a content
//     property, not an "ignore rule," so it still applies).
//
// Ignore-rule scope (gitignore): hand-rolled, NOT a shell-out to `git` (fixtures are mkdtemp
// non-repos; macOS's own /usr/bin/git is a Command-Line-Tools install shim on a clean machine).
// Subset implemented: comments/blank lines, `!` negation, a leading `/` anchor, a trailing `/`
// (directory-only, treated as "everything under this directory"), `*`/`?`/`**` wildcards, nested
// per-directory .gitignore files with a deeper file's rules evaluated AFTER (and so able to
// override) a shallower one, last-matching-rule-wins. The search root is treated AS the repository
// root for this purpose -- this never walks upward past it (both a deliberate test-isolation
// property and advisor-reviewed: walking up risks escaping an mkdtemp fixture tree into real host
// directories). No global/`~/.gitignore` support. `.git/` itself is excluded from traversal for
// free by the SAME hidden-file default (`dot: false`) that makes Grep "ripgrep-style" in the first
// place -- verified empirically (Bun.Glob's default scan already skips any dot-prefixed path
// component) rather than added as a second, redundant hardcoded check.
import "../descriptors/index.ts";
import { readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { replaceExecutor, type ToolExecutionContext, type ToolExecutor, type ToolResultPayload } from "../registry.ts";
import { emptyPathSet, type ExtractedPaths } from "../paths-seam.ts";
import { scanReadableFiles } from "../safe-glob-scan.ts";

// --- Input (WS-06 §3.1, verbatim) -------------------------------------------------------------------

type OutputMode = "content" | "files_with_matches" | "count";

interface GrepInput {
  pattern: string;
  path?: string;
  glob?: string;
  output_mode?: OutputMode;
  before?: number; // "-B"
  after?: number; // "-A"
  contextDash?: number; // "-C"
  context?: number;
  showLineNumbers?: boolean; // "-n"
  caseInsensitive?: boolean; // "-i"
  onlyMatch?: boolean; // "-o"
  type?: string;
  head_limit?: number;
  offset?: number;
  multiline?: boolean;
}

const OUTPUT_MODES: readonly OutputMode[] = ["content", "files_with_matches", "count"];
const MAX_PATTERN_LENGTH = 1000;

function parseInput(raw: unknown): GrepInput {
  if (typeof raw !== "object" || raw === null) throw new Error("input must be an object");
  const o = raw as Record<string, unknown>;
  const pattern = o["pattern"];
  if (typeof pattern !== "string" || pattern.length === 0) throw new Error("pattern must be a non-empty string");
  if (pattern.length > MAX_PATTERN_LENGTH) throw new Error(`pattern exceeds the ${MAX_PATTERN_LENGTH}-character limit`);

  const path = o["path"];
  if (path !== undefined && typeof path !== "string") throw new Error("path must be a string");
  const glob = o["glob"];
  if (glob !== undefined && typeof glob !== "string") throw new Error("glob must be a string");
  const outputMode = o["output_mode"];
  if (outputMode !== undefined && (typeof outputMode !== "string" || !OUTPUT_MODES.includes(outputMode as OutputMode))) {
    throw new Error(`output_mode must be one of ${OUTPUT_MODES.join(", ")}`);
  }
  const before = o["-B"];
  const after = o["-A"];
  const contextDash = o["-C"];
  const context = o["context"];
  const showLineNumbers = o["-n"];
  const caseInsensitive = o["-i"];
  const onlyMatch = o["-o"];
  const type = o["type"];
  const headLimit = o["head_limit"];
  const offset = o["offset"];
  const multiline = o["multiline"];
  for (const [key, value] of [
    ["-B", before],
    ["-A", after],
    ["-C", contextDash],
    ["context", context],
    ["head_limit", headLimit],
    ["offset", offset],
  ] as const) {
    if (value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)) throw new Error(`${key} must be a non-negative integer`);
  }
  // T8 rider ("Grep negative head_limit/offset validation"): a bare `typeof !== "number"` check
  // (above) lets a NEGATIVE value straight through -- `head_limit: -5`/`offset: -1` would otherwise
  // reach `rows.slice(offsetInput)`/the head-limit slicing below with silently WRONG semantics
  // (Array.prototype.slice treats a negative argument as "count back from the end," not an error),
  // producing confusing, undocumented behavior instead of the legible rejection every other
  // out-of-range numeric field in this tool already gets. WS-06 §3.1 pins `head_limit` default 250
  // (`0` = unlimited) and `offset` default 0 -- neither pinned semantic has any use for a negative
  // value, so this is a genuine input error, not a valid-but-unusual request.
  if (headLimit !== undefined && (typeof headLimit !== "number" || headLimit < 0 || !Number.isFinite(headLimit))) {
    throw new Error("head_limit must be a non-negative number (0 means unlimited)");
  }
  if (offset !== undefined && (typeof offset !== "number" || offset < 0 || !Number.isFinite(offset))) {
    throw new Error("offset must be a non-negative number");
  }
  for (const [key, value] of [
    ["-n", showLineNumbers],
    ["-i", caseInsensitive],
    ["-o", onlyMatch],
    ["multiline", multiline],
  ] as const) {
    if (value !== undefined && typeof value !== "boolean") throw new Error(`${key} must be a boolean`);
  }
  if (type !== undefined && typeof type !== "string") throw new Error("type must be a string");

  return {
    pattern,
    ...(path !== undefined ? { path } : {}),
    ...(glob !== undefined ? { glob } : {}),
    ...(outputMode !== undefined ? { output_mode: outputMode as OutputMode } : {}),
    ...(before !== undefined ? { before: before as number } : {}),
    ...(after !== undefined ? { after: after as number } : {}),
    ...(contextDash !== undefined ? { contextDash: contextDash as number } : {}),
    ...(context !== undefined ? { context: context as number } : {}),
    ...(showLineNumbers !== undefined ? { showLineNumbers: showLineNumbers as boolean } : {}),
    ...(caseInsensitive !== undefined ? { caseInsensitive: caseInsensitive as boolean } : {}),
    ...(onlyMatch !== undefined ? { onlyMatch: onlyMatch as boolean } : {}),
    ...(type !== undefined ? { type } : {}),
    ...(headLimit !== undefined ? { head_limit: headLimit as number } : {}),
    ...(offset !== undefined ? { offset: offset as number } : {}),
    ...(multiline !== undefined ? { multiline: multiline as boolean } : {}),
  };
}

// --- Result shape (see T8 SCHEMA-SWEEP NOTE above) --------------------------------------------------

export interface GrepContentRow {
  file: string;
  line?: number;
  text: string;
  match?: true;
}
export interface GrepResult {
  mode: OutputMode;
  /** Rows found before pagination (files in count mode, context included in content mode).
   * A lower bound when the scan ran out of time or skipped large files. */
  total: number;
  timedOut?: true;
  files?: string[];
  content?: GrepContentRow[];
  counts?: Record<string, number>;
  truncated: boolean;
  limit: number;
  offset: number;
  // Fix round 1: how many candidate files were skipped outright for exceeding GREP_MAX_FILE_BYTES.
  // Always present (0 when none were skipped) -- same "always-present, not conditionally omitted"
  // treatment as `truncated`/`limit`/`offset`, so a caller never has to guess whether an absent
  // field means "zero" or "never computed."
  skippedOversized: number;
}

// --- type filter (small, hand-rolled -- see T8 note) -------------------------------------------------

const TYPE_EXTENSIONS: Record<string, readonly string[]> = {
  js: [".js", ".mjs", ".cjs", ".jsx"],
  ts: [".ts", ".mts", ".cts", ".tsx"],
  py: [".py"],
  go: [".go"],
  rust: [".rs"],
  java: [".java"],
  c: [".c", ".h"],
  cpp: [".cpp", ".cc", ".cxx", ".hpp", ".hh"],
  cs: [".cs"],
  rb: [".rb"],
  php: [".php"],
  swift: [".swift"],
  kotlin: [".kt", ".kts"],
  scala: [".scala"],
  sh: [".sh", ".bash", ".zsh"],
  md: [".md", ".markdown"],
  json: [".json"],
  yaml: [".yaml", ".yml"],
  html: [".html", ".htm"],
  css: [".css", ".scss", ".sass", ".less"],
  sql: [".sql"],
  txt: [".txt"],
};

function extOf(path: string): string {
  const i = path.lastIndexOf(".");
  const slashIdx = Math.max(path.lastIndexOf("/"), path.lastIndexOf(sep));
  if (i <= slashIdx) return "";
  return path.slice(i).toLowerCase();
}

// --- gitignore (hand-rolled minimal subset -- see file header) --------------------------------------

interface IgnoreRule {
  negate: boolean;
  glob: InstanceType<typeof Bun.Glob>;
}

function compileGitignoreLine(trimmedLine: string, ownerRelDir: string): IgnoreRule | undefined {
  let line = trimmedLine;
  let negate = false;
  if (line.startsWith("!")) {
    negate = true;
    line = line.slice(1);
  } else if (line.startsWith("\\!") || line.startsWith("\\#")) {
    line = line.slice(1);
  }
  if (line.length === 0) return undefined;

  let dirOnly = false;
  if (line.endsWith("/")) {
    dirOnly = true;
    line = line.slice(0, -1);
  }
  if (line.length === 0) return undefined;

  const hasLeadingSlash = line.startsWith("/");
  if (hasLeadingSlash) line = line.slice(1);
  if (line.length === 0) return undefined;
  const hasInternalSlash = line.includes("/");

  let pattern: string;
  if (!hasLeadingSlash && !hasInternalSlash) {
    pattern = ownerRelDir.length > 0 ? `${ownerRelDir}/**/${line}` : `**/${line}`;
  } else {
    pattern = ownerRelDir.length > 0 ? `${ownerRelDir}/${line}` : line;
  }
  if (dirOnly) pattern = `${pattern}/**`;

  return { negate, glob: new Bun.Glob(pattern) };
}

async function loadGitignoreRules(searchRoot: string, ctx: ToolExecutionContext): Promise<IgnoreRule[]> {
  const found: { relDir: string; depth: number; content: string }[] = [];
  try {
    for (const absolute of await scanReadableFiles("**/.gitignore", searchRoot, true)) {
      if (ctx.permissions.probeReadAccess(absolute) === "deny") continue;
      const rel = relative(searchRoot, absolute);
      const relPosix = rel.split(sep).join("/");
      const dir = dirname(relPosix);
      const relDir = dir === "." ? "" : dir;
      try {
        const path = resolve(searchRoot, rel);
        if (!hostCodePathAllowed(path, "read", ctx.sandboxSettings, ctx.cwd)) continue;
        const content = readFileSync(path, "utf8");
        found.push({ relDir, depth: relDir.length === 0 ? 0 : relDir.split("/").length, content });
      } catch {
        // Unreadable .gitignore -- skip it, never abort the whole search over one bad file.
      }
    }
  } catch {
    // Discovery scan itself failed (e.g. searchRoot vanished) -- proceed with no ignore rules.
  }
  found.sort((a, b) => a.depth - b.depth);

  const rules: IgnoreRule[] = [];
  for (const { relDir, content } of found) {
    for (const rawLine of content.split("\n")) {
      const trimmed = rawLine.replace(/\r$/, "").trim();
      if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
      const rule = compileGitignoreLine(trimmed, relDir);
      if (rule) rules.push(rule);
    }
  }
  return rules;
}

function isIgnored(relPathPosix: string, rules: readonly IgnoreRule[]): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.glob.match(relPathPosix)) ignored = !rule.negate;
  }
  return ignored;
}

// --- file discovery --------------------------------------------------------------------------------

/**
 * What a `!pattern` leaves out, as ripgrep reads it: a file the pattern names, and everything in a folder it names
 * ("!node_modules"). A pattern with no folder in it is read against each name on the way; one with a folder ("!src/gen")
 * from the searched folder, a leading "/" meaning the same. A "/" at its end names folders only.
 */
function excludedBy(pattern: string): (relPosix: string) => boolean {
  const foldersOnly = pattern.endsWith("/");
  const body = foldersOnly ? pattern.slice(0, -1) : pattern;
  const fromRoot = body.includes("/");
  const glob = new Bun.Glob(body.replace(/^\//, ""));
  return (relPosix) => {
    const parts = relPosix.split("/");
    for (let n = 1; n <= parts.length - (foldersOnly ? 1 : 0); n++) {
      if (glob.match(fromRoot ? parts.slice(0, n).join("/") : parts[n - 1]!)) return true;
    }
    return false;
  };
}

async function discoverCandidateFiles(searchRoot: string, globPattern: string, ctx: ToolExecutionContext): Promise<string[]> {
  const rules = await loadGitignoreRules(searchRoot, ctx);
  const out: string[] = [];
  const extra = ctx.sandboxSettings?.filesystem?.denyRead?.length ? (path: string) => hostCodePathAllowed(path, "read", ctx.sandboxSettings, ctx.cwd) : undefined;
  // Native glob scans and file-by-file walks must apply the same exclusion.
  const exclude = globPattern.startsWith("!") ? excludedBy(globPattern.slice(1)) : undefined;
  for (const p of await scanReadableFiles(exclude ? "**/*" : globPattern, searchRoot, false, extra, extra === undefined ? undefined : (dir) => readAllowBelow(dir, ctx.sandboxSettings, ctx.cwd))) {
    // Same absolute-yield quirk as Glob's own scan() (see glob.ts's header): join only a RELATIVE
    // match onto searchRoot. Either way, the gitignore matcher needs a path relative to searchRoot
    // (every compiled rule is anchored that way) -- computed via `relative()` from the final
    // absolute path rather than reused from `p` directly, so an absolute-pattern `glob` (unusual
    // for this field, but not rejected) still ignore-matches correctly instead of being tested
    // against its own full absolute string.
    const abs = isAbsolute(p) ? resolve(p) : resolve(searchRoot, p);
    const relPosix = relative(searchRoot, abs).split(sep).join("/");
    if (exclude?.(relPosix) === true) continue;
    if (isIgnored(relPosix, rules)) continue;
    out.push(abs);
  }
  return out;
}

function looksBinary(buf: Buffer): boolean {
  const sniffLen = Math.min(buf.length, 8000);
  for (let i = 0; i < sniffLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

// --- per-file scanning -------------------------------------------------------------------------------

interface ScanOptions {
  pattern: string;
  caseInsensitive: boolean;
  before: number;
  after: number;
  showLineNumbers: boolean;
  onlyMatch: boolean;
  multiline: boolean;
}
// Count all hits for total, but only build the requested page.
interface ContentPage {
  offset: number;
  take: number;
  total: number;
  rows: GrepContentRow[];
}

function selected(page: ContentPage): boolean {
  return page.total++ >= page.offset && page.rows.length < page.take;
}

function scanFileLineByLine(file: string, text: string, opts: ScanOptions, mode: OutputMode, page: ContentPage): number {
  const re = new RegExp(opts.pattern, opts.caseInsensitive ? "i" : "");
  const only = mode === "content" && opts.onlyMatch ? new RegExp(re.source, re.flags + "g") : undefined;
  const emit = (line: number, value: string, match: boolean) => {
    if (selected(page)) page.rows.push({ file, text: value, ...(match ? { match: true as const } : {}), ...(opts.showLineNumbers ? { line } : {}) });
  };
  let count = 0;
  let line = 0;
  let lastShown = 0;
  let afterThrough = 0;
  // A ring of preceding lines lets us merge overlapping context windows in order.
  const before: string[] = [];
  for (let start = 0; start < text.length; ) {
    const nl = text.indexOf("\n", start);
    const end = nl === -1 ? text.length : nl;
    const value = text.slice(start, nl > start && text.charCodeAt(nl - 1) === 13 ? nl - 1 : end);
    start = end + 1;
    line++;
    if (re.test(value)) {
      count++;
      if (mode === "files_with_matches") return count;
      if (mode === "count") continue;
      for (let i = Math.max(lastShown + 1, line - opts.before); i < line; i++) emit(i, before[i % opts.before]!, false);
      if (only) {
        for (const match of value.matchAll(only)) emit(line, match[0], true);
      } else {
        emit(line, value, true);
      }
      lastShown = line;
      afterThrough = line + opts.after;
    } else if (mode === "content") {
      if (line <= afterThrough) {
        emit(line, value, false);
        lastShown = line;
      } else if (opts.before > 0) {
        before[line % opts.before] = value;
      }
    }
  }
  return count;
}

function scanFileMultiline(file: string, text: string, opts: ScanOptions, mode: OutputMode, page: ContentPage): number {
  const re = new RegExp(opts.pattern, "gs" + (opts.caseInsensitive ? "i" : ""));
  let count = 0;
  let line = 1;
  let lineStart = 0;
  let nextBreak = text.indexOf("\n");
  for (const match of text.matchAll(re)) {
    count++;
    if (mode === "files_with_matches") return count;
    if (mode !== "content" || !selected(page)) continue;
    const start = match.index!;
    while (nextBreak !== -1 && nextBreak < start) {
      line++;
      lineStart = nextBreak + 1;
      nextBreak = text.indexOf("\n", lineStart);
    }
    let value = match[0];
    if (!opts.onlyMatch) {
      const last = start + Math.max(0, value.length - 1);
      const end = nextBreak >= last || nextBreak === -1 ? nextBreak : text.indexOf("\n", last);
      value = text.slice(lineStart, end === -1 ? text.length : end);
    }
    page.rows.push({ file, text: value, match: true, ...(opts.showLineNumbers ? { line } : {}) });
  }
  return count;
}

// --- dispatch ------------------------------------------------------------------------------------

const SCAN_DEADLINE_MS = 5000;
// Fix round 1: disclosed per-file cap, mirrors read.ts's own IMAGE_MAX_BYTES pattern -- an invented,
// documented threshold (no pinned value exists anywhere in scope), chosen to keep a single
// candidate file's full materialization (readFileSync + .split("\n") + a line array) bounded rather
// than either OOM-prone on a pathologically large file or silently swallowed by the per-file catch.
const GREP_MAX_FILE_BYTES = 5 * 1024 * 1024;

function resolveContext(input: GrepInput): { before: number; after: number } {
  const radius = input.contextDash ?? input.context;
  return { before: input.before ?? radius ?? 0, after: input.after ?? radius ?? 0 };
}

async function execute(rawInput: unknown, ctx: ToolExecutionContext): Promise<ToolResultPayload> {
    const guestRefusal = guestToolUnsupported(ctx, "Grep");
    if (guestRefusal) return guestRefusal;
  let input: GrepInput;
  try {
    input = parseInput(rawInput);
  } catch (e) {
    return { output: `Error: ${(e as Error).message}`, isError: true };
  }

  try {
    new RegExp(input.pattern);
  } catch (e) {
    return { output: `Error: invalid pattern: ${(e as Error).message}`, isError: true };
  }

  let allowedExts: readonly string[] | undefined;
  if (input.type !== undefined) {
    const exts = TYPE_EXTENSIONS[input.type];
    if (!exts) {
      return { output: `Error: unrecognized type "${input.type}" -- supported: ${Object.keys(TYPE_EXTENSIONS).sort().join(", ")}`, isError: true };
    }
    allowedExts = exts;
  }

  // Fix round 10, item B: trim FIRST, as claude does -- see write.ts's identical comment.
  const scanRoot = input.path !== undefined ? resolve(ctx.cwd, input.path.trim()) : ctx.cwd;
  // A denied folder that holds a read-allowed place (`allowRead`) is searched: each entry is checked on its own.
  if (!hostCodePathAllowed(scanRoot, "read", ctx.sandboxSettings, ctx.cwd) && !(hostCodePathAllowed(scanRoot, "read") && readAllowBelow(scanRoot, ctx.sandboxSettings, ctx.cwd))) return { output: "Error: protected host path access refused", isError: true };
  let candidateFiles: string[];
  try {
    const st = statSync(scanRoot);
    if (st.isFile()) {
      // Directly-named file: bypasses gitignore + hidden-file rules (spec carve-out). `input.glob`
      // is a NO-OP here -- fix-round-1 finding, pinned by a test below: there is only one candidate
      // and nothing for a filter pattern to scope across, so `glob` is never consulted on this
      // branch (only the directory branch, just below, passes it to discoverCandidateFiles). A
      // `glob` that would have excluded this exact file, had it been reached via directory
      // traversal, has no effect when the file is named directly.
      candidateFiles = [scanRoot];
      // The one file asked for, too large to be searched: said as an error. A result with no matches and a count of
      // skipped files reads as "nothing found".
      if (st.size > GREP_MAX_FILE_BYTES) {
        return { output: `Error: ${input.path ?? scanRoot} is ${st.size} bytes, over the ${GREP_MAX_FILE_BYTES / (1024 * 1024)} MB Grep searches in one file, so it was not searched. Search it with a shell command.`, isError: true };
      }
    } else if (st.isDirectory()) {
      // A `glob` with no folder in it ("*.ts") matches a file's name in every folder, as ripgrep's `--glob` does; one
      // that names a folder ("src/*.ts") is read from the searched folder.
      const glob = input.glob === undefined ? "**/*" : input.glob.startsWith("!") || input.glob.includes("/") ? input.glob : `**/${input.glob}`;
      candidateFiles = await discoverCandidateFiles(scanRoot, glob, ctx);
    } else {
      return { output: `Error: path is neither a file nor a directory: ${input.path ?? scanRoot}`, isError: true };
    }
  } catch {
    return { output: `Error: path not found: ${input.path ?? scanRoot}`, isError: true };
  }
  if (allowedExts) candidateFiles = candidateFiles.filter((f) => allowedExts!.includes(extOf(f)));
  // I1 (fix wave, P3 close-out): a rule-matched `path` FIELD deny (the baseline `~/.winter/run`
  // denial included) only ever catches a call whose OWN `path` input names the denied subtree
  // directly -- it is not a traversal guard. `Grep({pattern:"x", path:"<home>"})` matches no
  // `~/.winter/run/**` rule on ITS `path` field (`<home>` isn't under the denied subtree) yet would
  // still walk INTO the run dir and surface its contents. Filtering every discovered candidate
  // through `ctx.permissions.probeReadAccess` closes that: a file the standing evaluator would deny
  // reading directly is never listed here either, regardless of how it was reached.
  candidateFiles = candidateFiles.filter((f) => hostCodePathAllowed(f, "read", ctx.sandboxSettings, ctx.cwd) && ctx.permissions.probeReadAccess(f) !== "deny");
  candidateFiles.sort((a, b) => a.localeCompare(b));

  const mode: OutputMode = input.output_mode ?? "files_with_matches";
  const { before, after } = resolveContext(input);
  const scanOpts: ScanOptions = {
    pattern: input.pattern,
    caseInsensitive: input.caseInsensitive === true,
    before,
    after,
    showLineNumbers: input.showLineNumbers === true,
    onlyMatch: input.onlyMatch === true,
    multiline: input.multiline === true,
  };

  const matchingFiles: string[] = [];
  const counts: Record<string, number> = {};
  const headLimitInput = input.head_limit ?? 250;
  const offsetInput = input.offset ?? 0;
  const take = headLimitInput === 0 ? Infinity : headLimitInput;
  const content: ContentPage = { offset: offsetInput, take, total: 0, rows: [] };
  const deadline = Date.now() + SCAN_DEADLINE_MS;
  let scanTruncatedByDeadline = false;
  let skippedOversized = 0;

  for (const file of candidateFiles) {
    if (Date.now() > deadline) {
      scanTruncatedByDeadline = true;
      break;
    }
    // Fix round 1: size-checked via stat BEFORE any read -- an oversized file is skipped outright,
    // never materialized into memory at all (previously: read unconditionally, then
    // `buf.toString("utf8")` on a huge buffer, whose failure the blanket catch below swallowed
    // silently with no trace in the result).
    // The path check comes first: a file the session may not read is never stat'ed, so it can't show up in the
    // oversized count either (Clover #347's review).
    if (!hostCodePathAllowed(file, "read", ctx.sandboxSettings, ctx.cwd)) continue;
    let fileSize: number;
    try {
      fileSize = statSync(file).size;
    } catch {
      continue; // vanished mid-scan -- skip, never abort the whole call
    }
    if (fileSize > GREP_MAX_FILE_BYTES) {
      skippedOversized++;
      continue;
    }
    let buf: Buffer;
    try {
      if (!hostCodePathAllowed(file, "read", ctx.sandboxSettings, ctx.cwd)) continue;
      buf = readFileSync(file);
    } catch {
      continue; // vanished mid-scan / unreadable -- skip, never abort the whole call
    }
    if (looksBinary(buf)) continue;

    const scan = scanOpts.multiline ? scanFileMultiline : scanFileLineByLine;
    const count = scan(file, buf.toString("utf8"), scanOpts, mode, content);
    if (count === 0 || mode === "content") continue;

    matchingFiles.push(file);
    counts[file] = count;
  }

  // Fix round 1: a file skipped for being oversized means this scan's OWN view of "what matches"
  // is incomplete regardless of how many rows happen to fit under head_limit -- `truncated` must
  // reflect that, not just the head_limit/offset arithmetic on what WAS scanned.
  function paginate<T>(rows: T[]): { shown: T[]; truncated: boolean } {
    const afterOffset = rows.slice(offsetInput);
    const shown = take === Infinity ? afterOffset : afterOffset.slice(0, take);
    return { shown, truncated: scanTruncatedByDeadline || skippedOversized > 0 || shown.length < afterOffset.length };
  }

  const page = {
    total: mode === "content" ? content.total : matchingFiles.length,
    limit: headLimitInput, offset: offsetInput, skippedOversized,
    ...(scanTruncatedByDeadline ? { timedOut: true as const } : {}),
  };
  let result: GrepResult;
  if (mode === "files_with_matches") {
    const { shown, truncated } = paginate(matchingFiles);
    result = { mode, files: shown, truncated, ...page };
  } else if (mode === "count") {
    const { shown, truncated } = paginate(matchingFiles);
    const shownCounts: Record<string, number> = {};
    for (const f of shown) shownCounts[f] = counts[f]!;
    result = { mode, counts: shownCounts, truncated, ...page };
  } else {
    const truncated = scanTruncatedByDeadline || skippedOversized > 0 || content.total > offsetInput + content.rows.length;
    result = { mode, content: content.rows, truncated, ...page };
  }

  return { output: JSON.stringify(result) };
}

const grepExecutor: ToolExecutor = { execute };

// RULING P3-F (fix round 1): returns the RAW input-derived string, UNRESOLVED -- no process.cwd()
// baked in here anymore. This seam's signature (registry.ts's `RegisteredTool.extractPaths`,
// `(input) => {reads,writes}`) carries no ctx/cwd parameter; the eventual CONSUMER resolves each
// candidate against its own session ctx.cwd (the seam-level contract itself lands at T8). Absent
// `path` -> emptyPathSet() -- there is no raw string to derive when the caller never supplied one;
// synthesizing a "." or a resolved default would be exactly the kind of baked-in assumption this
// ruling retires.
function extractGrepPaths(input: unknown): ExtractedPaths {
  const path = typeof input === "object" && input !== null ? (input as Record<string, unknown>)["path"] : undefined;
  if (typeof path !== "string" || path.length === 0) return emptyPathSet();
  return { reads: [path], writes: [] };
}

replaceExecutor("Grep", grepExecutor, extractGrepPaths);
