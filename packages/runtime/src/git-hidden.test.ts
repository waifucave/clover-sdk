// Every git the runtime starts says `windowsHide`: in a host without a console Windows otherwise makes one for each, and a session's first message waits for eight of them. (Those of its first message are asked through `program-answer.ts`.)
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

test("each start of git says `windowsHide`", () => {
  for (const file of ["subagents/git-root.ts", "tools/impl/enter-worktree.ts", "program-answer.ts"]) {
    const text = readFileSync(join(import.meta.dir, file), "utf8");
    expect(text, file).toMatch(/\b(execFile|spawn|spawnSync)\(/);
    expect(text, file).toContain("windowsHide: true");
  }
});
