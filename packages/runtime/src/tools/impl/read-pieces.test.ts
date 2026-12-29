// Read takes a file in pieces and holds only what it shows. What the model gets is what the whole text at once gives: `wholeText` below reads it that
// way, and every row holds the two against each other, letter for letter, for pieces of every size.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, closeSync, ftruncateSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { READ_CONTENT_MAX, type ReadRecord } from "../read-state.ts";
import { getRegisteredTool } from "../registry.ts";
import { countPdfPages, fileChunks, READ_REACH_BYTES, readPlainText } from "./read.ts";

const NAME = "/w/notes.txt";
interface Ask { offset?: number; limit?: number }
interface Got { output: string; isError?: boolean; record?: ReadRecord }

/** The answer worked out on the whole text at once. */
function wholeText(raw: Buffer, ask: Ask): Got {
  const no = (output: string): Got => ({ output, isError: true });
  const content = raw.toString("utf8"), lines = content.split("\n"), total = lines.length, offset = ask.offset ?? 1, limit = ask.limit ?? 2000;
  if (!Number.isSafeInteger(offset) || offset < 1) return no(`Error: offset must be an integer >= 1 (got ${offset})`);
  if (offset > total) return no(`Error: offset ${offset} is beyond ${basename(NAME)}'s ${total} line${total === 1 ? "" : "s"}`);
  if (!Number.isSafeInteger(limit) || limit < 1) return no(`Error: limit must be an integer >= 1 (got ${limit})`);
  const from = offset - 1, end = Math.min(from + limit, total);
  const starts = [0];
  for (let at = raw.indexOf(10); at !== -1; at = raw.indexOf(10, at + 1)) starts.push(at + 1);
  const bytesOf = (i: number) => raw.subarray(starts[i]!, i + 1 < starts.length ? starts[i + 1]! - 1 : raw.length);
  for (let i = from; i < end; i++) if (bytesOf(i).includes(0)) return no(`Error: ${NAME} is not a text file (${raw.length} bytes)`);
  const high = (u: number) => u >= 0xd800 && u <= 0xdbff;
  const units = (l: string) => (l.length <= 2000 ? l.length : high(l.charCodeAt(1999)) ? 1999 : 2000);
  let body = lines.slice(from, end).map((l) => (l.length > 2000 ? `${l.slice(0, units(l))}…[line truncated]` : l)).join("\n");
  if (ask.limit !== undefined && body.length > 100_000) return no(`Error: the requested range (offset ${offset}, limit ${limit}) is ${body.length} characters, exceeding the 100000-character limit per read -- reduce limit and retry`);
  let shownEnd = end;
  if (body.length > 100_000) {
    body = body.slice(0, 100_000);
    if (high(body.charCodeAt(body.length - 1))) body = body.slice(0, -1);
    shownEnd = from + body.split("\n").length - 1;
  }
  const shown = body.split("\n");
  if (shownEnd < end) body += `\n\n[PARTIAL: ${body.length} characters shown. Continue with offset=${shownEnd + 1} of ${total} lines.]`;
  else if (ask.limit === undefined && end < total) body += `\n\n[PARTIAL: showing lines ${offset}-${end} of ${total} total lines in ${basename(NAME)}. Call again with offset=${end + 1} to continue.]`;
  const out = lines.slice(from, shownEnd).reduce((n, l) => n + l.length - units(l), 0);
  if (out > 0) body += `\n[${out} characters omitted beyond column 2000. Split long lines in a copy before reading it.]`;
  // A replacement character that isn't in the file stands for the bytes it took the place of.
  let bad = 0;
  shown.forEach((text, k) => {
    if (from + k >= end) return;
    const bytes = bytesOf(from + k), seen = Math.min(text.length, units(lines[from + k]!));
    for (let at = 0, unit = 0; at < bytes.length && unit < seen;) {
      let size = 1;
      const one = (n: number) => bytes.subarray(at, at + n).toString("utf8");
      while (size < 4 && at + size < bytes.length && one(size) === "\ufffd" && one(size + 1).length === 1 && one(size + 1) === "\ufffd") size++;
      while (size < 4 && at + size < bytes.length && [...one(size + 1)].length === 1 && one(size + 1) !== "\ufffd" && one(size) === "\ufffd") size++;
      const said = one(size);
      if (said === "\ufffd" && !(size === 3 && bytes[at] === 0xef && bytes[at + 1] === 0xbf && bytes[at + 2] === 0xbd)) bad += size;
      at += size;
      unit += said.length;
    }
  });
  if (bad > 0) body += `\n[${bad} byte${bad === 1 ? "" : "s"} of ${basename(NAME)} could not be shown as text]`;
  const windowed = ask.offset !== undefined || ask.limit !== undefined;
  return {
    output: body || (content === "" ? "[the file is empty]" : `[line ${offset} is empty]`),
    record: { complete: !windowed && from === 0 && end >= total && shownEnd === end, mtimeMs: 7, ...(shownEnd > from ? { ranges: [[from + 1, shownEnd]] } : {}), ...(content.length <= READ_CONTENT_MAX ? { content } : {}) } as ReadRecord,
  };
}

