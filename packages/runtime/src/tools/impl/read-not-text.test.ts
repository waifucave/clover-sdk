// Read of a file that is neither text nor a kind Read can show. The rule is the one MOSS applies to a file on another
// computer, in its words: a NUL byte in what is read refuses the file ("<path> is not a text file (N bytes)"); bytes
// that are not valid UTF-8 (and hold no NUL) are still shown, decoded leniently as ever, with ONE closing line that
// says how many bytes could not be shown as text. Fixtures live under a fresh mkdtemp tree per test.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./read.ts";
import { getRegisteredTool, type ToolExecutionContext, type ToolResultPayload } from "../registry.ts";
import { createSessionReadState } from "../read-state.ts";

function makeCtx(cwd: string): ToolExecutionContext {
  return {
    cwd,
    home: "/home/test",
    sessionId: "test-session",
    readState: createSessionReadState({ cwd: process.cwd() }),
    emitFrame: () => {},
    permissions: { probeReadAccess: () => "silent" },
    tempDir: join(cwd, ".tmp"),
    winterHome: join(cwd, ".winter-home"),
    sandboxSettings: {},
    session: {
      setCwd() {},
      addBoundedRoot() {}, removeBoundedRoot() {},
      setPermissionMode() {},
      getBoundedRoots: () => [],
      getPermissionMode: () => "default",
      getSessionRoot: () => cwd,
      setSessionRoot() {},
    },
  };
}

async function runRead(input: unknown, ctx: ToolExecutionContext): Promise<ToolResultPayload> {
  const tool = getRegisteredTool("Read");
  if (!tool?.executor) throw new Error("Read executor is not registered");
  return tool.executor.execute(input, ctx);
}

