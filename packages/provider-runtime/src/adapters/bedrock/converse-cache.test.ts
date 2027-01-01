// 0.0.155: prompt caching for Claude on Bedrock. The shapes are AWS's own
// (https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html, read 2026-12-26).
import { describe, expect, test } from "bun:test";
import { loadCatalog, promptCacheLifeOf } from "@waifucave/clover-provider-catalog";
import type { ProviderMessageLike, TurnRequest } from "../../types.ts";
import { buildConverseBody } from "./converse.ts";

const row = (id: string) => loadCatalog().models.find((m) => m.key === `bedrock/${id}`)!;
const OPUS = row("global.anthropic.claude-opus-5-6");
const POINT = { cachePoint: { type: "default" } };
const HOUR = { cachePoint: { type: "default", ttl: "1h" } };
const systemBlocks: NonNullable<TurnRequest["systemBlocks"]> = [{ text: "Rules.", cacheScope: "global" }, { text: "This bot.", cacheScope: "org" }, { text: "Now.", cacheScope: null }];
const ask = (over: Partial<TurnRequest> = {}): TurnRequest => ({ model: OPUS.upstreamId, system: "Rules.This bot.Now.", systemBlocks, messages: [{ role: "user", content: "hello" }], ...over });
const points = (body: unknown): number => JSON.stringify(body).split('"cachePoint"').length - 1;

describe("Claude on Bedrock", () => {
  test("its instructions and the conversation's end are marked, each mark a block of its own after what it caches", () => {
    const body = buildConverseBody(ask(), OPUS, undefined);
    expect(body.system).toEqual([{ text: "Rules." }, POINT, { text: "This bot." }, POINT, { text: "Now." }]);
    expect(body.messages).toEqual([{ role: "user", content: [{ text: "hello" }, POINT] }]);
  });

  test("the mark moves on with the conversation, after a tool's result too", () => {
    const messages: ProviderMessageLike[] = [
      { role: "user", content: "look" },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] },
      { role: "tool", content: [{ type: "tool_result", tool_use_id: "t1", content: "42" }] },
    ];
    const sent = buildConverseBody(ask({ messages }), OPUS, undefined).messages;
    expect(sent.map(points)).toEqual([0, 0, 1]);
    expect(sent[2]!.content.at(-1)).toEqual(POINT);
  });

  test("a long tool round marks where the request before ended too, and never more than four marks go out", () => {
    const calls = Array.from({ length: 20 }, (_, i) => [{ type: "text" as const, text: `step ${i}` }, { type: "tool_use" as const, id: `t${i}`, name: "Read", input: {} }]).flat();
    const messages: ProviderMessageLike[] = [
      { role: "user", content: "look" },
      { role: "assistant", content: calls },
      { role: "tool", content: Array.from({ length: 20 }, (_, i) => ({ type: "tool_result" as const, tool_use_id: `t${i}`, content: "42" })) },
    ];
    const body = buildConverseBody(ask({ messages }), OPUS, undefined);
    expect(body.messages.map(points)).toEqual([1, 0, 1]);
    expect(points(body)).toBe(4);
  });

  test("an hour is asked for on every mark; an hour after five minutes is refused before a byte is sent", () => {
    const body = buildConverseBody(ask({ cacheTtl: "1h", messageCacheTtl: { rolling: "1h" } }), OPUS, undefined);
    expect(body.system).toEqual([{ text: "Rules." }, HOUR, { text: "This bot." }, HOUR, { text: "Now." }]);
    expect(body.messages[0]!.content.at(-1)).toEqual(HOUR);
    expect(() => buildConverseBody(ask({ messageCacheTtl: { rolling: "1h" } }), OPUS, undefined)).toThrow();
    expect(promptCacheLifeOf(OPUS, { upToSeconds: 3600 })).toMatchObject({ lifeSeconds: 3600, asked: { id: "1h", by: "cache_control.ttl" } });
  });

  test("every current Claude row is marked; a Nova model, a row without the evidence and a request without the cache layout are sent as before", () => {
    const claude = loadCatalog().models.filter((m) => m.providerId === "bedrock" && m.modelFamily === "claude" && m.status !== "deprecated");
    expect(claude.length).toBeGreaterThan(9);
    for (const m of claude) expect([m.key, points(buildConverseBody(ask({ model: m.upstreamId }), m, undefined))]).toEqual([m.key, 3]);
    const plain = { messages: [{ role: "user", content: [{ text: "hello" }] }], system: [{ text: "Rules.This bot.Now." }] };
    const { promptCache: _terms, ...without } = OPUS;
    expect(buildConverseBody(ask(), row("amazon.nova-pro-v1:0"), undefined)).toEqual(plain);
    expect(buildConverseBody(ask(), without, undefined)).toEqual(plain);
    const { systemBlocks: _blocks, ...noLayout } = ask();
    expect(buildConverseBody(noLayout, OPUS, undefined)).toEqual(plain);
  });
});
