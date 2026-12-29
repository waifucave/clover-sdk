import { guestFileSessionOf, guestFileError } from "../../guest/file-session.ts";
import { assertHostCodePathAccess } from "../../sandbox/host-code-protection.ts";
import { guestTarget, guestText } from "../../guest/file-tools.ts";
// WS-06 §3.1 "Read" -- the real executor (Phase 3, Lane A / Task 4). Registers over the stub
// descriptors/read.ts already put in the registry (see registry.ts's own header: "every later
// lane's REAL executor lives in a SIBLING tools/impl/*.ts file that imports replaceExecutor").
//
// *** RESULT SHAPE (code-mode images, 2026-09-29) ***
// WS-06 §3.1 pins Read's INPUT shape verbatim (`{file_path, offset?, limit?, pages?}`) and describes the
// RESULT in prose (the descriptor, descriptors/read.ts, now says what the result below is).
//   1. A text read returns bare text in `output`, exactly as before.
//   2. An IMAGE read returns real content blocks in `ToolResultPayload.blocks` (registry.ts): one
//      `{type:"image", source:{type:"base64", media_type, data}}` block, claude's own Read shape. The
//      engine writes them as the `tool_result`'s content array, so the model SEES the image on every
//      provider adapter (each adapter carries a tool-result image natively where its API allows it and
//      otherwise right after the tool results -- provider-runtime). `output` holds a one-line text
//      rendering for hooks and logs. The interim `{winterReadBlocks}` JSON envelope this file used to
//      put in `output` (which reached the model as base64 TEXT) is gone. The image is made ready by
//      tools/image-prep.ts (shared with MCP image results): shrunk to 1568 px on its long edge, BMP/TIFF/
//      HEIC converted, re-encoded as JPEG when still over the byte limit -- all with macOS's `sips` on
//      copies in the session temp dir, never the user's file.
//   3. A model whose catalog row reads no images gets a short text refusal instead
//      (`MODEL_DOES_NOT_SUPPORT_IMAGES` + the path), never base64 (`ctx.modelReadsImages`).
//   4. Notebooks render as text blocks with their `image/png` outputs as image blocks (plain text when
//      the notebook has no image output).
//   5. PDF content: full content-stream text extraction (inflating FlateDecode streams and tokenizing
//      Tj/TJ operators) is deliberately NOT attempted, and no adapter carries a document block, so a
//      PDF read returns honest METADATA TEXT (byte size, best-effort page count, the pages asked for)
//      and says the content is not shown -- never the raw base64 bytes, which a model cannot read.
//
// Other unpinned choices made here (all flagged, all reasonable "minimal honest shape" picks):
//   - DEFAULT_LINE_LIMIT=2000 / LINE_TRUNCATE_LENGTH=2000: mirrors Claude Code's own real,
//     observable Read tool behavior ("reads up to 2000 lines... lines longer than 2000 characters
//     will be truncated").
//   - MAX_RESULT_CHARS=100_000: an invented hard cap so an EXPLICIT offset/limit that still can't
//     fit errors instead of silently over-running (WS-06: "an explicitly bounded range that still
//     cannot fit errors"). No spec value exists for this; deliberately generous.
//   - `complete` (ctx.readState) is FALSE whenever the caller supplied offset/limit/pages AT ALL,
//     even if that window happened to cover the whole file -- the task-4 brief's own words
//     ("complete: true ONLY for whole-file reads -- a windowed/offset/limit/pages read records
//     complete: false") are read literally/conservatively here: Lane B's edit ladder is safety
//     -relevant, so under-claiming completeness (forcing a re-read) beats over-claiming it.
//   - PDF_RANGE_MAX_PAGES=20, NB_OUTPUT_CAP=4000 (per-notebook-output-block character cap, mirrors
//     Norma's own fs-read.ts precedent): invented, documented thresholds. READ_IMAGE_MAX_BYTES and
//     READ_IMAGE_MAX_DIMENSION are the providers' own documented limits (see their comments).
//   - Dimension parsing is hand-rolled (no library, per R3-5) for PNG/GIF/BMP/JPEG/WebP; `sips` answers
//     for the rest. Resizing and conversion shell out to `/usr/bin/sips` (argv, no shell) -- the runtime
//     ships for darwin-arm64 only. Without it, an image already within every limit is sent as it is and
//     anything else is refused with a text that says why; nothing is sent that a provider would reject.
//
// ctx.permissions.probeReadAccess is deliberately UNUSED here: the standing P2 evaluator gates the
// call before this executor ever runs (task-4 brief: "your executor does NOT re-evaluate
// permissions; it does the content work").
//
// N1 (fix wave, P3 close-out): STALE as of T8 -- corrected, not deleted, so a future reader who
// only skims history sees why the wiring changed. `tools/impl/index.ts` now exists and
// engine.ts force-imports it (T8, "Settings threading"/production-wiring MUST) alongside
// descriptors/index.ts -- this file's own module-load side effect below reaches every real session,
// not merely test files that import it directly.
import { isUtf8 } from "node:buffer";
import { readFileSync, statSync, type Stats } from "node:fs";
import { basename, extname, resolve } from "node:path";
// Self-sufficiency: guarantees the "Read" stub exists before replaceExecutor (bottom of this file)
// runs, regardless of whatever ELSE imported this module or in what order -- this file is not yet
// wired into engine.ts's own import graph (advisor-confirmed: that wiring is T8/controller's job),
// so it cannot rely on engine.ts's own `import "./tools/descriptors/index.ts"` having already run.
// Side-effect-only and idempotent (descriptors/index.ts's own header); importing it here and again
// from a test file is safe -- ES modules evaluate a given module's body exactly once.
import "../descriptors/index.ts";
import { replaceExecutor, type ToolExecutionContext, type ToolExecutor, type ToolResultBlock, type ToolResultPayload } from "../registry.ts";
import {
  IMAGE_MAX_INPUT_BYTES,
  MODEL_DOES_NOT_SUPPORT_IMAGES,
  describePreparedImage,
  imagePrepWorkRoot,
  prepareImageForModel,
  resultBlocksForModel,
  type PreparedImage,
  type RawResultPart,
} from "../image-prep.ts";
// Re-exported: the image facts live in tools/image-prep.ts (shared with MCP image results).
export {
  IMAGE_MAX_LONG_EDGE,
  MODEL_DOES_NOT_SUPPORT_IMAGES,
  READ_IMAGE_MAX_BYTES,
  READ_IMAGE_MAX_DIMENSION,
  parseBmpDimensions,
  parseGifDimensions,
  parseJpegDimensions,
  parsePngDimensions,
  parseWebpDimensions,
  sniffImageType,
} from "../image-prep.ts";
import { emptyPathSet, type ExtractedPaths } from "../paths-seam.ts";
import { READ_CONTENT_MAX } from "../read-state.ts";
import { windowsNetworkFileError } from "../../permissions/file-rules.ts";

