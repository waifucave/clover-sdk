// The memory key's git root is read from git's own files, never by running git: the same answers as
// `git rev-parse --git-common-dir` (real git builds the fixtures and is the reference), no child process, and a
// short memo so the calls of one start read the disk once.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { _setKeysSeamsForTest, compatibilityKeys, gitDiscover, parseGitConfig } from "./keys.ts";
import { transcriptProjectKey } from "./project-key.ts";

const bases: string[] = [];
const savedEnv = { ...process.env };
afterEach(() => {
  _setKeysSeamsForTest(undefined);
  for (const k of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_CEILING_DIRECTORIES", "GIT_DISCOVERY_ACROSS_FILESYSTEM", "GIT_WORK_TREE"]) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  for (const b of bases.splice(0)) rmSync(b, { recursive: true, force: true });
});

const gitEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env };
  for (const k of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[k];
  return env;
};
const git = (args: string[], cwd: string): string =>
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", "-c", "protocol.file.allow=always", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: gitEnv() }).trim();

function base(): string {
  const b = realpathSync(mkdtempSync(join(tmpdir(), "keys-nospawn-")));
  bases.push(b);
  return b;
}
function repo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  git(["init", "-q", "-b", "main"], dir);
  writeFileSync(join(dir, "f.txt"), "hi");
  git(["add", "f.txt"], dir);
  git(["commit", "-q", "-m", "init"], dir);
  return dir;
}
/** What real git says the common dir's folder is, or null outside a repository. */
function gitCommonParent(cwd: string): string | null {
  try {
    const raw = git(["rev-parse", "--git-common-dir"], cwd);
    return dirname(realpathSync(isAbsolute(raw) ? raw : resolve(cwd, raw)));
  } catch {
    return null;
  }
}
const memoryRoot = (cwd: string): string => compatibilityKeys(cwd).memoryProjectKey;

describe("the git root from git's own files", () => {
  test("an ordinary checkout and a folder inside it: the repo root, as git says", () => {
    const main = repo(join(base(), "main"));
    const deep = join(main, "a", "b");
    mkdirSync(deep, { recursive: true });
    expect(gitCommonParent(deep)).toBe(main);
    expect(memoryRoot(main)).toBe(transcriptProjectKey(main));
    expect(memoryRoot(deep)).toBe(transcriptProjectKey(main));
  });

  test("a linked worktree (git worktree add): the main repo's root", () => {
    const b = base();
    const main = repo(join(b, "main"));
    const wt = join(b, "wt1");
    git(["worktree", "add", "-q", "-b", "feature", wt], main);
    expect(gitCommonParent(wt)).toBe(main);
    expect(memoryRoot(wt)).toBe(transcriptProjectKey(main));
  });

  test("a submodule: its own checkout (core.worktree)", () => {
    const b = base();
    const inner = repo(join(b, "inner"));
    const outer = repo(join(b, "outer"));
    git(["submodule", "add", "-q", inner, "sub"], outer);
    const checkout = join(outer, "sub");
    expect(git(["--git-dir", join(outer, ".git", "modules", "sub"), "config", "--get", "core.worktree"], outer).length).toBeGreaterThan(0);
    expect(memoryRoot(checkout)).toBe(transcriptProjectKey(checkout));
  });

  test("a folder in no repository is its own root", () => {
    const plain = join(base(), "plain");
    mkdirSync(plain);
    expect(gitCommonParent(plain)).toBe(null);
    expect(memoryRoot(plain)).toBe(transcriptProjectKey(plain));
  });

  test("a `.git` file with a relative gitdir is read relative to its own folder", () => {
    const b = base();
    const main = repo(join(b, "main"));
    const wt = join(b, "wt1");
    git(["worktree", "add", "-q", "-b", "feature", wt], main);
    writeFileSync(join(wt, ".git"), "gitdir: ../main/.git/worktrees/wt1\n");
    expect(gitCommonParent(wt)).toBe(main);
    expect(memoryRoot(wt)).toBe(transcriptProjectKey(main));
  });

  test("GIT_CEILING_DIRECTORIES stops the walk: a folder below the ceiling finds no repository above it", () => {
    const main = repo(join(base(), "main"));
    const sub = join(main, "sub");
    mkdirSync(sub);
    process.env.GIT_CEILING_DIRECTORIES = main;
    expect(gitCommonParent(sub)).toBe(null);
    expect(memoryRoot(sub)).toBe(transcriptProjectKey(sub));
    // The ceiling's own folder is still found from the folder itself.
    expect(memoryRoot(main)).toBe(transcriptProjectKey(main));
  });
});

