// The coding agent as an ACP agent, against a scripted `query()`: what a client (Clover's agent manager) sees on the
// wire for a session, a turn, a tool call with a permission request, a cancel, config options and a resume.
import { describe, expect, test } from "bun:test";
import { RpcPeer } from "./jsonrpc.ts";
import { mcpServersOf, serveAcpAgent, toolKindOf, type AcpQueryFn } from "./agent.ts";
import type { PromptInput } from "../protocol/frames.ts";

type CanUseTool = (name: string, input: Record<string, unknown>, o: { signal: AbortSignal; toolUseID: string }) => Promise<{ behavior: string; message?: string }>;

/** A scripted `query()`: each input plays the next script entry; a `tool` step asks `canUseTool` first. */
function fakeQuery(script: ((ctl: { ask: CanUseTool; signal: AbortSignal }) => AsyncGenerator<unknown>)[]) {
  const seen: { options?: Record<string, unknown>; calls: string[]; inputs: PromptInput[] } = { calls: [], inputs: [] };
  const fn: AcpQueryFn = (args) => {
    seen.options = args.options;
    let abort = new AbortController();
    const ask = args.options["canUseTool"] as CanUseTool;
    async function* run(): AsyncGenerator<unknown> {
      yield { type: "system", subtype: "init", session_id: args.options["sessionId"] ?? args.options["resume"], model: "fake-model", permissionMode: "default" };
      let i = 0;
      for await (const input of args.prompt) {
        seen.inputs.push(input);
        seen.calls.push(`prompt:${typeof input === "string" ? input : input.text}`);
        const step = script[i++];
        abort = new AbortController();
        if (step) yield* step({ ask, signal: abort.signal });
        yield { type: "result", subtype: abort.signal.aborted ? "error_during_execution" : "success", is_error: false, usage: { input_tokens: 10, output_tokens: 5 } };
      }
    }
    const gen = run();
    return Object.assign(gen, {
      interrupt: async () => {
        seen.calls.push("interrupt");
        abort.abort();
      },
      setModel: async (m?: string) => void seen.calls.push(`model:${m}`),
      setPermissionMode: async (m: string) => void seen.calls.push(`mode:${m}`),
      setEffort: async (e?: string | null) => void seen.calls.push(`effort:${e}`),
      supportedModels: async () => [{ value: "fake-model" }, { value: "fake-model-2" }],
    });
  };
  return { fn, seen };
}

function connect(query: ReturnType<typeof fakeQuery>["fn"], answer: (params: Record<string, unknown>) => unknown = () => ({ outcome: { outcome: "selected", optionId: "allow_once" } }), options?: Record<string, unknown>) {
  const updates: Record<string, unknown>[] = [];
  const asks: Record<string, unknown>[] = [];
  let client!: RpcPeer;
  const server = serveAcpAgent({ query, agentInfo: { name: "clover-code", version: "0.0.0" }, write: (l) => queueMicrotask(() => client.feed(new TextEncoder().encode(l))), newId: () => "sess-1", ...(options ? { options } : {}) });
  client = new RpcPeer({
    write: (l) => queueMicrotask(() => server.feed(l)),
    onRequest: async (method, params) => {
      if (method !== "session/request_permission") throw new Error(method);
      asks.push(params as Record<string, unknown>);
      return answer(params as Record<string, unknown>);
    },
    onNotification: (method, params) => {
      if (method === "session/update") updates.push((params as { update: Record<string, unknown> }).update);
    },
  });
  return { client, server, updates, asks };
}

