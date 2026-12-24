// A hard-linked file has no real path of its own: macOS's `realpath` answers with EITHER of its names (the kernel's pick), so a read-state key or a rule match built on it was right or wrong at random.
// `resolveRealTarget` now answers such a file with the name the caller used (its folder's real path plus its own name), and every other path exactly as before.
import { describe, expect, test } from "bun:test";
import * as nodeFs from "node:fs";
import { existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveRealTarget, stableFileNameFor } from "./paths.ts";
import { spyOn } from "bun:test";
import { createSessionReadState } from "../tools/read-state.ts";

const world = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "clover-hlk-")));
  const outside = join(d, "outside"), root = join(d, "root");
  mkdirSync(outside); mkdirSync(root);
  return { d, outside, root, secret: join(outside, "secret.txt"), hard: join(root, "hard.txt") };
};

// The rows that make thousands of links count wrong answers; how long a disk takes for them is no part of it.
describe("resolveRealTarget on a file with several names", () => {
  test("each name resolves to itself, every time, on fresh links (3000 of them: the kernel's other-name answer came about once in a few hundred)", () => {
    const w = world();
    try {
      let wrong = 0;
      for (let i = 0; i < 3000; i++) {
        writeFileSync(w.secret, `n${i}`);
        rmSync(w.hard, { force: true });
        linkSync(w.secret, w.hard);
        for (let k = 0; k < 2; k++) {
          if (resolveRealTarget(w.hard) !== w.hard) wrong++;
          if (resolveRealTarget(w.secret) !== w.secret) wrong++;
        }
      }
      expect(wrong).toBe(0);
    } finally { rmSync(w.d, { recursive: true, force: true }); }
  }, 60_000);

  test("the read state's record and lookup of a hard-linked name agree (the macOS row that failed 4 times in 50)", () => {
    const w = world();
    try {
      let misses = 0;
      for (let i = 0; i < 2000; i++) {
        writeFileSync(w.secret, `n${i}`);
        rmSync(w.hard, { force: true });
        linkSync(w.secret, w.hard);
        const state = createSessionReadState({ cwd: w.root });
        state.recordRead(w.hard, { complete: true, mtimeMs: 1 });
        if (state.lookup(w.hard) === undefined) misses++;
        if (state.lookup(w.secret) !== undefined) misses++; // the other name was never read
      }
      expect(misses).toBe(0);
    } finally { rmSync(w.d, { recursive: true, force: true }); }
  }, 60_000);

  test("a symlink to a name resolves to that name (the link's text decides which); a symlinked folder above is resolved; a path that is not there, a folder and a single-name file are as before", () => {
    const w = world();
    try {
      writeFileSync(w.secret, "s");
      linkSync(w.secret, w.hard);
      symlinkSync(w.hard, join(w.root, "to-hard"));
      symlinkSync(w.secret, join(w.root, "to-secret"));
      symlinkSync(w.root, join(w.d, "root-link"));
      expect(resolveRealTarget(join(w.root, "to-hard"))).toBe(w.hard);
      expect(resolveRealTarget(join(w.root, "to-secret"))).toBe(w.secret);
      expect(resolveRealTarget(join(w.d, "root-link", "hard.txt"))).toBe(w.hard);
      expect(resolveRealTarget(join(w.d, "root-link", "to-hard"))).toBe(w.hard);
      expect(resolveRealTarget(join(w.root, "missing", "x"))).toBe(join(w.root, "missing", "x"));
      expect(resolveRealTarget(join(w.d, "root-link"))).toBe(w.root);
      writeFileSync(join(w.root, "single.txt"), "x");
      expect(resolveRealTarget(join(w.root, "single.txt"))).toBe(join(w.root, "single.txt"));
      expect(resolveRealTarget(join(w.root, "..", "root", "hard.txt"))).toBe(w.hard);
    } finally { rmSync(w.d, { recursive: true, force: true }); }
  });

  test.skipIf(process.platform === "linux")("on a volume that ignores case, a hard-linked file keeps the spelling it has on disk", () => {
    const w = world();
    try {
      writeFileSync(w.secret, "s");
      linkSync(w.secret, join(w.root, "Hard.TXT"));
      if (!existsSync(join(w.root, "hard.txt"))) return; // a case-sensitive volume: nothing to fold
      expect(resolveRealTarget(join(w.root, "hard.txt"))).toBe(join(w.root, "Hard.TXT"));
    } finally { rmSync(w.d, { recursive: true, force: true }); }
  });

  test("Linux does no directory listing and no stat to key a multiply-linked file (pnpm and uv stores resolve them all day); macOS and Windows list the folder only when the kernel named the OTHER link", () => {
    const w = world();
    const list = spyOn(nodeFs, "readdirSync");
    const stat = spyOn(nodeFs, "lstatSync");
    try {
      writeFileSync(w.secret, "s");
      linkSync(w.secret, w.hard);
      for (let i = 0; i < 50; i++) expect(stableFileNameFor("linux", w.hard, w.hard)).toBe(w.hard);
      expect(list.mock.calls.length).toBe(0);
      expect(stat.mock.calls.length).toBe(0);
      // The kernel answered with the used name (the common case): no listing on a platform that takes the steps.
      for (let i = 0; i < 50; i++) expect(stableFileNameFor("darwin", w.hard, w.hard)).toBe(w.hard);
      expect(list.mock.calls.length).toBe(0);
      // The kernel answered with the file's OTHER name: the used name's spelling on disk is looked up, once per resolution.
      expect(stableFileNameFor("darwin", w.hard, w.secret)).toBe(w.hard);
      expect(list.mock.calls.length).toBe(1);
    } finally { list.mockRestore(); stat.mockRestore(); rmSync(w.d, { recursive: true, force: true }); }
  });
});

describe("stableFileNameFor on a case-sensitive volume", () => {
  test("A.txt and a.txt are two names of one file: the name the caller used wins, not the kernel's pick", () => {
    const w = world();
    try {
      writeFileSync(join(w.root, "a.txt"), "x");
      let sensitive = true;
      try { linkSync(join(w.root, "a.txt"), join(w.root, "A.txt")); } catch { sensitive = false; }
      if (!sensitive || !existsSync(join(w.root, "A.txt")) || nodeFs.readdirSync(w.root).length !== 2) return; // a case-insensitive volume: the shortcut is right there
      expect(stableFileNameFor("darwin", join(w.root, "A.txt"), join(w.root, "a.txt"))).toBe(join(w.root, "A.txt"));
      expect(stableFileNameFor("darwin", join(w.root, "a.txt"), join(w.root, "A.txt"))).toBe(join(w.root, "a.txt"));
    } finally { rmSync(w.d, { recursive: true, force: true }); }
  });
});
