// The `apply_patch` text format: a parser and a line matcher, with no file access at all.
//
// The format is the one OpenAI's public Codex tool uses (github.com/openai/codex, Apache-2.0, the
// apply-patch crate at f03392deb3fb), so a model trained on it finds the shape it knows. This file is our own
// reading of that format; where we follow Codex's behaviour on purpose, the comment says so.
//
//   *** Begin Patch
//   *** Add File: <path>        then "+line" for every line of the new file
//   *** Delete File: <path>
//   *** Update File: <path>     optionally "*** Move to: <path>", then one or more chunks
//   *** End Patch
//
// A chunk is an optional "@@" (or "@@ <one line of context>") followed by " keep", "-remove" and "+add" lines,
// and may end with "*** End of File" to say its lines sit at the end of the file.
import { type SourceLine, splitSourceLines } from "./apply-patch-lines.ts";

export interface PatchChunk {
  /** 1-based position among the file's chunks, for messages. */
  index: number;
  /** The text after "@@ ", when there was one: a line to find first, before the chunk's own lines. */
  context: string | undefined;
  /** What the file must hold here (kept lines and removed lines, in order). */
  oldLines: string[];
  /** What it holds after (kept lines and added lines, in order). */
  newLines: string[];
  /** Where the kept lines sit: pairs of (index in oldLines, index in newLines). */
  keptAt: Array<[number, number]>;
  /** "*** End of File" followed the chunk: its old lines must be the file's last lines. */
  atEnd: boolean;
}

export type PatchOp =
  | { kind: "add"; path: string; text: string; patchLine: number }
  | { kind: "delete"; path: string; patchLine: number }
  | { kind: "update"; path: string; moveTo: string | undefined; chunks: PatchChunk[]; patchLine: number };

/** A patch that is not in the format. `patchLine` is a 1-based line of the text the model sent, when one is to blame. */
export class PatchSyntaxError extends Error {
  readonly patchLine: number | undefined;
  constructor(message: string, patchLine?: number) {
    super(patchLine === undefined ? message : `${message} (patch line ${patchLine})`);
    this.name = "PatchSyntaxError";
    this.patchLine = patchLine;
  }
}

/** A hunk that does not fit the file it names. The message names the file and the chunk. */
export class PatchMatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PatchMatchError";
  }
}

const BOM = "\uFEFF";
const BEGIN = "*** Begin Patch";
const END = "*** End Patch";
const ADD = "*** Add File: ";
const DELETE = "*** Delete File: ";
const UPDATE = "*** Update File: ";
const MOVE = "*** Move to: ";
const AT_END = "*** End of File";