describe("the coding agent over ACP", () => {
  test("pictures reach the first prompt and later prompts, including a picture alone", async () => {
    const q = fakeQuery([]);
    const { client, server } = connect(q.fn);
    const init = await client.request("initialize", { protocolVersion: 1 });
    expect(init).toMatchObject({ agentCapabilities: { promptCapabilities: { image: true, audio: false } } });
    await client.request("session/new", { cwd: "/work", mcpServers: [] });
    const send = (prompt: unknown[]) => client.request("session/prompt", { sessionId: "sess-1", prompt });
    const png = { mimeType: "image/png", data: "AQID" };
    const jpeg = { mimeType: "image/jpeg", data: "BAUG" };
    await send([{ type: "text", text: "Compare" }, { type: "image", ...png }, { type: "image", ...jpeg }]);
    await send([{ type: "image", ...jpeg }]);
    await expect(send([{ type: "image", mimeType: "image/png" }])).rejects.toThrow("mimeType and data");
    await send([{ type: "text", text: "Continue" }]);
    expect(q.seen.inputs).toEqual([{ text: "Compare", images: [png, jpeg] }, { text: "", images: [jpeg] }, "Continue"]);
    await server.close();
  });

  test("a call that was refused counts as failed, as one that ended in an error does: it did nothing", async () => {
    const q = fakeQuery([
      async function* () {
        yield { type: "assistant", message: { content: ["a", "b", "c"].map((id) => ({ type: "tool_use", id, name: "Write", input: { file_path: `/work/project/${id}.ts`, content: "x" } })) } };
        yield { type: "user", message: { content: [
          { type: "tool_result", tool_use_id: "a", content: "written" },
          { type: "tool_result", tool_use_id: "b", content: "The user doesn't want this", denied: true },
          { type: "tool_result", tool_use_id: "c", content: "Error: no such folder", is_error: true },
        ] } };
      },
    ]);
    const { client, updates } = connect(q.fn);
    await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    await client.request("session/new", { cwd: "/work/project", mcpServers: [] });
    await client.request("session/prompt", { sessionId: "sess-1", prompt: [{ type: "text", text: "Write three files." }] });
    expect(updates.filter((u) => u["sessionUpdate"] === "tool_call_update").map((u) => [u["toolCallId"], u["status"]])).toEqual([["a", "completed"], ["b", "failed"], ["c", "failed"]]);
  });

  test("initialize, a session, a streamed turn with a tool call that asks first, and its result", async () => {
    const q = fakeQuery([
      async function* ({ ask, signal }) {
        yield { type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Let me look." } } };
        yield { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Running the tests." } } };
        yield { type: "assistant", message: { content: [{ type: "text", text: "Running the tests." }, { type: "tool_use", id: "tu1", name: "Bash", input: { command: "npm test" } }] } };
        const verdict = await ask("Bash", { command: "npm test" }, { signal, toolUseID: "tu1" });
        yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu1", content: verdict.behavior === "allow" ? "12 passed" : "denied", is_error: verdict.behavior !== "allow" }] } };
        yield { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "All 12 pass." } } };
        yield { type: "assistant", message: { content: [{ type: "text", text: "All 12 pass." }] } };
      },
    ]);
    const { client, updates, asks } = connect(q.fn);
    const init = (await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} })) as Record<string, unknown>;
    expect(init).toMatchObject({ protocolVersion: 1, agentCapabilities: { loadSession: false, sessionCapabilities: { resume: {} } }, authMethods: [] });
    const s = (await client.request("session/new", {
      cwd: "/work/project",
      mcpServers: [{ name: "clover_ab12", command: "/opt/clover-core", args: ["bridge"], env: [{ name: "CLOVER_BRIDGE_TOKEN", value: "t" }] }],
      _meta: { systemPrompt: { append: "Use SendMessage to report." } },
    })) as { sessionId: string; configOptions: { id: string }[]; modes: { currentModeId: string } };
    expect(s.sessionId).toBe("sess-1");
    expect(s.configOptions.map((c) => c.id)).toEqual(["model", "mode", "thought_level"]);
    expect(s.modes.currentModeId).toBe("default");
    expect(q.seen.options).toMatchObject({
      cwd: "/work/project", sessionId: "sess-1", includePartialMessages: true, permissionMode: "default",
      mcpServers: { clover_ab12: { type: "stdio", command: "/opt/clover-core", args: ["bridge"], env: { CLOVER_BRIDGE_TOKEN: "t" } } },
      systemPrompt: { type: "preset", preset: "claude_code", append: "Use SendMessage to report." },
    });
    const end = await client.request("session/prompt", { sessionId: "sess-1", prompt: [{ type: "text", text: "Fix the tests." }] });
    expect(end).toEqual({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } });
    expect(updates.map((u) => u["sessionUpdate"])).toEqual(["agent_thought_chunk", "agent_message_chunk", "tool_call", "tool_call_update", "agent_message_chunk"]);
    expect(updates[2]).toMatchObject({ toolCallId: "tu1", kind: "execute", title: "npm test", status: "pending", rawInput: { command: "npm test" } });
    expect(updates[3]).toMatchObject({ toolCallId: "tu1", status: "completed", content: [{ type: "content", content: { type: "text", text: "12 passed" } }] });
    expect(asks[0]).toMatchObject({ sessionId: "sess-1", toolCall: { toolCallId: "tu1", kind: "execute" } });
    expect((asks[0]!["options"] as { kind: string }[]).map((o) => o.kind)).toEqual(["allow_once", "allow_always", "reject_once"]);
  });

  test("an is_error result: a provider failure or any unknown terminal reason rejects; a refusal, the pause-turn limit and the turn cap are answers", async () => {
    const result = (fields: Record<string, unknown>) =>
      async function* () {
        yield { type: "result", is_error: true, usage: { input_tokens: 0, output_tokens: 0 }, ...fields };
      };
    const q = fakeQuery([
      result({ subtype: "success", terminal_reason: "api_error", api_error_status: null, result: "provider request failed (auth): no credential for the request" }),
      result({ subtype: "error_during_execution", result: "the tool crashed" }),
      result({ subtype: "success", terminal_reason: "something_new", result: "an unknown stop" }),
      result({ subtype: "success" }),
      result({ subtype: "success", terminal_reason: "refusal", result: "I can't help with that." }),
      async function* () {
        yield { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Partial answer." } } };
        yield { type: "result", subtype: "success", is_error: true, terminal_reason: "refusal", result: "Partial answer.", usage: { input_tokens: 3, output_tokens: 2 } };
      },
      result({ subtype: "success", terminal_reason: "pause_turn_limit", result: "paused text" }),
      result({ subtype: "error_max_turns" }),
      async function* () {},
    ]);
    const { client, updates } = connect(q.fn);
    await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    await client.request("session/new", { cwd: "/work/project", mcpServers: [] });
    const prompt = () => client.request("session/prompt", { sessionId: "sess-1", prompt: [{ type: "text", text: "go" }] });
    const texts = () => updates.filter((u) => u["sessionUpdate"] === "agent_message_chunk").map((u) => (u["content"] as { text: string }).text);
    // provider failure (subtype success, is_error true): rejected with the result's own text.
    await expect(prompt()).rejects.toMatchObject({ code: -32603, message: "provider request failed (auth): no credential for the request" });
    // an error subtype: rejected as before.
    await expect(prompt()).rejects.toMatchObject({ code: -32603, message: "the tool crashed" });
    // an unknown terminal reason with is_error: rejected.
    await expect(prompt()).rejects.toMatchObject({ code: -32603, message: "an unknown stop" });
    // no text: the fallback names what is known.
    await expect(prompt()).rejects.toMatchObject({ code: -32603, message: "the turn failed (success)" });
    expect(texts()).toEqual([]);
    // a refusal with nothing streamed: ACP's refusal stop reason, and its text is shown as the answer.
    expect(await prompt()).toMatchObject({ stopReason: "refusal" });
    expect(texts()).toEqual(["I can't help with that."]);
    // a refusal whose partial text was streamed: refusal, and the text is not sent twice.
    expect(await prompt()).toEqual({ stopReason: "refusal", usage: { inputTokens: 3, outputTokens: 2 } });
    expect(texts()).toEqual(["I can't help with that.", "Partial answer."]);
    // the pause-turn limit and the turn cap keep theirs.
    expect(await prompt()).toMatchObject({ stopReason: "end_turn" });
    expect(await prompt()).toMatchObject({ stopReason: "max_turn_requests" });
    // a normal success resolves.
    expect(await prompt()).toEqual({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } });
  });

  test("a refused permission becomes the tool's denial; a cancel interrupts the turn and ends it cancelled", async () => {
    let release!: () => void;
    const q = fakeQuery([
      async function* ({ ask, signal }) {
        const v = await ask("Write", { file_path: "/work/a.txt", content: "x" }, { signal, toolUseID: "tu2" });
        yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu2", content: v.message ?? "", is_error: v.behavior !== "allow" }] } };
      },
      async function* ({ signal }) {
        await new Promise<void>((r) => {
          release = r;
          signal.addEventListener("abort", () => r(), { once: true });
        });
      },
    ]);
    const { client, updates, asks } = connect(q.fn, () => ({ outcome: { outcome: "selected", optionId: "reject_once" } }));
    await client.request("initialize", { protocolVersion: 1 });
    await client.request("session/new", { cwd: "/work", mcpServers: [] });
    await client.request("session/prompt", { sessionId: "sess-1", prompt: [{ type: "text", text: "Write a." }] });
    expect(asks[0]).toMatchObject({ toolCall: { kind: "edit", locations: [{ path: "/work/a.txt" }] } });
    expect(updates.at(-1)).toMatchObject({ sessionUpdate: "tool_call_update", toolCallId: "tu2", status: "failed", content: [{ content: { text: "The user refused this." } }] });
    const turn = client.request("session/prompt", { sessionId: "sess-1", prompt: [{ type: "text", text: "Wait." }] });
    await new Promise((r) => setTimeout(r, 20));
    client.notify("session/cancel", { sessionId: "sess-1" });
    expect(await turn).toMatchObject({ stopReason: "cancelled" });
    expect(q.seen.calls).toContain("interrupt");
    void release;
  });

  test("config options and modes reach the query; plan is the read-only mode; a resume uses the transcript", async () => {
    const q = fakeQuery([]);
    const { client, updates } = connect(q.fn);
    await client.request("initialize", { protocolVersion: 1 });
    await client.request("session/new", { cwd: "/work", mcpServers: [] });
    const r = (await client.request("session/set_config_option", { sessionId: "sess-1", configId: "mode", value: "plan" })) as { configOptions: { id: string; currentValue: string }[] };
    expect(r.configOptions.find((c) => c.id === "mode")!.currentValue).toBe("plan");
    await client.request("session/set_config_option", { sessionId: "sess-1", configId: "model", value: "fake-model-2" });
    await client.request("session/set_config_option", { sessionId: "sess-1", configId: "thought_level", value: "high" });
    await client.request("session/set_mode", { sessionId: "sess-1", modeId: "acceptEdits" });
    expect(q.seen.calls).toEqual(["mode:plan", "model:fake-model-2", "effort:high", "mode:acceptEdits"]);
    expect(updates.at(-1)).toEqual({ sessionUpdate: "current_mode_update", currentModeId: "acceptEdits" });
    const bad = await client.request("session/set_config_option", { sessionId: "sess-1", configId: "mode", value: "bypassPermissions" }).catch((e: unknown) => e);
    expect(bad).toBeInstanceOf(Error);
    await client.request("session/close", { sessionId: "sess-1" });
    const q2 = fakeQuery([]);
    const c2 = connect(q2.fn);
    await c2.client.request("initialize", { protocolVersion: 1 });
    await c2.client.request("session/resume", { sessionId: "sess-1", cwd: "/work", mcpServers: [] });
    expect(q2.seen.options).toMatchObject({ resume: "sess-1", cwd: "/work" });
    expect(q2.seen.options!["sessionId"]).toBeUndefined();
  });

  test("a session whose runtime ends before it is up is an error that says why, and can be opened again", async () => {
    let up = false;
    const works = fakeQuery([]);
    const logged: string[] = [];
    const query: AcpQueryFn = (args) => {
      if (up) return works.fn(args);
      const gen = (async function* (): AsyncGenerator<unknown> {
        await new Promise((r) => setTimeout(r, 5));
        throw Object.assign(new Error("runtime exited before init"), { reason: "the session is in use" });
      })();
      const gone = async (): Promise<never> => { throw new Error("the runtime has ended"); };
      return Object.assign(gen, { interrupt: gone, setModel: gone, setPermissionMode: gone, supportedModels: gone });
    };
    let client!: RpcPeer;
    const server = serveAcpAgent({ query, agentInfo: { name: "x", version: "0" }, write: (l) => queueMicrotask(() => client.feed(new TextEncoder().encode(l))), newId: () => "sess-1", log: (l) => logged.push(l) });
    client = new RpcPeer({ write: (l) => queueMicrotask(() => server.feed(l)), onRequest: async () => ({}), onNotification: () => {} });
    await client.request("initialize", { protocolVersion: 1 });
    const resume = () => client.request("session/resume", { sessionId: "sess-1", cwd: "/work", mcpServers: [] });
    expect(String(await resume().catch((e: unknown) => e))).toContain("couldn't be opened again (runtime exited before init: the session is in use)");
    expect(String(await client.request("session/new", { cwd: "/work", mcpServers: [] }).catch((e: unknown) => e))).toContain("couldn't be started");
    expect(logged[0]).toBe("acp: session sess-1 ended: runtime exited before init: the session is in use");
    up = true;
    expect(await resume()).toHaveProperty("modes");
    expect(works.seen.options).toMatchObject({ resume: "sess-1" });
    await server.close();
  });

  test("tool kinds and MCP server entries", () => {
    expect(["Read", "Edit", "Bash", "Grep", "WebFetch", "Task"].map(toolKindOf)).toEqual(["read", "edit", "execute", "search", "fetch", "other"]);
    expect(mcpServersOf([{ type: "http", name: "h", url: "https://x", headers: [{ name: "a", value: "b" }] }, { name: "nocommand" }])).toEqual({ h: { type: "http", url: "https://x", headers: { a: "b" } } });
  });
  test("the client's answer is the only allow: no settings files by default, never bypass, pre-allowing options refused", async () => {
    const q = fakeQuery([]);
    const { client } = connect(q.fn, undefined, { model: "m", allowDangerouslySkipPermissions: false, trustedWorkspace: true });
    await client.request("initialize", { protocolVersion: 1 });
    await client.request("session/new", { cwd: "/work", mcpServers: [] });
    expect(q.seen.options).toMatchObject({ settingSources: [], allowDangerouslySkipPermissions: false, permissionMode: "default" });
    const q2 = fakeQuery([]);
    const c2 = connect(q2.fn, undefined, { settingSources: ["project"] });
    await c2.client.request("initialize", { protocolVersion: 1 });
    await c2.client.request("session/new", { cwd: "/work", mcpServers: [] });
    expect(q2.seen.options!["settingSources"]).toEqual(["project"]);
    const write = () => {};
    for (const bad of [
      { allowedTools: ["Bash"] }, { permissionPromptToolName: "mcp__x__ask" }, { permissions: { allow: ["Bash(*)"] } },
      { serverManagedSettings: { permissions: { allow: ["Edit"] } } }, { allowDangerouslySkipPermissions: true },
    ]) {
      expect(() => serveAcpAgent({ query: q.fn, agentInfo: { name: "x", version: "0" }, write, options: bad })).toThrow(/without the client's answer/);
    }
  });

  test("an allow that arrives after its turn was cancelled is a refusal", async () => {
    let verdict: { behavior: string } | undefined;
    let answer!: (v: unknown) => void;
    const q = fakeQuery([
      async function* ({ ask, signal }) {
        verdict = await ask("Bash", { command: "rm -rf build" }, { signal: new AbortController().signal, toolUseID: "tu9" });
        void signal;
      },
    ]);
    const { client, asks } = connect(q.fn, () => new Promise((r) => (answer = r)));
    await client.request("initialize", { protocolVersion: 1 });
    await client.request("session/new", { cwd: "/work", mcpServers: [] });
    const turn = client.request("session/prompt", { sessionId: "sess-1", prompt: [{ type: "text", text: "Clean." }] });
    for (let i = 0; i < 50 && asks.length === 0; i++) await new Promise((r) => setTimeout(r, 2));
    expect(asks.length).toBe(1);
    client.notify("session/cancel", { sessionId: "sess-1" });
    await new Promise((r) => setTimeout(r, 10));
    answer({ outcome: { outcome: "selected", optionId: "allow_once" } });
    expect(await turn).toMatchObject({ stopReason: "cancelled" });
    expect(verdict?.behavior).toBe("deny");
  });

  test("plan mode is left only through an ExitPlanMode the client allowed, and the client is told the new mode", async () => {
    const q = fakeQuery([
      async function* ({ ask, signal }) {
        yield { type: "assistant", message: { content: [{ type: "tool_use", id: "tp1", name: "ExitPlanMode", input: { plan: "1. Fix it." } }] } };
        const v = await ask("ExitPlanMode", { plan: "1. Fix it." }, { signal, toolUseID: "tp1" });
        const allowed = v.behavior === "allow";
        yield {
          type: "user",
          message: { content: [{ type: "tool_result", tool_use_id: "tp1", is_error: !allowed, content: allowed ? JSON.stringify({ previousMode: "plan", newMode: "default" }) : "refused" }] },
        };
      },
    ]);
    const { client, updates, asks } = connect(q.fn);
    await client.request("initialize", { protocolVersion: 1 });
    await client.request("session/new", { cwd: "/work", mcpServers: [] });
    await client.request("session/set_mode", { sessionId: "sess-1", modeId: "plan" });
    await client.request("session/prompt", { sessionId: "sess-1", prompt: [{ type: "text", text: "Plan, then fix." }] });
    expect(asks[0]).toMatchObject({ toolCall: { kind: "switch_mode" } });
    expect(updates.find((u) => u["sessionUpdate"] === "tool_call")).toMatchObject({ kind: "switch_mode" });
    expect(updates.at(-1)).toEqual({ sessionUpdate: "current_mode_update", currentModeId: "default" });
    const r = (await client.request("session/set_config_option", { sessionId: "sess-1", configId: "thought_level", value: "low" })) as { configOptions: { id: string; currentValue: string }[] };
    expect(r.configOptions.find((c) => c.id === "mode")!.currentValue).toBe("default");
  });

  test("a resume takes only a session id this agent hands out; the sessions end when the link closes", async () => {
    const q = fakeQuery([]);
    const { client, server } = connect(q.fn);
    await client.request("initialize", { protocolVersion: 1 });
    for (const bad of ["../../etc/passwd", "a b", "*", "x".repeat(200)]) {
      expect(await client.request("session/resume", { sessionId: bad, cwd: "/work", mcpServers: [] }).catch((e: unknown) => e)).toBeInstanceOf(Error);
    }
    await client.request("session/new", { cwd: "/work", mcpServers: [] });
    // A line too long to read breaks the link: the agent ends every session and says it has ended.
    const small = serveAcpAgent({ query: fakeQuery([]).fn, agentInfo: { name: "x", version: "0" }, write: () => {} });
    small.feed(`${"x".repeat(33 * 1024 * 1024)}\n`);
    await small.ended;
    await server.close();
    await server.ended;
  });
});

