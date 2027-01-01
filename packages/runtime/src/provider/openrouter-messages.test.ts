// Claude on OpenRouter over its Messages API, END TO END: the real engine, session wiring, store and adapters against a
// loopback endpoint that answers both of OpenRouter's ways. Documentation: packages/provider-runtime/src/adapters/openrouter-messages.ts.
//   - a tool that appears, one that goes, and a changed effort leave the cached beginning alone;
//   - a conversation that began over Chat Completions goes on over the Messages API;
//   - one that changes its provider half-way, to Anthropic's own API, and comes back.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "bun";
import type { RuntimeConfig, WinterFrame } from "@waifucave/clover-agent-sdk";
import { loadCatalog, type WinterCatalog, type WinterModelDescriptor } from "@waifucave/clover-provider-catalog";
import { createMemoryCredentialStore } from "@waifucave/clover-provider-runtime";
import { createInMemoryChannel } from "../protocol/channel.ts";
import { runEngine, type EngineOptions } from "../engine.ts";
import { resolveEngineSession } from "../store/dialect.ts";
import { buildSessionProvider, loadResumedChain } from "./session-provider.ts";
import { describeCatalogModel } from "../production-wiring.ts";
import { registerMcpServerTools, replaceExecutor, unregisterMcpServerTools } from "../tools/registry.ts";
import { createFakeMcpServerStateSource } from "../mcp/state.ts";
import { fakeAnthropicProvider, startAnthropicFake, type FakeBlock } from "./anthropic-fake.test-support.ts";
import { checkBody } from "./history-check.test-support.ts";
import "../tools/impl/index.ts";

const ROUTED = "openrouter/anthropic/claude-opus-5.5";
const CLAUDE = "anthropic/claude-opus-5-5";
const FIRST = "orfirst";
const LATE = "orlate";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

/** The row as it was before: nothing on it that only the Messages API takes, so the turn goes over Chat Completions. */
function onChat(row: WinterModelDescriptor): WinterModelDescriptor {
  const { deferredToolLoading: _tools, midConversationSystem: _system, midConversationToolChanges: _changes, ...rest } = row;
  const { perMessageEffort: _effort, blockBinding: _binding, ...reasoning } = row.reasoning!;
  return { ...rest, reasoning };
}

type Step = { user: string } | { effort: string } | { act: () => void };

