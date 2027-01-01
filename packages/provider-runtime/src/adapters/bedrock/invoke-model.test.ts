// Claude on Bedrock through InvokeModel: what goes out, what comes back, and when Converse is used instead. The shapes are
// AWS's (https://docs.aws.amazon.com/bedrock/latest/userguide/model-parameters-anthropic-claude-messages-request-response.html
// and .../model-parameters-anthropic-claude-messages-tool-use.html) and Anthropic's
// (https://platform.claude.com/docs/en/build-with-claude/claude-on-amazon-bedrock-legacy), read 2027-01-01.
import { afterEach, describe, expect, test } from "bun:test";
import { bedrockUsesInvokeModel, loadCatalog } from "@waifucave/clover-provider-catalog";
import { createMemoryCredentialStore } from "../../credentials/memory.ts";
import type { ProviderContext, ProviderEvent, ProviderMessageLike, TurnRequest } from "../../types.ts";
import { createBedrockConverseAdapter } from "./converse.ts";
import { concatFrames, converseStreamEvent, converseStreamException, invokeModelChunk, invokeModelTurn, verifySigV4 } from "./testing.ts";

const ROWS = loadCatalog().models.filter((m) => m.providerId === "bedrock");
const OPUS = "global.anthropic.claude-opus-5-6";
const SECRET = "test-secret-access-key";
const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});

interface Sent {
  url: string;
  headers: Headers;
  text: string;
  body: Record<string, any>;
}

function stub(answer: (sent: Sent, index: number) => Response): Sent[] {
  const sent: Sent[] = [];
  globalThis.fetch = (async (url: string, init: { headers: Record<string, string>; body: string | Uint8Array }) => {
    const text = typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body);
    const one = { url: String(url), headers: new Headers(init.headers), text, body: JSON.parse(text) as Record<string, any> };
    sent.push(one);
    return answer(one, sent.length - 1);
  }) as unknown as typeof fetch;
  return sent;
}

const stream = (frames: Uint8Array[]): Response => new Response(concatFrames(frames) as Uint8Array<ArrayBuffer>, { headers: { "content-type": "application/vnd.amazon.eventstream" } });
const hello = (): Response => stream(invokeModelTurn([{ type: "text", text: "hello" }]));
const converseHello = (): Response => stream([converseStreamEvent("messageStart", { role: "assistant" }), converseStreamEvent("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "from converse" } }), converseStreamEvent("contentBlockStop", { contentBlockIndex: 0 }), converseStreamEvent("messageStop", { stopReason: "end_turn" }), converseStreamEvent("metadata", { usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } })]);
const refusal = (status: number, type: string | undefined, message: string): Response => new Response(JSON.stringify({ message }), { status, headers: type === undefined ? {} : { "x-amzn-errortype": type } });
const either = (sent: Sent): Response => (sent.url.endsWith("/converse-stream") ? converseHello() : hello());

const authRef = { kind: "keychain" as const, account: "bedrock:test" };
const context = (connection: Partial<ProviderContext["connection"]> = {}): ProviderContext => ({
  connection: { providerId: "bedrock", region: "us-east-1", ...connection },
  authRef,
  credentials: createMemoryCredentialStore([[authRef, { kind: "aws", accessKeyId: "test-access-key-id", secretAccessKey: SECRET, sessionToken: "test-session" }]]),
  stallTimeoutMs: 2000,
  log() {},
});
const adapterFor = (over: Partial<Parameters<typeof createBedrockConverseAdapter>[0]> = {}) => createBedrockConverseAdapter({ descriptors: (model) => ROWS.find((m) => m.upstreamId === model), retry: { sleep: async () => {} }, ...over });
async function turn(req: Partial<TurnRequest> = {}, ctx = context(), adapter = adapterFor()): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const event of adapter.streamTurn({ model: OPUS, messages: [{ role: "user", content: "hi" }], ...req }, ctx)) events.push(event);
  return events;
}
const text = (events: ProviderEvent[]): string => events.map((e) => (e.type === "text_delta" ? e.text : "")).join("");
const failure = (events: ProviderEvent[]) => events.find((e) => e.type === "error")?.error;
const way = (sent: Sent): string => sent.url.slice(sent.url.lastIndexOf("/") + 1);
const tool = (name: string, deferLoading?: true) => ({ name, description: `${name} does it`, inputSchema: { type: "object" }, ...(deferLoading ? { deferLoading } : {}) });

describe("which way a model is asked", () => {
  test("every current Claude model goes through InvokeModel; Opus 4.1, 3.5 Sonnet and every other maker's stay on Converse", async () => {
    const sent = stub(either);
    for (const row of ROWS) {
      await turn({ model: row.upstreamId });
      const older = /claude-(?:opus-4-1|3-5)/.test(row.upstreamId);
      expect([row.key, way(sent.at(-1)!)]).toEqual([row.key, row.modelFamily === "claude" && !older ? "invoke-with-response-stream" : "converse-stream"]);
      expect(bedrockUsesInvokeModel(row)).toBe(way(sent.at(-1)!) === "invoke-with-response-stream");
    }
    expect(sent.length).toBeGreaterThan(90);
  });

  test("a model that isn't in the catalog, and one that isn't streamed, stay on Converse", async () => {
    const sent = stub((one) => (one.url.endsWith("/converse") ? Response.json({ output: { message: { role: "assistant", content: [{ text: "whole" }] } }, stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } }) : either(one)));
    await turn({ model: "arn:aws:bedrock:us-east-1:111122223333:application-inference-profile/abc" });
    await turn({}, context(), adapterFor({ streaming: () => false }));
    expect(sent.map(way)).toEqual(["converse-stream", "converse"]);
  });
});

