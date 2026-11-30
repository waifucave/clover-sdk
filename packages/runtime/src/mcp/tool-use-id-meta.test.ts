// A tool call's own `tool_use_id` reaches the server that runs it, as `_meta["clover/toolUseId"]` (client.ts
// `TOOL_USE_ID_META_KEY`): on the `tools/call` request of a stdio / HTTP server, and as `extra._meta` of a host's
// in-process server's `callTool` (the `sdk_mcp_call` payload; the host SDK half is pinned in packages/sdk/src/query.test.ts).
// A host that keys per-call work by call id reads it there instead of inferring the call from the order hooks and calls arrive in.
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { ControlRequestFrame, RuntimeConfig, WinterFrame } from "@waifucave/clover-agent-sdk";
import { createInMemoryChannel } from "../protocol/channel.ts";
import { runEngine } from "../engine.ts";
import { scriptedProvider } from "../provider/mock.ts";
import { TOOL_USE_ID_META_KEY, connectMcpServer } from "./client.ts";
import { withHttpFixture, type FixtureServerSpec } from "./test-fixtures.ts";

const NO_ELICIT = async () => ({ action: "decline" as const });

test("the key is the runtime's own `clover/` style", () => {
  expect(TOOL_USE_ID_META_KEY).toBe("clover/toolUseId");
});

test("a stdio server receives the call's id in the tools/call request's _meta; a tool that ignores _meta is unaffected", async () => {
  const script = fileURLToPath(new URL("./transports/__fixtures__/meta-server.ts", import.meta.url));
  const client = await connectMcpServer({ cwd: process.cwd(), name: "meta-stdio", config: { command: process.execPath, args: [script], env: {} }, connectTimeoutMs: 8000, elicitationAsk: NO_ELICIT });
  try {
    const withId = await client.callTool("meta_dump", {}, { meta: { [TOOL_USE_ID_META_KEY]: "toolu_stdio_1" } });
    expect(JSON.parse((withId.content[0] as { text: string }).text)).toEqual({ [TOOL_USE_ID_META_KEY]: "toolu_stdio_1" });
    // Without the option no _meta is sent at all (as before).
    const without = await client.callTool("meta_dump", {});
    expect(JSON.parse((without.content[0] as { text: string }).text)).toBeNull();
    // A server that never looks at _meta answers the same with it.
    const plain = await client.callTool("plain", {}, { meta: { [TOOL_USE_ID_META_KEY]: "toolu_stdio_2" } });
    expect(plain).toEqual({ content: [{ type: "text", text: "plain ok" }] });
  } finally {
    await client.close();
  }
}, 30_000);

test("through a real engine: an HTTP server's tools/call carries the model's own tool_use id, one per call", async () => {
  const seen: Array<{ name: string; meta: unknown }> = [];
  const spec: FixtureServerSpec = {
    tools: [
      { name: "one", description: "a", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true }, handler: () => ({ content: [{ type: "text", text: "ONE" }] }) },
      { name: "two", description: "b", inputSchema: { type: "object", properties: {} }, handler: () => ({ content: [{ type: "text", text: "TWO" }] }) },
    ],
    resources: [],
    onToolCall: (params) => seen.push({ name: params.name, meta: params._meta }),
  };
  await withHttpFixture(spec, async (url) => {
    const provider = scriptedProvider([
      { kind: "tool_use", calls: [{ id: "toolu_a", name: "mcp__idsrv__one", input: {} }, { id: "toolu_b", name: "mcp__idsrv__two", input: {} }, { id: "toolu_c", name: "mcp__idsrv__one", input: {} }] },
      { kind: "text", text: "done" },
    ]);
    const config = {
      sessionId: `tool-use-id-meta-${randomUUID()}`,
      cwd: "/winter-fixture",
      model: "winter-test/echo",
      toolSearchEnabled: false,
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      mcpServers: { idsrv: { type: "http", url: url.href } },
    } as RuntimeConfig;
    const { host, runtime } = createInMemoryChannel();
    const done = runEngine({ config, input: runtime.input, output: runtime.output, provider, env: { MCP_CONNECTION_NONBLOCKING: "0" } });
    host.output.write({ type: "user", text: "go" });
    host.output.write({ type: "control_request", requestId: "end-1", subtype: "end_input", payload: undefined });
    for await (const f of host.input) void (f as WinterFrame | ControlRequestFrame);
    expect(await done).toBe(0);
  });
  const byName = (name: string) => seen.filter((s) => s.name === name).map((s) => (s.meta as Record<string, unknown> | undefined)?.[TOOL_USE_ID_META_KEY]).sort();
  expect(byName("one")).toEqual(["toolu_a", "toolu_c"]);
  expect(byName("two")).toEqual(["toolu_b"]);
}, 30_000);
