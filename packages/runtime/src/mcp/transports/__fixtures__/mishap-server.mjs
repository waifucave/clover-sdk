// TEST-ONLY: a stdio MCP server written by hand (no SDK), so it can do what a real server does on a bad
// day. Reached through mcp/test-fixtures.ts's mishapFixtureCommand(). Plain `.mjs` so any node runs it.
//
//   --mode <name>      what goes wrong (see the names below); "ok" by default
//   --pid-file <path>  write this process's pid there at start, so a test can see whether it still runs
//
// Every mode serves these tools: `echo` (answers "hi"), `die` (the process exits during the call),
// `structured` (a result with `structuredContent` and no content items), `chatter` (prints a line that is
// not JSON-RPC to stdout and never answers).
const args = process.argv.slice(2);
const flag = (name) => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};
const mode = flag("--mode") ?? "ok";
const pidFile = flag("--pid-file");
if (pidFile !== undefined) (await import("node:fs")).writeFileSync(pidFile, String(process.pid));

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const objectSchema = { type: "object", properties: {} };

function handle(message) {
  const { id, method, params } = message;
  if (method === "initialize") {
    // "stdout-noise": the server prints its log lines on stdout and never gets to the handshake.
    if (mode === "stdout-noise") {
      process.stdout.write("Starting example server on stdio...\n");
      return;
    }
    reply(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "mishap", version: "1.0.0" } });
    return;
  }
  if (method === "tools/list") {
    // "bad-tool-list": the list is not a list.
    if (mode === "bad-tool-list") return reply(id, { tools: "none today" });
    reply(id, { tools: ["echo", "die", "structured", "chatter"].map((name) => ({ name, inputSchema: objectSchema })) });
    return;
  }
  if (method === "tools/call") {
    if (params.name === "echo") return reply(id, { content: [{ type: "text", text: "hi" }] });
    if (params.name === "die") {
      process.stderr.write("panic: the example database went away\n");
      process.exit(1);
    }
    if (params.name === "structured") return reply(id, { content: [], structuredContent: { answer: 42 } });
    if (params.name === "chatter") {
      process.stdout.write("debug: handling the call\n");
      return;
    }
  }
  if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
}

let buffered = "";
process.stdin.on("data", (chunk) => {
  buffered += chunk.toString();
  for (let at = buffered.indexOf("\n"); at !== -1; at = buffered.indexOf("\n")) {
    const line = buffered.slice(0, at);
    buffered = buffered.slice(at + 1);
    if (line.trim() !== "") handle(JSON.parse(line));
  }
});
