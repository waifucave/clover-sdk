import { expect, test } from "bun:test";
import { foldProviderStream, runWithProviderTransport, type ProviderEvent, type ProviderMessageLike as Message, type TurnRequest, type ResolvedModel } from "@waifucave/clover-provider-runtime";
import { concatFrames, converseStreamEvent } from "@waifucave/clover-provider-runtime/testing";
import { adapterAsProvider } from "./bridge.ts";
import { createContextAccountant } from "../engine.ts";
import { createCompactionController } from "../compaction/controller.ts";
import { checkBody, providerIds, wireContext, wireNames, wires, type Wire } from "./history-check.test-support.ts";
import { summarizeOverPrefix, WINTER_PREFIX_SUMMARY_INSTRUCTION } from "../compaction/summarizer.ts";

const picture = { type: "image", source: { type: "base64", media_type: "image/png", data: "AQID" } } as const;
const user = (content: string): Message => ({ role: "user", content });
const round = (id: string): Message[] => [
  { role: "assistant", content: [{ type: "tool_use", id, name: "Read", input: { file: "private-name" } }] },
  { role: "tool", content: [{ type: "tool_result", tool_use_id: id, error: true, content: [{ type: "text", text: "private-result" }, picture] }] },
];
const talk = () => [user("begin"), ...round("original_a"), ...round("original_b"), { role: "assistant" as const, content: "done" }, user("Next\n  exactly as typed.")];
const refusal = (msg = "messages.2.content.0: invalid tool_result content", status = 400) =>
  Response.json({ error: { type: "invalid_request_error", message: msg } }, { status });
