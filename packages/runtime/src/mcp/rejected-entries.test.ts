// A server declaration that cannot be loaded is named on stderr: its name, where it was declared and why.
import { describe, expect, spyOn, test } from "bun:test";
import type { RuntimeConfig, WinterFrame } from "@waifucave/clover-agent-sdk";
import { createInMemoryChannel } from "../protocol/channel.ts";
import { runEngine } from "../engine.ts";
import { rejectedMcpServerWarnings, resolveMcpServerSources, type McpServerSource } from "./lifecycle.ts";

const MALFORMED: Record<string, unknown> = {
  nocmd: {},
  empty: null,
  bare: "npx notes-server",
  odd: { type: "carrier-pigeon", command: "true" },
  nourl: { type: "http" },
};

describe("rejectedMcpServerWarnings", () => {
  test("one line per rejected entry, with its name, origin and reason", () => {
    const sources = [{ origin: "project", servers: MALFORMED }] as unknown as McpServerSource[];
    const { rejected } = resolveMcpServerSources(sources, { trustedWorkspace: true });
    expect(rejectedMcpServerWarnings(rejected)).toEqual([
      `winter: mcp: server "nocmd" (declared in the project's MCP config) was not loaded -- stdio MCP server config is missing a string 'command'`,
      `winter: mcp: server "empty" (declared in the project's MCP config) was not loaded -- MCP server config must be an object`,
      `winter: mcp: server "bare" (declared in the project's MCP config) was not loaded -- MCP server config must be an object`,
      `winter: mcp: server "odd" (declared in the project's MCP config) was not loaded -- unrecognized MCP server config "type": "carrier-pigeon"`,
      `winter: mcp: server "nourl" (declared in the project's MCP config) was not loaded -- http MCP server config is missing a string 'url'`,
    ]);
  });

  test("a settings-file entry is named as such, and nothing is said when nothing was rejected", () => {
    const { rejected } = resolveMcpServerSources([{ origin: "settings", servers: { nocmd: {} } }] as unknown as McpServerSource[], { trustedWorkspace: true });
    expect(rejectedMcpServerWarnings(rejected)).toEqual([`winter: mcp: server "nocmd" (declared in a settings file) was not loaded -- stdio MCP server config is missing a string 'command'`]);
    expect(rejectedMcpServerWarnings([])).toEqual([]);
  });
});

describe("a session with a malformed server entry", () => {
  test("reports the entry on stderr and still runs, with the well-formed server beside it loaded", async () => {
    const lines: string[] = [];
    const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => void lines.push(args.join(" ")));
    try {
      const { host, runtime } = createInMemoryChannel();
      const config = { sessionId: "mcp-rejected-entry", cwd: "/winter-fixture", model: "winter-test/echo", mcpServers: { probe: { type: "sdk", name: "probe", tools: [{ name: "echo", inputSchema: { type: "object" } }] } } } as RuntimeConfig;
      const extraMcpServerSources = [{ origin: "settings", servers: { nocmd: {} } }] as unknown as McpServerSource[];
      const done = runEngine({ config, input: runtime.input, output: runtime.output, provider: { generate: async () => ({ kind: "text", text: "ok" }) }, extraMcpServerSources });
      host.output.write({ type: "control_request", requestId: "status-1", subtype: "mcp_status", payload: undefined });
      host.output.write({ type: "user", text: "hi" });
      host.output.write({ type: "control_request", requestId: "end", subtype: "end_input", payload: undefined });
      const frames: WinterFrame[] = [];
      for await (const f of host.input) frames.push(f);
      expect(await done).toBe(0);
      const status = frames.find((f) => f.type === "control_response" && (f as { requestId?: string }).requestId === "status-1") as { payload?: { servers?: Array<{ name: string }> } };
      expect(status.payload?.servers?.map((s) => s.name)).toEqual(["probe"]);
      expect(lines.filter((l) => l.includes('server "nocmd"'))).toEqual([`winter: mcp: server "nocmd" (declared in a settings file) was not loaded -- stdio MCP server config is missing a string 'command'`]);
    } finally {
      spy.mockRestore();
    }
  });
});