async function fixture() {
  const blocks = (n: number, calls: boolean): FakeBlock[] => [{ type: "thinking", thinking: `thought ${n}`, signature: `SIG-${n}` }, { type: "text", text: `routed ${n}` }, ...(calls ? [{ type: "tool_use" as const, id: `call_${n}`, name: `mcp__${FIRST}__alpha`, input: {} }] : [])];
  const callsNow = (body: Record<string, unknown>): boolean => {
    const last = JSON.stringify((body["messages"] as Array<{ role: string }>).at(-1));
    return last.includes("use the tool") && !last.includes("tool_result");
  };
  let n = 0;
  const messages = await startAnthropicFake(({ body }) => {
    const calls = callsNow(body);
    return { blocks: blocks(++n, calls), stopReason: calls ? "tool_use" : "end_turn" };
  });
  const chats: Array<Record<string, any>> = [];
  const gateway = serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/api/v1/messages") return fetch(`${messages.url}/v1/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: await req.text() });
      const body = (await req.json()) as Record<string, any>;
      chats.push(body);
      const calls = callsNow(body) && body["messages"].at(-1).role === "user";
      const call = { index: 0, id: `chat_call_${chats.length}`, type: "function", function: { name: `mcp__${FIRST}__alpha`, arguments: "{}" } };
      const delta = { content: `chat ${chats.length}`, reasoning_details: [{ type: "reasoning.text", text: "hm", signature: `CHAT-SIG-${chats.length}`, index: 0 }], ...(calls ? { tool_calls: [call] } : {}) };
      return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 9, completion_tokens: 3 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    },
  });
  const claude = await startAnthropicFake(() => ({ blocks: [{ type: "thinking", thinking: "claude thought", signature: "SIG-CLAUDE" }, { type: "text", text: "claude here" }], stopReason: "end_turn" }));
  const home = mkdtempSync(join(tmpdir(), "winter-or-home-"));
  const cwd = mkdtempSync(join(tmpdir(), "winter-or-cwd-"));
  const compiled = loadCatalog();
  const catalog: WinterCatalog = { ...compiled, providers: [compiled.providers.find((p) => p.id === "openrouter")!, fakeAnthropicProvider(claude.url)], models: compiled.models.filter((m) => [ROUTED, CLAUDE].includes(m.key)), families: [] };
  registerMcpServerTools(FIRST, [{ name: "alpha", description: "Alpha.", inputSchema: { type: "object" } }], { deferredDefault: false });
  replaceExecutor(`mcp__${FIRST}__alpha`, { async execute() { return { output: "alpha says 42" }; } });
  cleanups.push(async () => {
    unregisterMcpServerTools(FIRST);
    unregisterMcpServerTools(LATE);
    await gateway.stop(true);
    await messages.close();
    await claude.close();
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });
  let started = false;

  /** One run of the session: the first starts it, each later one resumes it from disk. */
  async function run(model: string, steps: Step[], used: WinterCatalog = catalog): Promise<boolean[]> {
    const provider = { providerId: model === ROUTED ? "openrouter" : "anthropic", authRef: { kind: "inline", value: "fixture" }, connection: { baseUrl: model === ROUTED ? `http://127.0.0.1:${gateway.port}/api/v1` : claude.url, local: true } };
    const base = { sessionId: "or", cwd, model, effort: "high", winterHome: home, provider, permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true, toolSearchEnabled: true, capabilities: ["winter.mcp"], ...(started ? { resume: "or" } : {}) } as unknown as RuntimeConfig;
    started = true;
    const resolved = await resolveEngineSession({ config: base, resolveWinterHome: () => home, env: {} });
    const chain = await loadResumedChain(resolved.store, resolved.initialMessages);
    const wiring = buildSessionProvider({ config: resolved.config, env: {}, catalog: used, credentials: createMemoryCredentialStore(), chain: () => chain });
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
    for (const step of steps) {
      if ("act" in step) step.act();
      else if ("effort" in step) {
        host.output.write({ type: "control_request", requestId: "effort", subtype: "set_effort", payload: { effort: step.effort } });
        for (let i = 0; i < 2000 && !frames.some((f) => f.type === "control_response" && (f as { requestId: string }).requestId === "effort"); i++) await new Promise((r) => setTimeout(r, 2));
      } else {
        host.output.write({ type: "user", text: step.user });
        users++;
        for (let i = 0; i < 3000 && results().length < users; i++) await new Promise((r) => setTimeout(r, 2));
      }
    }
    host.output.write({ type: "control_request", requestId: "end", subtype: "end_input", payload: undefined });
    await done;
    await reader;
    return results().map((r) => r.is_error);
  }
  return { asked: () => messages.requests.map((r) => r.body as Record<string, any>), chats, claude, catalog, run };
}

const addLate = (): void => {
  registerMcpServerTools(LATE, [{ name: "lookup", description: "Look something up.", inputSchema: { type: "object" } }], { deferredDefault: false });
  replaceExecutor(`mcp__${LATE}__lookup`, { async execute() { return { output: "found" }; } });
};
const strip = (value: unknown): string => JSON.stringify(JSON.parse(JSON.stringify(value)), (key, v) => (key === "cache_control" ? undefined : v));
const isPrefix = (before: Record<string, any>, after: Record<string, any>): void => expect(strip(after["messages"].slice(0, before["messages"].length))).toBe(strip(before["messages"]));

