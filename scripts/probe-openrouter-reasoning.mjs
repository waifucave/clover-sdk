// 0.0.56 (W7): the LIVE probe for OpenRouter -- Claude's reasoning sent back in a tool loop, Anthropic prompt caching
// through OpenRouter, and OpenRouter's reported cost. Since 2027-01-01 Claude goes over OpenRouter's Messages API. Run by
// the OWNER with their own key, never by a test, an agent or CI.
//
// PLAIN NODE ESM, importing the two provider packages BY NAME and nothing else, so the same file runs
// from a checkout (after `bun run build:packages`) and from a scratch project that installed the packed
// or published tarballs -- exactly the install a Node host has.
//
// WHAT IT DOES -- five requests and six checks, all through the shipped adapter, the stream assembler and the history
// renderer, i.e. the consumer's own path. A request that went over Chat Completions (the fallback) is said on its line:
//   1. haiku-text     openrouter/anthropic/claude-haiku-5.5, one short answer, with `systemBlocks` at
//                     scope org and `cacheTtl: "1h"` (W1): PASS when it answers and reports usage.
//   2. haiku-cache    the SAME prefix again: PASS when the provider reports a cache read (W1).
//   3. haiku-cost     PASS when OpenRouter's `usage.cost` arrived as `reportedCostUsd` on both calls (W5). OpenRouter's
//                     schema states the field for an unstreamed answer only, so a FAIL here says that a streamed one has
//                     none (or doesn't say `is_byok: false` with it; the diagnostics of step 5 name the keys) and the
//                     list price stands in its place.
//   4. sonnet-param   checked on the OUTGOING request before anything is judged on the response: PASS when it went to
//                     `/messages` with `output_config: { effort: "high" }` and adaptive thinking.
//   5. sonnet-call    openrouter/anthropic/claude-sonnet-5.5 at effort `high`, asked a question that
//                     needs a little reasoning before its one tool call: PASS when it calls the tool AND
//                     signed thinking blocks were captured (W7). Its line carries CONTENT-FREE stream
//                     diagnostics: event names, block and delta types, and the keys of `usage` -- names, never
//                     text or signatures.
//   6. sonnet-replay  the tool result sent back with the captured thinking blocks as they were: PASS when at least one
//                     was sent back, byte for byte, and the provider accepts it and answers. None sent back is a FAIL.
// Exactly ONE Sonnet tool round-trip (steps 4-5); the rest is Haiku 5.5, $0.10 / $0.50 per MTok. A run
// costs well under one US cent.
//
// THE KEY: read from ONE environment variable, OPENROUTER_API_KEY, by the package's own env credential
// store -- never from argv, never from a file, never from a Keychain. It is never printed, never logged,
// and every message this script prints passes `redact()`, which removes the key's value and any
// `sk-or-...` token. Output is step names, PASS/FAIL, token counts, costs, and the COUNT and `type`s of
// thinking blocks -- never model text, never a signature.
//
// Usage, from a checkout (the key already exported in your shell -- do not type it on the command line):
//   bun run build:packages && node scripts/probe-openrouter-reasoning.mjs
// From packed tarballs (`bun run release:pack` writes them):
//   mkdir probe && cd probe && npm init -y >/dev/null
//   npm install <path>/waifucave-clover-provider-catalog-<v>.tgz <path>/waifucave-clover-provider-runtime-<v>.tgz
//   cp <checkout>/scripts/probe-openrouter-reasoning.mjs . && node probe-openrouter-reasoning.mjs
// `--dry-run` answers every request from a canned in-process responder with a fake key (no network, no
// key needed), to check the probe's own plumbing. Its numbers are fabricated.
// Exit code: 0 when every step passes, 1 otherwise, 2 when OPENROUTER_API_KEY is unset.
const SONNET_EFFORT = "high";
import { createEnvCredentialStore, createHistoryRenderer, createRegistry, createShippedAdapters, assembledToMessage, foldProviderStream, setWinterIdentity } from "@waifucave/clover-provider-runtime";
import { loadCatalog } from "@waifucave/clover-provider-catalog";

