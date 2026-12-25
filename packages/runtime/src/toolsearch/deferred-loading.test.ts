// WS-23 item 3: a stable tool list. On a model whose row documents deferred tool loading, every
// deferred tool is declared up front with `defer_loading` and a ToolSearch load surfaces one by
// reference (`tool_result.loadedTools`), so `tools` -- the first thing in the cached prefix -- never
// changes when a tool loads. Everywhere, the list is sorted by name. Ground truth is the LIVE provider
// request.
import { describe, expect, test } from "bun:test";
import type { RuntimeConfig, WinterFrame } from "@waifucave/clover-agent-sdk";
import { createInMemoryChannel } from "../protocol/channel.ts";
import { attachmentMessage } from "../context/attachments.ts";
import { definitionsToLoad, type ToolEpochAttachment } from "../context/tool-epoch.ts";
import { runEngine, type ContentBlock, type EngineOptions, type ModelDescription, type ProviderMessage, type ProviderRequest, type ProviderTurn } from "../engine.ts";
import { registerMcpServerTools, registerTool, replaceExecutor, unregisterMcpServerTools, unregisterToolForTest } from "../tools/registry.ts";
import { createFakeMcpServerStateSource } from "../mcp/state.ts";
import { evidencedToolNames } from "../compaction/retention.ts";

const DEFERRED_ROW: ModelDescription = { wire: { deferredToolLoading: true } };

interface Fixture {
  canonical: string;
  select: string;
  dispose(): void;
}

/** A deferred MCP tool plus a stand-in ToolSearch that loads it -- the same shape engine.test.ts's own tool_reference suite uses. */
function fixture(tag: string): Fixture {
  const server = `ws23-${tag}`;
  registerMcpServerTools(server, [{ name: "search_docs", inputSchema: { type: "object" } }], { deferredDefault: true });
  const canonical = `mcp__${server}__search_docs`;
  replaceExecutor(canonical, { async execute() { return { output: "real result" }; } });
  const select = `__ws23_select_${tag}__`;
  registerTool({
    descriptor: { canonicalName: select, advertisedName: select, source: "sdk", inputSchema: { type: "object" }, description: "test-only ToolSearch stand-in", exposure: "hidden", permissionClass: "read", availability: {}, capabilityRequirements: [], disposition: "implement-now" },
    executor: {
      async execute(_input, ctx) {
        ctx.emitToolReference?.([canonical]);
        return { output: '{"matches":["search_docs"]}' };
      },
    },
  });
  return {
    canonical,
    select,
    dispose() {
      unregisterMcpServerTools(server);
      unregisterToolForTest(select);
    },
  };
}

async function drive(opts: { f: Fixture; script: ProviderTurn[]; describe?: ModelDescription; initialMessages?: ProviderMessage[]; onRequest?: (index: number) => void }): Promise<{ requests: ProviderRequest[]; frames: WinterFrame[] }> {
  const requests: ProviderRequest[] = [];
  const { host, runtime } = createInMemoryChannel();
  const config: RuntimeConfig = { sessionId: `ws23-deferred-${Math.random().toString(36).slice(2)}`, cwd: "/tmp/x", model: "winter-test/echo", permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true, toolSearchEnabled: true, capabilities: ["winter.mcp"] };
  const server = opts.f.canonical.split("__")[1]!;
  const done = runEngine({
    config,
    input: runtime.input,
    output: runtime.output,
    provider: {
      async generate(req) {
        requests.push({ ...req, messages: structuredClone(req.messages), ...(req.tools !== undefined ? { tools: structuredClone(req.tools) } : {}) });
        opts.onRequest?.(requests.length - 1);
        return opts.script[requests.length - 1] ?? { kind: "text", text: "done" };
      },
    },
    mcpServerStateSource: createFakeMcpServerStateSource([{ name: server, state: "connected", toolNames: [] }]),
    providerSupportsToolSearch: true,
    deferrableContextShare: 100,
    ...(opts.describe !== undefined ? { describeModel: () => opts.describe } : {}),
    ...(opts.initialMessages !== undefined ? { initialMessages: opts.initialMessages } : {}),
  } as EngineOptions);
  host.output.write({ type: "user", text: "go" });
  host.output.write({ type: "control_request", requestId: "end", subtype: "end_input", payload: undefined });
  const frames: WinterFrame[] = [];
  for await (const frame of host.input) frames.push(frame);
  await done;
  return { requests, frames };
}

