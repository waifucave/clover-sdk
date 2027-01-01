// Claude on Amazon Bedrock through InvokeModel, END TO END: the real engine, session wiring, store and adapters against a
// loopback endpoint that answers as AWS does (event stream, Messages events on InvokeModel, Converse's own on Converse).
//   - a tool that appears, one that goes, and a changed effort leave the cached beginning alone;
//   - a conversation that began on Converse goes on through InvokeModel;
//   - one that changes its provider half-way, to Anthropic's own API and to OpenAI and back, goes on too.
// Documentation: packages/provider-runtime/src/adapters/bedrock/invoke-model.ts.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "bun";
import type { RuntimeConfig, WinterFrame } from "@waifucave/clover-agent-sdk";
import { loadCatalog, type WinterCatalog, type WinterModelDescriptor } from "@waifucave/clover-provider-catalog";
import { createMemoryCredentialStore } from "@waifucave/clover-provider-runtime";
import { concatFrames, converseStreamEvent, invokeModelTurn, type InvokeModelBlock } from "@waifucave/clover-provider-runtime/testing";
import { createInMemoryChannel } from "../protocol/channel.ts";
import { runEngine, type EngineOptions } from "../engine.ts";
import { resolveEngineSession } from "../store/dialect.ts";
import { buildSessionProvider, loadResumedChain } from "./session-provider.ts";
import { describeCatalogModel } from "../production-wiring.ts";
import { registerMcpServerTools, replaceExecutor, unregisterMcpServerTools } from "../tools/registry.ts";
import { createFakeMcpServerStateSource } from "../mcp/state.ts";
import { fakeAnthropicProvider, startAnthropicFake } from "./anthropic-fake.test-support.ts";
import { fakeResponsesProvider, startResponsesFake } from "./responses-fake.test-support.ts";
import { checkBody } from "./history-check.test-support.ts";
import "../tools/impl/index.ts";

const BEDROCK = "bedrock/global.anthropic.claude-opus-5-5";
const CLAUDE = "anthropic/claude-opus-5-5";
const GPT = "openai/gpt-6-sol";
const FIRST = "bdrkfirst";
const LATE = "bdrklate";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

interface Asked {
  converse: boolean;
  body: Record<string, any>;
  text: string;
}

const converseFrames = (blocks: InvokeModelBlock[], stop: string): Uint8Array[] => [
  converseStreamEvent("messageStart", { role: "assistant" }),
  ...blocks.flatMap((block, contentBlockIndex) => [
    ...(block.type === "tool_use" ? [converseStreamEvent("contentBlockStart", { contentBlockIndex, start: { toolUse: { toolUseId: block.id, name: block.name } } })] : []),
    ...(block.type === "text"
      ? [converseStreamEvent("contentBlockDelta", { contentBlockIndex, delta: { text: block.text } })]
      : block.type === "thinking"
        ? [converseStreamEvent("contentBlockDelta", { contentBlockIndex, delta: { reasoningContent: { text: block.thinking } } }), converseStreamEvent("contentBlockDelta", { contentBlockIndex, delta: { reasoningContent: { signature: block.signature } } })]
        : [converseStreamEvent("contentBlockDelta", { contentBlockIndex, delta: { toolUse: { input: JSON.stringify(block.input) } } })]),
    converseStreamEvent("contentBlockStop", { contentBlockIndex }),
  ]),
  converseStreamEvent("messageStop", { stopReason: stop }),
  converseStreamEvent("metadata", { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }),
];

/** Answers a turn with thinking and text; one that says "use the tool" calls it first. */
function startBedrock(): { url: string; asked: Asked[] } {
  const asked: Asked[] = [];
  const server = serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const text = await req.text();
      const converse = new URL(req.url).pathname.endsWith("/converse-stream");
      const body = JSON.parse(text) as Record<string, any>;
      asked.push({ converse, body, text });
      const n = asked.length;
      const last = JSON.stringify(body["messages"].findLast((m: { role: string }) => m.role === "user"));
      const calls = last.includes("use the tool") && !/tool_?result/i.test(last);
      const blocks: InvokeModelBlock[] = [{ type: "thinking", thinking: `thought ${n}`, signature: `SIG-${n}` }, { type: "text", text: `bedrock ${n}` }, ...(calls ? [{ type: "tool_use" as const, id: `call_${n}`, name: `mcp__${FIRST}__alpha`, input: {} }] : [])];
      const stop = calls ? "tool_use" : "end_turn";
      return new Response(concatFrames(converse ? converseFrames(blocks, stop) : invokeModelTurn(blocks, stop)) as Uint8Array<ArrayBuffer>, { headers: { "content-type": "application/vnd.amazon.eventstream" } });
    },
  });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, asked };
}

