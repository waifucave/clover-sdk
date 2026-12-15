// Windows' paths, through the fs and path seams (the SDK's CI has no Windows runner). A small in-memory disk answers
// as Windows does: names compared without case, `realpath` giving each folder's stored spelling with backslashes.
// v0.0.118 took the root from `realpath(git rev-parse --git-common-dir)`, so its key for a root is
// `transcriptProjectKey(<that root's realpath>)`: each row asserts the key equals that for the same root.
import { afterEach, describe, expect, test } from "bun:test";
import { win32 } from "node:path";
import type { Stats } from "node:fs";
import { _setKeysSeamsForTest, compatibilityKeys } from "./keys.ts";
import { transcriptProjectKey } from "./project-key.ts";

afterEach(() => _setKeysSeamsForTest(undefined));

type Entry = { path: string; kind: "dir" } | { path: string; kind: "file"; text: string };

/** A Windows disk: `entries` are stored spellings; a file's folders are made as needed. */
function windowsDisk(entries: Array<[string, string?]>): void {
  const byKey = new Map<string, Entry>();
  /** A folder's lookup key: resolved, lower-cased, no trailing separator except at a root. */
  const trim = (p: string): string => {
    const resolved = win32.resolve(p);
    return resolved === win32.parse(resolved).root ? resolved : resolved.replace(/\\+$/, "");
  };
  const key = (p: string): string => trim(p).toLowerCase();
  const addDir = (p: string): void => {
    const resolved = win32.resolve(p);
    if (byKey.has(key(resolved))) return;
    const parent = win32.dirname(resolved);
    if (parent !== resolved) addDir(parent);
    byKey.set(key(resolved), { path: trim(resolved), kind: "dir" });
  };
  for (const [p, text] of entries) {
    if (text === undefined) addDir(p);
    else {
      addDir(win32.dirname(p));
      byKey.set(key(p), { path: win32.resolve(p), kind: "file", text });
    }
  }
  const find = (p: string): Entry => {
    const e = byKey.get(key(p));
    if (e === undefined) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
    return e;
  };
  const stat = (e: Entry): Stats => ({ isFile: () => e.kind === "file", isDirectory: () => e.kind === "dir", dev: 1 }) as unknown as Stats;
  _setKeysSeamsForTest({
    path: win32,
    platform: "win32",
    fs: {
      statSync: (p) => stat(find(p)),
      readFileSync: (p) => {
        const e = find(p);
        if (e.kind !== "file") throw Object.assign(new Error(`EISDIR: ${p}`), { code: "EISDIR" });
        return e.text;
      },
      // Each folder's stored spelling, joined (as Windows' realpath gives the on-disk case).
      realpathSync: (p) => {
        const resolved = win32.resolve(p);
        const root = win32.parse(resolved).root;
        let out = find(root).path;
        for (const part of resolved.slice(root.length).split("\\").filter((x) => x.length > 0)) out = find(win32.join(out, part)).path;
        return out;
      },
      readdirSync: (p) => {
        const dir = key(p);
        return [...byKey.entries()].filter(([k]) => win32.dirname(k) === dir && k !== dir).map(([, e]) => win32.basename(e.path));
      },
    },
  });
}

/** A git dir's files (a valid HEAD, objects and refs). */
const gitDir = (dir: string): Array<[string, string?]> => [[`${dir}\\HEAD`, "ref: refs/heads/main\n"], [`${dir}\\objects`], [`${dir}\\refs`]];

describe("Windows paths (path.win32 through the seams)", () => {
  test("a drive letter in either case: c:\\ and C:\\ give the same key, the root's realpath", () => {
    windowsDisk([...gitDir("C:\\Work\\Main\\.git"), ["C:\\Work\\Main\\src"]]);
    const expected = transcriptProjectKey("C:\\Work\\Main");
    expect(compatibilityKeys("c:\\work\\main\\src").memoryProjectKey).toBe(expected);
    expect(compatibilityKeys("C:\\Work\\Main\\src").memoryProjectKey).toBe(expected);
    expect(compatibilityKeys("c:/work/main/src").transcriptProjectKey).toBe(transcriptProjectKey("C:\\Work\\Main\\src"));
  });

  test("a linked worktree whose .git file and worktrees/*/gitdir use forward slashes", () => {
    windowsDisk([
      ...gitDir("C:\\Work\\Main\\.git"),
      ["C:\\Work\\Main\\.git\\worktrees\\wt1\\HEAD", "ref: refs/heads/feature\n"],
      ["C:\\Work\\Main\\.git\\worktrees\\wt1\\commondir", "../..\n"],
      ["C:\\Work\\Main\\.git\\worktrees\\wt1\\gitdir", "C:/Work/wt1/.git\n"],
      ["C:\\Work\\wt1\\.git", "gitdir: C:/Work/Main/.git/worktrees/wt1\n"],
    ]);
    expect(compatibilityKeys("c:\\work\\wt1").memoryProjectKey).toBe(transcriptProjectKey("C:\\Work\\Main"));
  });

  test("a linked worktree whose .git file is relative with backslashes and whose worktrees gitdir uses backslashes", () => {
    windowsDisk([
      ...gitDir("C:\\Work\\Main\\.git"),
      ["C:\\Work\\Main\\.git\\worktrees\\wt2\\HEAD", "ref: refs/heads/other\n"],
      ["C:\\Work\\Main\\.git\\worktrees\\wt2\\commondir", "..\\..\n"],
      ["C:\\Work\\Main\\.git\\worktrees\\wt2\\gitdir", "C:\\Work\\wt2\\.git\n"],
      ["C:\\Work\\wt2\\.git", "gitdir: ..\\Main\\.git\\worktrees\\wt2\n"],
    ]);
    expect(compatibilityKeys("C:\\Work\\wt2").memoryProjectKey).toBe(transcriptProjectKey("C:\\Work\\Main"));
  });

  test("a .git file pointing at another project's git dir borrows nothing (the root must own the cwd)", () => {
    windowsDisk([...gitDir("D:\\Other\\.git"), ["C:\\Forged\\.git", "gitdir: D:/Other/.git\n"]]);
    const keys = compatibilityKeys("C:\\Forged");
    expect(keys.memoryProjectKey).toBe(keys.transcriptProjectKey);
  });

  test("a repository on a UNC share", () => {
    windowsDisk([...gitDir("\\\\Server\\Share\\Repo\\.git"), ["\\\\Server\\Share\\Repo\\docs"]]);
    expect(compatibilityKeys("\\\\server\\share\\repo\\docs").memoryProjectKey).toBe(transcriptProjectKey("\\\\Server\\Share\\Repo"));
  });

  test("a folder in no repository is its own root", () => {
    windowsDisk([["C:\\Plain\\Folder"]]);
    const keys = compatibilityKeys("C:\\Plain\\Folder");
    expect(keys.memoryProjectKey).toBe(transcriptProjectKey("C:\\Plain\\Folder"));
  });
});
