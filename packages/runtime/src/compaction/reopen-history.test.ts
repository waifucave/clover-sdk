import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resolveEngineSession } from "../store/dialect.ts";
import { buildRequestMessages } from "../context/request-layout.ts";
import { checked, wireNames } from "../provider/history-check.test-support.ts";

test("a second compaction after reopening keeps the same ordered tail, including on a fork and at a named entry", async () => {
  const home = mkdtempSync(join(tmpdir(), "winter-recompact-"));
  try {
    const sessionId = "twice";
    const open = (resume?: string, more = {}) => resolveEngineSession({
      config: { sessionId: resume ? "fresh" : sessionId, cwd: join(home, "work"), model: "fixture", winterHome: home, ...(resume ? { resume } : {}), ...more },
      resolveWinterHome: () => home, env: {},
    });
    const first = (await open()).store!;
    await first.recordUserEntry("old");
    await first.recordUserEntry("keep this prompt");
    await first.recordAssistantEntry([{ type: "tool_use", id: "c", name: "Read", input: {} }]);
    await first.recordUserEntry([{ type: "tool_result", tool_use_id: "c", content: "output" }]);
    await first.recordCompactBoundary!({ trigger: "auto", preTokens: 10, summary: "first summary", retainedCount: 3 });
    await first.recordAssistantEntry([{ type: "text", text: "done" }], { uuid: "last" });
    const live = (await open(sessionId)).initialMessages;
    expect(live.slice(1).map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect((await open(sessionId, { resumeSessionAt: "last" })).initialMessages).toEqual(live);
    for (const opts of [{ forkSession: true }, {}]) {
      const session = await open(sessionId, opts);
      expect(session.initialMessages).toEqual(live);
      await session.store!.recordCompactBoundary!({ trigger: "manual", preTokens: 20, summary: "second summary", retainedCount: 4 });
      const resumed = (await open(session.config.sessionId)).initialMessages;
      expect(resumed.slice(1)).toEqual(live.slice(1));
      expect(JSON.stringify(resumed)).not.toContain("first summary");
      for (const w of wireNames) {
        const messages = buildRequestMessages([...resumed, { role: "user", content: "continue" }]);
        await checked(w, { model: "fixture", messages });
      }
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