// --- Input (WS-06 §3.1, verbatim) -----------------------------------------------------------------

interface ReadInput {
  file_path: string;
  offset?: number;
  limit?: number;
  pages?: string;
}

function parseInput(raw: unknown): ReadInput {
  if (typeof raw !== "object" || raw === null) throw new Error("input must be an object");
  const o = raw as Record<string, unknown>;
  const filePath = o["file_path"];
  if (typeof filePath !== "string" || filePath.length === 0) throw new Error("file_path must be a non-empty string");
  const offset = o["offset"];
  const limit = o["limit"];
  const pages = o["pages"];
  if (offset !== undefined && typeof offset !== "number") throw new Error("offset must be a number");
  if (limit !== undefined && typeof limit !== "number") throw new Error("limit must be a number");
  if (pages !== undefined && typeof pages !== "string") throw new Error("pages must be a string");
  return {
    file_path: filePath,
    ...(offset !== undefined ? { offset } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(pages !== undefined ? { pages } : {}),
  };
}

// --- Multimodal results (see RESULT SHAPE above) --------------------------------------------------------

/** The model-facing block for a prepared image. */
function imageBlockOf(image: PreparedImage): ToolResultBlock {
  return { type: "image", source: { type: "base64", media_type: image.mediaType, data: image.bytes.toString("base64") } };
}

// --- Plain text (line windowing) --------------------------------------------------------------------

const DEFAULT_LINE_LIMIT = 2000;
const LINE_TRUNCATE_LENGTH = 2000;
const MAX_RESULT_CHARS = 100_000;
const isHighSurrogate = (unit: number): boolean => unit >= 0xd800 && unit <= 0xdbff;
function previewLength(line: string): number {
  if (line.length <= LINE_TRUNCATE_LENGTH) return line.length;
  return isHighSurrogate(line.charCodeAt(LINE_TRUNCATE_LENGTH - 1)) ? LINE_TRUNCATE_LENGTH - 1 : LINE_TRUNCATE_LENGTH;
}

// A file that is not text (the rule MOSS applies to a file on another computer, in its words): what a Read shows is
// judged on its BYTES. A NUL byte in the lines shown means it is not a text file, and the file is refused -- a zip or a
// pile of random bytes decoded as characters is garbage the model would read as if it meant something. Bytes that are
// not valid UTF-8 but hold no NUL (an old Latin-1 file with one accented letter) are still shown, decoded leniently as
// ever, and ONE closing line says how many bytes could not be shown as text.
//
// The lines are cut at "\n" on the bytes as on the text: 0x0A is never part of a longer UTF-8 sequence, so the byte
// range of a window of lines never starts or ends inside a character.
function lineByteRange(raw: Uint8Array, startLine: number, endLine: number): [number, number] {
  let pos = 0;
  for (let line = 0; line < startLine && pos < raw.length; line++) {
    const nl = raw.indexOf(0x0a, pos);
    pos = nl === -1 ? raw.length : nl + 1;
  }
  const from = pos;
  for (let line = startLine; line < endLine; line++) {
    const nl = raw.indexOf(0x0a, pos);
    if (nl === -1) return [from, raw.length];
    if (line === endLine - 1) return [from, nl];
    pos = nl + 1;
  }
  return [from, from];
}

/** How many bytes of `bytes` are not valid UTF-8 within its first `shownUnits` UTF-16 units of decoded text (what is shown of
 *  the line): each ill-formed sequence counts the bytes the decoder drops for it (the standard's "maximal subpart", one
 *  replacement character each), so a lone 0xE9 is 1 and a cut 3-byte character 2. */
function invalidUtf8BytesWithin(bytes: Uint8Array, shownUnits: number): number {
  let bad = 0;
  let i = 0;
  let unit = 0; // UTF-16 units of the decoded text so far
  while (i < bytes.length && unit < shownUnits) {
    const b = bytes[i]!;
    if (b < 0x80) { i++; unit++; continue; }
    let need = 0;
    let lo = 0x80;
    let hi = 0xbf;
    if (b >= 0xc2 && b <= 0xdf) need = 1;
    else if (b >= 0xe0 && b <= 0xef) { need = 2; if (b === 0xe0) lo = 0xa0; else if (b === 0xed) hi = 0x9f; }
    else if (b >= 0xf0 && b <= 0xf4) { need = 3; if (b === 0xf0) lo = 0x90; else if (b === 0xf4) hi = 0x8f; }
    else { bad++; i++; unit++; continue; } // a stray continuation byte, 0xC0/0xC1 or 0xF5-0xFF
    let k = 1;
    for (; k <= need; k++) {
      const c = bytes[i + k];
      if (c === undefined || c < lo || c > hi) break;
      lo = 0x80;
      hi = 0xbf;
    }
    if (k > need) { i += need + 1; unit += need === 3 ? 2 : 1; }
    else { bad += k; i += k; unit++; }
  }
  return bad;
}

/** `raw`: the file's bytes, when `content` is their decoding (a local file) -- absent when the text came from elsewhere (a confined guest, whose reader already refuses what is not UTF-8 text). */
function readPlainText(target: string, st: Pick<Stats, "mtimeMs"> & { fileVersion?: string }, input: ReadInput, usedWindow: boolean, ctx: Pick<ToolExecutionContext, "readState">, content: string, raw?: Buffer): ToolResultPayload {
  const lines = content.split("\n");
  const totalLines = lines.length;

  const offset = input.offset ?? 1;
  if (!Number.isSafeInteger(offset) || offset < 1) return { output: `Error: offset must be an integer >= 1 (got ${offset})`, isError: true };
  const startIdx = offset - 1;
  if (startIdx >= totalLines) {
    return { output: `Error: offset ${offset} is beyond ${basename(target)}'s ${totalLines} line${totalLines === 1 ? "" : "s"}`, isError: true };
  }

  const hasExplicitLimit = input.limit !== undefined;
  const effectiveLimit = input.limit ?? DEFAULT_LINE_LIMIT;
  if (hasExplicitLimit && (!Number.isSafeInteger(effectiveLimit) || effectiveLimit < 1)) {
    return { output: `Error: limit must be an integer >= 1 (got ${effectiveLimit})`, isError: true };
  }
  const endIdx = Math.min(startIdx + effectiveLimit, totalLines);

  // The lines of the window as bytes: a NUL byte in them refuses the file; ill-formed UTF-8 is counted below, once it is
  // known how much of them is actually shown.
  let windowFrom = 0;
  let windowHasInvalid = false;
  if (raw !== undefined) {
    const [from, to] = lineByteRange(raw, startIdx, endIdx);
    const window = raw.subarray(from, to);
    if (window.includes(0)) return { output: `Error: ${input.file_path} is not a text file (${raw.length} bytes)`, isError: true };
    windowFrom = from;
    windowHasInvalid = !isUtf8(window);
  }

  const windowed: string[] = [];
  for (let i = startIdx; i < endIdx; i++) {
    const line = lines[i] ?? "";
    if (line.length > LINE_TRUNCATE_LENGTH) {
      windowed.push(line.slice(0, previewLength(line)) + "…[line truncated]");
    } else {
      windowed.push(line);
    }
  }
  let body = windowed.join("\n");

  if (hasExplicitLimit && body.length > MAX_RESULT_CHARS) {
    return {
      output: `Error: the requested range (offset ${offset}, limit ${effectiveLimit}) is ${body.length} characters, exceeding the ${MAX_RESULT_CHARS}-character limit per read -- reduce limit and retry`,
      isError: true,
    };
  }
  // 0.0.80: the last line the model is actually shown in full (the read-before-edit rule counts only those).
  let shownEnd = endIdx;
  if (!hasExplicitLimit && body.length > MAX_RESULT_CHARS) {
    // Implicit default window still overflowed the char budget (pathologically long lines) --
    // clip further rather than error (never explicitly requested, so we're free to truncate more).
    body = body.slice(0, MAX_RESULT_CHARS);
    // Never end in the first half of a surrogate pair (a character outside the BMP cut by the limit): a lone one is not text.
    if (isHighSurrogate(body.charCodeAt(body.length - 1))) body = body.slice(0, -1);
    shownEnd = startIdx + Math.max(0, body.split("\n").length - 1);
  }

  // Two DIFFERENT questions, deliberately kept separate (a bug caught by hand-tracing an
  // offset=2001-continuation call before this file's own tests were written): "is there more
  // content after this window" (reachedEnd -- drives the human-facing PARTIAL/continuation footer)
  // vs. "did this call capture the file from the very start" (coveredWholeFile, additionally
  // requires startIdx===0 -- drives ONLY the readState `complete` flag below). Conflating them
  // would show a spurious "[PARTIAL...]" footer on a continuation call that lands exactly on EOF
  // (offset=2001 on a 2500-line file: reachedEnd is true, but startIdx!==0).
  const shownBody = body; // before any footer is added
  const reachedEnd = endIdx >= totalLines;
  if (shownEnd < endIdx) {
    // The character cap can fall inside a line. Continue from that line, even in the last window.
    body += `\n\n[PARTIAL: ${body.length} characters shown. Continue with offset=${shownEnd + 1} of ${totalLines} lines.]`;
  } else if (!hasExplicitLimit && !reachedEnd) {
    body += `\n\n[PARTIAL: showing lines ${offset}-${endIdx} of ${totalLines} total lines in ${basename(target)}. Call again with offset=${endIdx + 1} to continue.]`;
  }
  let leftOut = 0;
  for (let i = startIdx; i < shownEnd; i++) leftOut += lines[i]!.length - previewLength(lines[i]!);
  if (leftOut) body += `\n[${leftOut} characters omitted beyond column ${LINE_TRUNCATE_LENGTH}. Split long lines in a copy before reading it.]`;
  // Only the bytes of the text actually shown: a line cut at LINE_TRUNCATE_LENGTH, or the lines after the MAX_RESULT_CHARS cut, count nothing.
  if (raw !== undefined && windowHasInvalid) {
    const shownLines = shownBody.split("\n");
    let unshownBytes = 0;
    let pos = windowFrom;
    for (let k = 0; k < shownLines.length && startIdx + k < endIdx; k++) {
      const nl = raw.indexOf(0x0a, pos);
      const lineEnd = nl === -1 ? raw.length : nl;
      const shownUnits = Math.min(shownLines[k]!.length, previewLength(lines[startIdx + k]!));
      if (lines[startIdx + k]!.slice(0, shownUnits).includes("\ufffd")) unshownBytes += invalidUtf8BytesWithin(raw.subarray(pos, lineEnd), shownUnits);
      pos = lineEnd + 1;
    }
    if (unshownBytes > 0) body += `\n[${unshownBytes} byte${unshownBytes === 1 ? "" : "s"} of ${basename(target)} could not be shown as text]`;
  }

  const coveredWholeFile = startIdx === 0 && reachedEnd;
  const complete = !usedWindow && coveredWholeFile && shownEnd === endIdx;
  // 0.0.80: the lines shown (1-based, inclusive) and the text, for the read-before-edit rule by model class.
  ctx.readState.recordRead(target, {
    complete, mtimeMs: st.mtimeMs, ...(st.fileVersion === undefined ? {} : { fileVersion: st.fileVersion }),
    ...(shownEnd > startIdx ? { ranges: [[startIdx + 1, shownEnd] as const] } : {}),
    ...(content.length <= READ_CONTENT_MAX ? { content } : {}),
  });
  // An answer with no text in it: which of the two it is. `structured` is what an `exec` script gets: the text itself.
  if (body === "") return { output: content === "" ? "[the file is empty]" : `[line ${offset} is empty]`, structured: "" };
  return { output: body };
}

// --- Images ------------------------------------------------------------------------------------------

const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".tiff": "image/tiff",
  ".tif": "image/tiff",
  ".heic": "image/heic",
};

