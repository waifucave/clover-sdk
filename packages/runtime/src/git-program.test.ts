// Whoever runs the agent names the `git` the runtime runs for its own questions (`gitProgram`): each of the four places that ask git starts that
// program, and without a name each starts the PATH's, as ever. Real git and real repositories in temp folders; the named program and the PATH's
// first `git` are small scripts that write down that they were started and hand over to the real one.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WINTER_BRAND } from "@waifucave/clover-agent-sdk";
import { computeGitStatus } from "./context/git-status.ts";
import { hermeticGit } from "./context/git-fixture.ts";
import { projectInstructionRoot } from "./context/winter-md.ts";
import { runEmbeddedSession } from "./embedded.ts";
import { gitProgram, setGitProgram } from "./git-program.ts";
import { Queue } from "./protocol/channel.ts";
import { hasGitRoot } from "./subagents/git-root.ts";
import { runGit } from "./tools/impl/enter-worktree.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "winter-git-program-")));
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

// (Shell scripts: there is no Windows run here to need another kind.)
describe.skipIf(process.platform === "win32")("the git the runtime runs for itself", () => {
  const real = Bun.which("git", { PATH: process.env.PATH ?? "" })!;
  /** A program that notes each start and is git otherwise. */
  function noting(name: string): { file: string; dir: string; starts(): string[] } {
    const dir = mkdtempSync(join(root, `${name}-`)), file = join(dir, "git"), log = join(dir, "starts");
    writeFileSync(file, `#!/bin/sh\necho "$*" >> '${log}'\nexec '${real}' "$@"\n`);
    chmodSync(file, 0o755);
    return { file, dir, starts: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []) };
  }
  function repository(): string {
    const dir = mkdtempSync(join(root, "repo-"));
    hermeticGit(dir, ["init", "-q", "-b", "trunk"], root, join(root, "no-hooks"));
    return dir;
  }

  const places: [string, (dir: string) => Promise<unknown>, unknown, RegExp][] = [
    ["where a project's instruction files end", async (dir) => projectInstructionRoot(dir) === dir, true, /^-C \S+ rev-parse --show-toplevel$/],
    ["the system prompt's gitStatus", async (dir) => (await computeGitStatus(dir))?.includes("Status:\n(clean)"), true, /^rev-parse --is-inside-work-tree$/],
    ["whether a folder is in a repository", (dir) => hasGitRoot(dir), true, /^rev-parse --show-toplevel$/],
    ["worktrees", async (dir) => (await runGit(["worktree", "list", "--porcelain"], dir)).ok, true, /^worktree list --porcelain$/],
  ];
  for (const [what, ask, answer, words] of places) {
    test(`${what}: the program the host names is started, and only it; without a name, the PATH's`, async () => {
      const named = noting("named"), first = noting("path"), path = process.env.PATH, one = repository(), two = repository();
      process.env.PATH = `${first.dir}:${path}`;
      try {
        const release = setGitProgram(named.file);
        try { expect(await ask(one)).toEqual(answer); } finally { release(); }
        expect(named.starts()[0]).toMatch(words);
        expect(first.starts()).toEqual([]);
        const before = named.starts().length;
        expect(gitProgram()).toBe("git");
        expect(await ask(two)).toEqual(answer);
        expect([named.starts().length, first.starts()[0]]).toEqual([before, expect.stringMatching(words)]);
      } finally { process.env.PATH = path; }
    });
  }

  /** A session of one turn with nothing to do, and how it ended. */
  async function session(config: Record<string, unknown>): Promise<{ code: number; err: string }> {
    const err: string[] = [], input = new Queue<string>();
    input.end();
    const code = await runEmbeddedSession({
      argv: ["--run", "--config-json", JSON.stringify({ brand: WINTER_BRAND, sessionId: crypto.randomUUID(), model: "winter-test/echo", ...config })],
      env: { PATH: process.env.PATH ?? "", WINTER_HOME: mkdtempSync(join(root, "home-")) }, input, write: () => {}, writeErr: (c) => err.push(c),
    });
    return { code, err: err.join("") };
  }

  test("a session's config names it, for that session alone", async () => {
    const named = noting("session");
    expect((await session({ cwd: repository(), gitProgram: named.file })).code).toBe(0);
    expect(named.starts().some((l) => l.endsWith("rev-parse --show-toplevel"))).toBe(true);
    const before = named.starts().length;
    expect(gitProgram()).toBe("git");
    expect((await session({ cwd: repository() })).code).toBe(0);
    expect(named.starts().length).toBe(before);
  });

  test("a name that isn't an absolute path ends the session before it is up, and says so", async () => {
    const { code, err } = await session({ cwd: repository(), gitProgram: "bin/git" });
    expect([code, err.includes('gitProgram must be an absolute path, not "bin/git"')]).toEqual([1, true]);
  });
});
