// The read side's create-and-remove block (`(deny file-write-unlink file-write-create` over each read-denied place and the folders holding it,
// before the write roots' re-permit) in a compact profile (`fitSeatbeltProfile`): kept where a later rule allows creating or removing (a write
// root, a Unix socket root, an entry of the per-user temp folder, `/dev`) or where the place holds a root, the temp folder or `/dev`; left out elsewhere,
// where nothing allows it and the verdict stays a refusal. The profile as drawn without `compact` keeps it whole. Paths only (no disk: none of
// them exists, so each is compared as written).
import { describe, expect, test } from "bun:test";
import { buildSeatbeltProfile, type SeatbeltProfileInput } from "./profile.ts";

const T = "/nx/var/T";
const cwd = "/nx/engine/scratch/alpha";
const root = "/nx/home/u/Projects";

/** The read side's block of a profile, or "" where it has none. */
function readBlock(input: Partial<SeatbeltProfileInput>, compact = true): string {
  const p = buildSeatbeltProfile({ cwd, writableRoots: [root], darwinUserTempDir: T, allowNetwork: false, ...input, ...(compact ? { compact: true } : {}) });
  const from = p.indexOf("(allow file-read*)\n");
  const end = p.indexOf("(allow file-write-unlink file-write-create", from);
  const start = p.indexOf("(deny file-write-unlink file-write-create", from);
  return start < 0 || start > end ? "" : p.slice(start, end);
}

describe("the read side's create-and-remove block, compact", () => {
  test("a read deny outside every root: neither the place nor the folders holding it", () => {
    expect(readBlock({ denyReadPaths: ["/nx/home/u/.ssh"] })).toBe("");
  });
  test("a read deny inside a write root: the place and the folders holding it up to the root, none above it", () => {
    const block = readBlock({ denyReadPaths: [`${root}/app/.env`] });
    expect(block).toContain(`(subpath "${root}/app/.env")`);
    expect(block).toContain(`(literal "${root}/app")`);
    expect(block).toContain(`(literal "${root}")`);
    expect(block).not.toContain('(literal "/nx/home/u")');
  });
  test("a read deny inside a root spelled with another case is kept", () => {
    expect(readBlock({ denyReadPaths: ["/nx/home/u/projects/app/.env"] })).toContain('(subpath "/nx/home/u/projects/app/.env")');
  });
  test("a read deny inside a Unix socket root is kept", () => {
    expect(readBlock({ denyReadPaths: ["/nx/sock/run/.key"], unixSocketRoots: ["/nx/sock"] })).toContain('(subpath "/nx/sock/run/.key")');
  });
  test("the per-user temp folder: an entry that is denied is kept; one holding a denied place is kept, the folders below it are not", () => {
    expect(readBlock({ denyReadPaths: [`${T}/entry`] })).toContain(`(subpath "${T}/entry")`);
    const below = readBlock({ denyReadPaths: [`${T}/held/a/b`] });
    expect(below).toContain(`(literal "${T}/held")`);
    expect(below).not.toContain(`${T}/held/a`);
    expect(below).not.toContain(`(literal "${T}")`);
  });
  test("a read deny holding the temp folder or /dev keeps its own place", () => {
    expect(readBlock({ denyReadPaths: ["/nx/var"] })).toContain('(subpath "/nx/var")');
    expect(readBlock({ denyReadPaths: ["/"] })).toContain('(subpath "/")');
  });
  test("a read deny holding a write root keeps its own place", () => {
    expect(readBlock({ denyReadPaths: ["/nx/home/u"] })).toContain('(subpath "/nx/home/u")');
    expect(readBlock({ denyReadPaths: ["/nx/home/U"] })).toContain('(subpath "/nx/home/U")');
  });
  test("a read deny holding a Unix socket root keeps its own place", () => {
    expect(readBlock({ denyReadPaths: ["/nx/sock"], unixSocketRoots: ["/nx/sock/run"] })).toContain('(subpath "/nx/sock")');
  });
  test("a read deny under /dev is kept", () => {
    expect(readBlock({ denyReadPaths: ["/dev/nx"] })).toContain('(subpath "/dev/nx")');
  });
  test("a read pattern's fixed folder: kept inside a root, left out outside every root", () => {
    expect(readBlock({ denyReadGlobFixedPrefixes: [`${root}/app`] })).toContain(`(literal "${root}/app")`);
    expect(readBlock({ denyReadGlobFixedPrefixes: ["/nx/home/u/.config"] })).toBe("");
  });
});

describe("the read side's create-and-remove block, as drawn (no compact)", () => {
  test("a read deny outside every root: the place and every folder holding it", () => {
    const block = readBlock({ denyReadPaths: ["/nx/home/u/.ssh"] }, false);
    for (const clause of ['(subpath "/nx/home/u/.ssh")', '(literal "/nx/home/u")', '(literal "/nx/home")', '(literal "/nx")']) expect(block).toContain(clause);
  });
});