describe("the JSON-RPC peer", () => {
  test("a value that cannot be sent as JSON is refused for that one call, and the link stays open", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const peer = new RpcPeer({ write: (line) => void sent.push(JSON.parse(line) as Record<string, unknown>), onRequest: () => ({ count: 10n }) });
    const waiting = peer.request("slow/thing");

    const refused = await peer.request("big/number", { count: 10n }).then(() => "answered", (err: Error) => `${err.name}: ${err.message}`);
    expect(refused).toContain("TypeError: big/number: the params cannot be sent as JSON");
    expect(() => peer.notify("big/note", { count: 10n })).toThrow("big/note: the params cannot be sent as JSON");
    expect(peer.closed).toBe(false);

    peer.feed('{"jsonrpc":"2.0","id":7,"method":"count/things"}\n');
    await new Promise((r) => setTimeout(r, 10));
    const answer = sent.find((m) => m["id"] === 7) as { error?: { code: number; message: string } } | undefined;
    expect(answer?.error?.code).toBe(-32603);
    expect(answer?.error?.message).toContain("count/things handler's result cannot be sent as JSON");

    peer.feed('{"jsonrpc":"2.0","id":0,"result":"done"}\n');
    expect(await waiting).toBe("done");
  });

  test("a notification handler that rejects is reported like one that throws", async () => {
    const stray: unknown[] = [];
    const onStray = (err: unknown): void => void stray.push(err);
    process.on("unhandledRejection", onStray);
    try {
      const reported: string[] = [];
      const peer = new RpcPeer({
        write: () => {},
        onNotification: async () => {
          throw new Error("the note could not be kept");
        },
        onBadLine: (reason) => void reported.push(reason),
      });
      peer.feed('{"jsonrpc":"2.0","method":"note/added"}\n');
      await new Promise((r) => setTimeout(r, 50));
      expect(reported).toEqual(["the note/added handler threw: the note could not be kept"]);
      expect(stray).toEqual([]);
    } finally {
      process.off("unhandledRejection", onStray);
    }
  });

  test("a request whose signal is already aborted is refused and not sent", async () => {
    const sent: string[] = [];
    const peer = new RpcPeer({ write: (line) => void sent.push(line) });
    const stop = new AbortController();
    stop.abort(new Error("stopped before it began"));
    const outcome = await Promise.race([
      peer.request("slow/thing", {}, { signal: stop.signal }).then(() => "answered", (err: Error) => `refused: ${err.message}`),
      new Promise<string>((r) => setTimeout(() => r("still waiting"), 200)),
    ]);
    expect(outcome).toBe("refused: stopped before it began");
    expect(sent).toEqual([]);
  });
});