const names = (req: ProviderRequest): string[] => (req.tools ?? []).map((t) => t.name);
const isSorted = (list: string[]): boolean => list.every((n, i) => i === 0 || list[i - 1]! <= n);
const toolResults = (req: ProviderRequest): Array<Extract<ContentBlock, { type: "tool_result" }>> =>
  req.messages.flatMap((m) => (typeof m.content === "string" ? [] : m.content.filter((b): b is Extract<ContentBlock, { type: "tool_result" }> => b.type === "tool_result")));

describe("deferred tool loading (WS-23 item 3)", () => {
  test("a row with the evidence: the deferred tool is declared up front with `deferLoading`, and a ToolSearch load leaves `tools` byte-identical", async () => {
    const f = fixture("evidence");
    try {
      const { requests, frames } = await drive({
        f,
        describe: DEFERRED_ROW,
        script: [{ kind: "tool_use", calls: [{ id: "call-1", name: f.select, input: {} }] }, { kind: "tool_use", calls: [{ id: "call-2", name: f.canonical, input: {} }] }, { kind: "text", text: "done" }],
      });
      expect(requests).toHaveLength(3);
      const declared = requests[0]!.tools!.find((t) => t.name === f.canonical);
      expect(declared?.deferLoading).toBe(true);
      // THE POINT: loading the tool changed nothing in `tools` -- the whole cached prefix survives.
      expect(JSON.stringify(requests[1]!.tools)).toBe(JSON.stringify(requests[0]!.tools));
      expect(JSON.stringify(requests[2]!.tools)).toBe(JSON.stringify(requests[0]!.tools));
      // The ToolSearch result names what it loaded, by the ADVERTISED name `tools` carries.
      expect(toolResults(requests[1]!).find((b) => b.tool_use_id === "call-1")?.loadedTools).toEqual([f.canonical]);
      // And the loaded tool really runs.
      const userFrames = frames.filter((fr) => fr.type === "data" && (fr as { message: { type: string } }).message.type === "user");
      const call2 = userFrames.flatMap((fr) => (fr as unknown as { message: { message: { content: Array<{ tool_use_id: string; content: unknown }> } } }).message.message.content).find((b) => b.tool_use_id === "call-2");
      expect(call2?.content).toBe("real result");
      expect(isSorted(names(requests[0]!))).toBe(true);
    } finally {
      f.dispose();
    }
  });

  const loadsIn = (req: ProviderRequest, call: string) => toolResults(req).find((b) => b.tool_use_id === call)?.loadedTools;

  test("a tool loaded AGAIN is not put into the conversation a second time while it holds the first load; it stays callable", async () => {
    const f = fixture("again");
    try {
      const { requests, frames } = await drive({
        f,
        describe: DEFERRED_ROW,
        script: [{ kind: "tool_use", calls: [{ id: "call-1", name: f.select, input: {} }] }, { kind: "tool_use", calls: [{ id: "call-2", name: f.select, input: {} }] }, { kind: "tool_use", calls: [{ id: "call-3", name: f.canonical, input: {} }] }, { kind: "text", text: "done" }],
      });
      expect(requests).toHaveLength(4);
      expect([loadsIn(requests[3]!, "call-1"), loadsIn(requests[3]!, "call-2")]).toEqual([[f.canonical], undefined]);
      expect(JSON.stringify(requests[3]!.tools)).toBe(JSON.stringify(requests[0]!.tools));
      expect(JSON.stringify(frames)).toContain("real result");
    } finally {
      f.dispose();
    }
  });

  test("a tool turned OFF and on again comes back by its next load: the conversation's first load doesn't count for it any more", async () => {
    const f = fixture("offon");
    const server = f.canonical.split("__")[1]!;
    try {
      const { requests, frames } = await drive({
        f,
        describe: { wire: { deferredToolLoading: true, toolChanges: "inline" } },
        onRequest: (index) => {
          if (index === 1) unregisterMcpServerTools(server);
          if (index === 2) {
            registerMcpServerTools(server, [{ name: "search_docs", inputSchema: { type: "object" } }], { deferredDefault: true });
            replaceExecutor(f.canonical, { async execute() { return { output: "real result" }; } });
          }
        },
        // The second and third calls only pass a round: the withdrawal is said in the one after it.
        script: [{ kind: "tool_use", calls: [{ id: "call-1", name: f.select, input: {} }] }, { kind: "tool_use", calls: [{ id: "call-2", name: "no_such_tool", input: {} }] }, { kind: "tool_use", calls: [{ id: "call-3", name: f.select, input: {} }] }, { kind: "tool_use", calls: [{ id: "call-4", name: f.canonical, input: {} }] }, { kind: "text", text: "done" }],
      });
      const changes = requests[4]!.messages.flatMap((m) => (m.toolChanges === undefined ? [] : [m.toolChanges]));
      expect(changes.flatMap((c) => c.remove)).toEqual([f.canonical]);
      expect([loadsIn(requests[4]!, "call-1"), loadsIn(requests[4]!, "call-3")]).toEqual([[f.canonical], [f.canonical]]);
      expect(changes.flatMap((c) => c.add.map((a) => a.name))).toEqual([f.canonical]);
      expect(JSON.stringify(frames)).toContain("real result");
    } finally {
      f.dispose();
    }
  });

  test("after a compaction, and with a definition that changed since, a tool is loaded again", () => {
    const search = { name: "mcp__x__search", description: "Search", inputSchema: { type: "object" } };
    const load = (definitions: typeof search[], kept = true): ProviderMessage => ({ role: "tool", content: [{ type: "tool_result", tool_use_id: "t", content: "{}", loadedTools: definitions.map((d) => d.name), ...(kept ? { loadedToolDefinitions: definitions } : {}) }] });
    const asked: ProviderMessage = { role: "user", content: "go" };
    expect(definitionsToLoad([asked, load([search])], [search])).toEqual([]);
    // The summary a compaction leaves holds no load.
    expect(definitionsToLoad([{ role: "user", content: "Summary: it searched." }], [search])).toEqual([search]);
    const changed = { ...search, description: "Search the docs" };
    expect(definitionsToLoad([load([search])], [changed])).toEqual([changed]);
    expect(definitionsToLoad([load([search]), load([changed])], [changed])).toEqual([]);
    // A history from before definitions were kept: in doubt, again. And only what is missing of several.
    expect(definitionsToLoad([load([search], false)], [search])).toEqual([search]);
    const other = { ...search, name: "mcp__x__open" };
    expect(definitionsToLoad([load([search])], [search, other])).toEqual([other]);
  });

  test("a tool eager at the first request and set to ON DEMAND mid-session is never surfaced by reference (its declaration is eager); it stays callable", async () => {
    const f = fixture("ondemand");
    const server = f.canonical.split("__")[1]!;
    // The fixture registers the tool deferred; start it EAGER, then move it to on demand while the model works.
    unregisterMcpServerTools(server);
    registerMcpServerTools(server, [{ name: "search_docs", inputSchema: { type: "object" } }], { deferredDefault: false });
    replaceExecutor(f.canonical, { async execute() { return { output: "real result" }; } });
    try {
      const { requests, frames } = await drive({
        f,
        describe: { wire: { deferredToolLoading: true, toolChanges: "inline" } },
        onRequest: (index) => {
          if (index !== 0) return;
          unregisterMcpServerTools(server);
          registerMcpServerTools(server, [{ name: "search_docs", inputSchema: { type: "object" } }], { deferredDefault: true });
          replaceExecutor(f.canonical, { async execute() { return { output: "real result" }; } });
        },
        script: [{ kind: "tool_use", calls: [{ id: "call-1", name: f.select, input: {} }] }, { kind: "tool_use", calls: [{ id: "call-2", name: f.canonical, input: {} }] }, { kind: "text", text: "done" }],
      });
      expect(requests).toHaveLength(3);
      // The frozen declaration is eager, and nothing later references it.
      expect(requests[0]!.tools!.find((t) => t.name === f.canonical)?.deferLoading).not.toBe(true);
      expect(toolResults(requests[1]!).find((b) => b.tool_use_id === "call-1")?.loadedTools).toBeUndefined();
      const everyReference = requests[2]!.messages.flatMap((m) => (m.toolChanges?.add ?? []).filter((a) => a.type === "reference").map((a) => a.name));
      expect(everyReference).not.toContain(f.canonical);
      // Already callable: the load still counted for the dispatch.
      const userFrames = frames.filter((fr) => fr.type === "data" && (fr as { message: { type: string } }).message.type === "user");
      const call2 = userFrames.flatMap((fr) => (fr as unknown as { message: { message: { content: Array<{ tool_use_id: string; content: unknown }> } } }).message.message.content).find((b) => b.tool_use_id === "call-2");
      expect(call2?.content).toBe("real result");
    } finally {
      f.dispose();
    }
  });

  test("a RESUMED session whose epoch declared a tool eager, while the live registry now marks it on demand: the declared tool is callable (the load-first gate agrees with the request)", async () => {
    const f = fixture("reopen");
    const server = f.canonical.split("__")[1]!;
    const row: ModelDescription = { wire: { deferredToolLoading: true, toolChanges: "inline" } };
    const register = (deferred: boolean): void => {
      unregisterMcpServerTools(server);
      registerMcpServerTools(server, [{ name: "search_docs", inputSchema: { type: "object" } }], { deferredDefault: deferred });
      replaceExecutor(f.canonical, { async execute() { return { output: "real result" }; } });
    };
    try {
      // The first run: the tool is EAGER, so the epoch freezes it as an eager declaration.
      register(false);
      const first = await drive({ f, describe: row, script: [{ kind: "text", text: "ok" }] });
      const frozen = first.requests[0]!.tools!;
      expect(frozen.find((t) => t.name === f.canonical)?.deferLoading).not.toBe(true);
      // The person sets it to on demand; the runtime is reopened on the same history.
      register(true);
      const resumed: ProviderMessage[] = [
        { role: "user", content: "go" },
        attachmentMessage({ type: "tool_epoch", mechanism: "anthropic-inline", modelKey: "winter-test/echo", tools: frozen } satisfies ToolEpochAttachment)!,
        { role: "assistant", content: "ok" },
      ];
      const second = await drive({ f, describe: row, initialMessages: resumed, script: [{ kind: "tool_use", calls: [{ id: "call-1", name: f.canonical, input: {} }] }, { kind: "text", text: "done" }] });
      expect(second.requests[0]!.tools!.find((t) => t.name === f.canonical)?.deferLoading).not.toBe(true);
      const userFrames = second.frames.filter((fr) => fr.type === "data" && (fr as { message: { type: string } }).message.type === "user");
      const call1 = userFrames.flatMap((fr) => (fr as unknown as { message: { message: { content: Array<{ tool_use_id: string; content: unknown }> } } }).message.message.content).find((b) => b.tool_use_id === "call-1");
      expect(String(call1?.content)).toBe("real result");
    } finally {
      f.dispose();
    }
  });

  test("a tool the person turned OFF: eager in the frozen epoch, removed, the runtime reopened on the same history -- the request withdraws it and a call to it is refused by the registry lookup, not run", async () => {
    const f = fixture("off");
    const server = f.canonical.split("__")[1]!;
    const row: ModelDescription = { wire: { deferredToolLoading: true, toolChanges: "inline" } };
    try {
      unregisterMcpServerTools(server);
      registerMcpServerTools(server, [{ name: "search_docs", inputSchema: { type: "object" } }], { deferredDefault: false });
      replaceExecutor(f.canonical, { async execute() { return { output: "real result" }; } });
      const first = await drive({ f, describe: row, script: [{ kind: "text", text: "ok" }] });
      const frozen = first.requests[0]!.tools!;
      expect(frozen.find((t) => t.name === f.canonical)?.deferLoading).not.toBe(true);
      unregisterMcpServerTools(server); // OFF: the live registry no longer has it
      const resumed: ProviderMessage[] = [
        { role: "user", content: "go" },
        attachmentMessage({ type: "tool_epoch", mechanism: "anthropic-inline", modelKey: "winter-test/echo", tools: frozen } satisfies ToolEpochAttachment)!,
        { role: "assistant", content: "ok" },
      ];
      const second = await drive({ f, describe: row, initialMessages: resumed, script: [{ kind: "tool_use", calls: [{ id: "call-1", name: f.canonical, input: {} }] }, { kind: "text", text: "done" }] });
      const withdrawn = second.requests[0]!.messages.flatMap((m) => m.toolChanges?.remove ?? []);
      expect(withdrawn).toContain(f.canonical);
      const userFrames = second.frames.filter((fr) => fr.type === "data" && (fr as { message: { type: string } }).message.type === "user");
      const call1 = userFrames.flatMap((fr) => (fr as unknown as { message: { message: { content: Array<{ tool_use_id: string; content: unknown; is_error?: boolean }> } } }).message.message.content).find((b) => b.tool_use_id === "call-1");
      expect(String(call1?.content)).not.toBe("real result");
      expect(String(call1?.content)).toContain("No such tool available");
    } finally {
      f.dispose();
    }
  });

  test("MID-TURN: the tool is turned off after the request was planned and before its call runs -- the call is refused (a tool off in the live registry never runs, whatever the request offered)", async () => {
    const f = fixture("midturn");
    const server = f.canonical.split("__")[1]!;
    try {
      unregisterMcpServerTools(server);
      registerMcpServerTools(server, [{ name: "search_docs", inputSchema: { type: "object" } }], { deferredDefault: false });
      replaceExecutor(f.canonical, { async execute() { return { output: "real result" }; } });
      const { requests, frames } = await drive({
        f,
        describe: { wire: { deferredToolLoading: true, toolChanges: "inline" } },
        onRequest: (index) => {
          if (index === 0) unregisterMcpServerTools(server);
        },
        script: [{ kind: "tool_use", calls: [{ id: "call-1", name: f.canonical, input: {} }] }, { kind: "text", text: "done" }],
      });
      // Request 0 offered it (eager) ...
      expect(requests[0]!.tools!.some((t) => t.name === f.canonical)).toBe(true);
      const userFrames = frames.filter((fr) => fr.type === "data" && (fr as { message: { type: string } }).message.type === "user");
      const call1 = userFrames.flatMap((fr) => (fr as unknown as { message: { message: { content: Array<{ tool_use_id: string; content: unknown }> } } }).message.message.content).find((b) => b.tool_use_id === "call-1");
      // ... and the call still does not run.
      expect(String(call1?.content)).not.toBe("real result");
      // The next request withdraws it.
      expect(requests[1]!.messages.flatMap((m) => m.toolChanges?.remove ?? [])).toContain(f.canonical);
    } finally {
      f.dispose();
    }
  });

  test("a row WITHOUT the evidence keeps today's shape (the loaded tool is appended on load), but the list is still sorted", async () => {
    const f = fixture("plain");
    try {
      const { requests } = await drive({ f, script: [{ kind: "tool_use", calls: [{ id: "call-1", name: f.select, input: {} }] }, { kind: "text", text: "done" }] });
      expect(names(requests[0]!)).not.toContain(f.canonical);
      expect(names(requests[1]!)).toContain(f.canonical);
      expect(requests[1]!.tools!.some((t) => t.deferLoading === true)).toBe(false);
      expect(isSorted(names(requests[0]!))).toBe(true);
      expect(isSorted(names(requests[1]!))).toBe(true);
    } finally {
      f.dispose();
    }
  });

  test("a RESUMED history whose ToolSearch result names the tool re-seeds the loaded set: the tool stays deferred-and-referenced and runs without a load-first refusal", async () => {
    const f = fixture("resume");
    try {
      const history: ProviderMessage[] = [
        { role: "user", content: "earlier" },
        { role: "assistant", content: [{ type: "tool_use", id: "old-1", name: f.select, input: {} }] },
        { role: "tool", content: [{ type: "tool_result", tool_use_id: "old-1", content: '{"matches":["search_docs"]}', loadedTools: [f.canonical] }] },
        { role: "assistant", content: "ok" },
      ];
      const { requests, frames } = await drive({ f, describe: DEFERRED_ROW, initialMessages: history, script: [{ kind: "tool_use", calls: [{ id: "call-9", name: f.canonical, input: {} }] }, { kind: "text", text: "done" }] });
      expect(requests[0]!.tools!.find((t) => t.name === f.canonical)?.deferLoading).toBe(true);
      const userFrames = frames.filter((fr) => fr.type === "data" && (fr as { message: { type: string } }).message.type === "user");
      const call9 = userFrames.flatMap((fr) => (fr as unknown as { message: { message: { content: Array<{ tool_use_id: string; content: unknown; loadFirst?: boolean }> } } }).message.message.content).find((b) => b.tool_use_id === "call-9");
      expect(call9?.loadFirst).toBeUndefined();
      expect(call9?.content).toBe("real result");
    } finally {
      f.dispose();
    }
  });

  test("a pre-WS-23 history (a ToolSearch result with no `loadedTools`) loads nothing on resume; this run's own load then keeps `tools` unchanged", async () => {
    const f = fixture("unreferenced");
    try {
      const history: ProviderMessage[] = [
        { role: "user", content: "earlier" },
        { role: "assistant", content: [{ type: "tool_use", id: "old-1", name: f.select, input: {} }] },
        { role: "tool", content: [{ type: "tool_result", tool_use_id: "old-1", content: '{"matches":["search_docs"]}' }] },
        { role: "assistant", content: "ok" },
      ];
      const { requests } = await drive({ f, describe: DEFERRED_ROW, initialMessages: history, script: [{ kind: "tool_use", calls: [{ id: "c", name: f.select, input: {} }] }, { kind: "text", text: "done" }] });
      // Not loaded yet -> declared deferred.
      expect(requests[0]!.tools!.find((t) => t.name === f.canonical)?.deferLoading).toBe(true);
      // Loaded by this run's own ToolSearch -> referenced -> still deferred, tools unchanged.
      expect(JSON.stringify(requests[1]!.tools)).toBe(JSON.stringify(requests[0]!.tools));
    } finally {
      f.dispose();
    }
  });
});

describe("compaction evidence (WS-23 item 3)", () => {
  test("a retained ToolSearch result's `loadedTools` count as evidence, beside the tool_use names", () => {
    const retained: ProviderMessage[] = [
      { role: "assistant", content: [{ type: "tool_use", id: "a", name: "ToolSearch", input: {} }] },
      { role: "tool", content: [{ type: "tool_result", tool_use_id: "a", content: "{}", loadedTools: ["mcp__x__y"] }] },
    ];
    expect(evidencedToolNames(retained)).toEqual(["ToolSearch", "mcp__x__y"]);
  });
});
