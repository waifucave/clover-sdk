// What a connected MCP server says about using it, told to the model by a real engine. Servers and provider are the test's own.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContextUsage, RuntimeConfig, WinterFrame } from "@waifucave/clover-agent-sdk";
import { fakeCompactionController } from "../compaction/seam.ts";
import { createSystemPromptAssembler } from "../context/assembler.ts";
import { attachmentMessage } from "../context/attachments.ts";
import { runEngine, type EngineOptions, type ProviderMessage, type ProviderRequest, type ProviderTurn } from "../engine.ts";
import { createInMemoryChannel } from "../protocol/channel.ts";
import { registerMcpServerTools, unregisterMcpServerTools } from "../tools/registry.ts";
import "../tools/impl/index.ts";
import { cutInstructions, MCP_INSTRUCTIONS_LEAD, MCP_INSTRUCTIONS_LEFT_OUT, MCP_INSTRUCTIONS_MAX_CHARS, MCP_INSTRUCTIONS_REMOVED, MCP_INSTRUCTIONS_TOTAL_CHARS, mcpInstructionsDelta } from "./instructions.ts";
import { createFakeMcpServerStateSource, type McpServerState } from "./state.ts";
import { defaultFixtureSpec, withHttpFixture } from "./test-fixtures.ts";

const NOTES = "notesins", MAIL = "mailins";
let home: string;
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "mcp-instructions-"));
  for (const server of [NOTES, MAIL]) registerMcpServerTools(server, [{ name: "find", description: "Finds.", inputSchema: { type: "object" } }], { deferredDefault: true });
});
afterAll(() => {
  for (const server of [NOTES, MAIL]) unregisterMcpServerTools(server);
  rmSync(home, { recursive: true, force: true });
});

function session(more: Partial<RuntimeConfig>, engine: Partial<EngineOptions> = {}) {
  const requests: ProviderRequest[] = [], frames: WinterFrame[] = [];
  const { host, runtime } = createInMemoryChannel();
  const done = runEngine({
    config: { sessionId: `ins-${randomUUID()}`, cwd: home, winterHome: home, model: "winter-test/instructions", permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true, toolSearchEnabled: true, ...more } as RuntimeConfig,
    input: runtime.input, output: runtime.output,
    provider: { async generate(request: ProviderRequest) { requests.push(structuredClone({ messages: request.messages }) as ProviderRequest); return { kind: "text", text: "Done.", usage: { inputTokens: 20_000, outputTokens: 5 } } as ProviderTurn; } },
    systemPromptAssembler: createSystemPromptAssembler({ home, settings: () => ({}) }),
    providerSupportsToolSearch: true, deferrableContextShare: 100, compactionController: fakeCompactionController({ calls: [], keep: 0, summary: "So far." }), ...engine,
  } as unknown as EngineOptions);
  const reading = (async () => { for await (const f of host.input) frames.push(f); })();
  const until = async (what: () => boolean): Promise<void> => { for (let i = 0; i < 4000 && !what(); i++) await Bun.sleep(2); if (!what()) throw new Error(`never: ${what}`); };
  const results = (): number => frames.filter((f) => f.type === "data" && (f as { message: { type: string } }).message.type === "result").length;
  let n = 0;
  return {
    /** All the model reads in this turn's request. */
    turn: async (): Promise<string> => {
      const before = results();
      host.output.write({ type: "user", text: "Go on." });
      await until(() => results() > before);
      return requests.at(-1)!.messages.map((m) => (typeof m.content === "string" ? m.content : m.content.map((b) => ("text" in b ? b.text : "")).join("\n"))).join("\n");
    },
    control: async (subtype: string): Promise<{ ok: boolean; payload?: unknown }> => {
      const requestId = `r${++n}`;
      host.output.write({ type: "control_request", requestId, subtype, payload: undefined });
      const mine = () => frames.find((f) => f.type === "control_response" && f.requestId === requestId);
      await until(() => mine() !== undefined);
      return mine() as unknown as { ok: boolean; payload?: unknown };
    },
    end: async () => { host.output.write({ type: "control_request", requestId: "end", subtype: "end_input", payload: undefined }); await done; await reading; },
  };
}
const times = (text: string, what: string): number => text.split(what).length - 1;
const on = (name: string, instructions?: string) => ({ name, state: "connected" as const, toolNames: ["find"], ...(instructions !== undefined ? { instructions } : {}) });

