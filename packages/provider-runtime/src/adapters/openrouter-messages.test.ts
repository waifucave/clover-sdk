// Claude on OpenRouter over its Messages API: what goes out, what comes back, and when Chat Completions is used instead. The
// shapes are OpenRouter's own schema (https://openrouter.ai/docs/api/api-reference/anthropic-messages/create-a-message) and
// its guides, read 2027-01-01 (addresses in `./openrouter-messages.ts`).
import { afterEach, describe, expect, test } from "bun:test";
import { loadCatalog, openRouterUsesMessages } from "@waifucave/clover-provider-catalog";
import type { ProviderEvent, ProviderMessageLike, TurnRequest } from "../types.ts";
import { createShippedAdapters } from "./index.ts";
import { createChatCompletionsAdapter } from "./openai/index.ts";
import { testContext } from "./openai/testing.ts";
import { withOpenRouterMessages } from "./openrouter-messages.ts";

const catalog = loadCatalog();
const ROWS = catalog.models.filter((m) => m.providerId === "openrouter");
const OPUS = "anthropic/claude-opus-5.5";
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
  globalThis.fetch = (async (url: string, init: { headers: Record<string, string>; body: string }) => {
    const one = { url: String(url), headers: new Headers(init.headers), text: init.body, body: JSON.parse(init.body) as Record<string, any> };
    sent.push(one);
    return answer(one, sent.length - 1);
  }) as unknown as typeof fetch;
  return sent;
}
const sse = (events: Array<Record<string, unknown>>): Response => new Response(events.map((e) => `event: ${String(e["type"])}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
const messagesAnswer = (usage: Record<string, unknown> = {}): Response =>
  sse([
    { type: "message_start", message: { id: "gen-1", type: "message", role: "assistant", model: OPUS, content: [], usage: { input_tokens: 9, cache_read_input_tokens: 4000, cache_creation_input_tokens: 120, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hm" } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "SIG" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "over messages" } },
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 30, ...usage } },
    { type: "message_stop" },
  ]);
const chatAnswer = (): Response => new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "over chat" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
const refusal = (status: number, type: string, message: string): Response => Response.json({ type: "error", error: { type, message }, request_id: null }, { status });
const either = (sent: Sent): Response => (sent.url.endsWith("/messages") ? messagesAnswer() : chatAnswer());

const shipped = () => createShippedAdapters(catalog).find((a) => a.id === "winter.openai-chat-completions")!;
const context = () => testContext({ providerId: "openrouter" });
async function turn(req: Partial<TurnRequest> = {}, adapter = shipped(), ctx = context()): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const event of adapter.streamTurn({ model: OPUS, messages: [{ role: "user", content: "hi" }], ...req }, ctx)) events.push(event);
  return events;
}
const text = (events: ProviderEvent[]): string => events.map((e) => (e.type === "text_delta" ? e.text : "")).join("");
const failure = (events: ProviderEvent[]) => events.find((e) => e.type === "error")?.error;
const way = (sent: Sent): string => sent.url.replace("https://openrouter.ai/api/v1", "");
const tool = (name: string, deferLoading?: true) => ({ name, description: `${name} does it`, inputSchema: { type: "object" }, ...(deferLoading ? { deferLoading } : {}) });

test("OpenRouter's Claude models are asked over its Messages API, every other maker's over Chat Completions", async () => {
  const sent = stub(either);
  for (const row of ROWS) {
    await turn({ model: row.upstreamId });
    expect([row.key, way(sent.at(-1)!)]).toEqual([row.key, row.upstreamId.startsWith("anthropic/") ? "/messages" : "/chat/completions"]);
    expect(openRouterUsesMessages(row)).toBe(way(sent.at(-1)!) === "/messages");
  }
});

// A feature is on a row where OpenRouter's pages name the model and Anthropic's list has it too.
test("each model carries what OpenRouter documents for it, and none of it is missing at Anthropic", () => {
  const all = (names: string): string[] => names.split(" ").map((n) => `anthropic/claude-${n}`);
  const claude = ROWS.filter((m) => m.upstreamId.startsWith("anthropic/"));
  const having = (has: (m: (typeof ROWS)[number]) => boolean): string[] => claude.filter(has).map((m) => m.upstreamId).sort();
  const system = all("fable-5.1 fable-5.2 haiku-5.5 opus-5 opus-5.5 sonnet-5.5");
  expect(having((m) => m.midConversationSystem?.value === true)).toEqual(system);
  expect(having((m) => m.reasoning?.perMessageEffort !== undefined)).toEqual(system);
  expect(having((m) => m.midConversationToolChanges !== undefined)).toEqual(all("haiku-5.5 opus-5 opus-5.5 sonnet-5.5"));
  expect(having((m) => m.reasoning?.blockBinding !== undefined)).toEqual(all("fable-5.1 fable-5.2 haiku-5.5 opus-5.5 sonnet-5.5"));
  for (const row of claude) {
    const own = catalog.models.find((m) => m.providerId === "anthropic" && m.canonicalModelId === row.canonicalModelId)!;
    for (const [has, there] of [[row.midConversationSystem, own.midConversationSystem], [row.midConversationToolChanges, own.midConversationToolChanges ?? own.inlineToolDefinitions], [row.reasoning?.perMessageEffort, own.reasoning?.perMessageEffort], [row.reasoning?.blockBinding, own.reasoning?.blockBinding]]) {
      if (has !== undefined) expect([row.key, there !== undefined]).toEqual([row.key, true]);
    }
  }
});

describe("a request over the Messages API", () => {
  test("has the key as a bearer, the conversation's name for the routing, and no beta name", async () => {
    const sent = stub(either);
    await turn({ system: "Rules.", cacheKey: "conversation-1", effort: "high", tools: [tool("Read"), tool("Late", true)], messages: [{ role: "user", content: "hi" }, { role: "system", content: [], toolChanges: { add: [{ type: "reference", name: "Late" }], remove: ["Read"] } }, { role: "system", content: "Use Celsius." }] });
    const { url, headers, body } = sent[0]!;
    expect(url).toBe("https://openrouter.ai/api/v1/messages");
    expect(headers.get("authorization")).toMatch(/^Bearer /);
    for (const name of ["x-api-key", "anthropic-beta", "anthropic-version"]) expect(headers.get(name)).toBeNull();
    expect(Object.keys(body).sort()).toEqual(["max_tokens", "messages", "model", "output_config", "session_id", "stream", "system", "thinking", "tools"]);
    expect(body["model"]).toBe(OPUS);
    expect(body["session_id"]).toMatch(/^[a-f0-9]{64}$/);
    expect(body["output_config"]).toEqual({ effort: "high" });
    expect(body["thinking"]).toEqual({ type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } });
    expect(body["tools"][1]).toMatchObject({ name: "Late", defer_loading: true });
    expect(body["messages"].slice(1)).toEqual([
      { role: "system", content: [{ type: "tool_removal", tool: { type: "tool_reference", name: "Read" } }, { type: "tool_addition", tool: { type: "tool_reference", name: "Late" } }] },
      { role: "system", content: [{ type: "text", text: "Use Celsius." }] },
    ]);
    const chat = stub(either);
    await turn({ model: "openai/gpt-6-sol", cacheKey: "conversation-1" });
    expect(chat[0]!.body["session_id"]).toBe(body["session_id"]);
  });

  test("a model that always thinks is never told not to, nor forced to one tool; `none` turns thinking off where that is allowed", async () => {
    const sent = stub(either);
    for (const row of ROWS.filter(openRouterUsesMessages)) {
      const mandatory = !/(?:opus-5|sonnet-5|haiku-5\.5)$/.test(row.upstreamId);
      await turn({ model: row.upstreamId, thinking: { type: "disabled" }, tools: [tool("Read")], toolChoice: { type: "tool", name: "Read" } });
      const { body } = sent.at(-1)!;
      expect([row.key, body["thinking"]?.type === "disabled", body["tool_choice"].type]).toEqual([row.key, !mandatory, mandatory ? "auto" : "tool"]);
      await turn({ model: row.upstreamId, thinking: { type: "enabled", budgetTokens: 2000 } });
      expect([row.key, sent.at(-1)!.body["thinking"].type]).toEqual([row.key, "adaptive"]);
    }
    await turn({ model: "anthropic/claude-haiku-5.5", effort: "none" as never });
    expect(sent.at(-1)!.body["thinking"]).toEqual({ type: "disabled" });
    expect(sent.at(-1)!.body["output_config"]).toBeUndefined();
  });

  test("the instructions and the conversation's end are marked for the cache, an hour where it is asked", async () => {
    const sent = stub(either);
    const blocks = { system: "Rules.This bot.Now.", systemBlocks: [{ text: "Rules.", cacheScope: "global" as const }, { text: "This bot.", cacheScope: "org" as const }, { text: "Now.", cacheScope: null }] };
    for (const row of ROWS.filter(openRouterUsesMessages)) {
      await turn({ model: row.upstreamId, ...blocks });
      await turn({ model: row.upstreamId, ...blocks, cacheTtl: "1h", messageCacheTtl: { rolling: "1h" } });
      for (const [{ body }, mark] of [[sent.at(-2)!, { type: "ephemeral" }], [sent.at(-1)!, { type: "ephemeral", ttl: "1h" }]] as const) {
        expect([row.key, body["system"]]).toEqual([row.key, [{ type: "text", text: "Rules.", cache_control: mark }, { type: "text", text: "This bot.", cache_control: mark }, { type: "text", text: "Now." }]]);
        expect([row.key, body["messages"]]).toEqual([row.key, [{ role: "user", content: [{ type: "text", text: "hi", cache_control: mark }] }]]);
      }
    }
  });

  test("`none` as the effort of a later message is refused before a byte is sent", async () => {
    const sent = stub(either);
    const messages: ProviderMessageLike[] = [{ role: "user", content: "one" }, { role: "assistant", content: "ok" }, { role: "system", content: [], outputConfig: { effort: "none" } }, { role: "user", content: "two" }];
    for (const model of ["anthropic/claude-opus-5", "anthropic/claude-haiku-5.5", "anthropic/claude-fable-5.2"]) await expect(turn({ model, messages })).rejects.toThrow(/"none"/);
    expect(sent).toEqual([]);
  });

  test("without a limit asked for, the answer may be as long as the model's can", async () => {
    const sent = stub(either);
    for (const row of ROWS.filter(openRouterUsesMessages)) {
      await turn({ model: row.upstreamId });
      expect([row.key, sent.at(-1)!.body["max_tokens"]]).toEqual([row.key, row.maxOutputTokens!.value]);
    }
  });

  test("the answer: thinking, text, the cache's tokens, and the cost when OpenRouter states it", async () => {
    stub((_one, n) => messagesAnswer([{}, { cost: 0.0123, is_byok: false }, { cost: 0.0006 }, { cost: 0.0006, is_byok: true }][n]));
    const events = await turn();
    expect(text(events)).toBe("over messages");
    expect(JSON.stringify(events)).toContain('"SIG"');
    const usage = (list: ProviderEvent[]) => list.filter((e) => e.type === "usage").at(-1)!;
    expect(usage(events)).toMatchObject({ inputTokens: 9, outputTokens: 30, cacheReadTokens: 4000, cacheWriteTokens: 120 });
    expect("reportedCostUsd" in usage(events)).toBe(false);
    expect(usage(await turn())).toMatchObject({ reportedCostUsd: 0.0123 });
    // With a provider key of one's own the cost is OpenRouter's fee alone. Not being told whose key it was is not a no.
    for (const _ of ["not said", "the person's own key"]) expect("reportedCostUsd" in usage(await turn())).toBe(false);
  });
});

test("without a key nothing is sent, and the person is told so", async () => {
  const sent = stub(either);
  const ctx = context();
  expect(failure(await turn({}, shipped(), { ...ctx, credentials: { ...ctx.credentials, get: async () => null } }))).toMatchObject({ code: "capability", message: expect.stringContaining("no credential is configured") });
  expect(sent).toEqual([]);
});

describe("where the Messages API doesn't serve it", () => {
  const later: Partial<TurnRequest> = {
    effort: "high",
    tools: [tool("ToolSearch"), tool("Read"), tool("Late", true), tool("Never", true)],
    messages: [
      { role: "user", content: "look" },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "ToolSearch", input: {} }] },
      { role: "tool", content: [{ type: "tool_result", tool_use_id: "t1", content: "Found.", loadedTools: ["Late"] } as never] },
      { role: "system", content: "Use Celsius." },
      { role: "assistant", content: "ok" },
      { role: "system", content: [], outputConfig: { effort: "low" } },
      { role: "user", content: "go on" },
    ] as ProviderMessageLike[],
  };
  const asPlain = (body: Record<string, any>, sentText: string): void => {
    expect(body["tools"].map((t: any) => t.function.name)).toEqual(["ToolSearch", "Read", "Late"]);
    expect(body["reasoning"]).toEqual({ effort: "low" });
    expect(sentText).toContain("Use Celsius.");
    expect(sentText).not.toMatch(/defer_loading|configuration_update|output_config/);
  };
  // OpenRouter's pages give one thing, that no provider is left, three statuses. Each page's address is beside its words.
  const NO_PROVIDER = [
    // https://openrouter.ai/docs/api/reference/errors-and-debugging, "Error Codes"
    [503, "overloaded_error", "There is no available model provider that meets your routing requirements", "no_provider"],
    // https://openrouter.ai/docs/guides/routing/provider-selection: "If no provider satisfies both, the request fails with a 404."
    [404, "not_found_error", "no provider satisfies both", "no_provider"],
    // https://openrouter.ai/docs/guides/features/server-tools/tool-search, "Client-Side Tool Search"
    [400, "invalid_request_error", "At least one tool must have defer_loading=false and be able to reveal the others.", "part"],
    // https://openrouter.ai/docs/cookbook/evaluate-and-optimize/model-migrations/claude-5-5: the field, in the words APIs use for one they don't know
    [400, "invalid_request_error", "thinking.adaptive.block_binding: Extra inputs are not permitted", "part"],
    [501, "api_error", "Not Implemented", "operation"],
  ] as const;
  for (const [status, type, message, reason] of NO_PROVIDER) {
    test(`${status} "${message}": the turn goes over Chat Completions at once, with all of it, and so do the next ones`, async () => {
      const sent = stub((one) => (one.url.endsWith("/messages") ? refusal(status, type, message) : chatAnswer()));
      const adapter = shipped();
      const logs: Array<{ kind: string; detail?: unknown }> = [];
      const events = await turn(later, adapter, { ...context(), log: (e) => void logs.push(e) });
      expect(text(events)).toBe("over chat");
      expect(events.filter((e) => e.type === "retry")).toEqual([]);
      expect(text(await turn(later, adapter))).toBe("over chat");
      expect(sent.map(way)).toEqual(["/messages", "/chat/completions", "/chat/completions"]);
      asPlain(sent[1]!.body, sent[1]!.text);
      expect(logs.filter((e) => e.kind === "provider.request.chat").map((e) => e.detail)).toEqual([{ status, reason }]);
    });
  }

  const direct = (now?: () => number) =>
    withOpenRouterMessages(createChatCompletionsAdapter({ descriptors: (id) => ROWS.find((m) => m.upstreamId === id), generatedBaseUrls: () => "https://openrouter.ai/api/v1" }), { catalog, descriptors: (id) => ROWS.find((m) => m.upstreamId === id), generatedBaseUrls: () => "https://openrouter.ai/api/v1", retry: { sleep: async () => {} }, ...(now !== undefined ? { now } : {}) });

  test("an overload is waited out on the Messages API, as before", async () => {
    // The 503 of the Messages API (https://openrouter.ai/docs/api/reference/errors-and-debugging, "Typed Error Codes" and the example).
    for (const message of ["Provider is temporarily overloaded", "Service temporarily overloaded", "The upstream provider is temporarily overloaded. Retry after a short delay."]) {
      const sent = stub((_one, n) => (n < 2 ? refusal(503, "overloaded_error", message) : messagesAnswer()));
      const events = await turn({}, direct());
      expect(text(events)).toBe("over messages");
      expect(events.filter((e) => e.type === "retry")).toHaveLength(2);
      expect(sent.map(way)).toEqual(["/messages", "/messages", "/messages"]);
    }
  });

  test("it is remembered for an hour, and only where Chat Completions took the turn", async () => {
    let clock = 0;
    const sent = stub((one) => (one.url.endsWith("/messages") ? refusal(404, "not_found_error", "Not found") : chatAnswer()));
    const adapter = direct(() => clock);
    for (const minute of [0, 59, 61]) {
      clock = minute * 60_000;
      await turn({}, adapter);
    }
    expect(sent.map(way)).toEqual(["/messages", "/chat/completions", "/chat/completions", "/messages", "/chat/completions"]);
    const both = stub(() => refusal(404, "not_found_error", "No such model"));
    const other = direct();
    for (const _ of [1, 2]) expect(failure(await turn({}, other))?.message).toContain("No such model");
    expect(both.map(way)).toEqual(["/messages", "/chat/completions", "/messages", "/chat/completions"]);
  });

  test("a limit that says when it resets is read as on Chat Completions", async () => {
    // https://openrouter.ai/docs/api/reference/limits: `X-RateLimit-Reset`, in milliseconds
    const reset = Date.now() + 3 * 3_600_000;
    stub(() => Response.json({ type: "error", error: { type: "rate_limit_error", message: "Rate limit exceeded" } }, { status: 429, headers: { "x-ratelimit-reset": String(reset) } }));
    expect(failure(await turn())).toMatchObject({ code: "rate_limit", retryable: false, mayFallBack: true });
  });

  test("no credit, a wrong key and an ordinary bad request are told as they are", async () => {
    for (const [status, type, message] of [[401, "authentication_error", "Invalid API key"], [402, "billing_error", "Insufficient credits"], [400, "invalid_request_error", "messages is required"]] as const) {
      const sent = stub(() => refusal(status, type, message));
      expect(failure(await turn())?.message).toContain(message);
      expect(sent.map(way)).toEqual(["/messages"]);
    }
  });
});

test("a conversation that began over Chat Completions goes on over the Messages API, mid tool call too", async () => {
  const sent = stub(either);
  await turn({
    tools: [tool("Read")],
    messages: [
      { role: "user", content: "look" },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }], nativeState: { family: "openai", items: [{ type: "winter.reasoning_details", details: [{ type: "reasoning.text", text: "hm", signature: "CHAT-SIG" }] }] } as never },
      { role: "tool", content: [{ type: "tool_result", tool_use_id: "t1", content: "42" }] },
    ],
  });
  expect(way(sent[0]!)).toBe("/messages");
  expect(sent[0]!.body["messages"].map((m: any) => [m.role, m.content.map((b: any) => b.type)])).toEqual([["user", ["text"]], ["assistant", ["tool_use"]], ["user", ["tool_result"]]]);
  expect(sent[0]!.text).not.toMatch(/reasoning_details|CHAT-SIG/);
});