function imageRefusal(text: string): ToolResultPayload {
  return { output: text, isError: true };
}

async function readImage(target: string, st: Stats, usedWindow: boolean, ctx: ToolExecutionContext): Promise<ToolResultPayload> {
  // The gate comes first: a text-only model gets the same answer whatever the file holds.
  if (ctx.modelReadsImages === false) return imageRefusal(`${MODEL_DOES_NOT_SUPPORT_IMAGES}: ${target}`);
  if (st.size > IMAGE_MAX_INPUT_BYTES) {
    return imageRefusal(`Error: image ${target} cannot be shown to the model: it is ${st.size} bytes, over the ${IMAGE_MAX_INPUT_BYTES}-byte limit for an image to prepare. Make a smaller copy first (for example on macOS: sips -Z 1568 "${target}" --out <smaller.png>) and read that.`);
  }
  // Shrunk, converted or re-encoded as needed -- on a COPY in the session temp dir, never the user's
  // file (tools/image-prep.ts, shared with MCP image results).
  const prepared = await prepareImageForModel(readFileSync(target), { workRoot: () => imagePrepWorkRoot(ctx), ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}) });
  if (!prepared.ok) return imageRefusal(`Error: image ${target} cannot be shown to the model: ${prepared.reason}.`);
  // A whole image is always attached in full -- there is no partial-image concept -- but the
  // brief's own rule is literal and carve-out-free ("a windowed/offset/limit/pages read records
  // complete: false"): a caller that passed offset/limit/pages on an image read (nonsensical, but
  // not rejected -- WS-06 doesn't scope those fields per file type) must not be told it was a
  // trustworthy whole-file read either. Same reasoning applies to notebooks and PDFs below.
  ctx.readState.recordRead(target, { complete: !usedWindow, mtimeMs: st.mtimeMs });
  return { output: `[image: ${target} (${describePreparedImage(prepared)})]`, blocks: [imageBlockOf(prepared)] };
}