describe("Read of a file that is not text", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "winter-read-not-text-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const put = (name: string, bytes: Uint8Array | string): string => {
    const p = join(dir, name);
    writeFileSync(p, bytes);
    return p;
  };

  describe("a NUL byte refuses the file", () => {
    test("a zip: refused with the path and its size, and nothing is recorded as read", async () => {
      const zip = Buffer.concat([Buffer.from("PK\x03\x04\x14\x00\x00\x00\x08\x00", "latin1"), Buffer.alloc(40, 0), Buffer.from("central directory", "latin1")]);
      const p = put("a.zip", zip);
      const ctx = makeCtx(dir);
      const result = await runRead({ file_path: p }, ctx);
      expect(result.isError).toBe(true);
      expect(result.output).toBe(`Error: ${p} is not a text file (${zip.length} bytes)`);
      expect(ctx.readState.lookup(p)).toBeUndefined();
    });

    test("random bytes that hold a NUL: refused, not shown as garbage", async () => {
      const bytes = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x00, 0xff, 0xfe, 0x80, 0x00, 0x13, 0x37]);
      const p = put("blob.bin", bytes);
      const result = await runRead({ file_path: p }, makeCtx(dir));
      expect(result.isError).toBe(true);
      expect(result.output).toBe(`Error: ${p} is not a text file (13 bytes)`);
    });

    test("UTF-16 text (every other byte is a NUL) is not text for this tool either", async () => {
      const p = put("utf16.txt", Buffer.from("﻿hello\nworld", "utf16le"));
      const result = await runRead({ file_path: p }, makeCtx(dir));
      expect(result.isError).toBe(true);
      expect(result.output).toContain("is not a text file (");
    });

    test("a file that holds a NUL byte only in a part the read does not show is read as before; the part itself is refused", async () => {
      const p = put("late-nul.txt", Buffer.concat([Buffer.from("one\ntwo\nthree\n", "utf8"), Buffer.from([0x66, 0x00, 0x6f]), Buffer.from("\nsix", "utf8")]));
      const shown = await runRead({ file_path: p, offset: 1, limit: 3 }, makeCtx(dir));
      expect(shown.isError).toBeUndefined();
      expect(shown.output).toBe("one\ntwo\nthree");
      const refused = await runRead({ file_path: p, offset: 4, limit: 1 }, makeCtx(dir));
      expect(refused.isError).toBe(true);
      expect(refused.output).toBe(`Error: ${p} is not a text file (${readFileSync(p).length} bytes)`);
      // No window: the whole file is read, and the NUL is in it.
      expect((await runRead({ file_path: p }, makeCtx(dir))).isError).toBe(true);
    });
  });

  describe("invalid UTF-8 without a NUL is shown, with one closing line", () => {
    test("an old Latin-1 file with one accented letter: shown as before, then the one line", async () => {
      const bytes = Buffer.from("caf\xe9 au lait\nsecond line", "latin1");
      const p = put("latin1.txt", bytes);
      const ctx = makeCtx(dir);
      const result = await runRead({ file_path: p }, ctx);
      expect(result.isError).toBeUndefined();
      // Exactly what the lenient decoding gave before, plus ONE closing line.
      expect(result.output).toBe(`${readFileSync(p, "utf8")}\n[1 byte of latin1.txt could not be shown as text]`);
      expect(result.output).toContain("caf\ufffd au lait\nsecond line");
      expect(result.output!.split("\n").filter((l) => l.includes("could not be shown as text"))).toHaveLength(1);
      expect(ctx.readState.lookup(p)?.complete).toBe(true);
    });

    test("several bad spots add up: each ill-formed sequence counts its own bytes", async () => {
      // 0xE9 alone (1), a lone continuation 0x80 (1), a cut 3-byte character E2 82 (2), a surrogate encoded as UTF-8 ED A0 80 (3: each byte alone is ill-formed).
      const bytes = Buffer.from([0x61, 0xe9, 0x62, 0x80, 0x63, 0xe2, 0x82, 0x64, 0xed, 0xa0, 0x80, 0x65]);
      const p = put("mixed.txt", bytes);
      const result = await runRead({ file_path: p }, makeCtx(dir));
      expect(result.output).toMatch(/\n\[7 bytes of mixed\.txt could not be shown as text\]$/);
    });

    test("valid multi-byte UTF-8 (accents, CJK, an emoji) has no closing line", async () => {
      const p = put("ok.txt", "café 日本語 😀\nsecond");
      const result = await runRead({ file_path: p }, makeCtx(dir));
      expect(result.output).toBe("café 日本語 😀\nsecond");
    });

    test("the closing line follows the other footers, and appears once", async () => {
      const lines = Array.from({ length: 2100 }, (_, i) => `line ${i + 1}`);
      lines[3] = "caf\xe9";
      const p = put("long.txt", Buffer.from(lines.join("\n"), "latin1"));
      const result = await runRead({ file_path: p }, makeCtx(dir));
      const out = result.output!;
      expect(out).toContain("[PARTIAL: showing lines 1-2000 of 2100 total lines in long.txt.");
      expect(out.endsWith("\n[1 byte of long.txt could not be shown as text]")).toBe(true);
      expect(out.split("could not be shown as text")).toHaveLength(2);
    });
  });

  describe("the check applies to what is read", () => {
    test("offset and limit: bad bytes outside the lines shown are not reported; inside them they are", async () => {
      const p = put("window.txt", Buffer.from("alpha\nbr\xe9m\ngamma\ndelta", "latin1"));
      const outside = await runRead({ file_path: p, offset: 3, limit: 2 }, makeCtx(dir));
      expect(outside.output).toBe("gamma\ndelta");
      const inside = await runRead({ file_path: p, offset: 2, limit: 1 }, makeCtx(dir));
      expect(inside.output).toBe("br\ufffdm\n[1 byte of window.txt could not be shown as text]");
      const first = await runRead({ file_path: p, limit: 1 }, makeCtx(dir));
      expect(first.output).toBe("alpha");
    });

    test("a window that starts on the line after a multi-byte character is whole characters (a part never starts inside one)", async () => {
      const p = put("starts.txt", "日本語\n😀 emoji\nlast");
      const result = await runRead({ file_path: p, offset: 2 }, makeCtx(dir));
      expect(result.output).toBe("😀 emoji\nlast");
    });

    test("a file that ENDS inside a multi-byte character: the cut character's bytes are counted, the rest is shown", async () => {
      const whole = Buffer.from("héllo\n日本", "utf8");
      const cut = whole.subarray(0, whole.length - 1); // the last character loses its final byte
      const p = put("cut.txt", cut);
      const result = await runRead({ file_path: p }, makeCtx(dir));
      expect(result.output).toBe("héllo\n日\ufffd\n[2 bytes of cut.txt could not be shown as text]");
      // A window that stops before the cut character shows no line.
      const before = await runRead({ file_path: p, limit: 1 }, makeCtx(dir));
      expect(before.output).toBe("héllo");
      // And a cut at the very first byte of a character in the last line.
      const p2 = put("cut2.txt", whole.subarray(0, whole.length - 2));
      expect((await runRead({ file_path: p2, offset: 2 }, makeCtx(dir))).output).toBe("日\ufffd\n[1 byte of cut2.txt could not be shown as text]");
    });

    test("the closing line counts only the bytes of the text actually shown: not past a line's 2,000-character cut, not past the 100,000-character cut", async () => {
      const bad = (n: number, at: number): Buffer => Buffer.from(`${"a".repeat(at)}\xe9${"b".repeat(n - at - 1)}`, "latin1");
      // A long line with its bad byte at character 2,500: the line is shown to 2,000 and the byte is not.
      const cutLine = put("longline.txt", Buffer.concat([bad(3000, 2500), Buffer.from("\nnext")]));
      const hidden = await runRead({ file_path: cutLine }, makeCtx(dir));
      expect(hidden.output).toContain("[1000 characters omitted beyond column 2000. Split long lines in a copy before reading it.]");
      expect(hidden.output).not.toContain("could not be shown as text");
      // The same line with the bad byte inside the shown part: counted.
      const shownLine = put("longline2.txt", Buffer.concat([bad(3000, 100), Buffer.from("\nnext")]));
      expect((await runRead({ file_path: shownLine }, makeCtx(dir))).output).toMatch(/\n\[1 byte of longline2\.txt could not be shown as text\]$/);
      // Lines past the 100,000-character cut: 1,200 lines of 99 characters; the bad byte is on line 1,100, which is not shown.
      const lines = Array.from({ length: 1200 }, (_, i) => (i === 1099 ? "a".repeat(98) + "\xe9" : "a".repeat(99)));
      const pastCut = put("pastcut.txt", Buffer.from(lines.join("\n"), "latin1"));
      const out = (await runRead({ file_path: pastCut }, makeCtx(dir))).output!;
      expect(out.length).toBeLessThan(100_100);
      expect(out).toEndWith("[PARTIAL: 100000 characters shown. Continue with offset=1001 of 1200 lines.]");
      expect(out).not.toContain("could not be shown as text");
      // Moved inside the shown lines (line 500): counted.
      const inside = put("insidecut.txt", Buffer.from(lines.map((l, i) => (i === 499 ? "a".repeat(98) + "\xe9" : i === 1099 ? "a".repeat(99) : l)).join("\n"), "latin1"));
      expect((await runRead({ file_path: inside }, makeCtx(dir))).output).toMatch(/\n\[1 byte of insidecut\.txt could not be shown as text\]$/);
    });

    test("the 100,000-character cut never leaves half of a character outside the BMP", async () => {
      // 999 lines of 100 characters, then a line whose emoji starts at the character the cut lands on (index 99,999).
      const lines = Array.from({ length: 999 }, () => "a".repeat(99));
      lines.push(`${"a".repeat(99)}😀`, "tail", "more");
      const p = put("cutpair.txt", lines.join("\n"));
      const result = await runRead({ file_path: p }, makeCtx(dir));
      const out = result.output!;
      expect(out.includes("\ud83d")).toBe(false);
      expect(/[\ud800-\udbff](?![\udc00-\udfff])/.test(out)).toBe(false);
      expect(out.startsWith("a".repeat(99))).toBe(true);
    });
  });

  describe("everything that was text is unchanged", () => {
    test("a UTF-8 BOM is kept as before and does not make a file 'not text'", async () => {
      const p = put("bom.txt", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("hello\nworld", "utf8")]));
      const result = await runRead({ file_path: p }, makeCtx(dir));
      expect(result.isError).toBeUndefined();
      expect(result.output).toBe("﻿hello\nworld");
    });

    test("an empty file says that it is empty, and counts as read in full", async () => {
      const p = put("empty.txt", "");
      const ctx = makeCtx(dir);
      const result = await runRead({ file_path: p }, ctx);
      expect(result.isError).toBeUndefined();
      expect(result.output).toBe("[the file is empty]");
      expect(ctx.readState.lookup(p)?.complete).toBe(true);
    });

    test("CRLF text and a missing final newline are shown as before", async () => {
      const p = put("crlf.txt", "a\r\nb\r\nc");
      expect((await runRead({ file_path: p }, makeCtx(dir))).output).toBe("a\r\nb\r\nc");
    });

    test("a file that does not exist still says so", async () => {
      const result = await runRead({ file_path: join(dir, "nope.txt") }, makeCtx(dir));
      expect(result.isError).toBe(true);
      expect(result.output).toContain("file not found");
    });
  });
});
