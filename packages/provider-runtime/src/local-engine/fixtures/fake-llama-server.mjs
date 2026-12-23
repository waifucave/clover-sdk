// TEST-ONLY: stands in for `llama-server`: its `--port`, its key, `/health`, `/props` and a streamed chat answer. It says
// what it was asked, so a test can see the request; no model, no network.
import { createServer } from "node:http";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const at = (name) => args[args.indexOf(name) + 1];
const log = process.env.FAKE_LOG;
const say = (line) => { if (log) appendFileSync(log, `${line}\n`); };
if (process.env.FAKE_FAIL === "1") { process.stderr.write("error: no such model\n"); process.exit(3); }
const key = process.env.LLAMA_API_KEY;
const chip = !(args.includes("--device") && at("--device") === "none");
if (process.env.FAKE_CHIP === "broken" && chip) { say(`start ${process.pid} ${JSON.stringify(args)}`); process.stderr.write("error: the driver\n"); process.exit(3); }
say(`start ${process.pid} ${JSON.stringify(args)}`);
const sse = (res, value) => res.write(`data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`);
const chunk = (delta, finish = null) => ({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] });

let slot = "";
const server = createServer(async (req, res) => {
  if (req.url === "/health") { res.end("{}"); return; }
  if (req.headers.authorization !== `Bearer ${key}`) { res.statusCode = 401; res.end("{}"); return; }
  if (req.url === "/props") { res.end("{}"); return; }
  // Its one slot: what the last chat asked, saved and brought back as a file.
  const action = /^\/slots\/0\?action=(save|restore)$/.exec(req.url);
  let body = "";
  for await (const part of req) body += part;
  const ask = JSON.parse(body);
  if (action) {
    const file = join(at("--slot-save-path"), ask.filename);
    if (process.env.FAKE_SAVE_MS) await new Promise((r) => { setTimeout(r, Number(process.env.FAKE_SAVE_MS)); });
    say(`${action[1]} ${ask.filename}`);
    try { if (action[1] === "save") writeFileSync(file, slot); else { slot = readFileSync(file, "utf8"); if (slot.startsWith("broken")) throw new Error(); } } catch { res.statusCode = 400; return void res.end("{}"); }
    return void res.end(JSON.stringify({ n_restored: slot.length }));
  }
  slot = JSON.stringify(ask.messages);
  say(`ask ${body}`);
  const last = ask.messages.at(-1);
  const text = typeof last.content === "string" ? last.content : JSON.stringify(last.content);
  if (text.includes("OVERFLOW")) {
    res.statusCode = 400;
    res.end(JSON.stringify({ error: { code: 400, message: "request (20000 tokens) exceeds the available context size (16384 tokens), try increasing it", type: "exceed_context_size_error", n_prompt_tokens: 20000, n_ctx: 16384 } }));
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  if (text.includes("CRASH") && chip) process.exit(4);
  if (text.includes("FOREVER")) {
    let n = 0;
    const timer = setInterval(() => sse(res, chunk({ content: `${n++} ` })), 10);
    res.once("close", () => { clearInterval(timer); say("closed"); });
    return;
  }
  if (ask.tools?.length > 0 && last.role !== "tool") {
    sse(res, chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: ask.tools[0].function.name, arguments: "{\"pa" } }] }));
    sse(res, chunk({ tool_calls: [{ index: 0, function: { arguments: "th\":\"a\"}" } }] }));
    sse(res, chunk({}, "tool_calls"));
  } else {
    sse(res, chunk({ role: "assistant", content: "Hel" }));
    sse(res, chunk({ content: "lo" }));
    sse(res, chunk({}, "stop"));
  }
  sse(res, { id: "c1", object: "chat.completion.chunk", choices: [], usage: { prompt_tokens: Number(/TOKENS (\d+)/.exec(text)?.[1] ?? 7), completion_tokens: 2 } });
  sse(res, "[DONE]");
  res.end();
});
server.listen(Number(at("--port")), "127.0.0.1");
process.on("SIGTERM", () => { setTimeout(() => { say("stop"); process.exit(0); }, Number(process.env.FAKE_STOP_MS ?? 0)); });