// --- Notebooks (.ipynb) ------------------------------------------------------------------------------

interface NbOutput {
  output_type?: string;
  text?: string | string[];
  data?: Record<string, unknown>;
  ename?: string;
  evalue?: string;
  traceback?: string[];
}
interface NbCell {
  id?: string;
  cell_type?: string;
  source?: string | string[];
  outputs?: NbOutput[];
}
interface NbNotebook {
  cells?: NbCell[];
}

const NB_OUTPUT_CAP = 4000;

function nbText(source: string | string[] | undefined): string {
  if (source === undefined) return "";
  return Array.isArray(source) ? source.join("") : source;
}
function nbCap(s: string): string {
  return s.length <= NB_OUTPUT_CAP ? s : s.slice(0, NB_OUTPUT_CAP) + `\n[output cut at ${NB_OUTPUT_CAP} of ${s.length} characters. Export the cell output to a text file to read more.]`;
}

// Renders one notebook into text and image parts: text is grouped per run of consecutive non-image
// output; a `display_data`/`execute_result` cell carrying an `image/png` output splits the run
// into its own image part (so a notebook mixing prose and plot output produces exactly the
// interleaved text/image blocks a real multi-part tool_result carries). `notebookResult` makes the
// images model-ready through the shared `resultBlocksForModel` (image-prep.ts): shrunk like any image
// Read, and a note in place of any the model cannot be shown. Returns `undefined` on
// malformed JSON / no `cells` array -- the caller falls through to the plain-text path, matching
// Norma's own fs-read.ts precedent (a malformed notebook is just read as text, offset/limit and
// all, not force-fitted into notebook rendering).
function renderNotebookParts(raw: string): RawResultPart[] | undefined {
  let nb: NbNotebook;
  try {
    nb = JSON.parse(raw);
  } catch {
    return undefined;
  }
  // JSON that is not a notebook (`null`, a list, a cell that is not an object) is shown as the text it is.
  if (typeof nb !== "object" || nb === null || !Array.isArray(nb.cells) || nb.cells.some((cell) => typeof cell !== "object" || cell === null)) return undefined;

  const blocks: RawResultPart[] = [];
  let pending: string[] = [];
  const flush = () => {
    if (pending.length > 0) {
      blocks.push({ type: "text", text: pending.join("\n") });
      pending = [];
    }
  };

  nb.cells.forEach((cell, i) => {
    const idx = i + 1;
    const type = cell.cell_type ?? "code";
    const id = typeof cell.id === "string" && cell.id ? ` cell_id=${cell.id}` : "";
    const header = [`[cell ${idx} -- ${type}${id}]`, nbText(cell.source)].filter((p) => p.length > 0).join("\n");
    if (header.length > 0) pending.push(header);

    if (type === "code" && Array.isArray(cell.outputs)) {
      for (const out of cell.outputs) {
        if (typeof out !== "object" || out === null) continue;
        if (out.output_type === "stream") {
          pending.push(nbCap(nbText(out.text)));
        } else if (out.output_type === "execute_result" || out.output_type === "display_data") {
          const data = out.data ?? {};
          // Fix round 1 (disclosed narrowness): only `image/png` is recognized here. A notebook
          // output dict carrying `image/jpeg` (or any other image mime) with NO `text/plain`
          // sibling key produces NO block at all for that output -- neither an image block (not
          // parsed) nor a text fallback (nothing to fall back to) -- it is silently dropped. Scoped
          // this way because `image/png` is by far Matplotlib/Jupyter's default plot-output mime
          // and `parsePngDimensions` already exists for it; a second hand-rolled JPEG-in-base64
          // path was judged not worth it for this phase. Flagged here rather than left implicit.
          const rawPng = data["image/png"];
          const png = typeof rawPng === "string" || Array.isArray(rawPng) ? nbText(rawPng as string | string[]) : undefined;
          if (png !== undefined) {
            flush();
            blocks.push({ type: "image", bytes: Buffer.from(png, "base64") });
          } else {
            const text = data["text/plain"];
            if (typeof text === "string" || Array.isArray(text)) pending.push(nbCap(nbText(text as string | string[])));
          }
        } else if (out.output_type === "error") {
          const tb = Array.isArray(out.traceback) ? out.traceback.join("\n") : "";
          pending.push(nbCap(`${out.ename ?? "Error"}: ${out.evalue ?? ""}${tb ? "\n" + tb : ""}`));
        }
      }
    }
  });
  flush();
  return blocks;
}

