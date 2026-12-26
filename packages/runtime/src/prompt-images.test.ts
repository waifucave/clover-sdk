import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query, type PromptInput } from "@waifucave/clover-agent-sdk";
import type { ContentBlock, Provider, ProviderMessage } from "./engine.ts";
import { inMemoryProcess } from "./testing.ts";

test("query sends the first picture, restores it on resume and accepts later pictures in a text stream", async () => {
  const home = mkdtempSync(join(tmpdir(), "winter-prompts-"));
  const sessionId = randomUUID();
  const requests: ProviderMessage[][] = [];
  const provider: Provider = {
    async generate(req) {
      requests.push(structuredClone(req.messages));
      return { kind: "text", text: "done" };
    },
  };
  const run = async (prompt: PromptInput | AsyncIterable<PromptInput>, resume = false) => {
    const q = query({ prompt, options: {
      cwd: home, model: "winter-test/echo", ...(resume ? { resume: sessionId } : { sessionId }),
      spawnClaudeCodeProcess: (opts) => inMemoryProcess(opts.args, provider, undefined, { WINTER_HOME: home }),
    } });
    let results = 0;
    for await (const m of q) if (m.type === "result") results++;
    return results;
  };
  const picture = { mimeType: "image/png", data: "AQID" };
  const block: ContentBlock = { type: "image", source: { type: "base64", media_type: picture.mimeType, data: picture.data } };
  const first: ContentBlock[] = [{ type: "text", text: "Describe" }, block];
  // Session context and tool reminders can join the user message on either side.
  const pictureTurns = (messages: ProviderMessage[]) => messages.flatMap(({ role, content }) => {
    if (role !== "user" || !Array.isArray(content) || !content.some((b) => b.type === "image")) return [];
    return [content.filter((b) => b.type === "image" || (b.type === "text" && b.text === "Describe"))];
  });
  try {
    expect(await run({ text: "Describe", images: [picture] })).toBe(1);
    expect(pictureTurns(requests[0]!)).toEqual([first]);
    async function* more() {
      yield "Next";
      yield { text: "", images: [picture] };
    }
    expect(await run(more(), true)).toBe(2);
    expect(pictureTurns(requests[1]!)).toEqual([first]);
    expect(pictureTurns(requests[2]!)).toEqual([first, [block]]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