/** The row as it was before: nothing on it that only InvokeModel takes, so the turn goes through Converse. */
function onConverse(row: WinterModelDescriptor): WinterModelDescriptor {
  const { deferredToolLoading: _tools, midConversationSystem: _system, midConversationToolChanges: _changes, ...rest } = row;
  const { perMessageEffort: _effort, blockBinding: _binding, ...reasoning } = row.reasoning!;
  return { ...rest, reasoning };
}

type Step = { user: string } | { effort: string } | { act: () => void };

async function fixture() {
  const bedrock = startBedrock();
  const claude = await startAnthropicFake(() => ({ blocks: [{ type: "thinking", thinking: "claude thought", signature: "SIG-CLAUDE" }, { type: "text", text: "claude here" }], stopReason: "end_turn" }));
  const gpt = await startResponsesFake(() => ({ items: [{ type: "reasoning", encrypted: "ENC-GPT", summary: ["gpt summary"] }, { type: "text", text: "gpt here" }] }));
  const home = mkdtempSync(join(tmpdir(), "winter-bdrk-home-"));
  const cwd = mkdtempSync(join(tmpdir(), "winter-bdrk-cwd-"));
  const compiled = loadCatalog();
  const catalog: WinterCatalog = {
    ...compiled,
    providers: [compiled.providers.find((p) => p.id === "bedrock")!, fakeAnthropicProvider(claude.url), fakeResponsesProvider("openai", gpt.url)],
    models: compiled.models.filter((m) => [BEDROCK, CLAUDE, GPT].includes(m.key)),
    families: [],
  };
  registerMcpServerTools(FIRST, [{ name: "alpha", description: "Alpha.", inputSchema: { type: "object" } }], { deferredDefault: false });
  replaceExecutor(`mcp__${FIRST}__alpha`, { async execute() { return { output: "alpha says 42" }; } });
  cleanups.push(async () => {
    unregisterMcpServerTools(FIRST);
    unregisterMcpServerTools(LATE);
    await claude.close();
    await gpt.close();
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });
  const authRef = { kind: "keychain", account: "bedrock:test" } as const;
  const credentials = createMemoryCredentialStore([[authRef, { kind: "aws", accessKeyId: "test-access-key-id", secretAccessKey: "test-secret-access-key" }]]);
  let started = false;

  /** One run of the session: the first starts it, each later one resumes it from disk. */
  async function run(model: string, steps: Step[], over: { catalog?: WinterCatalog; effort?: string } = {}): Promise<boolean[]> {
    const used = over.catalog ?? catalog;
    const provider =
      model === BEDROCK
        ? { providerId: "bedrock", authRef, connection: { baseUrl: bedrock.url, local: true, region: "us-east-1" } }
        : { providerId: model === CLAUDE ? "anthropic" : "openai", authRef: { kind: "inline", value: "fixture" }, connection: { baseUrl: model === CLAUDE ? claude.url : gpt.url, local: true } };
    const base = { sessionId: "bdrk", cwd, model, effort: over.effort ?? "high", winterHome: home, provider, permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true, toolSearchEnabled: true, capabilities: ["winter.mcp"], ...(started ? { resume: "bdrk" } : {}) } as unknown as RuntimeConfig;
    started = true;
    const resolved = await resolveEngineSession({ config: base, resolveWinterHome: () => home, env: {} });
    const chain = await loadResumedChain(resolved.store, resolved.initialMessages);
    const wiring = buildSessionProvider({ config: resolved.config, env: {}, catalog: used, credentials, chain: () => chain });
    const identity = wiring.identity!;
    const { host, runtime } = createInMemoryChannel();
    const done = runEngine({
      config: resolved.config,
      input: runtime.input,
      output: runtime.output,
      provider: wiring.provider,
      providerIdentity: { providerId: identity.providerId, modelKey: identity.modelKey, family: used.providers.find((p) => p.id === identity.providerId)!.family, ...(identity.continuationDomain !== undefined ? { continuationDomain: identity.continuationDomain } : {}) },
      describeModel: (m: string, providerId?: string) => describeCatalogModel(used, m, providerId),
      mcpServerStateSource: createFakeMcpServerStateSource([FIRST, LATE].map((name) => ({ name, state: "connected" as const, toolNames: [] }))),
      providerSupportsToolSearch: true,
      deferrableContextShare: 100,
      ...(resolved.store !== undefined ? { store: resolved.store } : {}),
      ...(resolved.initialMessages.length > 0 ? { initialMessages: resolved.initialMessages } : {}),
    } as EngineOptions);
    const frames: WinterFrame[] = [];
    const reader = (async () => {
      for await (const f of host.input) frames.push(f);
    })();
    const results = (): Array<{ is_error: boolean }> => frames.flatMap((f) => (f.type === "data" && (f as { message: { type: string } }).message.type === "result" ? [(f as unknown as { message: { is_error: boolean } }).message] : []));
    let users = 0;
    let controls = 0;
    for (const step of steps) {
      if ("act" in step) step.act();
      else if ("effort" in step) {
        const requestId = `e${++controls}`;
        host.output.write({ type: "control_request", requestId, subtype: "set_effort", payload: { effort: step.effort } });
        for (let n = 0; n < 2000 && !frames.some((f) => f.type === "control_response" && (f as { requestId: string }).requestId === requestId); n++) await new Promise((r) => setTimeout(r, 2));
      } else {
        host.output.write({ type: "user", text: step.user });
        users++;
        for (let n = 0; n < 3000 && results().length < users; n++) await new Promise((r) => setTimeout(r, 2));
      }
    }
    host.output.write({ type: "control_request", requestId: "end", subtype: "end_input", payload: undefined });
    await done;
    await reader;
    return results().map((r) => r.is_error);
  }
  return { bedrock, claude, gpt, catalog, run };
}