/** A rendered notebook as a result: plain text when it holds no image, else the blocks plus a text rendering. */
async function notebookResult(parts: RawResultPart[], ctx: ToolExecutionContext): Promise<ToolResultPayload> {
  const result = await resultBlocksForModel(parts, { readsImages: ctx.modelReadsImages !== false, workRoot: () => imagePrepWorkRoot(ctx), ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}) });
  return result.hasImage ? { output: result.text, blocks: result.blocks } : { output: result.text };
}

// --- PDFs ----------------------------------------------------------------------------------------
//
// See the RESULT SHAPE note at the top of this file: this is a METADATA-and-contract-surface
// implementation, not a content-stream text extractor, and it returns TEXT.

const PDF_RANGE_MAX_PAGES = 20;

// Best-effort page count: counts `/Type /Page` dictionary markers, excluding `/Type /Pages` (the
// page-TREE node, not a leaf page) via the trailing `\b` -- "Page" immediately followed by the "s"
// of "Pages" is still one word, so `\b` never matches between them (verified). Zero matches means
// "unknown," not "zero pages" -- this regex finds nothing on PDFs whose page objects live inside
// compressed object streams (PDF 1.5+ xref streams; common output of Chrome/LibreOffice/modern
// LaTeX toolchains) since their `/Type /Page` bytes are themselves Flate-compressed and invisible
// to a raw byte scan. Callers MUST treat `undefined` as "can't validate against a real page count,"
// never as zero.
export function countPdfPages(bytes: Buffer): number | undefined {
  const text = bytes.toString("latin1"); // 1:1 byte decode -- safe for scanning raw PDF syntax
  const matches = text.match(/\/Type\s*\/Page\b/g);
  return matches && matches.length > 0 ? matches.length : undefined;
}