function* cut(raw: Buffer, size: number): Generator<Buffer> {
  // One buffer for every piece, written over as a real read does.
  const held = Buffer.alloc(Math.min(size, Math.max(raw.length, 1)));
  for (let at = 0; at < raw.length; at += size) { const n = raw.copy(held, 0, at, at + size); yield held.subarray(0, n); }
}
async function inPieces(chunks: Iterable<Buffer>, ask: Ask, size?: number): Promise<Got> {
  let record: ReadRecord | undefined;
  const got = await readPlainText(NAME, { mtimeMs: 7, ...(size === undefined ? {} : { size }) }, { file_path: NAME, ...ask }, ask.offset !== undefined || ask.limit !== undefined, { readState: { recordRead: (_p: string, r: ReadRecord) => { record = r; } } } as never, chunks);
  return { output: got.output!, ...(got.isError ? { isError: true } : {}), ...(record === undefined ? {} : { record }) };
}
/** The text itself is kept only where the first piece holds the file, so rows with smaller pieces leave it out. */
const without = ({ record, ...rest }: Got): Got => ({ ...rest, ...(record === undefined ? {} : { record: { ...record, content: undefined } as unknown as ReadRecord }) });

const same = async (raw: Buffer, asks: readonly Ask[], sizes: readonly number[]): Promise<void> => {
  for (const ask of asks) {
    const want = wholeText(raw, ask);
    expect(await inPieces([raw], ask)).toEqual(want);
    for (const size of sizes) expect([size, ask, without(await inPieces(cut(raw, size), ask, raw.length))]).toEqual([size, ask, without(want)]);
  }
};

const ASKS: Ask[] = [{}, { offset: 1 }, { offset: 2 }, { offset: 3, limit: 1 }, { limit: 1 }, { limit: 2 }, { offset: 2, limit: 50 }, { offset: 99 }, { offset: 0 }, { offset: 1.5 }, { limit: 0 }, { offset: 99, limit: 0 }, { limit: Number.MAX_SAFE_INTEGER }];

