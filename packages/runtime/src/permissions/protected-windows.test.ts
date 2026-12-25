// The protected folders and files are recognised by Windows' paths as by the Mac's: paths were compared by `/` alone, so there `.git\\config` was an ordinary file.
// The last row runs with the system's own paths; CI runs this file on Windows as well.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { evaluate, REAL_SPECIAL_CHECKS, NO_OPINION_HOOK_STAGE, NO_OPINION_PROMPT_STAGE, NO_OPINION_AUTO_ENGINE, type EvaluationContext } from "./evaluator.ts";
import { isCarvableOutputsDir, isProtectedWrite } from "./protected.ts";
import { emptyRuleSet } from "./ruleset.ts";

const HOME = "C:\\Users\\me", CWD = "D:\\work\\shop", STORE = "D:\\moss\\sdk";
const ctx = { cwd: CWD, home: HOME, winterHome: "D:\\moss\\run", storeHome: STORE, platform: "win32" as const };

test("Windows: a write into a protected folder, to a protected file or into the runtime's own homes is recognised, in either separator and any letter case", () => {
  for (const file of [".git\\config", ".git/hooks/pre-commit", "vendor\\lib\\.GIT\\config", "D:\\work\\shop\\.config\\git\\config", ".winter\\settings.json", "C:\\Users\\me\\.bashrc", "d:\\MOSS\\sdk\\settings.json", "D:/moss/run/settings.json"]) {
    expect(isProtectedWrite(file, ctx), file).toBe(true);
  }
});

test("Windows: an ordinary file beside them is not, nor a project's memory, nor what a session is told to deliver", () => {
  const outputsDir = "D:\\moss\\run\\outputs\\one";
  expect(isCarvableOutputsDir(outputsDir, HOME, ctx.winterHome, undefined, "win32")).toBe(true);
  for (const file of ["src\\cart.ts", "git\\config", ".github\\notes.md", ".winter\\worktrees\\one\\src\\cart.ts", "C:\\Users\\me\\notes.md", "D:\\moss\\sdk\\projects\\D--work-shop\\memory\\MEMORY.md", "D:\\moss\\run\\outputs\\one\\report.pdf"]) {
    expect(isProtectedWrite(file, { ...ctx, outputsDirs: [outputsDir] }), file).toBe(false);
  }
  expect(isProtectedWrite("D:\\moss\\run\\outputs\\one\\.git\\config", { ...ctx, outputsDirs: [outputsDir] })).toBe(true);
});

test("where edits are accepted, a file of the project is written and one in `.git` is asked about, with this system's own paths", async () => {
  // No folder is made, and nobody is there to answer: what would be asked is refused.
  const at = process.platform === "win32" ? "C:\\moss-rows" : "/moss-rows", cwd = join(at, "shop");
  const session: EvaluationContext = {
    policy: { mode: "acceptEdits", rules: emptyRuleSet(), version: 1 }, cwd, sessionRoot: cwd, home: join(at, "someone"), trustedWorkspace: false, sessionBypassEnabled: false,
    hookStage: NO_OPINION_HOOK_STAGE, promptStage: NO_OPINION_PROMPT_STAGE, autoEngine: NO_OPINION_AUTO_ENGINE, specialChecks: REAL_SPECIAL_CHECKS, requiresInteraction: () => false,
  };
  const write = async (file: string) => (await evaluate({ toolName: "Write", input: { file_path: file, content: "x" }, toolUseId: "t" }, session)).decision;
  expect(await write(join(cwd, "src", "cart.ts"))).toBe("allow");
  expect(await write(join(cwd, ".git", "config"))).toBe("deny");
});