const KEY_VAR = "OPENROUTER_API_KEY";
const DRY_RUN = process.argv.includes("--dry-run");
const env = DRY_RUN ? { [KEY_VAR]: "dry-run-not-a-key" } : { [KEY_VAR]: process.env[KEY_VAR] };
const secret = (env[KEY_VAR] ?? "").trim();

/** Every string this script prints goes through here. */
function redact(text) {
  let out = String(text);
  if (secret.length > 0) out = out.split(secret).join("[redacted]");
  out = out.replace(/sk-or-[A-Za-z0-9_-]+/g, "[redacted]").replace(/Bearer\s+\S+/gi, "Bearer [redacted]");
  return out.length > 1500 ? `${out.slice(0, 1500)}...` : out;
}
const say = (line) => console.log(redact(line));

if (!DRY_RUN && secret.length === 0) {
  say(`probe-openrouter-reasoning: ${KEY_VAR} is not set -- nothing was sent. Export it in your shell (never pass it as an argument), or run with --dry-run.`);
  process.exit(2);
}

if (DRY_RUN) installDryRunResponder();

// Every outgoing request BODY and address is kept (in memory, never printed) so a step can check what was sent. The
// headers -- where the key travels -- are not looked at.
const sentBodies = [];
const sentPaths = [];
// ...and every response's SSE stream is read a second time (a tee of the same bytes the adapter reads)
// into CONTENT-FREE facts: key names, value types, counts and token numbers. Never a string value.
const streamFacts = [];
const innerFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  sentPaths.push(new URL(typeof input === "string" ? input : input.url).pathname.replace("/api/v1", ""));
  try {
    sentBodies.push(JSON.parse(String(init?.body ?? "null")));
  } catch {
    sentBodies.push(null);
  }
  const response = await innerFetch(input, init);
  const facts = { done: undefined };
  facts.done = response.body === null ? Promise.resolve() : summarizeStream(response.clone(), facts);
  streamFacts.push(facts);
  return response;
};

/** Reads one SSE response into names and types only. */
async function summarizeStream(response, facts) {
  let text;
  try {
    text = await response.text();
  } catch {
    return;
  }
  facts.events = new Set();
  facts.blocks = new Set();
  facts.deltas = new Set();
  facts.usageKeys = new Set();
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue;
    let event;
    try {
      event = JSON.parse(line.slice(5));
    } catch {
      continue;
    }
    if (event === null || typeof event !== "object") continue;
    facts.events.add(String(event.type));
    if (event.content_block?.type !== undefined) facts.blocks.add(String(event.content_block.type));
    if (event.delta?.type !== undefined) facts.deltas.add(String(event.delta.type));
    for (const k of Object.keys(event.usage ?? {})) facts.usageKeys.add(k);
  }
}

const list = (set) => [...set].sort().join(",") || "-";
const describeFacts = (facts) => (facts?.events === undefined ? "stream: no diagnostics" : `stream: events=[${list(facts.events)}] blocks=[${list(facts.blocks)}] deltas=[${list(facts.deltas)}] usageKeys=[${list(facts.usageKeys)}]`);

const catalog = loadCatalog();
const registry = createRegistry(catalog);
for (const adapter of createShippedAdapters(catalog)) registry.register(adapter);
const renderer = createHistoryRenderer(registry);
const disposeIdentity = setWinterIdentity({ product: "winter-openrouter-probe", codexOriginator: "winter-openrouter-probe", contactUrl: "https://github.com/waifucave/clover-sdk" });

const ctx = {
  connection: { providerId: "openrouter" },
  credentials: createEnvCredentialStore({ env }),
  authRef: { kind: "env", name: KEY_VAR },
  stallTimeoutMs: 60_000,
  log: () => {},
};

function resolve(model) {
  const resolved = registry.resolve({ model, provider: { providerId: "openrouter" } });
  if (!("adapter" in resolved)) throw new Error(`could not resolve openrouter/${model}: ${resolved.code}`);
  const origin = { providerId: resolved.providerId, modelKey: resolved.modelKey, family: resolved.adapter.family, ...(resolved.continuationDomain !== undefined ? { continuationDomain: resolved.continuationDomain } : {}) };
  const target = { ...origin, readableState: "none" };
  return { resolved, origin, target };
}