function parsePageRangeArg(pagesStr: string, totalPages: number | undefined): { start: number; end: number } | { error: string } {
  const m = /^\s*(\d+)(?:\s*-\s*(\d+))?\s*$/.exec(pagesStr);
  if (!m) return { error: `invalid pages "${pagesStr}" -- expected a page number or range like "1-5"` };
  const start = Number(m[1]);
  const end = m[2] !== undefined ? Number(m[2]) : start;
  if (start < 1 || end < start) return { error: `invalid pages "${pagesStr}" -- expected a page number or range like "1-5"` };
  if (totalPages !== undefined && end > totalPages) {
    return { error: `pages "${pagesStr}" is out of range -- this PDF has ${totalPages} page${totalPages === 1 ? "" : "s"}` };
  }
  if (end - start + 1 > PDF_RANGE_MAX_PAGES) {
    return { error: `pages "${pagesStr}" spans ${end - start + 1} pages -- max ${PDF_RANGE_MAX_PAGES} pages per request` };
  }
  return { start, end };
}

function readPdf(target: string, st: Stats, pagesStr: string | undefined, usedWindow: boolean, ctx: ToolExecutionContext): ToolResultPayload {
  const bytes = readFileSync(target);
  const totalPages = countPdfPages(bytes);

  let requestedPages: { start: number; end: number } | undefined;
  if (pagesStr !== undefined) {
    const parsed = parsePageRangeArg(pagesStr, totalPages);
    if ("error" in parsed) return { output: `Error: ${parsed.error}`, isError: true };
    requestedPages = parsed;
  }

  // `complete` is true only for a genuine whole-document read -- `pages` was never given AND no
  // other windowing field (offset/limit, nonsensical for a PDF but not schema-rejected) was either.
  ctx.readState.recordRead(target, { complete: !usedWindow && requestedPages === undefined, mtimeMs: st.mtimeMs });
  const pageNote = totalPages !== undefined ? `${totalPages} page${totalPages === 1 ? "" : "s"}` : "page count unknown";
  const asked = requestedPages !== undefined ? `; pages ${requestedPages.start}-${requestedPages.end} requested` : "";
  return {
    output:
      `[PDF: ${target} (${st.size} bytes, ${pageNote}${asked})]\n` +
      "The Read tool does not extract a PDF's text or render its pages, so the document's content is not shown here. " +
      "To read it, extract the text with a shell command, for example `pdftotext -layout <file> -` (poppler) if it is installed.",
  };
}

