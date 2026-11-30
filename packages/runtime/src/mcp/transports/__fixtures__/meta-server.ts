// TEST-ONLY: a stdio MCP server whose one tool reports the `_meta` of the `tools/call` request it was called with, so a
// test can see what a real, separately-spawned server receives (mcp/tool-use-id-meta.test.ts). Reached only through that
// test, which spawns this file's absolute path.
import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

const server = new Server({ name: "meta-fixture", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler("tools/list", async () => ({
  tools: [
    { name: "meta_dump", description: "reports the _meta of this call", inputSchema: { type: "object", properties: {} } },
    { name: "plain", description: "ignores _meta", inputSchema: { type: "object", properties: {} } },
  ],
}));
server.setRequestHandler("tools/call", async (req) => {
  if (req.params.name === "meta_dump") return { content: [{ type: "text", text: JSON.stringify(req.params._meta ?? null) }] };
  if (req.params.name === "plain") return { content: [{ type: "text", text: "plain ok" }] };
  throw new Error(`fixture: unknown tool "${req.params.name}"`);
});
await server.connect(new StdioServerTransport());