const addLate = (): void => {
  registerMcpServerTools(LATE, [{ name: "lookup", description: "Look something up.", inputSchema: { type: "object" } }], { deferredDefault: false });
  replaceExecutor(`mcp__${LATE}__lookup`, { async execute() { return { output: "found" }; } });
};
const strip = (value: unknown): string => JSON.stringify(JSON.parse(JSON.stringify(value)), (key, v) => (key === "cache_control" ? undefined : v));
const isPrefix = (before: Asked, after: Asked): void => expect(strip(after.body["messages"].slice(0, before.body["messages"].length))).toBe(strip(before.body["messages"]));

describe("Claude on Bedrock", () => {
  test("a tool that appears, one that goes and a changed effort leave everything before them as it was", async () => {
    const { bedrock, run } = await fixture();
    expect(await run(BEDROCK, [{ user: "use the tool" }, { act: addLate }, { user: "two" }, { act: () => unregisterMcpServerTools(LATE) }, { user: "three" }, { effort: "low" }, { user: "four" }])).toEqual([false, false, false, false]);
    const asked = bedrock.asked;
    expect(asked.map((a) => a.converse)).toEqual([false, false, false, false, false]);
    for (const a of asked) checkBody("messages", { model: "claude", stream: true, ...a.body });
    for (let i = 0; i + 1 < asked.length; i++) isPrefix(asked[i]!, asked[i + 1]!);
    const [first] = asked;
    for (const a of asked) {
      expect(a.body["system"]).toEqual(first!.body["system"]);
      expect(a.body["output_config"]).toEqual({ effort: "high" });
      // A tool is only ever added at the end, and withheld there; which the model may call is said in the conversation.
      expect(a.body["tools"].slice(0, first!.body["tools"].length)).toEqual(first!.body["tools"]);
      for (const added of a.body["tools"].slice(first!.body["tools"].length)) expect(added.defer_loading).toBe(true);
    }
    const last = asked.at(-1)!;
    const name = `mcp__${LATE}__lookup`;
    expect(last.body["messages"].filter((m: any) => m.role === "system").map((m: any) => m.output_config?.effort ?? m.content.map((b: any) => b.type))).toEqual(["high", ["tool_addition"], ["tool_removal"], "low"]);
    expect(last.text).toContain(JSON.stringify({ type: "tool_addition", tool: { type: "tool_reference", name } }));
    expect(last.body["anthropic_beta"]).toEqual(expect.arrayContaining(["mid-conversation-tool-changes-2026-07-01", "mid-conversation-output-config-2026-07-01", "thinking-binding-controls-2026-08-01"]));
    expect(last.text).not.toContain("inline-tools");
    // Its thinking comes back where it was written, before the tool call it led to.
    expect(last.body["messages"].find((m: any) => m.role === "assistant").content.map((b: any) => b.type)).toEqual(["thinking", "text", "tool_use"]);
    expect(last.text).toContain('"signature":"SIG-1"');
  });

  test("a conversation that began on Converse goes on through InvokeModel with all that was said and done", async () => {
    const { bedrock, catalog, run } = await fixture();
    const before: WinterCatalog = { ...catalog, models: catalog.models.map((m) => (m.key === BEDROCK ? onConverse(m) : m)) };
    expect(await run(BEDROCK, [{ user: "use the tool" }, { user: "two" }], { catalog: before })).toEqual([false, false]);
    expect(bedrock.asked.map((a) => a.converse)).toEqual([true, true, true]);
    expect(await run(BEDROCK, [{ user: "three" }, { user: "use the tool again" }])).toEqual([false, false]);
    const after = bedrock.asked.slice(3);
    expect(after.map((a) => a.converse)).toEqual([false, false, false]);
    for (const a of after) checkBody("messages", { model: "claude", stream: true, ...a.body });
    for (const said of ["use the tool", "bedrock 1", "alpha says 42", "bedrock 2", "two", "bedrock 3", "three"]) expect(after[0]!.text).toContain(said);
    // No page says a signature of Converse is good here, so its reasoning stays behind. What InvokeModel wrote itself does come back.
    expect(after[0]!.text).not.toMatch(/reasoningContent|SIG-[123]/);
    expect(after.at(-1)!.text).toContain('"signature":"SIG-4"');
  });

  test("a conversation that goes to Anthropic's own API and to OpenAI half-way, and comes back", async () => {
    const { bedrock, claude, gpt, run } = await fixture();
    expect(await run(BEDROCK, [{ user: "use the tool" }])).toEqual([false]);
    expect(await run(CLAUDE, [{ user: "turn on claude" }])).toEqual([false]);
    expect(await run(GPT, [{ user: "turn on gpt" }], { effort: "medium" })).toEqual([false]);
    expect(await run(BEDROCK, [{ user: "back again" }])).toEqual([false]);

    const atClaude = JSON.stringify(claude.requests.at(-1)!.body);
    const atGpt = gpt.requests.at(-1)!.raw;
    for (const text of [atClaude, atGpt]) {
      for (const said of ["use the tool", "bedrock 1", "alpha says 42", "bedrock 2"]) expect(text).toContain(said);
      // Bedrock's signatures are its own.
      expect(text).not.toMatch(/SIG-[12]/);
    }
    checkBody("messages", claude.requests.at(-1)!.body);
    const back = bedrock.asked.at(-1)!;
    expect(back.converse).toBe(false);
    checkBody("messages", { model: "claude", stream: true, ...back.body });
    for (const said of ["claude here", "gpt here", "back again"]) expect(back.text).toContain(said);
    expect(back.text).not.toMatch(/SIG-CLAUDE|ENC-GPT|gpt summary/);
    expect(back.text).toContain('"signature":"SIG-1"');
    isPrefix(bedrock.asked[1]!, back);
  });

  test("where only Converse is served, the same session works with nothing lost", async () => {
    const { bedrock, run } = await fixture();
    const answer = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => (String(url).endsWith("/invoke-with-response-stream") ? new Response("not found", { status: 404 }) : answer(url, init))) as typeof fetch;
    cleanups.push(() => void (globalThis.fetch = answer));
    expect(await run(BEDROCK, [{ user: "use the tool" }, { act: addLate }, { user: "two" }, { effort: "low" }, { user: "three" }])).toEqual([false, false, false]);
    expect(bedrock.asked.every((a) => a.converse)).toBe(true);
    const last = bedrock.asked.at(-1)!;
    expect(last.body["toolConfig"].tools.map((t: any) => t.toolSpec?.name)).toContain(`mcp__${LATE}__lookup`);
    expect(last.body["additionalModelRequestFields"].output_config).toEqual({ effort: "low" });
    expect(last.text).toContain("alpha says 42");
  });
});
