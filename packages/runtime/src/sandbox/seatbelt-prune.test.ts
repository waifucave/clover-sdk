// `pruneSeatbeltProfile`: pure text, linux-safe. Its verdicts under the real Seatbelt are the same-verdict table's (`profile-verdicts.darwin.test.ts`).
import { describe, expect, test } from "bun:test";
import { pruneSeatbeltProfile } from "./seatbelt-prune.ts";

const W = "file-write* file-write-unlink file-write-create";

describe("pruneSeatbeltProfile", () => {
  test("a filter repeated in a later rule of the same kind is left out at its earlier place; its rule goes with its line when nothing is left", () => {
    const p = `(version 1)\n(deny ${W} (subpath "/a"))\n(allow file-write* (subpath "/a/x"))\n(deny ${W} (subpath "/a"))\n`;
    expect(pruneSeatbeltProfile(p)).toBe(`(version 1)\n(allow file-write* (subpath "/a/x"))\n(deny ${W} (subpath "/a"))\n`);
  });

  test("a literal or subpath inside a later subpath of the same kind is left out; one inside an EARLIER subpath stays", () => {
    const p = `(deny ${W} (literal "/a/b/c"))\n(deny ${W} (subpath "/a/b/d"))\n(deny ${W} (subpath "/a/b"))\n(deny ${W} (subpath "/a/b/e"))\n`;
    expect(pruneSeatbeltProfile(p)).toBe(`(deny ${W} (subpath "/a/b"))\n(deny ${W} (subpath "/a/b/e"))\n`);
  });

  test("a literal on the very path of a later subpath is left out", () => {
    expect(pruneSeatbeltProfile(`(deny ${W} (literal "/a"))\n(deny ${W} (subpath "/a"))`)).toBe(`(deny ${W} (subpath "/a"))`);
  });

  test("another action, another operation list or another modifier is another kind: nothing is left out across them", () => {
    const p = [
      `(deny file-write-unlink file-write-create (literal "/a/b"))`,
      `(deny file-write-unlink (literal "/a/b"))`,
      `(allow ${W} (literal "/a/b"))`,
      `(deny ${W} (literal "/a/b") (with message "t"))`,
      `(deny ${W} (subpath "/a"))`,
    ].join("\n");
    expect(pruneSeatbeltProfile(p)).toBe(p);
  });

  test("a regex is never a container and never left out for one; only an exact repeat goes", () => {
    const p = `(deny ${W} (regex #"^/a/b(/.*)?$"))\n(deny ${W} (subpath "/a"))\n(deny ${W} (literal "/a/c"))\n(deny ${W} (regex #"^/a/c$"))`;
    expect(pruneSeatbeltProfile(p)).toBe(p);
    expect(pruneSeatbeltProfile(`(deny file-read* (regex #"^/x"))\n(deny file-read* (regex #"^/x"))`)).toBe(`(deny file-read* (regex #"^/x"))`);
  });

  test("a subpath holds only what lies below it by whole names: `/a/b` does not hold `/a/bc`", () => {
    const p = `(deny ${W} (literal "/a/bc"))\n(deny ${W} (subpath "/a/bc/d"))\n(deny ${W} (subpath "/a/b"))`;
    expect(pruneSeatbeltProfile(p)).toBe(p);
  });

  test("a container written with a trailing slash keeps the filter", () => {
    const p = `(deny ${W} (literal "/a/b"))\n(deny ${W} (subpath "/a/b/c"))\n(deny ${W} (subpath "/a/"))\n(deny ${W} (subpath "/a/b/"))`;
    expect(pruneSeatbeltProfile(p)).toBe(p);
  });

  test("letter case is compared exactly: a filter is left out only for a container spelled the same", () => {
    const p = `(deny ${W} (literal "/A/b"))\n(deny ${W} (subpath "/a"))`;
    expect(pruneSeatbeltProfile(p)).toBe(p);
  });

  test("within one rule (a union), a filter another of its filters holds is left out; the block keeps its shape", () => {
    const p = `(deny file-write-unlink file-write-create\n  (literal "/a/b")\n  (subpath "/a")\n  (literal "/c")\n  (literal "/a/b/c"))\n(allow file-write* (subpath "/a"))`;
    expect(pruneSeatbeltProfile(p)).toBe(`(deny file-write-unlink file-write-create\n  (subpath "/a")\n  (literal "/c"))\n(allow file-write* (subpath "/a"))`);
  });

  test("a require-all carve-out is kept whole, never a container nor left out for one", () => {
    const p = `(deny file-write-unlink (require-all (subpath "/a/b") (require-not (subpath "/a/b/c"))))\n(deny file-write-unlink (subpath "/a"))`;
    expect(pruneSeatbeltProfile(p)).toBe(p);
  });

  test("filters on one line keep their line; a subpath of `/` holds every absolute path", () => {
    expect(pruneSeatbeltProfile(`(deny ${W} (literal "/x") (path "/y") (literal "/z"))\n(deny ${W} (subpath "/x"))`)).toBe(`(deny ${W} (path "/y") (literal "/z"))\n(deny ${W} (subpath "/x"))`);
    expect(pruneSeatbeltProfile(`(deny file-read* (subpath "/a"))\n(deny file-read* (subpath "/"))`)).toBe(`(deny file-read* (subpath "/"))`);
  });

  test("quoted and raw strings are read as Seatbelt reads them; a text that does not read cleanly is returned as it is", () => {
    const p = `(deny ${W} (literal "/a\\"q/b"))\n(deny ${W} (subpath "/a\\"q"))`;
    expect(pruneSeatbeltProfile(p)).toBe(`(deny ${W} (subpath "/a\\"q"))`);
    const broken = `(deny ${W} (literal "/a")\n(deny ${W} (subpath "/a"))`;
    expect(pruneSeatbeltProfile(broken)).toBe(broken);
  });

  test("pruning twice changes nothing more", () => {
    const p = `(deny ${W} (subpath "/a/b"))\n(deny ${W} (literal "/a/b/c") (literal "/q"))\n(deny ${W} (subpath "/a"))\n(deny ${W} (literal "/q"))`;
    const once = pruneSeatbeltProfile(p);
    expect(once).toBe(`(deny ${W} (subpath "/a"))\n(deny ${W} (literal "/q"))`);
    expect(pruneSeatbeltProfile(once)).toBe(once);
  });
});
