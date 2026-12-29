// A conversation that can no longer be written to its file: the host hears of it once per streak, and the turns go on.
import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WINTER_BRAND, getSessionMessages, query } from "@waifucave/clover-agent-sdk";
import { inMemoryProcess } from "../testing.ts";

test("a failed write of the conversation is told to the host once, again after a write succeeded in between, and no turn ends for it", async () => {
  const root = fs.mkdtempSync(join(tmpdir(), "winter-unsaved-"));
  const sessionId = crypto.randomUUID();
  let full = false;
  const real = fs.writeSync as unknown as (...args: unknown[]) => number;
  const disk = spyOn(fs, "writeSync").mockImplementation(((fd: number, data: Buffer | string, ...rest: unknown[]) => {
    if (full && data.toString().includes('"parentUuid"')) throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    return real(fd, data, ...rest);
  }) as never);
  const notices: Array<Record<string, unknown>> = [];
  const answers: string[] = [];
  const turns: Array<[string, boolean]> = [["one", false], ["two", true], ["three", true], ["four", false], ["five", true]];
  let results = 0;
  async function* prompts(): AsyncGenerator<string> {
    for (const [i, [prompt, fails]] of turns.entries()) {
      full = fails;
      yield prompt;
      while (results <= i) await Bun.sleep(5);
    }
    full = false;
  }
  try {
    for await (const message of query({
      prompt: prompts(),
      options: {
        brand: WINTER_BRAND, cwd: root, model: "winter-test/echo", settingSources: [], sessionId, env: { WINTER_HOME: root },
        spawnClaudeCodeProcess: (spawn) => inMemoryProcess(spawn.args, undefined, undefined, { WINTER_HOME: root, HOME: root }),
      },
    })) {
      const m = message as unknown as Record<string, unknown>;
      if (m["subtype"] === "informational") notices.push(m);
      if (m["type"] === "result") {
        answers.push(String(m["subtype"]));
        results += 1;
      }
    }
    expect(answers).toEqual(["success", "success", "success", "success", "success"]);
    expect(notices).toHaveLength(2);
    expect(notices[0]).toMatchObject({ type: "system", level: "warning", session_id: sessionId });
    expect(notices[0]!["content"]).toMatch(/^This conversation is no longer being saved: ENOSPC: no space left on device/);
    // The file holds the turns that were written, whole and once.
    const stored = JSON.stringify(await getSessionMessages(sessionId, { winterHome: root }));
    expect(["one", "two", "three", "four", "five"].filter((p) => stored.includes(`"content":"${p}"`))).toEqual(["one", "four"]);
  } finally {
    disk.mockRestore();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 15_000);
