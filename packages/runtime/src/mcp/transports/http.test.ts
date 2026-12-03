import { describe, test, expect } from "bun:test";
import { Client } from "@modelcontextprotocol/client";
import { buildHttpTransport } from "./http.ts";
import { withHttpFixture, defaultFixtureSpec } from "../test-fixtures.ts";

describe("buildHttpTransport: Streamable HTTP over a real loopback Bun.serve server", () => {
  test("connects, lists tools, calls a tool, and reads resources", async () => {
    await withHttpFixture(defaultFixtureSpec(), async (url) => {
      const transport = buildHttpTransport({ type: "http", url: url.toString() });
      const client = new Client({ name: "http-transport-test", version: "1.0.0" });
      try {
        await client.connect(transport, { timeout: 5000 });
        const tools = await client.listTools();
        expect(tools.tools.map((t) => t.name).sort()).toEqual(["boom", "echo"]);
        const result = await client.callTool({ name: "echo", arguments: { text: "hi" } }, { timeout: 5000 });
        expect(result).toEqual({ content: [{ type: "text", text: "echo:hi" }] });
        const textRes = await client.readResource({ uri: "fixture://text.txt" });
        expect(textRes.contents).toEqual([{ uri: "fixture://text.txt", mimeType: "text/plain", text: "hello fixture world" }]);
      } finally {
        await client.close();
      }
    });
  });

  test("forwards configured headers on the initial request (requestInit.headers)", async () => {
    let seenHeader: string | null = null;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        seenHeader = req.headers.get("x-fixture-test");
        return new Response("not a real mcp server, just a header probe", { status: 400 });
      },
    });
    try {
      const transport = buildHttpTransport({ type: "http", url: `http://127.0.0.1:${server.port}/mcp`, headers: { "X-Fixture-Test": "yes" } });
      const client = new Client({ name: "header-probe", version: "1.0.0" });
      await client.connect(transport, { timeout: 2000 }).catch(() => {}); // the probe server never speaks real MCP -- only the header matters
      // `expect(seenHeader).toBe("yes")` mis-resolves bun:test's own expect() overload (it infers
      // the null-only overload for a `let` narrowed by a closure assignment tsc's control-flow
      // analysis doesn't see as reachable here) -- comparing a boolean sidesteps that overload
      // entirely rather than fighting the inferred type.
      expect(seenHeader === "yes").toBe(true);
      await client.close().catch(() => {});
    } finally {
      server.stop(true);
    }
  });

  test("connect() rejects (never hangs) against a server that never responds, bounded by the given timeout", async () => {
    const hungServer = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Promise<Response>(() => {}) });
    try {
      const transport = buildHttpTransport({ type: "http", url: `http://127.0.0.1:${hungServer.port}/mcp` });
      const client = new Client({ name: "timeout-test", version: "1.0.0" });
      const started = Date.now();
      await expect(client.connect(transport, { timeout: 200 })).rejects.toBeTruthy();
      expect(Date.now() - started).toBeLessThan(2000);
      await client.close().catch(() => {});
    } finally {
      hungServer.stop(true);
    }
  });
});

// GHSA-6prh-2h8m-c8cw (`@modelcontextprotocol/client` 2.3.0): an HTTP MCP server configured with a custom header (no sign-in, so the transport keeps the
// platform's redirect handling) that redirects to ANOTHER origin: that origin never receives the header, the session id or the request body.
describe("buildHttpTransport: a cross-origin redirect never carries the configured header or the body to the other origin", () => {
  for (const status of [302, 307, 308] as const) {
    test(`a ${status} to another origin (another loopback port): nothing configured reaches it`, async () => {
      const seen: { key: string | null; session: string | null; body: string }[] = [];
      const other = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
        seen.push({ key: req.headers.get("x-api-key"), session: req.headers.get("mcp-session-id"), body: await req.text() });
        return new Response("{}", { status: 400 });
      } });
      const first = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(null, { status, headers: { location: `http://127.0.0.1:${other.port}/mcp` } }) });
      try {
        const transport = buildHttpTransport({ type: "http", url: `http://127.0.0.1:${first.port}/mcp`, headers: { "X-API-Key": "dummy-redirect-key-1" } });
        const client = new Client({ name: "redirect-probe", version: "1.0.0" });
        await client.connect(transport, { timeout: 2000 }).catch(() => {});
        await client.close().catch(() => {});
        const leaked = seen.filter((s) => s.key !== null || s.body.includes("initialize"));
        console.log(`mcp http [cross-origin ${status}]: requests at the other origin=${seen.length} carrying the header or the body=${leaked.length}`);
        expect(leaked).toEqual([]);
      } finally {
        first.stop(true);
        other.stop(true);
      }
    });
  }
});