// --- Dispatch ------------------------------------------------------------------------------------

const IMAGE_EXTS = new Set(Object.keys(IMAGE_MIME));

/** The longest string the runtime can hold, in characters; a file of more bytes cannot become one. */
const MAX_TEXT_FILE_BYTES = 2 ** 31 - 1;

/** `/dev/null`, also under another name (a link to it). */
function isNullDevice(st: Stats): boolean {
  if (!st.isCharacterDevice()) return false;
  try {
    const nullDevice = statSync("/dev/null");
    return nullDevice.isCharacterDevice() && nullDevice.rdev === st.rdev;
  } catch {
    return false;
  }
}

async function execute(rawInput: unknown, ctx: ToolExecutionContext): Promise<ToolResultPayload> {
  let input: ReadInput;
  try {
    input = parseInput(rawInput);
  } catch (e) {
    return { output: `Error: ${(e as Error).message}`, isError: true };
  }

  try {
    const guest = guestFileSessionOf(ctx);
    if (guest) {
      const target = guestTarget(ctx, input.file_path), ext = extname(target).toLowerCase();
      if (IMAGE_EXTS.has(ext) || ext === ".pdf" || ext === ".ipynb" || input.pages !== undefined) return { output: "Error [guest_file_type_unsupported]: confined guest Read currently supports UTF-8 text only", isError: true };
      const snapshot = await guest.read(target, ctx.signal);
      return readPlainText(target, snapshot, input, input.offset !== undefined || input.limit !== undefined, { readState: guest.readState }, guestText(snapshot));
    }
  } catch (error) { return guestFileError(error); }
  // Fix round 10, item B: trim FIRST, as claude does -- see write.ts's identical comment.
  const target = resolve(ctx.cwd, input.file_path.trim());
  let st: Stats;
  try {
    assertHostCodePathAccess(target, "read", ctx.sandboxSettings, ctx.cwd);
    st = statSync(target);
  } catch (error) {
    if (error instanceof Error && error.name === "HostCodeProtectionError") return { output: `Error: ${error.message}`, isError: true };
    const offline = process.platform === "win32" ? windowsNetworkFileError(error) : undefined;
    if (offline) return { output: "Error: " + offline, isError: true };
    return { output: `Error: file not found: ${input.file_path}. Check the path and working folder.`, isError: true };
  }
  if (st.isDirectory()) {
    return { output: `Error: ${input.file_path} is a directory. Choose a file inside it.`, isError: true };
  }
  // A pipe, a device or a socket is never opened: a read of one can wait for ever, or never end, and it holds the whole process while it does.
  // The null device is the one that ends at once: it reads as an empty file.
  if (!st.isFile() && !isNullDevice(st)) {
    const what = st.isFIFO() ? "a named pipe" : st.isSocket() ? "a socket" : st.isCharacterDevice() || st.isBlockDevice() ? "a device" : "a special file";
    return { output: `Error: ${input.file_path} is ${what}, not a regular file. Read opens regular files only; use a shell command for this one.`, isError: true };
  }

  const usedWindow = input.offset !== undefined || input.limit !== undefined || input.pages !== undefined;
  const ext = extname(target).toLowerCase();

  try {
    if (IMAGE_EXTS.has(ext)) return await readImage(target, st, usedWindow, ctx);
    if (ext === ".pdf") return readPdf(target, st, input.pages, usedWindow, ctx);
    if (ext === ".ipynb") {
      const rendered = renderNotebookParts(readFileSync(target, "utf8"));
      if (rendered !== undefined) {
        // Same literal, carve-out-free rule as images/PDFs above -- see readImage's own comment.
        ctx.readState.recordRead(target, { complete: !usedWindow, mtimeMs: st.mtimeMs });
        return await notebookResult(rendered, ctx);
      }
      // malformed JSON / no `cells` array -- fall through to plain text below.
    }
    // A text file is opened whole, as one string, and a string has a longest length: past it the read can only fail.
    if (st.size > MAX_TEXT_FILE_BYTES) {
      return { output: `Error: ${input.file_path} is ${st.size} bytes, more than Read can open at once (${MAX_TEXT_FILE_BYTES}). Read a part of it with a shell command (head, tail, sed -n).`, isError: true };
    }
    const raw = readFileSync(target);
    return readPlainText(target, st, input, usedWindow, ctx, raw.toString("utf8"), raw);
  } catch (e) {
    return { output: `Error reading ${input.file_path}: ${(e as Error).message}`, isError: true };
  }
}

const readExecutor: ToolExecutor = { execute };

// RULING P3-F (fix round 1): extractPaths returns the RAW input-derived string, UNRESOLVED -- no
// process.cwd() baked in here anymore (retiring this file's own original placeholder, flagged in
// task-4-report.md and confirmed by the controller as a fix-round item). This seam's signature
// (registry.ts's RegisteredTool.extractPaths -- the T11-carry approvals-paths axis; unconsumed
// anywhere yet, verified before writing this) is `(input) => {reads, writes}` with NO ctx/cwd
// parameter, so a relative `file_path` cannot be resolved against the real per-session cwd from
// inside this function at all -- the eventual CONSUMER resolves each candidate against its own
// session ctx.cwd (the seam-level contract itself lands at T8).
function extractReadPaths(input: unknown): ExtractedPaths {
  if (typeof input !== "object" || input === null) return emptyPathSet();
  const filePath = (input as Record<string, unknown>)["file_path"];
  if (typeof filePath !== "string" || filePath.length === 0) return emptyPathSet();
  return { reads: [filePath], writes: [] };
}

replaceExecutor("Read", readExecutor, extractReadPaths);