describe("a file read in pieces gives what the whole text gives", () => {
  test("line ends, an empty file, a missing last line end, CRLF, a byte order mark", async () => {
    for (const text of ["", "\n", "\n\n", "one", "one\n", "one\ntwo\nthree", "one\r\ntwo\r\n", "\ufeffone\ntwo\n", "\n\none\n\n"]) await same(Buffer.from(text), ASKS, [1, 2, 3, 5, 64]);
  });

  test("characters of two, three and four bytes, whole, cut and out of place, wherever a piece ends", async () => {
    const odd = [
      Buffer.from("é日本🎉 a\n日本語\n🎉🎉"), Buffer.from("caf\u00e9\nna\u00efve\n", "latin1"), Buffer.from([0xe3, 0x81]), Buffer.from([0x61, 0xf0, 0x9f, 0x8e, 0x0a, 0x62]),
      Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x0a, 0xbf]), Buffer.from([0xf0, 0x90, 0x80, 0x80, 0x80, 0x80, 0x41]), Buffer.from([0xed, 0xa0, 0x80, 0xc0, 0xaf, 0xf5, 0x0a, 0xe0, 0x80, 0x80]),
      Buffer.from("a real \ufffd stands here\n"),
    ];
    for (const raw of odd) await same(raw, [{}, { limit: 1 }, { offset: 2 }], [1, 2, 3, 4, 5, 7]);
  });

  test("any bytes, in any pieces", async () => {
    // Its own numbers, the same at every run.
    let seed = 20261229;
    const next = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
    const parts = [[0x0a], [0x61], [0x20], [0xc3, 0xa9], [0xe6, 0x97, 0xa5], [0xf0, 0x9f, 0x8e, 0x89], [0xe6, 0x97], [0xf0, 0x9f], [0xf0], [0x97], [0x80], [0xff], [0xc0], [0xed, 0xa0, 0x80], [0xef, 0xbf, 0xbd]];
    for (let i = 0; i < 1_500; i++) {
      const raw = Buffer.from(Array.from({ length: next(40) }, () => parts[next(parts.length)]!).flat());
      await same(raw, [{}, { offset: 1 + next(4), limit: 1 + next(3) }], [1 + next(9)]);
    }
  });

  test("a NUL byte in the lines asked for refuses the file, past the part of a line that is shown too; elsewhere it doesn't", async () => {
    await same(Buffer.from("one\ntwo\0\nthree\n"), ASKS, [1, 4, 6, 64]);
    await same(Buffer.from(`${"x".repeat(9_000)}\0\nthree\n`), [{}, { limit: 1 }, { offset: 2 }], [1_000, 4_096, 20_000]);
  });

  test("very long lines: the cut at 2,000 characters, before a character's second half too, and how much was left out", async () => {
    const lines = ["x".repeat(1_999), "x".repeat(2_000), "x".repeat(2_001), `${"x".repeat(1_999)}🎉 and on`, "日".repeat(2_100), "🎉".repeat(4_000), `${"é".repeat(3_000)}`, "x".repeat(50_000)];
    for (const l of lines) await same(Buffer.from(`${l}\nnext\n${l}`), [{}, { limit: 1 }, { offset: 2 }], [1_000, 2_003, 6_016, 6_017, 7_777, 65_536]);
    const latin = Buffer.concat([Buffer.alloc(1_998, 0x78), Buffer.from([0xe9, 0xe9, 0xe9]), Buffer.alloc(9_000, 0xe9)]);
    await same(latin, [{}, { limit: 1 }], [999, 4_096, 6_016]);
  });

  test("more than a read shows: the default window is cut, a range asked for is refused with its size, and both say where to go on", async () => {
    const wide = Buffer.from(Array.from({ length: 400 }, (_, i) => `${i} ${"日x🎉".repeat(150)}`).join("\n"));
    await same(wide, [{}, { offset: 100 }, { offset: 390 }, { limit: 400 }, { offset: 5, limit: 300 }, { limit: 20 }], [4_096, 100_000]);
    const many = Buffer.from(Array.from({ length: 5_000 }, (_, i) => `line ${i + 1}`).join("\n"));
    await same(many, [{}, { offset: 2_001 }, { offset: 4_000 }, { offset: 3_001 }, { limit: 5_000 }, { offset: 5_000 }, { offset: 5_001 }], [1_000, 9_999]);
  });
});