// ~1,500 tokens of deterministic reference text: over the 512-token minimum cacheable prompt.
const REFERENCE = Array.from({ length: 120 }, (_, i) => `Reference line ${i + 1}: the probe's fixed context, kept byte-stable so the second request reads it from cache.`).join("\n");
const SYSTEM_A = "You are a terse assistant. Answer in at most five words.";

const results = [];
function record(step, pass, detail) {
  results.push({ step, pass });
  say(`${pass ? "PASS" : "FAIL"}  ${step.padEnd(14)} ${detail}`);
}
/** Which of OpenRouter's two ways the last request took. */
const wayTaken = () => (sentPaths.at(-1) === "/messages" ? "" : ` (fell back to ${sentPaths.at(-1) ?? "nothing"})`);
const usageLine = (u) => (u === undefined ? "no usage" : `in=${u.inputTokens} out=${u.outputTokens} cacheRead=${u.cacheReadTokens ?? 0} cacheWrite=${u.cacheWriteTokens ?? 0} cost=${u.reportedCostUsd ?? "absent"}`);
const failure = (err) => (err && typeof err === "object" && "error" in err ? `${err.error.code}${err.error.status !== undefined ? ` ${err.error.status}` : ""}: ${err.error.message}` : String(err && err.message ? err.message : err));

async function haikuCall() {
  const { resolved, target } = resolve("anthropic/claude-haiku-5.5");
  const request = {
    model: resolved.providerModelId,
    system: `${SYSTEM_A}\n\n${REFERENCE}`,
    systemBlocks: [
      { text: SYSTEM_A, cacheScope: "org" },
      { text: REFERENCE, cacheScope: "org" },
    ],
    cacheTtl: "1h",
    maxOutputTokens: 2000,
    messages: renderer.render([{ role: "user", content: "Say hello." }], new Map(), target),
  };
  return foldProviderStream(resolved.adapter.streamTurn(request, ctx));
}

