// Server entries whose fields are not of the documented shape, against real servers (a spawned stdio one and
// an HTTP one on loopback): which are started as they are written, and which are listed as failed, and why.
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import type { McpServerConfigForProcessTransport, RuntimeConfig, WinterFrame } from "@waifucave/clover-agent-sdk";
import { runEngine } from "../engine.ts";
import { createInMemoryChannel } from "../protocol/channel.ts";
import { getRegisteredTool, type ToolExecutionContext } from "../tools/registry.ts";
import { createElicitationAsker } from "./elicitation.ts";
import type { McpEnvConfig } from "./env.ts";
import { createMcpLifecycle, resolveMcpServerSources, type McpLifecycle, type McpServerSource } from "./lifecycle.ts";
import type { McpServerState } from "./state.ts";
import { mishapFixtureCommand } from "./test-fixtures.ts";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CONNECT_MS = 15_000;
const TEST_MS = 30_000;
const ENV: McpEnvConfig = { enableToolSearch: "unset", connectionNonblocking: true, connectTimeoutMs: CONNECT_MS, timeoutMs: CONNECT_MS, discoveryCache: false, maxOutputTokens: 25000 };

let dir: string;
/** A program that is an MCP server whatever its arguments are. */
let program: string;
let http: ReturnType<typeof Bun.serve>;
let url: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "mcp-shapes-"));
  const { command, args } = mishapFixtureCommand("ok");
  program = join(dir, "server.sh");
  writeFileSync(program, `#!/bin/sh\nexec ${[command, ...args].map((part) => `'${part}'`).join(" ")}\n`);
  chmodSync(program, 0o755);
  http = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const { id, method } = (await req.json()) as { id?: unknown; method: string };
      if (id === undefined) return new Response(null, { status: 202 });
      if (method === "initialize") return Response.json({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "shapes", version: "1.0.0" } } });
      if (method === "tools/list") return Response.json({ jsonrpc: "2.0", id, result: { tools: [{ name: "echo", inputSchema: { type: "object", properties: {} } }] } });
      if (method === "tools/call") return Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: req.headers.get("x-example") ?? "hi" }] } });
      return Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
    },
  });
  url = `http://127.0.0.1:${http.port}/mcp`;
});
afterAll(async () => {
  await http.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

/** The entry, through resolution and a session's lifecycle, settled; and what its `echo` tool answers. */
async function started(entry: unknown): Promise<{ state: McpServerState; echo: string | undefined }> {
  const { resolved, rejected } = resolveMcpServerSources([{ origin: "settings", servers: { shaped: entry } }], { trustedWorkspace: true });
  expect(rejected).toEqual([]);
  const lifecycle = createMcpLifecycle({ cwd: dir, servers: resolved, envConfig: ENV, elicitationAsk: createElicitationAsker(undefined) });
  try {
    return await settled(lifecycle);
  } finally {
    await lifecycle.dispose();
  }
}
async function settled(lifecycle: McpLifecycle): Promise<{ state: McpServerState; echo: string | undefined }> {
  void lifecycle.start();
  const [state] = await lifecycle.stateSource.waitForPending(undefined, CONNECT_MS);
  const echo = await getRegisteredTool("mcp__shaped__echo")?.executor?.execute({}, {} as ToolExecutionContext);
  return { state: state!, echo: echo?.output };
}

describe("a server entry with an unusual field is started as it is written", () => {
  const stdio: Array<[string, Record<string, unknown>]> = [
    ["args null", { args: null }],
    ["args empty text", { args: "" }],
    ["args as one text, to a program that needs none", { args: "--stdio --verbose" }],
    ["env null", { env: null }],
    ["env an empty list", { env: [] }],
    ["env a list", { env: ["KEY=value"] }],
    ["env text", { env: "KEY=value" }],
    ["env values that are numbers and booleans", { env: { PORT: 8080, DEBUG: true } }],
  ];
  test.each(stdio)("stdio: %s", async (_label, fields) => {
    const { state, echo } = await started({ command: program, ...fields });
    expect(state).toMatchObject({ state: "connected" });
    expect(echo).toBe("hi");
  }, TEST_MS);

  const remote: Array<[string, unknown, string]> = [
    ["headers null", null, "hi"],
    ["headers an empty list", [], "hi"],
    ["headers empty text", "", "hi"],
    ["headers a list of name and value pairs", [["X-Example", "from the pair"]], "from the pair"],
  ];
  test.each(remote)("http: %s", async (_label, headers, answer) => {
    const { state, echo } = await started({ type: "http", url, headers });
    expect(state).toMatchObject({ state: "connected" });
    expect(echo).toBe(answer);
  }, TEST_MS);
});

describe("a server entry that cannot be started or reached is listed as failed with its reason", () => {
  const cases: Array<[string, unknown, string]> = [
    ["an empty command", { command: "" }, "stdio MCP server config has an empty 'command'"],
    ["a blank command", { command: "  " }, "stdio MCP server config has an empty 'command'"],
    ["args an object", { command: "example-server", args: { "--stdio": true } }, "stdio MCP server config 'args' must be a list, one entry per argument; got an object"],
    ["args a number", { command: "example-server", args: 5 }, "stdio MCP server config 'args' must be a list, one entry per argument; got a number"],
    ["a url without its scheme", { type: "http", url: "example.invalid/mcp" }, "http MCP server config 'url' must be an http:// or https:// address; got 19 characters that are not a URL with a host"],
    ["a url of another scheme", { type: "sse", url: "ws://example.invalid/mcp" }, "sse MCP server config 'url' must be an http:// or https:// address; got \"ws://example.invalid/mcp\""],
  ];
  test.each(cases)("%s", async (_label, entry, error) => {
    expect((await started(entry)).state).toMatchObject({ state: "failed", errorCode: "invalid_config", error });
  }, TEST_MS);

  test("a url is shown by its scheme, host and path only, and by its length when it names no host", async () => {
    const errorFor = async (value: string): Promise<string | undefined> => (await started({ type: "http", url: value })).state.error;
    expect(await errorFor("ftp://ada:example-password@example.invalid/mcp?key=example-key#example-fragment")).toBe("http MCP server config 'url' must be an http:// or https:// address; got \"ftp://example.invalid/mcp\"");
    for (const value of ["example.invalid/mcp?key=example-key", "ada:example-password@example.invalid/mcp", "https//example.invalid?key=example-key", "data:text/plain,example-key"]) {
      expect(await errorFor(value)).toBe(`http MCP server config 'url' must be an http:// or https:// address; got ${value.length} characters that are not a URL with a host`);
    }
  });

  test("a server that fails with its args written as one text says how args are written", async () => {
    const { state } = await started({ command: "example-mcp-server", args: "--stdio" });
    expect(state).toMatchObject({ state: "failed", errorCode: "spawn_failed" });
    expect(state.error).toContain("The config's 'args' must be a list, one entry per argument; got text");
  }, TEST_MS);

  test("a server that fails with its headers written as text says how headers are written", async () => {
    const { state } = await started({ type: "http", url, headers: "X-Example: 1" });
    expect(state.state).toBe("failed");
    expect(state.error).toContain("The config's 'headers' must be an object of header name to value; got text");
  }, TEST_MS);
});

describe("a live server change", () => {
  test("null fields are read as absent, and an entry that cannot be reached is added and listed as failed", async () => {
    const lifecycle = createMcpLifecycle({ cwd: dir, servers: [], envConfig: ENV, elicitationAsk: createElicitationAsker(undefined) });
    try {
      const servers = { local: { command: program, args: null, env: null }, remote: { type: "http", url, headers: null }, unreachable: { type: "http", url: "example.invalid/mcp" } } as unknown as Record<string, McpServerConfigForProcessTransport>;
      expect(await lifecycle.controlSeam.setServers(servers)).toEqual({ added: ["local", "remote", "unreachable"], removed: [], errors: {} });
      const states = await lifecycle.stateSource.waitForPending(undefined, CONNECT_MS);
      expect(states.map((s) => [s.name, s.state])).toEqual([["local", "connected"], ["remote", "connected"], ["unreachable", "failed"]]);
      expect(states[2]!.error).toContain("'url' must be an http:// or https:// address");
    } finally {
      await lifecycle.dispose();
    }
  }, TEST_MS);
});

test("a session's mcp_status lists a server whose entry cannot be reached as failed, and stderr has the reason", async () => {
  const lines: string[] = [];
  const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => void lines.push(args.join(" ")));
  try {
    const { host, runtime } = createInMemoryChannel();
    const config = { sessionId: "mcp-shape-status", cwd: dir, model: "winter-test/echo" } as RuntimeConfig;
    const extraMcpServerSources = [{ origin: "settings", servers: { remote: { type: "http", url: "example.invalid/mcp" } } }] as unknown as McpServerSource[];
    const done = runEngine({ config, input: runtime.input, output: runtime.output, provider: { generate: async () => ({ kind: "text", text: "ok" }) }, extraMcpServerSources });
    host.output.write({ type: "user", text: "hi" });
    host.output.write({ type: "control_request", requestId: "status-1", subtype: "mcp_status", payload: undefined });
    host.output.write({ type: "control_request", requestId: "end", subtype: "end_input", payload: undefined });
    const frames: WinterFrame[] = [];
    for await (const f of host.input) frames.push(f);
    expect(await done).toBe(0);
    const status = frames.find((f) => f.type === "control_response" && (f as { requestId?: string }).requestId === "status-1") as { payload?: { servers?: unknown[] } };
    expect(status.payload?.servers).toEqual([{ name: "remote", status: "failed" }]);
    expect(lines.filter((line) => line.includes('server "remote"'))).toEqual([`winter: mcp: server "remote" (declared in a settings file) cannot be connected -- http MCP server config 'url' must be an http:// or https:// address; got 19 characters that are not a URL with a host`]);
  } finally {
    spy.mockRestore();
  }
});