describe("a file on the disk", () => {
  let dir: string;
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "read-pieces-")); });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const read = async (path: string, ask: Ask = {}, signal?: AbortSignal) => {
    let record: ReadRecord | undefined;
    const got = await getRegisteredTool("Read")!.executor!.execute({ file_path: path, ...ask }, { cwd: dir, ...(signal === undefined ? {} : { signal }), readState: { recordRead: (_p: string, r: ReadRecord) => { record = r; } } } as never);
    return { ...got, record };
  };

  test("comes whole in one piece while its text is kept, and in more past that", () => {
    const path = join(dir, "sizes.txt");
    for (const [size, pieces] of [[0, 0], [1, 1], [3 * READ_CONTENT_MAX, 1], [3 * READ_CONTENT_MAX + 1, 1], [3 * READ_CONTENT_MAX + 2, 2]] as const) {
      writeFileSync(path, Buffer.alloc(size, 0x61));
      expect([size, [...fileChunks(path, statSync(path))].length]).toEqual([size, pieces]);
    }
  });

  test("one that grew or shrank after it was looked at is read as it is now, once, to its end", async () => {
    const path = join(dir, "grew.txt");
    writeFileSync(path, "one\ntwo\n");
    const before = statSync(path);
    appendFileSync(path, "three\n".repeat(5_000));
    expect(await inPieces(fileChunks(path, before), {})).toEqual(wholeText(readFileSync(path), {}));
    truncateSync(path, 5);
    expect(await inPieces(fileChunks(path, before), {})).toEqual(wholeText(Buffer.from("one\nt"), {}));
  });

  test("one that is written on while it is read: the lines and their count come from the same pass", async () => {
    const path = join(dir, "growing.txt");
    writeFileSync(path, "a\n".repeat(50));
    const fd = openSync(path, "a");
    try {
      const seen: Buffer[] = [];
      const passing = function* () {
        for (const piece of fileChunks(path, statSync(path), 10)) {
          seen.push(Buffer.from(piece));
          if (seen.length <= 3) writeSync(fd, "b\n".repeat(4));
          yield piece;
        }
      };
      const got = without(await inPieces(passing(), { offset: 2 }));
      expect(got).toEqual(without(wholeText(Buffer.concat(seen), { offset: 2 })));
      expect(Buffer.concat(seen).toString()).toBe("a\n".repeat(50) + "b\n".repeat(12));
    } finally { closeSync(fd); }
  });

  test("a big file gives the lines asked for and holds no copy of itself", async () => {
    const path = join(dir, "big.txt");
    const line = "2026-12-29 a line of a long log, with a few words on it\n";
    writeFileSync(path, line.repeat(2_000_000));
    Bun.gc(true);
    const before = process.memoryUsage().rss;
    const got = await read(path, { offset: 1_500_000, limit: 2 });
    const grew = process.memoryUsage().rss - before;
    expect(got.output).toBe(`${line}${line.trimEnd()}`);
    expect(got.record).toMatchObject({ complete: false, ranges: [[1_500_000, 1_500_001]] });
    expect(got.record!.content).toBeUndefined();
    expect((await read(path, { offset: 2_000_002 })).output).toBe("Error: offset 2000002 is beyond big.txt's 2000001 lines");
    // The file is 112 MB.
    expect(grew).toBeLessThan(60 * 1024 * 1024);
  }, 60_000);

  // Sparse files: 300 GB of nothing after what is written, which no read goes through.
  const huge = (name: string, text: string, size = 300 * 2 ** 30): string => {
    const path = join(dir, name), fd = openSync(path, "w");
    try { writeSync(fd, text); ftruncateSync(fd, size); } finally { closeSync(fd); }
    return path;
  };
  const LINES = "one\ntwo\n".repeat(3_000), FULL = LINES.split("\n");

  test.skipIf(process.platform === "win32")("a huge one gives a range that lies near its start, and is refused at once where that holds a NUL byte", async () => {
    const path = huge("huge.img", LINES);
    expect((await read(path, { limit: 1 })).output).toBe("one");
    expect((await read(path, { offset: 5_999, limit: 2 })).output).toBe("one\ntwo");
    const refused = (p: string) => ({ output: `Error: ${p} is not a text file (${300 * 2 ** 30} bytes)`, isError: true });
    expect(await read(path, { offset: 6_000, limit: 2 })).toMatchObject(refused(path));
    const disk = huge("disk.img", "");
    for (const ask of [{}, { limit: 1 }]) expect(await read(disk, ask)).toMatchObject(refused(disk));
    expect((await read(path, { offset: 0 })).output).toBe("Error: offset must be an integer >= 1 (got 0)");
    expect((await read(path, { offset: 2, limit: 0 })).output).toBe("Error: limit must be an integer >= 1 (got 0)");
  });

  test.skipIf(process.platform === "win32")("past 2 GB lines are neither counted nor looked for, and it says so; a PDF's pages are unknown then", async () => {
    const path = huge("long.log", LINES);
    expect((await read(path)).output).toBe(`${FULL.slice(0, 2_000).join("\n")}\n\n[PARTIAL: showing lines 1-2000 of more than 6000 lines in long.log (${300 * 2 ** 30} bytes). Call again with offset=2001 to continue.]`);
    expect(await read(path, { offset: 9_000, limit: 10 })).toMatchObject({ isError: true, output:
      `Error: the lines asked for (from line 9000) don't end within the first 2 GiB of long.log (${300 * 2 ** 30} bytes), which is as far as Read goes. Take them out with a shell command, for example \`tail -c\`, \`grep\` or \`sed -n\`, and read that.` });
    expect((await read(huge("scan.pdf", "%PDF-1.7\n/Type /Page\n"))).output).toContain(`(${300 * 2 ** 30} bytes, page count unknown)`);
  }, 60_000);

  test.skipIf(process.platform === "win32")("one of just under 2 GB is still counted to its end", async () => {
    expect((await read(huge("all.log", LINES, READ_REACH_BYTES - 1))).output).toEndWith("[PARTIAL: showing lines 1-2000 of 6001 total lines in all.log. Call again with offset=2001 to continue.]");
  }, 60_000);

  test.skipIf(process.platform === "win32")("Stop ends a long read, and what else runs has its turn meanwhile", async () => {
    for (const path of [huge("stop.log", LINES), huge("stop.pdf", "%PDF-1.7\n")]) {
      const stop = new AbortController();
      let turns = 0;
      const others = setInterval(() => { if (++turns === 5) stop.abort(); }, 1);
      try { expect(await read(path, {}, stop.signal)).toMatchObject({ output: "Read was interrupted.", isError: true, record: undefined }); } finally { clearInterval(others); }
      expect(turns).toBeGreaterThanOrEqual(5);
    }
  });

  test("one that can't be opened says so in the system's words", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const path = join(dir, "closed.txt");
    writeFileSync(path, "x");
    chmodSync(path, 0);
    let words = "";
    try { readFileSync(path); } catch (e) { words = (e as Error).message; }
    expect(words).toContain("EACCES");
    expect((await read(path)).output).toBe(`Error reading ${path}: ${words}`);
    expect((await read(path, { offset: 0 })).output).toBe(`Error reading ${path}: ${words}`);
  });
});