async function main() {
  say(`probe-openrouter-reasoning${DRY_RUN ? " (DRY RUN: canned responses, fake key, no network)" : ""}`);
  let first;
  try {
    first = await haikuCall();
    record("haiku-text", first.kind === "text" && first.text.length > 0 && first.usage !== undefined, usageLine(first.usage) + wayTaken());
  } catch (err) {
    record("haiku-text", false, failure(err));
  }
  let second;
  try {
    second = await haikuCall();
    record("haiku-cache", (second.usage?.cacheReadTokens ?? 0) > 0, usageLine(second.usage) + wayTaken());
  } catch (err) {
    record("haiku-cache", false, failure(err));
  }
  record("haiku-cost", typeof first?.usage?.reportedCostUsd === "number" && typeof second?.usage?.reportedCostUsd === "number", `reportedCostUsd: ${first?.usage?.reportedCostUsd ?? "absent"}, ${second?.usage?.reportedCostUsd ?? "absent"}`);

  // --- the ONE Sonnet 5.5 tool round-trip -------------------------------------------------------
  const { resolved, origin, target } = resolve("anthropic/claude-sonnet-5.5");
  const tools = [{ name: "get_weather", description: "Returns today's weather for a city.", inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } }];
  const history = [
    {
      role: "user",
      content:
        "Think it through before you act. The city to look up is Oslo if (37 * 41) mod 7 is odd, otherwise Rome. Work out which, call get_weather once for that city, then answer in five words.",
    },
  ];
  const sonnetRequest = (messages) => ({ model: resolved.providerModelId, tools, effort: SONNET_EFFORT, maxOutputTokens: 8000, messages: renderer.render(messages, new Map(), target) });
  let call;
  let captured = [];
  try {
    const before = sentBodies.length;
    const pending = foldProviderStream(resolved.adapter.streamTurn(sonnetRequest(history), ctx));
    call = await pending.finally(() => {
      const sent = sentBodies[before];
      const ok = sentPaths[before] === "/messages" && sent?.output_config?.effort === SONNET_EFFORT && sent?.thinking?.type === "adaptive";
      record("sonnet-param", ok, ok ? `went to /messages with output_config: { effort: "${SONNET_EFFORT}" }` : sent === undefined ? "nothing was sent" : `went to ${sentPaths[before]} with output_config=${JSON.stringify(sent?.output_config)} thinking.type=${sent?.thinking?.type}`);
    });
    captured = (call.thinking?.blocks ?? []).filter((b) => typeof b.signature === "string" && b.signature.length > 0);
    const facts = streamFacts[streamFacts.length - 1];
    await facts?.done;
    record("sonnet-call", call.kind === "tool_use" && captured.length > 0, `kind=${call.kind} signed thinking blocks=${captured.length} ${usageLine(call.usage)}${wayTaken()}`);
    say(`      diagnostics  ${describeFacts(facts)}`);
  } catch (err) {
    record("sonnet-call", false, failure(err));
  }
  if (call?.kind === "tool_use") {
    history.push(assembledToMessage(call, origin));
    history.push({ role: "tool", content: call.calls.map((c) => ({ type: "tool_result", tool_use_id: c.id, content: "Sunny, 21 C." })) });
    try {
      const answer = await foldProviderStream(resolved.adapter.streamTurn(sonnetRequest(history), ctx));
      const sent = sentBodies[sentBodies.length - 1];
      const onWire = (sent?.messages ?? []).filter((m) => m.role === "assistant").flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === "thinking");
      const verbatim = onWire.length > 0 && JSON.stringify(onWire) === JSON.stringify(captured);
      record("sonnet-replay", answer.kind === "text" && answer.text.length > 0 && verbatim, `${onWire.length === 0 ? "0 thinking blocks sent back" : `sent ${onWire.length} thinking block${onWire.length === 1 ? "" : "s"} back, ${verbatim ? "verbatim" : "NOT verbatim"}`}; answered=${answer.kind === "text" && answer.text.length > 0}; ${usageLine(answer.usage)}${wayTaken()}`);
    } catch (err) {
      record("sonnet-replay", false, failure(err));
    }
  } else {
    record("sonnet-replay", false, "skipped: no tool call to answer");
  }

  const failed = results.filter((r) => !r.pass).length;
  say(failed === 0 ? `ALL ${results.length} STEPS PASS` : `${failed} OF ${results.length} STEPS FAILED`);
  return failed === 0 ? 0 : 1;
}

// --- the dry-run responder ----------------------------------------------------------------------
function installDryRunResponder() {
  const sse = (events) => new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  const turn = (blocks, stop, usage = {}) =>
    sse([
      { type: "message_start", message: { id: "dry", type: "message", role: "assistant", model: "dry", content: [], usage: { input_tokens: 100, output_tokens: 1, ...usage } } },
      ...blocks.flatMap(([content_block, ...deltas], index) => [{ type: "content_block_start", index, content_block }, ...deltas.map((delta) => ({ type: "content_block_delta", index, delta })), { type: "content_block_stop", index }]),
      { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 6, cost: 0.0002, is_byok: false } },
      { type: "message_stop" },
    ]);
  const text = (words) => [{ type: "text", text: "" }, { type: "text_delta", text: words }];
  let haikuCalls = 0;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    if (url !== "https://openrouter.ai/api/v1/messages") throw new Error(`dry run: refused a request to ${url}`);
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (String(body.model).includes("haiku")) return turn([text("Hello there.")], "end_turn", ++haikuCalls === 1 ? { cache_creation_input_tokens: 1500 } : { cache_read_input_tokens: 1500 });
    if (body.messages.some((m) => m.role === "assistant")) return turn([text("Sunny and mild.")], "end_turn");
    return turn(
      [
        [{ type: "thinking", thinking: "", signature: "" }, { type: "thinking_delta", thinking: "dry thinking" }, { type: "signature_delta", signature: "dry-signature" }],
        [{ type: "tool_use", id: "toolu_dry", name: "get_weather", input: {} }, { type: "input_json_delta", partial_json: '{"city":"Oslo"}' }],
      ],
      "tool_use",
    );
  };
}

let code = 1;
try {
  code = await main();
} catch (err) {
  say(`probe-openrouter-reasoning aborted: ${failure(err)}`);
} finally {
  disposeIdentity();
}
process.exit(code);
