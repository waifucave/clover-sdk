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
import { closeSync, openSync, readFileSync, readSync, statSync, type Stats } from "node:fs";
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

// A file that is not text (the rule MOSS applies to a file on another computer, in its words): what a Read shows is
// judged on its BYTES. A NUL byte in the lines shown means it is not a text file, and the file is refused -- a zip or a
// pile of random bytes decoded as characters is garbage the model would read as if it meant something. Bytes that are
// not valid UTF-8 but hold no NUL (an old Latin-1 file with one accented letter) are still shown, decoded leniently as
// ever, and ONE closing line says how many bytes could not be shown as text.
//
// The lines are cut at "\n" on the bytes as on the text: 0x0A is never part of a longer UTF-8 sequence, so a line's bytes never start or end
// inside a character.
//
// What is held: the file goes by once, a piece at a time (`fileChunks`), since the line count in the answer takes every byte of it. Kept are the
// shown part of the window's lines, and the whole text only of a file small enough that the read-before-edit rule keeps it too (READ_CONTENT_MAX).

/** The most bytes a text of READ_CONTENT_MAX characters can have (three for one UTF-16 unit): past it no text is kept whole. */
const WHOLE_TEXT_BYTES = 3 * READ_CONTENT_MAX;
/** One piece of a file. A file whose text is kept is one piece, read in one go. */
const CHUNK_BYTES = WHOLE_TEXT_BYTES + 1;

/** A file's bytes from first to last, once, in pieces of `chunk` bytes (the last one shorter; an empty file has none). A piece is good until the next
 *  is taken. What is no ordinary file (a pipe, a device) comes whole. */
export function* fileChunks(target: string, st: Pick<Stats, "size" | "isFile">, chunk = CHUNK_BYTES): Generator<Buffer> {
  if (!st.isFile()) { yield readFileSync(target); return; }
  const fd = openSync(target, "r");
  try {
    let buf = Buffer.allocUnsafe(Math.min(chunk, st.size + 1));
    for (let n = 0; ; ) {
      const got = readSync(fd, buf, n, buf.length - n, null);
      n += got;
      if (got === 0) { if (n > 0) yield buf.subarray(0, n); return; }
      if (n < buf.length) continue;
      // Longer than it was when it was looked at.
      if (buf.length < chunk) { buf = Buffer.concat([buf], Math.min(chunk, buf.length * 2)); continue; }
      yield buf;
      n = 0;
    }
  } finally { closeSync(fd); }
}

/** How far a read goes into a file: about two seconds' work. More than this no read ever took in; what lies past it is for a shell command. */
export const READ_REACH_BYTES = 2 * 2 ** 30;

class ReadInterrupted extends Error {}

/** `chunks`, with a turn for everything else between two of them, and an end when the person stops the read. */
async function* paced(chunks: Iterable<Buffer>, signal: AbortSignal | undefined): AsyncGenerator<Buffer> {
  let first = true;
  for (const chunk of chunks) {
    if (!first) {
      await new Promise<void>((turn) => setImmediate(turn));
      if (signal?.aborted === true) throw new ReadInterrupted();
    }
    first = false;
    yield chunk;
  }
}

/** How much of `b`, which goes on, is whole characters: a sequence begun in its last bytes is left for the next piece, so that the pieces decode to
 *  what the whole does, ill-formed bytes too. No sequence reaches past three continuation bytes. */
function wholeCharacters(b: Uint8Array): number {
  for (let i = b.length - 1; i >= 0 && i >= b.length - 4; i--) if ((b[i]! & 0xc0) !== 0x80) return b[i]! < 0x80 ? b.length : i;
  return b.length;
}

/** The bytes a line's first LINE_TRUNCATE_LENGTH characters lie in, and a character more. */
const LINE_HEAD_BYTES = 3 * LINE_TRUNCATE_LENGTH + 16;

interface WindowLine { /** What is shown of it, without the mark of a cut. */ text: string; /** Its length in UTF-16 units. */ length: number; /** Its first bytes, `text`'s among them. */ head: Buffer }
interface TextScan {
  /** The lines met: all of the text's, unless the scan ended before its end. */
  totalLines: number;
  totalBytes: number;
  /** The text was gone through to its end. */
  ended: boolean;
  /** The window's last line was met, whatever comes after it. */
  full: boolean;
  /** A NUL byte in the window's lines, shown or not. */
  nul: boolean;
  /** The window's lines, as long as what they show stays within MAX_RESULT_CHARS, and the one that passes it. */
  lines: WindowLine[];
  /** The length of the whole window as shown, the lines not kept included. */
  shownChars: number;
  /** The whole text, of a small file. */
  content?: string;
}

