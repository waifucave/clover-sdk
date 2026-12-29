// apply-patch-format.ts: the patch parser and the line matcher, with no files involved.
import { describe, expect, test } from "bun:test";
import { PatchMatchError, PatchSyntaxError, applyChunks, applyHunks, findLines, parsePatch, type PatchOp } from "./apply-patch-format.ts";
import { decodeTextFile } from "./apply-patch-lines.ts";

function update(ops: PatchOp[], i = 0): Extract<PatchOp, { kind: "update" }> {
  const op = ops[i];
  if (op?.kind !== "update") throw new Error("not an update");
  return op;
}

function apply(original: string, patchBody: string): string {
  const ops = parsePatch(`*** Begin Patch\n*** Update File: f.txt\n${patchBody}*** End Patch`);
  return applyChunks(original, "f.txt", update(ops).chunks).content;
}

describe("parsePatch", () => {
  test("add, delete, update and a move, in order", () => {
    const ops = parsePatch(
      ["*** Begin Patch", "*** Add File: a.txt", "+one", "+two", "*** Delete File: b.txt", "*** Update File: c.txt", "*** Move to: d/c.txt", "@@", " keep", "-old", "+new", "*** End Patch"].join("\n"),
    );
    expect(ops.map((o) => o.kind)).toEqual(["add", "delete", "update"]);
    expect(ops[0]).toMatchObject({ kind: "add", path: "a.txt", text: "one\ntwo\n" });
    expect(ops[1]).toMatchObject({ kind: "delete", path: "b.txt" });
    const u = update(ops, 2);
    expect(u.moveTo).toBe("d/c.txt");
    expect(u.chunks[0]).toMatchObject({ oldLines: ["keep", "old"], newLines: ["keep", "new"], keptAt: [[0, 0]], atEnd: false });
  });

  test("an added file with no lines is an empty file", () => {
    expect(parsePatch("*** Begin Patch\n*** Add File: empty.txt\n*** End Patch")[0]).toMatchObject({ kind: "add", text: "" });
  });

  test("a heredoc wrapper around the patch is accepted", () => {
    const ops = parsePatch("<<'EOF'\n*** Begin Patch\n*** Delete File: x\n*** End Patch\nEOF");
    expect(ops).toHaveLength(1);
  });

  test("CRLF patch text and blanks around the markers are accepted", () => {
    const ops = parsePatch("  *** Begin Patch  \r\n*** Add File: a\r\n+x\r\n*** End Patch \r\n");
    expect(ops[0]).toMatchObject({ kind: "add", text: "x\n" });
  });

  test("a chunk may start without @@, the next ones need it, and @@ takes one context line", () => {
    const u = update(parsePatch("*** Begin Patch\n*** Update File: f\n a\n-b\n+c\n@@ def run():\n-x\n+y\n*** End of File\n*** End Patch"));
    expect(u.chunks).toHaveLength(2);
    expect(u.chunks[0]!.context).toBeUndefined();
    expect(u.chunks[1]).toMatchObject({ context: "def run():", atEnd: true, oldLines: ["x"], newLines: ["y"] });
  });

  test("a blank line inside a chunk is a kept blank line", () => {
    const u = update(parsePatch("*** Begin Patch\n*** Update File: f\n a\n\n-b\n*** End Patch"));
    expect(u.chunks[0]!.oldLines).toEqual(["a", "", "b"]);
    expect(u.chunks[0]!.newLines).toEqual(["a", ""]);
  });

  test.each([
    ["no begin line", "hello", "starts with"],
    ["no end line", "*** Begin Patch\n*** Delete File: a", "ends with"],
    ["an update with no changes", "*** Begin Patch\n*** Update File: a\n*** End Patch", "has no changes"],
    ["a line outside any operation", "*** Begin Patch\nstray\n*** End Patch", "not a file header"],
    ["an add line without +", "*** Begin Patch\n*** Add File: a\nplain\n*** End Patch", 'starts with "+"'],
    ["a changed line without a mark", "*** Begin Patch\n*** Update File: a\n@@\nplain\n*** End Patch", 'starts with " ", "+" or "-"'],
    ["a patch with no operation", "*** Begin Patch\n*** End Patch", "changes no file"],
    ["two @@ in a row", "*** Begin Patch\n*** Update File: a\n@@\n@@\n-x\n*** End Patch", "at least one line"],
  ])("refuses %s", (_name, text, expected) => {
    expect(() => parsePatch(text)).toThrow(PatchSyntaxError);
    expect(() => parsePatch(text)).toThrow(expected);
  });
});