describe("a request through InvokeModel", () => {
  test("names the model in the path and the version and betas in the body, and is signed over exactly what is sent", async () => {
    const sent = stub(hello);
    const events = await turn({ system: "Rules.", tools: [tool("Read"), tool("Late", true)], messages: [{ role: "user", content: "hi" }, { role: "system", content: [], outputConfig: { effort: "low" } }], effort: "high" });
    expect(text(events)).toBe("hello");
    const { url, headers, body } = sent[0]!;
    expect(url).toBe(`https://bedrock-runtime.us-east-1.amazonaws.com/model/${OPUS}/invoke-with-response-stream`);
    expect(Object.keys(body).sort()).toEqual(["anthropic_beta", "anthropic_version", "max_tokens", "messages", "output_config", "system", "thinking", "tools"]);
    expect(body["anthropic_version"]).toBe("bedrock-2023-05-31");
    expect(body["anthropic_beta"]).toEqual(["thinking-binding-controls-2026-08-01", "mid-conversation-output-config-2026-07-01"]);
    expect(body["thinking"]).toEqual({ type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } });
    expect(body["tools"][1]).toMatchObject({ name: "Late", defer_loading: true });
    expect(body["messages"][1]).toEqual({ role: "system", content: [], output_config: { effort: "low" } });
    expect(headers.get("anthropic-beta")).toBeNull();
    expect(headers.get("x-amz-security-token")).toBe("test-session");
    expect(await verifySigV4({ method: "POST", url, headers, body: new TextEncoder().encode(sent[0]!.text), secretAccessKey: SECRET })).toMatchObject({ ok: true });
  });

  test("a saved short id is completed for its Region, which also signs", async () => {
    const sent = stub(hello);
    await turn({ model: "anthropic.claude-haiku-4-5" }, context({ region: "eu-central-1" }));
    expect(sent[0]!.url).toBe("https://bedrock-runtime.eu-central-1.amazonaws.com/model/eu.anthropic.claude-haiku-4-5-20251001-v1%3A0/invoke-with-response-stream");
    expect(sent[0]!.headers.get("authorization")).toContain("/eu-central-1/bedrock/aws4_request");
  });

  test("the cached parts are marked as the Messages dialect marks them, an hour where it is asked", async () => {
    const sent = stub(hello);
    await turn({ system: "Rules.Now.", systemBlocks: [{ text: "Rules.", cacheScope: "global" }, { text: "Now.", cacheScope: null }], cacheTtl: "1h", messageCacheTtl: { rolling: "1h" } });
    const mark = { type: "ephemeral", ttl: "1h" };
    expect(sent[0]!.body["system"]).toEqual([{ type: "text", text: "Rules.", cache_control: mark }, { type: "text", text: "Now." }]);
    expect(sent[0]!.body["messages"][0].content[0].cache_control).toEqual(mark);
  });

  test("Opus 4.5 gets the beta its effort needs; the others need none", async () => {
    const sent = stub(hello);
    await turn({ model: "us.anthropic.claude-opus-4-5-20251101-v1:0", effort: "low" });
    await turn({ model: "us.anthropic.claude-opus-4-7", effort: "low" });
    expect(sent[0]!.body).toMatchObject({ output_config: { effort: "low" }, anthropic_beta: ["effort-2025-11-24"] });
    expect(sent[1]!.body["output_config"]).toEqual({ effort: "low" });
    expect(sent[1]!.body["anthropic_beta"]).toBeUndefined();
  });

  // The names are in AWS's table of `anthropic_beta` and on its pages for tool use, thinking-block binding and adaptive thinking.
  test("whatever is asked for, a model is sent only the betas and fields documented for it", async () => {
    const sent = stub(hello);
    const allowed = (id: string): string[] => [
      ...(/opus-4\.5|haiku-4\.5/.test(id) ? ["interleaved-thinking-2025-05-14"] : []),
      ...(id === "claude-opus-4.5" ? ["effort-2025-11-24"] : []),
      ...(/(?:opus|sonnet|haiku)-5\.[56]|fable-5\.[12]|mythos-5\.2/.test(id) ? ["thinking-binding-controls-2026-08-01"] : []),
    ];
    const fields = ["anthropic_beta", "anthropic_version", "max_tokens", "messages", "output_config", "system", "thinking", "tool_choice", "tools"];
    const seen = new Map<string, Set<string>>();
    for (const row of ROWS.filter(bedrockUsesInvokeModel)) {
      for (const effort of [undefined, ...(row.reasoning?.efforts ?? [])] as Array<TurnRequest["effort"]>) {
        for (const thinking of [undefined, { type: "adaptive" }, { type: "enabled", budgetTokens: 2048 }, { type: "disabled" }] as Array<TurnRequest["thinking"]>) {
          const before = sent.length;
          const asked = { model: row.upstreamId, system: "Rules.", systemBlocks: [{ text: "Rules.", cacheScope: "global" as const }], tools: [tool("Read"), tool("Late", true)], toolChoice: { type: "auto" as const }, cacheTtl: "1h" as const, messageCacheTtl: { rolling: "1h" as const }, requestSummary: true, cacheKey: "one", ...(effort ? { effort } : {}), ...(thinking ? { thinking } : {}) };
          // A model without the mode says so before a byte is sent, as on Converse.
          if (thinking?.type === "adaptive" && row.unsupportedParameters.includes("thinking.type.adaptive")) continue;
          await turn(asked);
          expect([row.key, sent.length - before]).toEqual([row.key, 1]);
          const body = sent.at(-1)!.body;
          expect([row.key, Object.keys(body).filter((k) => !fields.includes(k))]).toEqual([row.key, []]);
          expect([row.key, Object.keys(body["thinking"] ?? {}).filter((k) => !["type", "budget_tokens", "block_binding"].includes(k))]).toEqual([row.key, []]);
          const betas = seen.get(row.canonicalModelId) ?? new Set<string>();
          seen.set(row.canonicalModelId, betas);
          for (const beta of body["anthropic_beta"] ?? []) betas.add(beta);
        }
      }
    }
    for (const [id, betas] of seen) expect([id, [...betas].sort()]).toEqual([id, allowed(id).sort()]);
    expect(seen.size).toBe(19);
  });

  test("without a limit asked for, the answer may be as long as the model's can, as on Converse", async () => {
    const sent = stub(hello);
    for (const row of ROWS.filter(bedrockUsesInvokeModel)) {
      await turn({ model: row.upstreamId });
      expect([row.key, sent.at(-1)!.body["max_tokens"]]).toEqual([row.key, row.maxOutputTokens!.value]);
    }
    await turn({ maxOutputTokens: 900 });
    expect(sent.at(-1)!.body["max_tokens"]).toBe(900);
  });

  test("an effort alone doesn't make a 4.x model think, and a number is a step of the five", async () => {
    const sent = stub(hello);
    await turn({ model: "us.anthropic.claude-opus-4-8", effort: 5 });
    await turn({ model: "us.anthropic.claude-opus-4-8", effort: "high", thinking: { type: "adaptive" } });
    expect(sent[0]!.body).toMatchObject({ thinking: { type: "disabled" }, output_config: { effort: "max" } });
    expect(sent[1]!.body["thinking"]).toEqual({ type: "adaptive" });
  });

  test("pictures go along, a JPEG under either name; another format is refused before a byte is sent", async () => {
    const sent = stub(hello);
    const picture = (media_type: string): ProviderMessageLike[] => [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type, data: "AAAA" } }] }];
    await turn({ messages: picture("image/jpg") });
    expect(sent[0]!.body["messages"][0].content[0].source).toEqual({ type: "base64", media_type: "image/jpeg", data: "AAAA" });
    await expect(turn({ messages: picture("image/tiff") })).rejects.toThrow("image/tiff");
    expect(sent).toHaveLength(1);
  });
});

