// A subagent's own background work ends with the subagent: it is told so when it starts the work, and what its parent
// reads about it afterwards says why it ended.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WINTER_BRAND, query } from "@waifucave/clover-agent-sdk";
import type { Provider, ProviderMessage } from "../engine.ts";
import { inMemoryProcess } from "../testing.ts";
import { ENDS_WITH_YOUR_REPLY_NOTE } from "../tools/impl/background-task-runtime.ts";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "winter-subagent-background-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

test("a subagent is told that its background agent ends with its reply, and the parent reads that this is why it stopped", async () => {
  let parent: ProviderMessage[] = [];
  let subagent: ProviderMessage[] = [];
  const agentCall = (id: string, prompt: string, background: boolean) => ({ kind: "tool_use" as const, calls: [{ id, name: "Agent", input: { description: `${id} work`, prompt, run_in_background: background } }] });
  const provider: Provider = {
    async generate({ messages }) {
      const all = JSON.stringify(messages);
      if (all.includes("ROLE-ROOT")) {
        parent = structuredClone(messages);
        return all.includes('"call-sub"') ? { kind: "text", text: "noted" } : agentCall("call-sub", "ROLE-SUB", false);
      }
      if (all.includes("ROLE-SUB")) {
        subagent = structuredClone(messages);
        return all.includes('"call-deep"') ? { kind: "text", text: "my reply" } : agentCall("call-deep", "ROLE-DEEP", true);
      }
      await Bun.sleep(5_000); // the background agent is still at work when the subagent replies
      return { kind: "text", text: "too late" };
    },
  };
  // The input stays open until the parent's model has read of the end.
  async function* prompts(): AsyncGenerator<string> {
    yield "ROLE-ROOT";
    for (let i = 0; i < 400 && !JSON.stringify(parent).includes("<task-notification>"); i++) await Bun.sleep(10);
  }
  for await (const _ of query({
    prompt: prompts(),
    options: {
      brand: WINTER_BRAND, cwd: root, model: "winter-test/scripted", settingSources: [], permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true,
      persistSession: false, env: { WINTER_HOME: root }, stderr() {},
      spawnClaudeCodeProcess: (spawn) => inMemoryProcess(spawn.args, provider, undefined, { WINTER_HOME: root, HOME: root }),
    },
  })) {}
  expect(JSON.stringify(subagent)).toContain(ENDS_WITH_YOUR_REPLY_NOTE);
  expect(JSON.stringify(parent)).not.toContain(ENDS_WITH_YOUR_REPLY_NOTE);
  expect(JSON.stringify(parent)).toContain("<result>stopped because the agent that started it finished</result>");
  expect(JSON.stringify(parent)).not.toContain("stopped by request");
}, 15_000);