describe("the memo", () => {
  test("a second call returns the same object without touching the disk; after the memo's time it reads again", () => {
    const main = repo(join(base(), "main"));
    let reads = 0;
    let clock = 1_000;
    const counting = {
      statSync: (p: string) => (reads++, statSync(p)),
      readFileSync: (p: string, e: "utf8") => (reads++, readFileSync(p, e)),
      realpathSync: (p: string) => (reads++, realpathSync(p)),
      readdirSync: (p: string) => (reads++, readdirSync(p)),
    };
    _setKeysSeamsForTest({ fs: counting, now: () => clock });
    const first = compatibilityKeys(main);
    const afterFirst = reads;
    expect(afterFirst).toBeGreaterThan(0);
    const second = compatibilityKeys(main);
    expect(second).toBe(first);
    expect(reads).toBe(afterFirst);
    clock += 60_000;
    const third = compatibilityKeys(main);
    expect(reads).toBeGreaterThan(afterFirst);
    expect(third).toEqual(first);
  });
});

describe("no process is started", () => {
  test("computing the keys of a repository, a worktree and a plain folder spawns nothing", () => {
    const b = base();
    const main = repo(join(b, "main"));
    const wt = join(b, "wt1");
    git(["worktree", "add", "-q", "-b", "feature", wt], main);
    const plain = join(b, "plain");
    mkdirSync(plain);
    _setKeysSeamsForTest(undefined);
    // The CommonJS face of node:child_process (its methods are writable there) and Bun's own spawners.
    const childProcess = require("node:child_process") as Record<string, (...args: unknown[]) => unknown>;
    const spies: Array<ReturnType<typeof spyOn>> = [];
    for (const name of ["execFileSync", "execSync", "spawnSync", "spawn", "execFile", "exec"]) spies.push(spyOn(childProcess, name));
    for (const name of ["spawn", "spawnSync"] as const) {
      try {
        spies.push(spyOn(Bun, name));
      } catch {
        /* a runtime that won't let Bun's spawners be wrapped: the source check below still holds */
      }
    }
    try {
      compatibilityKeys(main);
      compatibilityKeys(wt);
      compatibilityKeys(plain);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    const source = readFileSync(join(import.meta.dir, "keys.ts"), "utf8");
    expect(source).not.toContain("child_process");
    expect(source).not.toContain("Bun.spawn");
  });
});

describe("git config values", () => {
  test("the [core] worktree key: quoting, escapes, comments, case and the last value", () => {
    const config = ['[Core]', '\tworktree = ../first', '[core "sub"]', "\tworktree = /not/this", "[core]", '\tWorkTree = "../a b\\\\c" ; a comment', "[other]", "\tworktree = /nor/this"].join("\n");
    expect(parseGitConfig(config).get("core.worktree")).toBe("../a b\\c");
  });
});

describe("gitDiscover (exported from the sdk)", () => {
  const toplevel = (cwd: string): string | null => {
    try {
      return realpathSync(git(["rev-parse", "--show-toplevel"], cwd));
    } catch {
      return null;
    }
  };

  test("a checkout, a folder in it, a linked worktree, a submodule and a --separate-git-dir checkout: what git says", () => {
    const b = base();
    const main = repo(join(b, "main"));
    const deep = join(main, "a");
    mkdirSync(deep);
    const wt = join(b, "wt1");
    git(["worktree", "add", "-q", "-b", "feature", wt], main);
    const inner = repo(join(b, "inner"));
    const outer = repo(join(b, "outer"));
    git(["submodule", "add", "-q", inner, "sub"], outer);
    const checkout = join(outer, "sub");
    const separate = join(b, "separate");
    git(["init", "-q", "-b", "main", "--separate-git-dir", join(b, "store.git"), separate], b);

    expect(gitDiscover(main)).toEqual({ gitDir: join(main, ".git"), commonDir: join(main, ".git"), worktreeRoot: main });
    expect(gitDiscover(deep)).toEqual({ gitDir: join(main, ".git"), commonDir: join(main, ".git"), worktreeRoot: main });
    expect(gitDiscover(wt)).toEqual({ gitDir: join(main, ".git", "worktrees", "wt1"), commonDir: join(main, ".git"), worktreeRoot: wt });
    expect(gitDiscover(checkout)).toEqual({ gitDir: join(outer, ".git", "modules", "sub"), commonDir: join(outer, ".git", "modules", "sub"), worktreeRoot: checkout });
    expect(gitDiscover(separate)).toEqual({ gitDir: join(b, "store.git"), commonDir: join(b, "store.git"), worktreeRoot: separate });
    for (const dir of [main, deep, wt, checkout, separate]) expect(gitDiscover(dir)?.worktreeRoot).toBe(toplevel(dir));
  });

  test("outside a repository, null; inside a git dir there is no checkout", () => {
    const b = base();
    const plain = join(b, "plain");
    mkdirSync(plain);
    expect(gitDiscover(plain)).toBe(null);
    const main = repo(join(b, "main"));
    expect(gitDiscover(join(main, ".git"))).toEqual({ gitDir: join(main, ".git"), commonDir: join(main, ".git"), worktreeRoot: null });
  });

  test("the sdk's barrel exports it", () => {
    expect(readFileSync(join(import.meta.dir, "..", "index.ts"), "utf8")).toMatch(/export \{[^}]*\bgitDiscover\b[^}]*\} from "\.\/paths\/keys\.ts"/);
  });

  test("the memo returns the same object, and compatibilityKeys is unchanged by it", () => {
    const main = repo(join(base(), "main"));
    const first = gitDiscover(main);
    expect(gitDiscover(main)).toBe(first);
    expect(compatibilityKeys(main).memoryProjectKey).toBe(transcriptProjectKey(main));
  });
});