/** The lines of `text`, each without its "\n" or "\r\n" (a lone "\r" inside a line stays). */
function linesOfPatch(text: string): string[] {
  return text.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

/**
 * Codex accepts a patch wrapped the way a model sometimes sends a shell heredoc: a first line of `<<EOF`,
 * `<<'EOF'` or `<<"EOF"`, and a last line ending in `EOF` (four lines at least). We accept the same and drop the wrapper.
 */
function unwrapHeredoc(lines: string[]): string[] {
  const first = lines[0];
  const last = lines[lines.length - 1];
  if (lines.length >= 4 && (first === "<<EOF" || first === "<<'EOF'" || first === '<<"EOF"') && last !== undefined && last.endsWith("EOF")) return lines.slice(1, -1);
  return lines;
}

/** The ops of `text`, in order. Throws `PatchSyntaxError`. A patch with no op is refused: there is nothing to apply. */
export function parsePatch(text: string): PatchOp[] {
  let lines = linesOfPatch(text.trim());
  const framed = (l: string[]) => l.length > 0 && l[0]!.trim() === BEGIN && l[l.length - 1]!.trim() === END;
  if (!framed(lines)) {
    const inner = unwrapHeredoc(lines);
    if (inner !== lines && framed(inner)) lines = inner;
    else if (lines[0]?.trim() !== BEGIN) throw new PatchSyntaxError(`a patch starts with the line "${BEGIN}"`);
    else throw new PatchSyntaxError(`a patch ends with the line "${END}"`);
  }
  const ops: PatchOp[] = [];
  let current: PatchOp | undefined;
  const closeCurrent = () => {
    if (current?.kind === "update") assertUpdateComplete(current);
    current = undefined;
  };
  // Lines 1..n-2 are the body (0 is the begin line, n-1 the end line).
  for (let i = 1; i < lines.length - 1; i++) {
    const line = lines[i]!;
    const patchLine = i + 1;
    // Inside an update, only trailing blanks are ignored: a leading space makes a line a kept line, not a header.
    const probe = current?.kind === "update" ? line.trimEnd() : line.trim();
    const header = openHeader(probe, patchLine);
    if (header !== undefined) {
      closeCurrent();
      current = header;
      ops.push(header);
      continue;
    }
    if (current === undefined) throw new PatchSyntaxError(`"${probe}" is not a file header; expected "${ADD}<path>", "${DELETE}<path>" or "${UPDATE}<path>"`, patchLine);
    if (current.kind === "add") {
      if (!line.startsWith("+")) throw new PatchSyntaxError(`every line of an added file starts with "+"; got "${probe}"`, patchLine);
      current.text += `${line.slice(1)}\n`;
    } else if (current.kind === "delete") {
      throw new PatchSyntaxError(`"${probe}" follows a delete; expected the next file header`, patchLine);
    } else {
      readUpdateLine(current, line, probe, patchLine);
    }
  }
  closeCurrent();
  if (ops.length === 0) throw new PatchSyntaxError("the patch changes no file");
  return ops;
}

function openHeader(probe: string, patchLine: number): PatchOp | undefined {
  if (probe.startsWith(ADD)) return { kind: "add", path: probe.slice(ADD.length), text: "", patchLine };
  if (probe.startsWith(DELETE)) return { kind: "delete", path: probe.slice(DELETE.length), patchLine };
  if (probe.startsWith(UPDATE)) return { kind: "update", path: probe.slice(UPDATE.length), moveTo: undefined, chunks: [], patchLine };
  return undefined;
}

function isEmptyChunk(chunk: PatchChunk | undefined): boolean {
  return chunk !== undefined && chunk.oldLines.length === 0 && chunk.newLines.length === 0;
}

function assertUpdateComplete(op: Extract<PatchOp, { kind: "update" }>): void {
  if (op.chunks.length === 0) throw new PatchSyntaxError(`the update of "${op.path}" has no changes`, op.patchLine);
  const last = op.chunks[op.chunks.length - 1];
  if (isEmptyChunk(last)) throw new PatchSyntaxError(`the last chunk of the update of "${op.path}" has no lines`, op.patchLine);
}

function readUpdateLine(op: Extract<PatchOp, { kind: "update" }>, line: string, probe: string, patchLine: number): void {
  const last = op.chunks[op.chunks.length - 1];
  const startsChunk = probe === "@@" || probe.startsWith("@@ ");
  // After "*** End of File" the chunk is closed: only blank lines, or the "@@" of the next chunk, may follow.
  if (last?.atEnd) {
    if (probe === "") return;
    if (!startsChunk) throw new PatchSyntaxError(`expected "@@" to start the next chunk, got "${line}"`, patchLine);
  }
  if (op.chunks.length === 0 && op.moveTo === undefined && probe.startsWith(MOVE)) {
    op.moveTo = probe.slice(MOVE.length);
    return;
  }
  if (startsChunk) {
    if (isEmptyChunk(last)) throw new PatchSyntaxError(`a chunk needs at least one line of " ", "+" or "-" before the next "@@"`, patchLine);
    op.chunks.push({ index: op.chunks.length + 1, context: probe === "@@" ? undefined : probe.slice(3), oldLines: [], newLines: [], keptAt: [], atEnd: false });
    return;
  }
  if (probe === AT_END) {
    if (last === undefined || isEmptyChunk(last)) throw new PatchSyntaxError(`"${AT_END}" must follow the lines of a chunk`, patchLine);
    last.atEnd = true;
    return;
  }
  // A line of the chunk. A blank line is a kept blank line. Lines before any "@@" start the file's first chunk.
  const mark = line === "" ? " " : line[0]!;
  const text = line === "" ? "" : line.slice(1);
  if (mark !== " " && mark !== "+" && mark !== "-") {
    const reason = last !== undefined && !isEmptyChunk(last) ? `expected "@@" to start the next chunk, got "${line}"` : `a changed line starts with " ", "+" or "-"; got "${line}"`;
    throw new PatchSyntaxError(reason, patchLine);
  }
  let chunk = last;
  if (chunk === undefined) {
    chunk = { index: 1, context: undefined, oldLines: [], newLines: [], keptAt: [], atEnd: false };
    op.chunks.push(chunk);
  }
  if (mark === " ") {
    chunk.keptAt.push([chunk.oldLines.length, chunk.newLines.length]);
    chunk.oldLines.push(text);
    chunk.newLines.push(text);
  } else if (mark === "+") {
    chunk.newLines.push(text);
  } else {
    chunk.oldLines.push(text);
  }
}

// ---------------------------------------------------------------------------------------------------
// Matching a chunk's lines against a file
// ---------------------------------------------------------------------------------------------------

/** The dashes, quotes and spaces Codex treats as their plain ASCII twins in its last, loosest pass. */
function foldTypography(s: string): string {
  return s
    .trim()
    .replace(/[‐-―−]/g, "-")
    .replace(/[‘-‛]/g, "'")
    .replace(/[“-‟]/g, '"')
    .replace(/[  -   　]/g, " ");
}

type LineEq = (fileLine: string, patternLine: string) => boolean;
// Four passes, strictest first: as written; ignoring trailing blanks; ignoring blanks at both ends; and
// additionally treating typographic dashes, quotes and spaces as the plain characters.
const PASSES: readonly LineEq[] = [
  (a, b) => a === b,
  (a, b) => a.trimEnd() === b.trimEnd(),
  (a, b) => a.trim() === b.trim(),
  (a, b) => foldTypography(a) === foldTypography(b),
];

/**
 * The first index at or after `from` where `pattern` matches `lines`, trying each pass in full before the next.
 * `atEnd`: only the position that makes the pattern the file's last lines is tried (or a later start, if `from` is
 * past it). An empty pattern matches at `from`; a pattern longer than the file matches nowhere.
 */
export function findLines(lines: readonly string[], pattern: readonly string[], from: number, atEnd: boolean): number | undefined {
  if (pattern.length === 0) return from;
  if (pattern.length > lines.length) return undefined;
  const lastStart = lines.length - pattern.length;
  const begin = atEnd ? Math.max(lastStart, from) : from;
  for (const same of PASSES) {
    for (let at = begin; at <= lastStart; at++) {
      let ok = true;
      for (let k = 0; k < pattern.length; k++) {
        if (!same(lines[at + k]!, pattern[k]!)) {
          ok = false;
          break;
        }
      }
      if (ok) return at;
    }
  }
  return undefined;
}

/** An "*** Update File" operation, as `parsePatch` returns it. */
export type UpdateOp = Extract<PatchOp, { kind: "update" }>;

/**
 * Pure: `currentText` after the chunks of `op`. Throws `PatchMatchError` naming `path` (default: the patch's own
 * path text) and the chunk that did not fit. `applyPatch` runs this same code, with the resolved absolute path.
 */
export function applyHunks(currentText: string, op: UpdateOp, path: string = op.path): string {
  return applyChunks(currentText, path, op.chunks).content;
}

/** A piece of the file to replace: `count` lines from line index `at` become `lines`. */
interface Replacement {
  at: number;
  count: number;
  lines: string[];
}

/** Where a chunk's old lines were found, for the read-before-edit rule: 0-based line index and count. */
export interface MatchedRegion {
  chunk: number;
  at: number;
  count: number;
}

export interface UpdateOutcome {
  content: string;
  /** The regions of the ORIGINAL file the chunks replace (a pure insertion has none). */
  regions: MatchedRegion[];
}

/**
 * The file's new text after `chunks`. Throws `PatchMatchError` naming `displayPath` and the chunk that did not fit.
 *
 * As in Codex: chunks are matched in order, each searching from where the previous one ended; a chunk with no old
 * lines is added at the END of the file whatever its "@@" says; lines the chunk kept stay as the file has them,
 * line ending included; an added line takes the line ending of the file's first line; and every line of the result
 * ends with one -- except a last line the file never ended, which the patch leaves alone (see `rebuild`). A leading
 * byte-order mark is kept.
 */
export function applyChunks(originalWithBom: string, displayPath: string, chunks: readonly PatchChunk[]): UpdateOutcome {
  // A byte-order mark is not part of the first line: the file keeps it, and a patch never sees it.
  const bom = originalWithBom.startsWith(BOM) ? BOM : "";
  const original = bom === "" ? originalWithBom : originalWithBom.slice(1);
  const source = splitSourceLines(original);
  const texts = source.lines.map((l) => l.text);
  const replacements: Replacement[] = [];
  const regions: MatchedRegion[] = [];
  let from = 0;
  for (const chunk of chunks) {
    if (chunk.context !== undefined) {
      const at = findLines(texts, [chunk.context], from, false);
      if (at === undefined) throw new PatchMatchError(`chunk ${chunk.index} of "${displayPath}": the context line "${chunk.context}" is not in the file after the previous chunk`);
      from = at + 1;
    }
    if (chunk.oldLines.length === 0) {
      replacements.push({ at: texts.length, count: 0, lines: [...chunk.newLines] });
      continue;
    }
    let oldLines: readonly string[] = chunk.oldLines;
    let newLines: readonly string[] = chunk.newLines;
    let at = findLines(texts, oldLines, from, chunk.atEnd);
    // A trailing blank can stand for a real final newline. Dropping it in
    // the middle of a file loses context, and dropping the only line would
    // match an empty pattern at the cursor regardless of the file's text.
    if (at === undefined && oldLines.length > 1 && oldLines[oldLines.length - 1] === "" && source.lines.at(-1)?.ending !== undefined) {
      oldLines = oldLines.slice(0, -1);
      if (newLines[newLines.length - 1] === "") newLines = newLines.slice(0, -1);
      at = findLines(texts, oldLines, from, true);
    }
    if (at === undefined) {
      throw new PatchMatchError(`chunk ${chunk.index} of "${displayPath}": these lines are not in the file${chunk.context !== undefined ? ` after "${chunk.context}"` : ""}:\n${chunk.oldLines.join("\n")}`);
    }
    // Kept lines stay as the file has them (their own text and ending); only the stretches between them are replaced.
    let oldFrom = 0;
    let newFrom = 0;
    for (const [oldKept, newKept] of chunk.keptAt) {
      if (oldKept >= oldLines.length || newKept >= newLines.length) break;
      if (oldFrom !== oldKept || newFrom !== newKept) replacements.push({ at: at + oldFrom, count: oldKept - oldFrom, lines: newLines.slice(newFrom, newKept) as string[] });
      oldFrom = oldKept + 1;
      newFrom = newKept + 1;
    }
    if (oldFrom !== oldLines.length || newFrom !== newLines.length) replacements.push({ at: at + oldFrom, count: oldLines.length - oldFrom, lines: newLines.slice(newFrom) as string[] });
    regions.push({ chunk: chunk.index, at, count: oldLines.length });
    from = at + oldLines.length;
  }
  replacements.sort((a, b) => a.at - b.at);
  return { content: bom + rebuild(source.lines, source.preferredEnding, replacements), regions };
}

/**
 * Put the file together again. Differences from Codex, so a file stays itself: a last line the file never ended with a
 * newline, and the patch leaves as it is as the file's last line, stays without one. (Codex ends every line.) If the
 * patch changes that line or adds lines after it, the last line is ended, as in Codex.
 */
function rebuild(lines: readonly SourceLine[], preferred: string, replacements: readonly Replacement[]): string {
  let out = "";
  let cursor = 0;
  const keep = (to: number, last: boolean) => {
    for (let i = cursor; i < to; i++) {
      const line = lines[i]!;
      const bare = last && i === lines.length - 1 && line.ending === undefined;
      out += line.text + (bare ? "" : (line.ending ?? preferred));
    }
  };
  for (const r of replacements) {
    if (r.at < cursor) throw new PatchMatchError("two chunks of one file overlap");
    keep(r.at, false);
    for (const text of r.lines) out += text + preferred;
    cursor = r.at + r.count;
  }
  keep(lines.length, true);
  return out;
}
