// `Query.contextUsage` against a real engine, the runtime's own tools and prompt, and a provider of the test's own. No account, no network.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compactionRoom, type ContextUsage, type RuntimeConfig, type WinterFrame } from "@waifucave/clover-agent-sdk";
import { createCompactionController } from "../compaction/controller.ts";
import { fakeCompactionController } from "../compaction/seam.ts";
import { runEngine, type EngineOptions, type ProviderRequest, type ProviderTurn } from "../engine.ts";
import { createFakeMcpServerStateSource } from "../mcp/state.ts";
import { createInMemoryChannel } from "../protocol/channel.ts";
import { registerMcpServerTools, replaceExecutor, unregisterMcpServerTools } from "../tools/registry.ts";
import "../tools/impl/index.ts";
import { createSystemPromptAssembler } from "./assembler.ts";

const SERVER = "usagecard";
const LOOKUP = `mcp__${SERVER}__lookup`, OTHER = `mcp__${SERVER}__other`;
const schema = { type: "object", properties: { what: { type: "string", description: "What to look for, in a sentence or two of plain words." } } };
let home: string, cwd: string;

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "context-usage-home-"));
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "context-usage-cwd-")));
  writeFileSync(join(cwd, "WINTER.md"), `Always say please. ${"Keep it short. ".repeat(40)}`);
  registerMcpServerTools(SERVER, [{ name: "lookup", description: "Looks something up.", inputSchema: schema }, { name: "other", description: "Does something else.", inputSchema: schema }], { deferredDefault: true });
  replaceExecutor(LOOKUP, { async execute() { return { output: "found it" }; } });
});
afterAll(() => {
  unregisterMcpServerTools(SERVER);
  rmSync(home, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

/** A session: `script` answers each request; `ask` reads its context. */
function session(script: (index: number, request: ProviderRequest) => ProviderTurn | Promise<ProviderTurn>, more: Partial<RuntimeConfig> = {}, engine: Partial<EngineOptions> = {}) {
  const requests: ProviderRequest[] = [], frames: WinterFrame[] = [];
  const { host, runtime } = createInMemoryChannel();
  const config = {
    sessionId: `usage-${randomUUID()}`, cwd, winterHome: home, model: "winter-test/usage", permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true, toolSearchEnabled: true, capabilities: ["winter.mcp"],
    agents: { reviewer: { description: "Reads a change and says what is wrong with it.", prompt: "Review." } }, ...more,
  } as RuntimeConfig;
  const done = runEngine({
    config, input: runtime.input, output: runtime.output,
    provider: { async generate(request: ProviderRequest) { requests.push(request); return script(requests.length - 1, request); } },
    systemPromptAssembler: createSystemPromptAssembler({ home, settings: () => ({}) }),
    skillListing: [{ name: "tidy", description: "Tidies a folder.\nSecond line.", source: "user" }, { name: "deploy", description: "Ships it.", source: "project" }],
    mcpServerStateSource: createFakeMcpServerStateSource([{ name: SERVER, state: "connected", toolNames: [] }]),
    providerSupportsToolSearch: true, deferrableContextShare: 100, compactionController: fakeCompactionController({ calls: [], keep: 0, summary: "What happened so far." }), ...engine,
  } as unknown as EngineOptions);
  const reading = (async () => { for await (const f of host.input) frames.push(f); })();
  const until = async (what: () => boolean): Promise<void> => { for (let i = 0; i < 2000 && !what(); i++) await Bun.sleep(2); if (!what()) throw new Error(`never: ${what}`); };
  let n = 0;
  const control = async (subtype: string, payload?: unknown): Promise<{ ok: boolean; payload?: unknown }> => {
    const requestId = `r${++n}`;
    host.output.write({ type: "control_request", requestId, subtype, payload });
    const mine = () => frames.find((f) => f.type === "control_response" && f.requestId === requestId);
    await until(() => mine() !== undefined);
    return mine() as unknown as { ok: boolean; payload?: unknown };
  };
  const results = (): number => frames.filter((f) => f.type === "data" && (f as { message: { type: string } }).message.type === "result").length;
  return {
    requests, control, until,
    ask: async () => ((await control("context_usage")).payload as { usage: ContextUsage | null }).usage,
    say: (text: string) => host.output.write({ type: "user", text }),
    turn: async (text: string) => { const before = results(); host.output.write({ type: "user", text }); await until(() => results() > before); },
    end: async () => { host.output.write({ type: "control_request", requestId: "end", subtype: "end_input", payload: undefined }); await done; await reading; },
  };
}
const text = (inputTokens?: number): ProviderTurn => ({ kind: "text", text: "Done.", ...(inputTokens !== undefined ? { usage: { inputTokens, outputTokens: 10 } } : {}) }) as ProviderTurn;
const sum = (u: ContextUsage): number => Object.values(u.parts).reduce((a, b) => a + b, 0);

describe("what a session's context holds", () => {
  test("nothing before the first request; then each thing under its own part, adding up to the provider's own count; asking sends nothing", async () => {
    const s = session(() => text(40_000), { contextWindowTokens: 300_000, compactionThreshold: 0.8 });
    expect(await s.ask()).toBeNull();
    await s.turn("Hello.");
    const u = (await s.ask())!;
    expect(u).toMatchObject({ model: "winter-test/usage", window: 300_000, threshold: 0.8, tokens: 40_010, counted: 40_010, measured: true });
    expect(sum(u)).toBe(40_010);
    for (const part of ["messages", "systemPrompt", "systemTools", "memoryFiles", "skills", "agents"] as const) expect([part, u.parts[part] > 0]).toEqual([part, true]);
    // The runtime sends no server's own instructions; both of its tools are only announced.
    expect([u.parts.mcpInstructions, u.parts.mcpTools]).toEqual([0, 0]);
    expect(u.deferred.mcpTools).toBeGreaterThan(0);
    expect(u.items.deferredMcpTools.map((t) => [t.name, t.server])).toEqual([[LOOKUP, SERVER], [OTHER, SERVER]]);
    expect(u.items.memoryFiles.map((f) => f.name)).toEqual([join(cwd, "WINTER.md")]);
    expect(u.items.skills.map((x) => x.name)).toEqual(["tidy", "deploy"]);
    expect(u.items.agents.map((a) => a.name)).toContain("reviewer");
    // Items are of their part, and say nothing of what is in it.
    for (const [items, part] of [[u.items.memoryFiles, u.parts.memoryFiles], [u.items.skills, u.parts.skills], [u.items.agents, u.parts.agents]] as const) {
      expect(items.every((x) => x.tokens > 0)).toBe(true);
      expect(items.reduce((a, x) => a + x.tokens, 0)).toBeLessThanOrEqual(part);
    }
    expect(JSON.stringify(u)).not.toContain("please");
    await s.ask();
    expect(s.requests).toHaveLength(1);
    await s.end();
  }, 20_000);

  test("a deferred tool moves over to the tools once it is loaded, also in the middle of a turn", async () => {
    let go!: () => void;
    const held = new Promise<void>((r) => { go = r; });
    const s = session(async (i) => {
      if (i === 0) return { kind: "tool_use", calls: [{ id: "c1", name: "ToolSearch", input: { query: `select:${LOOKUP}` } }], usage: { inputTokens: 30_000, outputTokens: 10 } } as unknown as ProviderTurn;
      await held;
      return text(31_000);
    });
    s.say("Look it up.");
    await s.until(() => s.requests.length === 2);
    const during = (await s.ask())!;
    expect(during.items.mcpTools.map((t) => [t.name, t.server])).toEqual([[LOOKUP, SERVER]]);
    expect(during.items.deferredMcpTools.map((t) => t.name)).toEqual([OTHER]);
    // The search's answer and the tool's own words came after the count: they are in the next request.
    expect([during.parts.mcpTools > 0, during.counted, during.measured, during.tokens > 30_010, sum(during)]).toEqual([true, 30_010, false, true, during.tokens]);
    go();
    await s.until(() => s.requests.length === 2);
    await s.end();
  }, 20_000);

  test("a large tool result counts at once, not only after the next request: the number doesn't jump then", async () => {
    let go!: () => void;
    const held = new Promise<void>((r) => { go = r; });
    replaceExecutor(OTHER, { async execute() { return { output: "A line of what was found. ".repeat(8_000) }; } });
    const s = session(async (i) => {
      if (i === 0) return { kind: "tool_use", calls: [{ id: "c1", name: "ToolSearch", input: { query: `select:${OTHER}` } }], usage: { inputTokens: 20_000, outputTokens: 10 } } as unknown as ProviderTurn;
      if (i === 1) return { kind: "tool_use", calls: [{ id: "c2", name: OTHER, input: {} }], usage: { inputTokens: 20_300, outputTokens: 10 } } as unknown as ProviderTurn;
      await held;
      return text(70_000);
    });
    s.say("Look.");
    await s.until(() => s.requests.length === 3);
    const during = (await s.ask())!;
    expect([during.counted, during.measured]).toEqual([20_310, false]);
    expect(during.tokens).toBeGreaterThan(20_310 + 20_000);
    expect(during.parts.messages).toBeGreaterThan(20_000);
    expect(sum(during)).toBe(during.tokens);
    go();
    await s.end();
    expect(s.requests).toHaveLength(3);
  }, 20_000);

  test("right after a compaction it is estimated, and lower; the next request's count takes its place", async () => {
    const s = session((i) => text(i === 0 ? 60_000 : 25_000));
    await s.turn(`Read this. ${"All of it matters to me. ".repeat(4_000)}`);
    const before = (await s.ask())!;
    expect((await s.control("compact")).ok).toBe(true);
    const after = (await s.ask())!;
    expect([before.measured, after.measured, after.counted]).toEqual([true, false, 0]);
    expect(after.tokens).toBeLessThan(before.tokens);
    expect(after.parts.messages).toBeLessThan(before.parts.messages);
    expect(sum(after)).toBe(after.tokens);
    // What didn't change is counted as before.
    expect(Math.abs(after.parts.systemPrompt - before.parts.systemPrompt)).toBeLessThanOrEqual(1);
    await s.turn("Go on.");
    expect(await s.ask()).toMatchObject({ measured: true, tokens: 25_010 });
    await s.end();
  }, 20_000);

  test("a resumed session has a number before its first request, also right after a compaction, and its first turn goes on as usual", async () => {
    const s = session(() => text(9_000), {}, { initialMessages: [{ role: "user", content: "Read this. ".repeat(3_000) }, { role: "assistant", content: "It says a lot. ".repeat(2_000) }] });
    const before = (await s.ask())!;
    expect([before.measured, before.counted, before.tokens > 10_000, sum(before)]).toEqual([false, 0, true, before.tokens]);
    expect([before.parts.systemPrompt > 0, before.parts.systemTools > 0, before.items.memoryFiles.length, before.items.deferredMcpTools.length]).toEqual([true, true, 1, 2]);
    expect((await s.control("compact")).ok).toBe(true);
    const after = (await s.ask())!;
    expect([after.measured, after.tokens < before.tokens, after.parts.messages < before.parts.messages, sum(after)]).toEqual([false, true, true, after.tokens]);
    expect(s.requests).toHaveLength(0);
    await s.turn("Go on.");
    expect(await s.ask()).toMatchObject({ measured: true, tokens: 9_010 });
    await s.end();
  }, 20_000);

  test("a conversation that is short already is told apart from a compaction that failed", async () => {
    const short = session(() => text(100), {}, { compactionController: createCompactionController() });
    await short.turn("Hello.");
    expect(await short.control("compact")).toMatchObject({ ok: false, error: { code: "nothing_to_compact" } });
    await short.end();
    const broken = session(() => text(100), {}, { compactionController: { shouldCompact: () => false, compact: async () => { throw new Error("no summary came"); } } as unknown as NonNullable<EngineOptions["compactionController"]> });
    await broken.turn("Hello.");
    expect(await broken.control("compact")).toMatchObject({ ok: false, error: { code: "compaction_failed" } });
    await broken.end();
  }, 20_000);

  test("a provider that counts nothing leaves it an estimate", async () => {
    const s = session(() => text());
    await s.turn("Hello.");
    const u = (await s.ask())!;
    expect([u.measured, u.tokens > 0, sum(u) === u.tokens]).toEqual([false, true, true]);
    await s.end();
  }, 20_000);
});

test("the room above the point where a conversation is made short: 33,000 tokens, and a sixth of a smaller one", () => {
  expect([1_000_000, 700_000, 200_000, 128_000, 32_000, 8_192].map(compactionRoom)).toEqual([33_000, 33_000, 33_000, 21_334, 5_334, 1_366]);
});