describe("the memo's clock", () => {
  test("a clock stepped back does not stretch an entry's life: the next call reads the disk again", () => {
    const main = repo(join(base(), "main"));
    let reads = 0;
    let clock = 10_000_000;
    const counting = {
      statSync: (p: string) => (reads++, statSync(p)),
      readFileSync: (p: string, e: "utf8") => (reads++, readFileSync(p, e)),
      realpathSync: (p: string) => (reads++, realpathSync(p)),
      readdirSync: (p: string) => (reads++, readdirSync(p)),
    };
    _setKeysSeamsForTest({ fs: counting, now: () => clock });
    compatibilityKeys(main);
    gitDiscover(main);
    const afterFirst = reads;
    clock -= 3_600_000; // an hour's step back
    compatibilityKeys(main);
    const afterKeys = reads;
    expect(afterKeys).toBeGreaterThan(afterFirst);
    gitDiscover(main);
    expect(reads).toBeGreaterThan(afterKeys);
  });
});

describe("the git variables, against real git", () => {
  /** Real git with these variables set (and every other GIT_* discovery variable cleared). */
  const gitWith = (vars: Record<string, string>, args: string[], cwd: string): string | null => {
    try {
      return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...gitEnv(), ...vars } }).trim();
    } catch {
      return null;
    }
  };
  const real = (raw: string | null, cwd: string): string | null => (raw === null ? null : realpathSync(isAbsolute(raw) ? raw : resolve(cwd, raw)));
  const withVars = <T,>(vars: Record<string, string>, fn: () => T): T => {
    for (const [k, v] of Object.entries(vars)) process.env[k] = v;
    try {
      return fn();
    } finally {
      for (const k of Object.keys(vars)) delete process.env[k];
    }
  };
  const compare = (vars: Record<string, string>, cwd: string): void => {
    const ours = withVars(vars, () => gitDiscover(cwd));
    expect(ours?.commonDir ?? null).toBe(real(gitWith(vars, ["rev-parse", "--git-common-dir"], cwd), cwd));
    expect(ours?.gitDir ?? null).toBe(real(gitWith(vars, ["rev-parse", "--git-dir"], cwd), cwd));
    expect(ours?.worktreeRoot ?? null).toBe(real(gitWith(vars, ["rev-parse", "--show-toplevel"], cwd), cwd));
  };

  test("GIT_DIR, absolute and relative, from a folder outside the repository", () => {
    const b = base();
    const main = repo(join(b, "main"));
    const elsewhere = join(b, "elsewhere");
    mkdirSync(elsewhere);
    compare({ GIT_DIR: join(main, ".git") }, elsewhere);
    compare({ GIT_DIR: "../main/.git" }, elsewhere);
    expect(withVars({ GIT_DIR: "../main/.git" }, () => gitDiscover(elsewhere))?.commonDir).toBe(join(main, ".git"));
  });

  test("GIT_DIR with GIT_WORK_TREE", () => {
    const b = base();
    const main = repo(join(b, "main"));
    const tree = join(b, "tree");
    mkdirSync(tree);
    compare({ GIT_DIR: join(main, ".git"), GIT_WORK_TREE: tree }, tree);
    expect(withVars({ GIT_DIR: join(main, ".git"), GIT_WORK_TREE: tree }, () => gitDiscover(tree))?.worktreeRoot).toBe(tree);
  });

  test("GIT_COMMON_DIR overrides the common dir", () => {
    const b = base();
    const main = repo(join(b, "main"));
    const other = repo(join(b, "other"));
    compare({ GIT_COMMON_DIR: join(other, ".git") }, main);
    expect(withVars({ GIT_COMMON_DIR: join(other, ".git") }, () => gitDiscover(main))?.commonDir).toBe(join(other, ".git"));
  });

  test("a device change stops the walk unless GIT_DISCOVERY_ACROSS_FILESYSTEM (a mount made through the fs seam)", () => {
    const main = repo(join(base(), "main"));
    const mounted = join(main, "mnt");
    mkdirSync(mounted);
    const otherDevice = (st: Stats): Stats => Object.assign(Object.create(Object.getPrototypeOf(st)) as Stats, st, { dev: st.dev + 1 });
    _setKeysSeamsForTest({
      fs: {
        statSync: (p: string) => (p === mounted ? otherDevice(statSync(p)) : statSync(p)),
        readFileSync: (p: string, e: "utf8") => readFileSync(p, e),
        realpathSync: (p: string) => realpathSync(p),
        readdirSync: (p: string) => readdirSync(p),
      },
    });
    expect(gitDiscover(mounted)).toBe(null);
    expect(withVars({ GIT_DISCOVERY_ACROSS_FILESYSTEM: "1" }, () => gitDiscover(mounted))?.worktreeRoot).toBe(main);
  });
});

describe("a linked worktree and the main repo's core.worktree", () => {
  test("git ignores the main repo's core.worktree in a linked worktree, and so does gitDiscover", () => {
    const b = base();
    const main = repo(join(b, "main"));
    const wt = join(b, "wt1");
    git(["worktree", "add", "-q", "-b", "feature", wt], main);
    const elsewhere = join(b, "elsewhere");
    mkdirSync(elsewhere);
    git(["config", "core.worktree", elsewhere], main);
    expect(realpathSync(git(["rev-parse", "--show-toplevel"], wt))).toBe(wt);
    expect(gitDiscover(wt)?.worktreeRoot).toBe(wt);
  });
});
