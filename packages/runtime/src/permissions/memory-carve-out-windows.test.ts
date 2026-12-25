// A project's memory folder is recognised by Windows' paths too: the rule that keeps the runtime's store closed has an opening for it, which compared paths by `/` alone,
// so on Windows every note an agent kept was refused ("Denied by permission rule"). The last row runs with the system's own paths; CI runs this file on Windows as well.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { buildBaselineDenyRules } from "../engine.ts";
import { evaluate, REAL_SPECIAL_CHECKS, NO_OPINION_HOOK_STAGE, NO_OPINION_PROMPT_STAGE, NO_OPINION_AUTO_ENGINE, type EvaluationContext } from "./evaluator.ts";
import { isMemoryCarveOut, isWorkflowScriptCarveOut } from "./protected.ts";
import { emptyRuleSet } from "./ruleset.ts";

const HOME = "C:\\Users\\me", STORE = "D:\\a\\moss\\sdk";

test("a file in a project's memory folder is recognised on Windows, in either separator and any letter case", () => {
  for (const file of ["D:\\a\\moss\\sdk\\projects\\D--a-shop\\memory\\MEMORY.md", "d:/a/MOSS/sdk/projects/D--a-shop/memory/topics/x.md"]) {
    expect(isMemoryCarveOut(file, HOME, STORE, undefined, "win32"), file).toBe(true);
  }
  expect(isMemoryCarveOut("C:\\Users\\me\\.winter\\projects\\C--Users-me-shop\\memory\\MEMORY.md", HOME, undefined, undefined, "win32")).toBe(true);
});

test("nothing else of the store is: the folder itself, a transcript, a folder of a session, another store", () => {
  for (const file of ["D:\\a\\moss\\sdk\\projects\\D--a-shop\\memory", "D:\\a\\moss\\sdk\\projects\\D--a-shop\\one.jsonl", "D:\\a\\moss\\sdk\\projects\\D--a-shop\\one\\memory\\x.md", "D:\\a\\other\\projects\\D--a-shop\\memory\\x.md"]) {
    expect(isMemoryCarveOut(file, HOME, STORE, undefined, "win32"), file).toBe(false);
  }
});

test("a workflow's kept script is recognised on Windows as well", () => {
  expect(isWorkflowScriptCarveOut("D:\\a\\moss\\sdk\\projects\\D--a-shop\\one\\workflows\\scripts\\x.js", HOME, STORE, undefined, "win32")).toBe(true);
  expect(isWorkflowScriptCarveOut("D:\\a\\moss\\sdk\\projects\\D--a-shop\\one\\x.js", HOME, STORE, undefined, "win32")).toBe(false);
});

test("a note may be written and a transcript may not, with this system's own paths", async () => {
  // No folder is made: a plain place, as Windows' own temp folder may be spelled `RUNNER~1`, which is always asked about.
  const at = process.platform === "win32" ? "C:\\moss-rows" : "/moss-rows", store = join(at, "store"), home = join(at, "someone"), cwd = join(at, "shop");
  const ctx: EvaluationContext = {
    policy: { mode: "bypassPermissions", rules: { ...emptyRuleSet(), entries: buildBaselineDenyRules(store) }, version: 1 },
    cwd, sessionRoot: cwd, home, winterHome: store, trustedWorkspace: false, sessionBypassEnabled: true,
    hookStage: NO_OPINION_HOOK_STAGE, promptStage: NO_OPINION_PROMPT_STAGE, autoEngine: NO_OPINION_AUTO_ENGINE, specialChecks: REAL_SPECIAL_CHECKS, requiresInteraction: () => false,
  };
  const write = async (file: string) => { const r = await evaluate({ toolName: "Write", input: { file_path: file, content: "x" }, toolUseId: "t" }, ctx); return r.decision === "allow" ? "allow" : `${r.decision}: ${r.message ?? r.mechanism}`; };
  expect(await write(join(store, "projects", "shop", "memory", "MEMORY.md"))).toBe("allow");
  expect(await write(join(store, "projects", "shop", "one.jsonl"))).toStartWith("deny: Denied by permission rule");
});