describe("the answer", () => {
  test("thinking, text, a tool call, the cache's tokens and the stop reason", async () => {
    stub(() => stream(invokeModelTurn([{ type: "thinking", thinking: "hm", signature: "SIG" }, { type: "text", text: "reading" }, { type: "tool_use", id: "t1", name: "Read", input: { path: "a" } }], "tool_use", { input_tokens: 9, cache_read_input_tokens: 4000, cache_creation_input_tokens: 120, output_tokens: 30 })));
    const events = await turn({ tools: [tool("Read")] });
    expect(text(events)).toBe("reading");
    expect(JSON.stringify(events)).toContain('"SIG"');
    expect(events.find((e) => e.type === "tool_call_end")).toMatchObject({ id: "t1" });
    expect(events.filter((e) => e.type === "usage").at(-1)).toMatchObject({ inputTokens: 9, outputTokens: 30, cacheReadTokens: 4000, cacheWriteTokens: 120 });
    expect(events.at(-1)).toEqual({ type: "done", stopReason: "tool_use" });
  });

  test("a frame that names no event is skipped; one cut off mid-answer is an error, not an end", async () => {
    const frames = invokeModelTurn([{ type: "text", text: "hello" }]);
    stub((_one, n) => stream(n === 0 ? [invokeModelChunk({ p: "abcdef" }), ...frames] : frames.slice(0, 3)));
    expect((await turn()).at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
    expect(failure(await turn())).toBeDefined();
  });

  test("AWS's own error text reaches the person, and a limit is waited out", async () => {
    const sent = stub((_one, n) => (n === 0 ? refusal(429, "ThrottlingException", "Too many requests, please wait before trying again.") : hello()));
    const events = await turn();
    expect(events.find((e) => e.type === "retry")).toBeDefined();
    expect(text(events)).toBe("hello");
    expect(sent.map(way)).toEqual(["invoke-with-response-stream", "invoke-with-response-stream"]);
    // Every try has a signature of its own.
    for (const one of sent) expect(await verifySigV4({ method: "POST", url: one.url, headers: one.headers, body: new TextEncoder().encode(one.text), secretAccessKey: SECRET })).toMatchObject({ ok: true });
    stub(() => refusal(403, "AccessDeniedException", "You don't have access to the model with the specified model ID."));
    expect(failure(await turn())).toMatchObject({ code: "auth", status: 403, providerCode: "AccessDeniedException", message: expect.stringContaining("You don't have access to the model") });
  });

  test("a prompt that is too long is told apart, so the conversation can be compacted", async () => {
    stub(() => refusal(400, "ValidationException", "prompt is too long: 1000203 tokens > 1000000 maximum"));
    expect(failure(await turn())).toMatchObject({ code: "bad_request", contextOverflow: true });
  });

  test("an exception frame ends the turn with its name and is not sent again", async () => {
    const sent = stub(() => stream([...invokeModelTurn([{ type: "text", text: "hel" }]).slice(0, 3), converseStreamException("modelStreamErrorException", { message: "the model stopped" })]));
    expect(failure(await turn())).toMatchObject({ code: "server", retryable: false, message: expect.stringContaining("the model stopped") });
    expect(sent).toHaveLength(1);
  });
});

describe("where InvokeModel isn't served", () => {
  const gateway = { baseUrl: "http://127.0.0.1:9", local: true };
  const conversation: ProviderMessageLike[] = [
    { role: "user", content: "look" },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "ToolSearch", input: {} }] },
    { role: "tool", content: [{ type: "tool_result", tool_use_id: "t1", content: "Found.", loadedTools: ["Late"] }] },
    { role: "system", content: "The date changed." },
    { role: "system", content: [], toolChanges: { add: [{ type: "reference", name: "Third" }], remove: ["Read"] } },
    { role: "assistant", content: "ok" },
    { role: "system", content: [], outputConfig: { effort: "low" } },
    { role: "user", content: "go on" },
  ];

  test("the turn goes through Converse with all the model was told, and the next ones go there at once", async () => {
    const sent = stub((one) => (one.url.endsWith("/converse-stream") ? converseHello() : new Response("not found", { status: 404 })));
    const adapter = adapterFor();
    const asked = { effort: "high", tools: [tool("Read"), tool("ToolSearch"), tool("Late", true), tool("Third", true), tool("Never", true)], messages: conversation } satisfies Partial<TurnRequest>;
    expect(text(await turn(asked, context(gateway), adapter))).toBe("from converse");
    expect(text(await turn(asked, context(gateway), adapter))).toBe("from converse");
    expect(sent.map(way)).toEqual(["invoke-with-response-stream", "converse-stream", "converse-stream"]);
    const body = sent[1]!.body;
    expect(body["toolConfig"].tools.filter((t: any) => t.toolSpec).map((t: any) => t.toolSpec.name)).toEqual(["ToolSearch", "Late", "Third"]);
    expect(body["additionalModelRequestFields"].output_config).toEqual({ effort: "low" });
    expect(sent[1]!.text).toContain("The date changed.");
    expect(body["messages"].every((m: any) => m.role === "user" || m.role === "assistant")).toBe(true);
    expect(sent[1]!.text).not.toMatch(/tool_reference|tool_addition|defer_loading|loadedTools/);
  });

  test("a beta that isn't known there means Converse too", async () => {
    const sent = stub((one) => (one.url.endsWith("/converse-stream") ? converseHello() : refusal(400, "ValidationException", "invalid beta flag")));
    expect(text(await turn())).toBe("from converse");
    expect(sent.map(way)).toEqual(["invoke-with-response-stream", "converse-stream"]);
  });

  // Words of AWS's own pages: the placement rule and the refused effort (claude-messages-mid-conversation-system.html, "Placement
  // rules" and below), the rest by the names of the parts (model-parameters-anthropic-claude-messages-tool-use.html).
  test("a part of the request that isn't known there means Converse in the same turn, without a try at mending the conversation", async () => {
    for (const message of [
      "messages.0: a system message cannot be the first entry in messages",
      'messages.2.role: Input should be \'user\' or \'assistant\'',
      "tools.1.defer_loading: Extra inputs are not permitted",
      "messages.2.content.0.tool_result.content.0: Input tag 'tool_reference' found using 'type' does not match any of the expected tags",
      "thinking.adaptive.block_binding: Extra inputs are not permitted",
    ]) {
      const logs: Array<{ kind: string; detail?: unknown }> = [];
      const sent = stub((one) => (one.url.endsWith("/converse-stream") ? converseHello() : refusal(400, "ValidationException", message)));
      expect([message, text(await turn({ effort: "high", tools: [tool("Read"), tool("ToolSearch"), tool("Late", true), tool("Third", true)], messages: conversation }, { ...context(), log: (e) => void logs.push(e) }))]).toEqual([message, "from converse"]);
      expect([message, sent.map(way)]).toEqual([message, ["invoke-with-response-stream", "converse-stream"]]);
      // The log has the kind of the reason, nothing of what was said.
      expect(logs.filter((e) => e.kind === "provider.request.converse").map((e) => e.detail)).toEqual([{ status: 400, reason: message.includes("block_binding") ? "beta" : "part" }]);
    }
  });

  test("a refused effort is the engine's to leave out, and a signature that isn't valid is mended on the same way: Converse is asked for neither", async () => {
    for (const [message, asked] of [["messages.0.output_config: Extra inputs are not permitted", 1], ["messages.1.content.0: Invalid `signature` in `thinking` block. Set `block_binding` to drop such blocks.", 2]] as const) {
      const sent = stub((one) => (one.url.endsWith("/converse-stream") ? converseHello() : refusal(400, "ValidationException", message)));
      expect([message, failure(await turn({ effort: "high", tools: [tool("Read"), tool("ToolSearch"), tool("Late", true), tool("Third", true)], messages: conversation }))]).toMatchObject([message, { status: 400, message: expect.stringContaining(message.slice(0, 20)) }]);
      expect([message, sent.map(way)]).toEqual([message, Array.from({ length: asked }, () => "invoke-with-response-stream")]);
    }
  });

  test("an operation that isn't implemented is not asked for again and again", async () => {
    const sent = stub((one) => (one.url.endsWith("/converse-stream") ? converseHello() : refusal(501, undefined, "Not Implemented")));
    const events = await turn({}, context(gateway));
    expect(text(events)).toBe("from converse");
    expect(events.filter((e) => e.type === "retry")).toEqual([]);
    expect(sent.map(way)).toEqual(["invoke-with-response-stream", "converse-stream"]);
  });

  test("a company's gateway that forbids the operation gets Converse once; refused there too, that is the error shown and nothing is remembered", async () => {
    for (const baseUrl of ["http://127.0.0.1:9", "https://abc123.execute-api.us-east-1.amazonaws.com/prod"]) {
      const connection = { baseUrl, ...(baseUrl.startsWith("http:") ? { local: true } : {}) };
      const sent = stub((one) => (one.url.endsWith("/converse-stream") ? converseHello() : refusal(403, undefined, "this route is not allowed")));
      const adapter = adapterFor();
      expect(text(await turn({}, context(connection), adapter))).toBe("from converse");
      await turn({}, context(connection), adapter);
      expect(sent.map(way)).toEqual(["invoke-with-response-stream", "converse-stream", "converse-stream"]);

      const both = stub((one) => refusal(403, undefined, one.url.endsWith("/converse-stream") ? "no Converse for you either" : "this route is not allowed"));
      const other = adapterFor();
      for (const _ of [1, 2]) expect(failure(await turn({}, context(connection), other))).toMatchObject({ code: "auth", status: 403, message: expect.stringContaining("no Converse for you either") });
      expect(both.map(way)).toEqual(["invoke-with-response-stream", "converse-stream", "invoke-with-response-stream", "converse-stream"]);
    }
  });

  test("on AWS's own address, a VPC endpoint's included, a 403 stays as it is", async () => {
    for (const baseUrl of [undefined, "https://bedrock-runtime.us-east-1.amazonaws.com", "https://bedrock-runtime-fips.us-east-1.amazonaws.com", "https://vpce-0ab-cd.bedrock-runtime.us-east-1.vpce.amazonaws.com"]) {
      const sent = stub(() => refusal(403, "AccessDeniedException", "You don't have access to the model"));
      expect(failure(await turn({}, context(baseUrl === undefined ? {} : { baseUrl })))).toMatchObject({ code: "auth", message: expect.stringContaining("You don't have access to the model") });
      expect([baseUrl, sent.map(way)]).toEqual([baseUrl, ["invoke-with-response-stream"]]);
    }
  });

  test("it is remembered for an hour, then InvokeModel is asked again", async () => {
    let clock = Date.parse("2027-01-01T12:00:00Z");
    const sent = stub((one) => (one.url.endsWith("/converse-stream") ? converseHello() : new Response("not found", { status: 404 })));
    const adapter = adapterFor({ now: () => new Date(clock) });
    await turn({}, context(gateway), adapter);
    clock += 59 * 60_000;
    await turn({}, context(gateway), adapter);
    expect(sent.map(way)).toEqual(["invoke-with-response-stream", "converse-stream", "converse-stream"]);
    clock += 2 * 60_000;
    await turn({}, context(gateway), adapter);
    expect(sent.slice(3).map(way)).toEqual(["invoke-with-response-stream", "converse-stream"]);
  });

  test("a wrong model id and an ordinary bad request are told as they are", async () => {
    for (const [status, type, message] of [[404, "ResourceNotFoundException", "Could not resolve the foundation model"], [400, "ValidationException", "messages: at least one message is required"], [400, "ValidationException", "system: text content blocks must be non-empty"]] as const) {
      const sent = stub(() => refusal(status, type, message));
      expect(failure(await turn({}, context(gateway)))?.message).toContain(message);
      expect(sent.map(way)).toEqual(["invoke-with-response-stream"]);
    }
  });
});

