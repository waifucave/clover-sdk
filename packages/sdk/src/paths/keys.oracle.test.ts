// The key strings must be the ones the git-spawning version (v0.0.118) gave: they name the folders a person's
// conversations and memory live in. `oldKeys` is that version's code, copied here (this test may run git; keys.ts may
// not), and every fixture compares all three keys as strings.
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { _setKeysSeamsForTest, compatibilityKeys, type CompatibilityKeys } from "./keys.ts";
import { transcriptProjectKey } from "./project-key.ts";

// --- v0.0.118's keys.ts, verbatim in behaviour ---------------------------------------------------
function platformNormalize(p: string): string {
  return process.platform === "darwin" ? p.normalize("NFC") : p;
}
function resolveCanonical(raw: string): string {
  const resolved = resolvePath(raw);
  try {
    return platformNormalize(realpathSync(resolved));
  } catch {
    return platformNormalize(resolved);
  }
}
function runGit(args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}
function isWithin(path: string, dir: string): boolean {
  return path === dir || path.startsWith(dir.endsWith("/") ? dir : `${dir}/`);
}
function registeredWorktrees(commonDir: string): string[] {
  try {
    return runGit(["--git-dir", commonDir, "worktree", "list", "--porcelain"])
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => resolveCanonical(line.slice("worktree ".length)));
  } catch {
    return [];
  }
}
function configuredWorktree(commonDir: string): string | null {
  try {
    const raw = runGit(["--git-dir", commonDir, "config", "--get", "core.worktree"]);
    return raw.length > 0 ? resolveCanonical(isAbsolute(raw) ? raw : resolvePath(commonDir, raw)) : null;
  } catch {
    return null;
  }
}
function gitCommonRoot(resolvedCwd: string): string | null {
  let commonDir: string;
  try {
    const raw = runGit(["-C", resolvedCwd, "rev-parse", "--git-common-dir"]);
    commonDir = platformNormalize(realpathSync(isAbsolute(raw) ? raw : resolvePath(resolvedCwd, raw)));
  } catch {
    return null;
  }
  const candidate = dirname(commonDir);
  if (isWithin(resolvedCwd, candidate)) return candidate;
  if (registeredWorktrees(commonDir).some((worktree) => isWithin(resolvedCwd, worktree))) return candidate;
  const configured = configuredWorktree(commonDir);
  if (configured !== null && isWithin(resolvedCwd, configured)) return configured;
  return null;
}
function oldKeys(cwd: string): CompatibilityKeys {
  const resolvedCwd = resolveCanonical(cwd);
  const cwdKey = transcriptProjectKey(resolvedCwd);
  const commonRoot = gitCommonRoot(resolvedCwd);
  const memoryKey = commonRoot === null ? cwdKey : transcriptProjectKey(commonRoot);
  return { transcriptProjectKey: cwdKey, memoryProjectKey: memoryKey, tempProjectKey: cwdKey };
}
// ------------------------------------------------------------------------------------------------

const bases: string[] = [];
afterEach(() => {
  _setKeysSeamsForTest(undefined);
  delete process.env.GIT_DIR;
  delete process.env.GIT_WORK_TREE;
  for (const b of bases.splice(0)) rmSync(b, { recursive: true, force: true });
});

const git = (args: string[], cwd: string): string =>
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", "-c", "protocol.file.allow=always", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
function base(): string {
  const b = realpathSync(mkdtempSync(join(tmpdir(), "keys-oracle-")));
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
/** Both versions, as strings; the memo is cleared first so the new one reads the files now. */
function same(cwd: string): void {
  _setKeysSeamsForTest(undefined);
  const before = oldKeys(cwd);
  expect({ ...compatibilityKeys(cwd) }).toEqual(before);
}

describe("compatibilityKeys gives v0.0.118's key strings", () => {
  test("a plain repo and a subfolder of one", () => {
    const main = repo(join(base(), "main"));
    const sub = join(main, "a", "b");
    mkdirSync(sub, { recursive: true });
    same(main);
    same(sub);
  });

  test("a linked worktree, and a folder inside it", () => {
    const b = base();
    const main = repo(join(b, "main"));
    const wt = join(b, "wt1");
    git(["worktree", "add", "-q", "-b", "feature", wt], main);
    mkdirSync(join(wt, "x"));
    same(wt);
    same(join(wt, "x"));
  });

  test("a submodule, and a folder inside it", () => {
    const b = base();
    const inner = repo(join(b, "inner"));
    const outer = repo(join(b, "outer"));
    git(["submodule", "add", "-q", inner, "sub"], outer);
    mkdirSync(join(outer, "sub", "deep"));
    same(join(outer, "sub"));
    same(join(outer, "sub", "deep"));
    same(outer);
  });

  test("a repo opened through symlinks: to the repo, to a subfolder, and a symlinked folder inside it", () => {
    const b = base();
    const main = repo(join(b, "main"));
    mkdirSync(join(main, "sub"));
    symlinkSync(main, join(b, "link-to-repo"));
    symlinkSync(join(main, "sub"), join(b, "link-to-sub"));
    const outside = join(b, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(main, "linked-in"));
    same(join(b, "link-to-repo"));
    same(join(b, "link-to-sub"));
    same(join(main, "linked-in"));
  });

  test("a folder that isn't a repo", () => {
    const plain = join(base(), "plain");
    mkdirSync(plain);
    same(plain);
  });

  test("GIT_DIR alone, and GIT_DIR with GIT_WORK_TREE", () => {
    const b = base();
    const main = repo(join(b, "main"));
    const elsewhere = join(b, "elsewhere");
    mkdirSync(elsewhere);
    process.env.GIT_DIR = join(main, ".git");
    same(elsewhere);
    same(main);
    process.env.GIT_DIR = "../main/.git";
    same(elsewhere);
    process.env.GIT_DIR = join(main, ".git");
    process.env.GIT_WORK_TREE = elsewhere;
    same(elsewhere);
    same(main);
  });
});