describe("Claude on OpenRouter", () => {
  test("a tool that appears, one that goes and a changed effort leave everything before them as it was", async () => {
    const { asked, chats, run } = await fixture();
    expect(await run(ROUTED, [{ user: "use the tool" }, { act: addLate }, { user: "two" }, { act: () => unregisterMcpServerTools(LATE) }, { user: "three" }, { effort: "low" }, { user: "four" }])).toEqual([false, false, false, false]);
    expect(chats).toEqual([]);
    const sent = asked();
    expect(sent).toHaveLength(5);
    for (const body of sent) checkBody("messages", body);
    for (let i = 0; i + 1 < sent.length; i++) isPrefix(sent[i]!, sent[i + 1]!);
    const [first] = sent;
    for (const body of sent) {
      expect(body["system"]).toEqual(first!["system"]);
      expect(body["output_config"]).toEqual({ effort: "high" });
      expect(body["session_id"]).toBe(first!["session_id"]);
      expect(body["tools"].slice(0, first!["tools"].length)).toEqual(first!["tools"]);
      for (const added of body["tools"].slice(first!["tools"].length)) expect(added.defer_loading).toBe(true);
    }
    const last = sent.at(-1)!;
    expect(last["messages"].filter((m: any) => m.role === "system").map((m: any) => m.output_config?.effort ?? m.content.map((b: any) => b.type))).toEqual(["high", ["tool_addition"], ["tool_removal"], "low"]);
    expect(last["messages"].find((m: any) => m.role === "assistant").content.map((b: any) => b.type)).toEqual(["thinking", "text", "tool_use"]);
    expect(JSON.stringify(last)).toContain('"signature":"SIG-1"');
  });

  test("a conversation that began over Chat Completions goes on over the Messages API with all that was said and done", async () => {
    const { asked, chats, catalog, run } = await fixture();
    const before: WinterCatalog = { ...catalog, models: catalog.models.map((m) => (m.key === ROUTED ? onChat(m) : m)) };
    expect(await run(ROUTED, [{ user: "use the tool" }, { user: "two" }], before)).toEqual([false, false]);
    expect([chats.length, asked().length]).toEqual([3, 0]);
    expect(await run(ROUTED, [{ user: "three" }, { user: "four" }])).toEqual([false, false]);
    const sent = asked();
    expect([chats.length, sent.length]).toEqual([3, 2]);
    for (const body of sent) checkBody("messages", body);
    const text = JSON.stringify(sent[0]);
    for (const said of ["use the tool", "chat 1", "alpha says 42", "chat 2", "two", "chat 3", "three"]) expect(text).toContain(said);
    expect(text).not.toMatch(/reasoning_details|CHAT-SIG/);
    isPrefix(sent[0]!, sent[1]!);
    expect(JSON.stringify(sent[1])).toContain('"signature":"SIG-1"');
  });

  test("a conversation that goes to Anthropic's own API half-way, and comes back", async () => {
    const { asked, claude, run } = await fixture();
    expect(await run(ROUTED, [{ user: "use the tool" }])).toEqual([false]);
    expect(await run(CLAUDE, [{ user: "turn on claude" }])).toEqual([false]);
    expect(await run(ROUTED, [{ user: "back again" }])).toEqual([false]);
    const there = claude.requests.at(-1)!.body;
    checkBody("messages", there);
    for (const said of ["use the tool", "routed 1", "alpha says 42", "routed 2"]) expect(JSON.stringify(there)).toContain(said);
    expect(JSON.stringify(there)).not.toMatch(/"SIG-[12]"/);
    const back = asked().at(-1)!;
    checkBody("messages", back);
    for (const said of ["claude here", "back again", '"signature":"SIG-1"']) expect(JSON.stringify(back)).toContain(said);
    expect(JSON.stringify(back)).not.toContain("SIG-CLAUDE");
    isPrefix(asked()[1]!, back);
  });
});