describe("a connected MCP server's own instructions", () => {
  test("said once, under the server's name and as its words; again when one comes, changes or goes; a reconnect says nothing", async () => {
    const servers = createFakeMcpServerStateSource([on(NOTES, "Search by title first.\nThen by date.")]);
    const s = session({}, { mcpServerStateSource: servers });
    const first = await s.turn();
    expect(first).toContain(`${MCP_INSTRUCTIONS_LEAD}\n\n## The MCP server "${NOTES}", in its own words\n> Search by title first.\n> Then by date.`);
    expect(times(await s.turn(), "Search by title first.")).toBe(1);

    servers.transition(MAIL, "connected", { toolNames: ["find"], instructions: "Ask for the folder." });
    const second = await s.turn();
    expect([times(second, "Search by title first."), times(second, "> Ask for the folder.")]).toEqual([1, 1]);

    servers.transition(NOTES, "pending");
    expect(await s.turn()).not.toContain(MCP_INSTRUCTIONS_REMOVED);
    servers.transition(NOTES, "connected", { instructions: "Search by tag." });
    expect(times(await s.turn(), "> Search by tag.")).toBe(1);
    servers.transition(MAIL, "disabled");
    expect(await s.turn()).toContain(`${MCP_INSTRUCTIONS_REMOVED} ${MAIL}.`);
    await s.end();
  }, 30_000);

  test("counted under their own part, and told anew after a compaction", async () => {
    const s = session({}, { mcpServerStateSource: createFakeMcpServerStateSource([on(NOTES, "Search by title first. ".repeat(40))]) });
    await s.turn();
    const usage = async () => ((await s.control("context_usage")).payload as { usage: ContextUsage }).usage;
    const before = await usage();
    expect(before.parts.mcpInstructions).toBeGreaterThan(0);
    expect(Object.values(before.parts).reduce((a, b) => a + b, 0)).toBe(before.tokens);
    expect((await s.control("compact")).ok).toBe(true);
    expect((await usage()).parts.mcpInstructions).toBeGreaterThan(0);
    expect(times(await s.turn(), `The MCP server "${NOTES}"`)).toBe(1);
    await s.end();
  }, 30_000);

  test("none of a server this session can't use, and none at all where the host leaves them out", async () => {
    const servers = () => createFakeMcpServerStateSource([on(NOTES, "Search by title first."), on(MAIL, "Ask for the folder.")]);
    const some = session({ disallowedTools: [`mcp__${MAIL}__find`] }, { mcpServerStateSource: servers() });
    const said = await some.turn();
    expect([said.includes("Search by title first."), said.includes("Ask for the folder.")]).toEqual([true, false]);
    await some.end();
    const off = session({ mcpServerInstructions: false }, { mcpServerStateSource: servers() });
    expect(await off.turn()).not.toContain("in its own words");
    await off.end();
  }, 30_000);

  test("all together hold 32,000 characters: one with no room is named with its length, once, and is told when room comes", () => {
    const history: ProviderMessage[] = [];
    const scan = (states: McpServerState[]): string | undefined => {
      const delta = mcpInstructionsDelta(states, history, () => true);
      const message = delta === undefined ? undefined : attachmentMessage(delta);
      if (message === undefined) return undefined;
      history.push(message);
      return typeof message.content === "string" ? message.content : message.content.map((b) => ("text" in b ? b.text : "")).join("");
    };
    const text = (i: number): string => `${i} `.repeat(MCP_INSTRUCTIONS_MAX_CHARS).slice(0, 4_000).trim().padEnd(4_000, ".");
    const all = Array.from({ length: 9 }, (_, i) => on(`s${i}`, text(i)));
    const long = on("long", "x".repeat(9_000)), small = on("small", "Short.");
    expect(8 * 4_000).toBe(MCP_INSTRUCTIONS_TOTAL_CHARS);

    const first = scan([...all.slice(0, 7), long, small])!;
    // `long` is cut to 4,096, and no longer fits after seven of 4,000; the short one behind it does.
    expect([...first.matchAll(/The MCP server "(\w+)"/g)].map((m) => m[1])).toEqual(["s0", "s1", "s2", "s3", "s4", "s5", "s6", "small"]);
    expect(first).toContain(`${MCP_INSTRUCTIONS_LEFT_OUT} long (9000 characters).`);
    expect(scan([...all.slice(0, 7), long, small])).toBeUndefined();

    const room = scan([...all.slice(1, 7), long, small])!;
    expect(room).toContain('The MCP server "long"');
    expect(room).toContain(`${MCP_INSTRUCTIONS_REMOVED} s0.`);
  });

  test("the order stays as it was told, however the servers are listed later, and each request goes on from the one before", async () => {
    const states = [on(NOTES, "Search by title first."), on(MAIL, "Ask for the folder.")];
    const source = createFakeMcpServerStateSource(states);
    let turned = false;
    const s = session({}, { mcpServerStateSource: { ...source, snapshot: () => (turned ? source.snapshot().reverse() : source.snapshot()) } });
    const first = await s.turn();
    turned = true;
    const second = await s.turn(), third = await s.turn();
    expect(first.indexOf(NOTES)).toBeLessThan(first.indexOf(MAIL, first.indexOf("in its own words")));
    expect([second.startsWith(first), third.startsWith(second), times(third, "in its own words")]).toEqual([true, true, 2]);
    await s.end();
  }, 30_000);

  test("a long one is cut, and says so", () => {
    const cut = cutInstructions("a".repeat(MCP_INSTRUCTIONS_MAX_CHARS + 10));
    expect(cut).toBe(`${"a".repeat(MCP_INSTRUCTIONS_MAX_CHARS)}\n[cut at 4096 characters]`);
    expect(cutInstructions(` ${"a".repeat(MCP_INSTRUCTIONS_MAX_CHARS)} `)).toHaveLength(MCP_INSTRUCTIONS_MAX_CHARS);
  });

  test("from a real server over HTTP to the model's request", async () => {
    await withHttpFixture({ ...defaultFixtureSpec(), instructions: "Echo is for greetings only." }, async (url) => {
      const s = session({ mcpServers: { greeter: { type: "http", url: url.href } } } as Partial<RuntimeConfig>);
      let said = "";
      for (let i = 0; i < 20 && !said.includes("greetings only"); i++) said = await s.turn();
      expect(said).toContain('## The MCP server "greeter", in its own words\n> Echo is for greetings only.');
      await s.end();
    });
  }, 30_000);
});