describe("findLines: four passes, strictest first", () => {
  test("exact, then trailing blanks, then both ends, then typographic characters", () => {
    expect(findLines(["a", "b ", "c"], ["b"], 0, false)).toBe(1);
    expect(findLines(["a", "  b", "c"], ["b"], 0, false)).toBe(1);
    expect(findLines(["say “hi” — now"], ['say "hi" - now'], 0, false)).toBe(0);
    expect(findLines(["a", "b"], ["z"], 0, false)).toBeUndefined();
  });

  test("an exact match later beats a loose match earlier", () => {
    expect(findLines(["x ", "x"], ["x"], 0, false)).toBe(1);
  });

  test("search starts at `from`; atEnd looks only at the end; an empty pattern matches at `from`; a long pattern never", () => {
    expect(findLines(["a", "b", "a"], ["a"], 1, false)).toBe(2);
    expect(findLines(["a", "b", "a", "b"], ["a", "b"], 0, true)).toBe(2);
    expect(findLines(["a", "b", "c"], ["a"], 0, true)).toBeUndefined();
    expect(findLines(["a"], [], 3, false)).toBe(3);
    expect(findLines(["a"], ["a", "b"], 0, false)).toBeUndefined();
  });
});

describe("applyChunks", () => {
  test("replaces the old lines and keeps the rest", () => {
    expect(apply("a\nb\nc\n", " a\n-b\n+B\n c\n")).toBe("a\nB\nc\n");
  });

  test("a chunk matches loosely when the file's lines differ in blanks", () => {
    expect(apply("a\n  b  \nc\n", " a\n-b\n+B\n")).toBe("a\nB\nc\n");
  });

  test("an @@ context line narrows where the chunk is looked for", () => {
    const original = "fn one() {\n  x\n}\nfn two() {\n  x\n}\n";
    expect(apply(original, "@@ fn two() {\n-  x\n+  y\n")).toBe("fn one() {\n  x\n}\nfn two() {\n  y\n}\n");
  });

  test("chunks apply in order, each searching on from the previous one", () => {
    expect(apply("x\nx\nx\n", "-x\n+1\n@@\n-x\n+2\n")).toBe("1\n2\nx\n");
  });

  test("a chunk with no old lines adds its lines at the end of the file", () => {
    expect(apply("a\nb\n", "@@ a\n+tail\n")).toBe("a\nb\ntail\n");
  });

  test("*** End of File anchors the chunk to the end", () => {
    expect(apply("x\nmid\nx\n", "-x\n+END\n*** End of File\n")).toBe("x\nmid\nEND\n");
  });

  test("a CRLF file keeps its endings, and added lines use them", () => {
    expect(apply("a\r\nb\r\nc\r\n", " a\n-b\n+B1\n+B2\n c\n")).toBe("a\r\nB1\r\nB2\r\nc\r\n");
  });

  test("a file's first ending is the one added lines use; a file with no final newline gains one", () => {
    expect(apply("a\nb", " a\n-b\n+B\n")).toBe("a\nB\n");
    expect(apply("a\r\nb\n", " a\n+new\n b\n")).toBe("a\r\nnew\r\nb\n");
  });

  test("a trailing blank line in the old lines stands for the final newline", () => {
    expect(apply("a\nb\n", "-b\n-\n+B\n+\n")).toBe("a\nB\n");
  });

  test("a missing blank line cannot move a replacement to an earlier section", () => {
    expect(() => apply("a\r\nb\r\nc\r\n", "-b\n-\n+B\n")).toThrow(PatchMatchError);
    expect(() => apply("a\nb\n", "-\n+oops\n")).toThrow(PatchMatchError);
    expect(() => apply("a\nb", "-b\n-\n+B\n")).toThrow(PatchMatchError);
    expect(apply("a\r\nb\r\n", "-b\n-\n+B\n")).toBe("a\r\nB\r\n");
    expect(apply("a\n\nb\n", "-\n+added\n")).toBe("a\nadded\nb\n");
  });

  test("a chunk that does not fit throws naming the file, the chunk and the lines", () => {
    const ops = parsePatch("*** Begin Patch\n*** Update File: f.txt\n a\n-nope\n+x\n*** End Patch");
    expect(() => applyChunks("a\nb\n", "/w/f.txt", update(ops).chunks)).toThrow(PatchMatchError);
    expect(() => applyChunks("a\nb\n", "/w/f.txt", update(ops).chunks)).toThrow(/chunk 1 of "\/w\/f\.txt".*\na\nnope/s);
  });

  test("a context line that is not in the file throws naming it", () => {
    const ops = parsePatch("*** Begin Patch\n*** Update File: f.txt\n@@ missing()\n-a\n+b\n*** End Patch");
    expect(() => applyChunks("a\n", "f.txt", update(ops).chunks)).toThrow('context line "missing()"');
  });

  test("the matched regions of the original are reported", () => {
    const ops = parsePatch("*** Begin Patch\n*** Update File: f.txt\n a\n-b\n+B\n*** End Patch");
    expect(applyChunks("a\nb\nc\n", "f.txt", update(ops).chunks).regions).toEqual([{ chunk: 1, at: 0, count: 2 }]);
  });
});