const CUT_MARK = "…[line truncated]";
const shownOf = (line: WindowLine): string => (line.length > LINE_TRUNCATE_LENGTH ? line.text + CUT_MARK : line.text);

/** Goes once through a text's bytes and takes in the `count` lines from `start` (0-based). It ends with the window, or `counted`, goes on to count the lines
 *  after it, as far as READ_REACH_BYTES; and with a NUL byte in the window where that `refuses` the text. */
async function scanText(chunks: AsyncIterable<Buffer>, start: number, count: number, counted: boolean, refuses: boolean): Promise<TextScan> {
  const out: TextScan = { totalLines: 0, totalBytes: 0, ended: false, full: false, nul: false, lines: [], shownChars: 0 };
  const end = start + count;
  let line = 0;
  let pieces = 0;
  // The window's line at hand: its first bytes, its bytes and characters so far, and a character cut by the end of a piece.
  let head: Buffer = Buffer.alloc(0), bytes = 0, units = 0, rest: Buffer = Buffer.alloc(0);
  const add = (part: Buffer, last: boolean): void => {
    if (!out.nul && part.includes(0)) out.nul = true;
    if (head.length < LINE_HEAD_BYTES) head = Buffer.concat([head, part.subarray(0, LINE_HEAD_BYTES - head.length)]);
    bytes += part.length;
    // A line that lies in its head whole is counted when it is taken.
    if (last && bytes <= LINE_HEAD_BYTES) return;
    const b = rest.length > 0 ? Buffer.concat([rest, part]) : part;
    const cut = last ? b.length : wholeCharacters(b);
    units += b.toString("utf8", 0, cut).length;
    rest = Buffer.from(b.subarray(cut));
  };
  const take = (): void => {
    const whole = bytes <= LINE_HEAD_BYTES;
    const text = head.toString("utf8", 0, whole ? head.length : wholeCharacters(head));
    const one: WindowLine = { text, length: whole ? text.length : units, head };
    if (one.length > LINE_TRUNCATE_LENGTH) one.text = text.slice(0, isHighSurrogate(text.charCodeAt(LINE_TRUNCATE_LENGTH - 1)) ? LINE_TRUNCATE_LENGTH - 1 : LINE_TRUNCATE_LENGTH);
    if (out.shownChars <= MAX_RESULT_CHARS) out.lines.push(one);
    out.shownChars += shownOf(one).length + (line > start ? 1 : 0);
    head = Buffer.alloc(0);
    bytes = units = 0;
    rest = head;
  };
  out.ended = true;
  for await (const chunk of chunks) {
    pieces++;
    if (pieces === 1 && chunk.length <= WHOLE_TEXT_BYTES) {
      const content = chunk.toString("utf8");
      if (content.length <= READ_CONTENT_MAX) out.content = content;
    } else delete out.content;
    out.totalBytes += chunk.length;
    let pos = 0;
    while (line < end) {
      const nl = chunk.indexOf(0x0a, pos);
      if (line >= start) {
        add(chunk.subarray(pos, nl === -1 ? chunk.length : nl), nl !== -1);
        if (nl !== -1) take();
      }
      if (nl === -1) { pos = chunk.length; break; }
      line++;
      pos = nl + 1;
    }
    // The rest of a piece that holds the whole text is counted all the same.
    for (; pos < chunk.length; pos++) if (chunk[pos] === 0x0a) line++;
    if ((refuses && out.nul) || (line >= end && !counted) || out.totalBytes >= READ_REACH_BYTES) { out.ended = false; break; }
  }
  out.full = line >= end;
  if (pieces === 0) out.content = "";
  if (out.ended && line >= start && line < end) { add(Buffer.alloc(0), true); take(); }
  out.totalLines = line + 1;
  return out;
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

/** `chunks`: the text's bytes, in order. `trusted`: they come from a confined guest, whose reader already refuses what is not UTF-8 text. Exported for its tests. */
export async function readPlainText(target: string, st: Pick<Stats, "mtimeMs"> & { size?: number; fileVersion?: string }, input: Pick<ReadInput, "file_path" | "offset" | "limit">, usedWindow: boolean, ctx: Pick<ToolExecutionContext, "readState" | "signal">, chunks: Iterable<Buffer>, trusted = false): Promise<ToolResultPayload> {
  const offset = input.offset ?? 1;
  const hasExplicitLimit = input.limit !== undefined;
  const effectiveLimit = input.limit ?? DEFAULT_LINE_LIMIT;
  const good = (n: number): boolean => Number.isSafeInteger(n) && n >= 1;
  const asks = good(offset) && good(effectiveLimit);
  const scan = await scanText(paced(chunks, ctx.signal), good(offset) ? offset - 1 : 0, asks ? effectiveLimit : 0, asks && !hasExplicitLimit, !trusted);
  const totalLines = scan.totalLines, totalBytes = Math.max(scan.totalBytes, st.size ?? 0);

  if (!good(offset)) return { output: `Error: offset must be an integer >= 1 (got ${offset})`, isError: true };
  const startIdx = offset - 1;
  // A NUL byte in the window's lines refuses the file; ill-formed UTF-8 is counted below, once it is known how much of them is actually shown.
  if (!trusted && scan.nul) return { output: `Error: ${input.file_path} is not a text file (${totalBytes} bytes)`, isError: true };
  if (!scan.ended && !scan.full) {
    return { output: `Error: the lines asked for (from line ${offset}) don't end within the first 2 GiB of ${basename(target)} (${totalBytes} bytes), which is as far as Read goes. Take them out with a shell command, for example \`tail -c\`, \`grep\` or \`sed -n\`, and read that.`, isError: true };
  }
  if (startIdx >= totalLines) {
    return { output: `Error: offset ${offset} is beyond ${basename(target)}'s ${totalLines} line${totalLines === 1 ? "" : "s"}`, isError: true };
  }
  if (!good(effectiveLimit)) return { output: `Error: limit must be an integer >= 1 (got ${effectiveLimit})`, isError: true };
  const endIdx = Math.min(startIdx + effectiveLimit, totalLines);

  if (hasExplicitLimit && scan.shownChars > MAX_RESULT_CHARS) {
    return {
      output: `Error: the requested range (offset ${offset}, limit ${effectiveLimit}) is ${scan.shownChars} characters, exceeding the ${MAX_RESULT_CHARS}-character limit per read -- reduce limit and retry`,
      isError: true,
    };
  }
  let body = scan.lines.map(shownOf).join("\n");
  // 0.0.80: the last line the model is actually shown in full (the read-before-edit rule counts only those).
  let shownEnd = endIdx;
  if (!hasExplicitLimit && scan.shownChars > MAX_RESULT_CHARS) {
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
  const reachedEnd = scan.ended && endIdx >= totalLines;
  // (Of a text not gone through to its end, the last line met may go on.)
  const ofLines = scan.ended ? `${totalLines}` : `more than ${totalLines - 1}`;
  if (shownEnd < endIdx) {
    // The character cap can fall inside a line. Continue from that line, even in the last window.
    body += `\n\n[PARTIAL: ${body.length} characters shown. Continue with offset=${shownEnd + 1} of ${ofLines} lines.]`;
  } else if (!hasExplicitLimit && !reachedEnd) {
    body += `\n\n[PARTIAL: showing lines ${offset}-${endIdx} of ${scan.ended ? `${ofLines} total lines in ${basename(target)}` : `${ofLines} lines in ${basename(target)} (${totalBytes} bytes)`}. Call again with offset=${endIdx + 1} to continue.]`;
  }
  let leftOut = 0;
  for (const line of scan.lines.slice(0, shownEnd - startIdx)) leftOut += line.length - line.text.length;
  if (leftOut) body += `\n[${leftOut} characters omitted beyond column ${LINE_TRUNCATE_LENGTH}. Split long lines in a copy before reading it.]`;
  // Only the bytes of the text actually shown: a line cut at LINE_TRUNCATE_LENGTH, or the lines after the MAX_RESULT_CHARS cut, count nothing.
  if (!trusted) {
    let unshownBytes = 0;
    shownBody.split("\n").forEach((shown, k) => {
      const line = scan.lines[k];
      if (line === undefined) return;
      const shownUnits = Math.min(shown.length, line.text.length);
      if (line.text.slice(0, shownUnits).includes("\ufffd")) unshownBytes += invalidUtf8BytesWithin(line.head, shownUnits);
    });
    if (unshownBytes > 0) body += `\n[${unshownBytes} byte${unshownBytes === 1 ? "" : "s"} of ${basename(target)} could not be shown as text]`;
  }

  const coveredWholeFile = startIdx === 0 && reachedEnd;
  const complete = !usedWindow && coveredWholeFile && shownEnd === endIdx;
  // 0.0.80: the lines shown (1-based, inclusive) and the text, for the read-before-edit rule by model class.
  ctx.readState.recordRead(target, {
    complete, mtimeMs: st.mtimeMs, ...(st.fileVersion === undefined ? {} : { fileVersion: st.fileVersion }),
    ...(shownEnd > startIdx ? { ranges: [[startIdx + 1, shownEnd] as const] } : {}),
    ...(scan.content !== undefined ? { content: scan.content } : {}),
  });
  // An answer with no text in it: which of the two it is. `structured` is what an `exec` script gets: the text itself.
  if (body === "") return { output: scan.totalBytes === 0 ? "[the file is empty]" : `[line ${offset} is empty]`, structured: "" };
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
export function countPdfPages(bytes: Buffer | Iterable<Buffer>): number | undefined {
  const count = pdfPageCounter();
  for (const chunk of Buffer.isBuffer(bytes) ? [bytes] : bytes) count.take(chunk);
  return count.pages();
}

function pdfPageCounter(): { take(chunk: Buffer): void; pages(): number | undefined } {
  // `/\/Type\s*\/Page\b/g` over the bytes as Latin-1 characters, a byte at a time, so that a PDF needn't be held whole for its page count.
  // `at`: how much of "/Type", then of "/Page", has been met; `second`: "/Type" and any white space are behind.
  let pages = 0, at = 0, second = false;
  const Type = [0x2f, 0x54, 0x79, 0x70, 0x65], Page = [0x2f, 0x50, 0x61, 0x67, 0x65];
  const space = (c: number): boolean => c === 0x20 || (c >= 0x09 && c <= 0x0d) || c === 0xa0;
  const word = (c: number): boolean => (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || c === 0x5f || (c >= 0x61 && c <= 0x7a);
  const take = (chunk: Buffer): void => {
    for (let i = 0; i < chunk.length; i++) {
      if (at === 0 && !second) {
        i = chunk.indexOf(0x2f, i);
        if (i === -1) break;
        at = 1;
        continue;
      }
      const c = chunk[i]!;
      if (second) {
        if (at === Page.length) { if (!word(c)) pages++; }
        else if (c === Page[at]) { at++; continue; }
        else if (at === 0 && space(c)) continue;
        // The "/" that didn't begin "/Page" can begin "/Type".
        else if (at === 1 && c === Type[1]) { second = false; at = 2; continue; }
        second = false;
      } else if (c === Type[at]) {
        if (++at === Type.length) { at = 0; second = true; }
        continue;
      }
      at = c === 0x2f ? 1 : 0;
    }
  };
  return {
    take,
    pages: () => {
      if (second && at === Page.length) { pages++; second = false; }
      return pages > 0 ? pages : undefined;
    },
  };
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

async function readPdf(target: string, st: Stats, pagesStr: string | undefined, usedWindow: boolean, ctx: ToolExecutionContext): Promise<ToolResultPayload> {
  const count = pdfPageCounter();
  let gone = 0;
  for await (const chunk of paced(fileChunks(target, st), ctx.signal)) {
    count.take(chunk);
    if ((gone += chunk.length) >= READ_REACH_BYTES) break;
  }
  const totalPages = gone < READ_REACH_BYTES ? count.pages() : undefined;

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
      return await readPlainText(target, snapshot, input, input.offset !== undefined || input.limit !== undefined, { readState: guest.readState }, [Buffer.from(guestText(snapshot), "utf8")], true);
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
    if (ext === ".pdf") return await readPdf(target, st, input.pages, usedWindow, ctx);
    if (ext === ".ipynb") {
      const rendered = renderNotebookParts(readFileSync(target, "utf8"));
      if (rendered !== undefined) {
        // Same literal, carve-out-free rule as images/PDFs above -- see readImage's own comment.
        ctx.readState.recordRead(target, { complete: !usedWindow, mtimeMs: st.mtimeMs });
        return await notebookResult(rendered, ctx);
      }
      // malformed JSON / no `cells` array -- fall through to plain text below.
    }
    return await readPlainText(target, st, input, usedWindow, ctx, fileChunks(target, st));
  } catch (e) {
    if (e instanceof ReadInterrupted) return { output: "Read was interrupted.", isError: true };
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