const sse = (...items: unknown[]) => new Response(items.map(item => "data: " + JSON.stringify(item) + "\n\n").join(""), { headers: { "content-type": "text/event-stream" } });
function answer(w: Wire): Response {
  if (w === "bedrock") return new Response(concatFrames([
    converseStreamEvent("messageStart", { role: "assistant" }),
    converseStreamEvent("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "yes" } }),
    converseStreamEvent("contentBlockStop", { contentBlockIndex: 0 }),
    converseStreamEvent("messageStop", { stopReason: "end_turn" }),
  ]).slice());
  if (w === "messages") return sse({ type: "message_start", message: { id: "m" } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "yes" } }, { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" } }, { type: "message_stop" });
  if (w === "google" || w === "vertex") return sse({ candidates: [{ index: 0, content: { parts: [{ text: "yes" }] }, finishReason: "STOP" }] });
  if (w === "chat" || w === "local") return sse({ choices: [{ index: 0, delta: { content: "yes" }, finish_reason: "stop" }] });
  return sse({ type: "response.output_text.delta", delta: "yes" }, { type: "response.completed", response: {} });
}

type Body = Record<string, unknown>;
async function send(wire: Wire, request: TurnRequest, serve: (body: Body, n: number) => Response) {
  const events: ProviderEvent[] = [];
  const logs: { kind: string; detail?: Record<string, unknown>; providerId: string }[] = [];
  const bodies: Body[] = [];
  await runWithProviderTransport(async (_, init) => {
    const body = JSON.parse(await new Response(init.body).text());
    bodies.push(body);
    return serve(body, bodies.length);
  }, async () => {
    for await (const event of wires[wire].streamTurn(request, wireContext(wire, logs))) events.push(event);
  });
  // Outside transport so an assertion failure can never become a network retry.
  for (const body of bodies) checkBody(wire, body);
  return { bodies, logs: logs.filter(l => l.kind === "provider.request.history-repair"), events };
}

for (const w of wireNames) {
  test(w + " an older model's history repair does not remove a new model's pictures or tool calls", async () => {
    const request = { messages: talk(), model: "fixture", cacheKey: w + "-switch-after-repair" };
    const before = await send(w, { ...request, model: "second" }, () => answer(w));
    const first = await send(w, request, (_, n) => n <= 2 ? refusal("invalid message history") : answer(w));
    expect(first.bodies).toHaveLength(3);
    expect(JSON.stringify(first.bodies.at(-1))).not.toContain("AQID");
    const switched = await send(w, { ...request, model: "second" }, () => answer(w));
    expect(switched.bodies).toEqual(before.bodies);
    const back = await send(w, request, () => answer(w));
    expect(back.bodies).toEqual([first.bodies.at(-1)!]);
  });

  test(w + " repairs only the named batch, then earlier rounds, then images, keeping each accepted prefix", async () => {
    for (const count of [1, 2, 3]) {
      const request = { messages: talk(), model: "fixture", cacheKey: w + "-repair-" + count };
      const before = structuredClone(request);
      const path = w === "google" || w === "vertex" ? "contents[2].parts[0]" : ["messages", "bedrock", "chat", "local"].includes(w) ? "messages.2.content.0" : "input[2]";
      const { bodies, events, logs } = await send(w, request, (_, n) =>
        n === 1 ? refusal(path + ": invalid tool_result private-error", 422) : n <= count ? refusal("invalid message history") : answer(w));
      expect(bodies.length).toBe(count + 1);
      expect(await foldProviderStream((async function* () { yield* events; })())).toMatchObject({ kind: "text", text: "yes" });
      expect(events.filter(e => e.type === "error")).toHaveLength(0);
      expect(logs.map(l => l.detail?.step)).toEqual(["message", "rounds", "words"].slice(0, count));
      expect(logs[0]).toMatchObject({ providerId: providerIds[w], detail: { status: 422, code: "invalid_request_error", rule: "pairing" } });
      expect(JSON.stringify(logs)).not.toMatch(/private|Next|AQID|original/);
      expect(request).toEqual(before);
      const prints = bodies.map(b => JSON.stringify(b));
      for (const [i, body] of prints.entries()) {
        expect(body).toContain("Next\\n  exactly as typed.");
        expect(body.match(/private-result/g)).toHaveLength(2);
        expect(body.match(/private-name/g)).toHaveLength(2);
        expect(body.match(/Tool call r/g) ?? []).toHaveLength(Math.min(i, 2));
        expect(body.match(/AQID/g) ?? []).toHaveLength(i === 3 ? 0 : 2);
        if (i === 3) expect(body).toContain("image omitted");
      }
      const again = await send(w, structuredClone(request), () => answer(w));
      expect(again.bodies).toEqual([bodies.at(-1)!]);
      expect(again.logs).toEqual([]);
      const more = await send(w, { ...request, messages: [...request.messages, { role: "assistant", content: "yes" }, user("also"), ...round("new_call")] }, () => answer(w));
      const key = bodies[0]!.messages ? "messages" : bodies[0]!.input ? "input" : "contents";
      const prefix = bodies.at(-1)![key] as unknown[];
      expect((more.bodies[0]![key] as unknown[]).slice(0, prefix.length)).toEqual(prefix);
      expect(JSON.stringify(more.bodies[0])).toContain("AQID");
      const other = await send(w, { ...request, cacheKey: "different", cacheGroup: request.cacheKey }, () => answer(w));
      expect(other.bodies[0]![key]).toEqual(bodies[0]![key]);
    }
  });

  test(w + " one terminal error after exhaustion, no remembered failed attempts", async () => {
    const request = { messages: talk(), model: "fixture", cacheKey: "failed" };
    const { bodies, events } = await send(w, request, () => refusal());
    expect(bodies).toHaveLength(4);
    expect(new Set(bodies.map(b => JSON.stringify(b))).size).toBe(4);
    expect(events).toMatchObject([{ type: "error", error: { status: 400, code: "bad_request" } }]);
    expect((await send(w, request, () => answer(w))).bodies).toEqual([bodies[0]!]);
  });
}

test("unrelated refusals never enter history recovery even when the error points into input", async () => {
  for (const msg of [
    "Your credit balance is too low", "incorrect API key", "rate limit", "usage quota", "unauthorized",
    "prompt is too long", "context length exceeded", "invalid model", "model not found", "policy violation",
    "content_filter", "blocked for safety", "image dimensions exceed maximum", "request too large",
  ]) {
    const { bodies, logs } = await send("messages", { messages: talk(), model: "fixture" }, () => refusal("messages.2.content.0: " + msg));
    expect(bodies).toHaveLength(1);
    expect(logs).toHaveLength(0);
  }
  for (const msg of ["invalid request", "invalid value for temperature", "tools.0.input_schema: required field", "invalid tool_choice"]) {
    expect((await send("responses", { model: "fixture", messages: talk() }, () => refusal(msg))).bodies).toHaveLength(1);
  }
});

test("even a first error frame with a 400 and a message path cannot restart the stream", async () => {
  for (const begun of [false, true]) {
    const { bodies, events } = await send("chat", { messages: talk(), model: "fixture" }, () =>
      sse(...(begun ? [{ choices: [{ index: 0, delta: { content: "part" } }] }] : []),
        { error: { code: 400, type: "invalid_request_error", message: "messages.2.content.0: invalid tool_result" } }));
    expect(bodies).toHaveLength(1);
    expect(events.at(-1)?.type).toBe("error");
    expect(events.filter(e => e.type === "text_delta")).toHaveLength(begun ? 1 : 0);
  }
});

test("a bound thinking refusal drops the invalid run, leaves the transcript alone and accepts new signatures", async () => {
  const think = { type: "thinking" as const, signature: "private-signature", thinking: "private-thinking" };
  const initial: Message[] = [user("q"), { role: "assistant", content: [think, { type: "redacted_thinking", data: "private-data" }, { type: "text", text: "answer" }] },
    user("q2"), { role: "assistant", content: [think, { type: "text", text: "answer2" }] }, user("q3")];
  const req = { model: "fixture", messages: initial, cacheKey: "signed" };
  const { bodies, logs } = await send("messages", req, (_, n) => n === 1 ? refusal("messages.1.content.0: invalid signature in thinking block bound to a different conversation") : answer("messages"));
  expect(bodies).toHaveLength(2);
  expect(JSON.stringify(bodies[0])).toContain("private-signature");
  expect(JSON.stringify(bodies[1])).not.toContain("private-");
  expect(JSON.stringify(bodies[1])).toContain("reasoning and signatures omitted");
  expect(JSON.stringify(logs)).not.toContain("private-");
  initial.push({ role: "assistant", content: [{ ...think, signature: "fresh" }, { type: "text", text: "answer3" }] }, user("q4"));
  const next = await send("messages", req, () => answer("messages"));
  expect(JSON.stringify(next.bodies)).toContain("fresh");
  expect(JSON.stringify(next.bodies)).not.toContain("private-signature");
  expect(JSON.stringify(initial)).toContain("private-signature");
});

test("the summary request can repair a refused cached prefix", async () => {
  const provider = adapterAsProvider({ adapter: wires.messages, providerId: "anthropic", providerModelId: "fixture", modelKey: "anthropic/fixture" } as ResolvedModel, wireContext("messages"));
  const req = { messages: talk(), cacheKey: "summary" };
  const sent: Body[] = [];
  await runWithProviderTransport(async (_, init) => {
    sent.push(JSON.parse(await new Response(init.body).text()));
    if (sent.length === 1) return refusal("prompt is too long: 400000 tokens > 200000 maximum");
    if (sent.length === 2) return refusal();
    return answer("messages");
  }, async () => {
    await expect(provider.generate(req)).rejects.toMatchObject({ contextOverflow: true });
    expect(await summarizeOverPrefix(provider, req, WINTER_PREFIX_SUMMARY_INSTRUCTION)).toBe("yes");
  });
  expect(sent).toHaveLength(3);
  for (const body of sent) checkBody("messages", body);
  expect(JSON.stringify(sent[2])).toContain("Tool result r");
  expect(JSON.stringify(sent[2])).toContain("private-result");
});

test("overflow compaction repairs the smaller redacted request without going back to the full prompt", async () => {
  const provider = adapterAsProvider({ adapter: wires.messages, providerId: "anthropic", providerModelId: "fixture", modelKey: "anthropic/fixture" } as ResolvedModel, wireContext("messages"));
  const messages = [...talk(), { role: "assistant" as const, content: "ack" }, user("last turn")];
  const before = structuredClone(messages);
  const sent: Body[] = [];
  const compact = await runWithProviderTransport(async (_, init) => {
    sent.push(JSON.parse(await new Response(init.body).text()));
    return sent.length === 1 ? refusal("messages.1: invalid assistant message role") : answer("messages");
  }, () => createCompactionController({ retainedPairs: 1 }).compact({
    messages, provider, reason: "overflow", trigger: "auto", customInstructions: null, accountant: createContextAccountant(),
    prefixRequest: { messages, tools: [{ name: "Read", description: "read", inputSchema: { type: "object" } }] },
  }));
  expect(compact.summary).toBe("yes");
  expect(sent).toHaveLength(2);
  expect(sent[1]!.messages).toHaveLength(1);
  for (const body of sent) {
    checkBody("messages", body);
    expect(body.tools).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("AQID");
    expect(JSON.stringify(body)).toContain("begin");
    expect(JSON.stringify(body)).not.toContain("last turn");
  }
  expect(messages).toEqual(before);
});

test("a summary refused for an unknown reason is asked for once more in its smaller form; payment, sign-in and model failures are not", async () => {
  const provider = adapterAsProvider({ adapter: wires.messages, providerId: "anthropic", providerModelId: "fixture", modelKey: "anthropic/fixture" } as ResolvedModel, wireContext("messages"));
  const messages = [...talk(), { role: "assistant" as const, content: "ok" }, user("last turn")];
  for (const [status, message, times] of [[400, "the request could not be processed", 2], [400, "credit balance is too low", 1], [401, "unauthorized", 1], [404, "model not found", 1]] as const) {
    let requests = 0;
    await expect(runWithProviderTransport(async () => {
      requests++;
      return refusal(message, status);
    }, () => createCompactionController({ retainedPairs: 1 }).compact({
      messages, provider, trigger: "manual", customInstructions: null, accountant: createContextAccountant(), prefixRequest: { messages },
    }))).rejects.toMatchObject({ status });
    expect(requests, message).toBe(times);
  }
});

test("a structured 422 after a long diagnostic points to a split parallel batch on the wire", async () => {
  const messages = talk();
  messages.splice(1, 2, ...[round("a")[0]!, round("b")[0]!, round("b")[1]!, round("a")[1]!]);
  const { bodies, logs } = await send("responses", { model: "fixture", messages }, (_, n) => n === 1
    ? Response.json({ detail: [{ msg: "invalid field " + "private ".repeat(80), loc: ["body", "input", 6, "output", 0] }] }, { status: 422 })
    : answer("responses"));
  expect(bodies).toHaveLength(2);
  expect(JSON.stringify(bodies[1])).toContain('"call_id":"a"');
  expect(JSON.stringify(bodies[1])).toContain('"call_id":"b"');
  expect(JSON.stringify(bodies[1])).not.toContain("original_b");
  expect(logs[0]?.detail?.place).toBe("input.6.output.0");
  expect(JSON.stringify(logs)).not.toContain("private");
});

test("a current signed call stays paired with its native reasoning when past calls change", async () => {
  for (const w of ["google", "responses"] as const) {
    const active = round("active");
    const items = w === "google" ? [{ kind: "function-call", partIndex: 0, signature: "current-signature", callId: "active" }]
      : [{ type: "reasoning", summary: [], encrypted_content: "current-signature" }];
    active[0]!.nativeState = { family: wires[w].family, continuationDomain: "current", items };
    const messages = [...talk(), ...active];
    const { bodies, events } = await send(w, { model: w === "google" ? "gemini-3-fixture" : "fixture", messages }, (_, n) =>
      n === 1 ? refusal("invalid message history") : answer(w));
    expect(bodies).toHaveLength(2);
    expect(events.at(-1)?.type).toBe("done");
    expect(JSON.stringify(bodies[1])).toContain("current-signature");
    expect(JSON.stringify(bodies[1])).not.toContain("original_a");
    if (w === "responses") expect(JSON.stringify(bodies[1]).match(/"call_id":"active"/g)).toHaveLength(2);
  }
});

test("a stop on the refusal never opens a repair attempt", async () => {
  const stop = new AbortController();
  const { bodies } = await send("messages", { messages: talk(), model: "fixture", signal: stop.signal }, () => {
    stop.abort();
    return refusal();
  });
  expect(bodies).toHaveLength(1);
});