describe("a file stays itself", () => {
  test("a file with a final newline keeps it, and one without keeps none when its last line is left alone", () => {
    expect(apply("a\nb\n", "-a\n+A\n b\n")).toBe("A\nb\n");
    expect(apply("a\nb", "-a\n+A\n b\n")).toBe("A\nb");
    expect(apply("a\r\nb", "-a\n+A\n b\n")).toBe("A\r\nb");
  });

  test("a patch that changes the last line, or adds after it, ends the file with a newline (as Codex does)", () => {
    expect(apply("a\nb", " a\n-b\n+B\n")).toBe("a\nB\n");
    expect(apply("a\nb", "@@\n+c\n")).toBe("a\nb\nc\n");
  });

  test("a byte-order mark stays, and a patch never needs to mention it", () => {
    expect(apply("\uFEFFa\nb\n", "-a\n+A\n")).toBe("\uFEFFA\nb\n");
    expect(apply("\uFEFFa\nb\n", " a\n-b\n+B\n")).toBe("\uFEFFa\nB\n");
  });

  test("CRLF stays, and so does a file's mix of endings", () => {
    expect(apply("a\r\nb\nc\r\n", "-a\n+A\n b\n c\n")).toBe("A\r\nb\nc\r\n");
  });

  test("text that is not UTF-8 is refused plainly", () => {
    expect(decodeTextFile(new TextEncoder().encode("h\u00e9llo"), "f")).toBe("h\u00e9llo");
    expect(() => decodeTextFile(new Uint8Array([0x68, 0xe9, 0x6c]), "f.txt")).toThrow("not valid UTF-8");
    expect(() => decodeTextFile(new Uint8Array([0xff, 0xfe, 0x68, 0x00]), "f.txt")).toThrow("UTF-16");
    expect(() => decodeTextFile(new Uint8Array([0x68, 0x00, 0x69]), "f.bin")).toThrow("NUL");
    expect(decodeTextFile(new Uint8Array([0xef, 0xbb, 0xbf, 0x68]), "f")).toBe("\uFEFFh");
  });
});

describe("applyHunks", () => {
  test("is pure: the new text of an update op, or the same mismatch error the local apply gives", () => {
    const op = update(parsePatch("*** Begin Patch\n*** Update File: f.txt\n a\n-b\n+B\n*** End Patch"));
    expect(applyHunks("a\nb\n", op)).toBe("a\nB\n");
    const bad = update(parsePatch("*** Begin Patch\n*** Update File: f.txt\n a\n-nope\n+x\n*** End Patch"));
    expect(() => applyHunks("a\nb\n", bad, "/w/f.txt")).toThrow(PatchMatchError);
    expect(() => applyHunks("a\nb\n", bad, "/w/f.txt")).toThrow('chunk 1 of "/w/f.txt": these lines are not in the file:\na\nnope');
  });
});