describe("a PDF's pages, counted in pieces", () => {
  const whole = (raw: Buffer) => { const n = raw.toString("latin1").match(/\/Type\s*\/Page\b/g)?.length; return n; };
  test("as many as in the whole, wherever a piece ends", () => {
    const texts = ["", "/Type /Page", "/Type/Page/Type /Pages /Type\n\t /Page>>", "/Type /Type /Page /Type//Page /Type /P/Type /Page1 /Type /Page_ /Type /Page/Page", "//Type /Page /Typ /Type\u00a0/Page. /Type\u0085/Page", "/Type /Pag /Type /Page"];
    for (const t of texts) {
      const raw = Buffer.from(t, "latin1");
      expect([t, countPdfPages(raw)]).toEqual([t, whole(raw)]);
      for (const size of [1, 2, 3, 5, 8]) expect([t, size, countPdfPages(cut(raw, size))]).toEqual([t, size, whole(raw)]);
    }
    let seed = 7;
    const next = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
    const parts = ["/", "/Type", "/Page", "/Pages", " ", "\n", "T", "s", ">", "/T", "/Pa", "ype", "ge"];
    for (let i = 0; i < 3_000; i++) {
      const raw = Buffer.from(Array.from({ length: next(12) }, () => parts[next(parts.length)]!).join(""), "latin1");
      expect([raw.toString("latin1"), countPdfPages(cut(raw, 1 + next(6)))]).toEqual([raw.toString("latin1"), whole(raw)]);
    }
  });
});