describe("a conversation from before", () => {
  test("a message AWS refuses is sent again as plain words", async () => {
    const sent = stub((_one, n) => (n === 0 ? refusal(400, "ValidationException", "messages.1.content.0: `tool_use` ids were found without `tool_result` blocks immediately after") : hello()));
    expect(text(await turn({ cacheKey: "refused-history", tools: [tool("Read")], messages: [{ role: "user", content: "look" }, { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] }, { role: "tool", content: [{ type: "tool_result", tool_use_id: "t1", content: "42" }] }] }))).toBe("hello");
    expect(sent.map(way)).toEqual(["invoke-with-response-stream", "invoke-with-response-stream"]);
    expect(sent[1]!.text).toContain("42");
  });

  const nativeState = (items: unknown[]) => ({ items, model: OPUS }) as unknown as NonNullable<ProviderMessageLike["nativeState"]>;
  test("one that began on Converse goes on, mid tool call too, without Converse's own reasoning blocks", async () => {
    const sent = stub(hello);
    await turn({
      tools: [tool("Read")],
      messages: [
        { role: "user", content: "look" },
        { role: "assistant", content: [{ type: "text", text: "reading" }, { type: "tool_use", id: "t1", name: "Read", input: {} }], nativeState: nativeState([{ reasoningContent: { reasoningText: { text: "hm", signature: "CONVERSE-SIG" } } }]) },
        { role: "tool", content: [{ type: "tool_result", tool_use_id: "t1", content: "42" }] },
      ],
    });
    expect(way(sent[0]!)).toBe("invoke-with-response-stream");
    expect(sent[0]!.body["messages"].map((m: any) => [m.role, m.content.map((b: any) => b.type)])).toEqual([["user", ["text"]], ["assistant", ["text", "tool_use"]], ["user", ["tool_result"]]]);
    expect(sent[0]!.text).not.toMatch(/reasoningContent|CONVERSE-SIG/);
  });

  test("one from InvokeModel goes on over Converse, without Winter's own record of its thinking", async () => {
    const sent = stub(converseHello);
    await turn({ messages: [{ role: "user", content: "look" }, { role: "assistant", content: "ok", nativeState: nativeState([{ type: "winter.reasoning_block", block: { type: "thinking", thinking: "hm", signature: "INVOKE-SIG" } }]) }, { role: "user", content: "on" }] }, context(), adapterFor({ descriptors: () => undefined }));
    expect(way(sent[0]!)).toBe("converse-stream");
    expect(sent[0]!.text).not.toMatch(/winter\.|INVOKE-SIG/);
  });
});
