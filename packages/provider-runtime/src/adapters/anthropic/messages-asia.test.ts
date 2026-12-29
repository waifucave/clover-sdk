// The Asian makers' Messages (Anthropic-format) endpoints against their own references (read 2026-12-29): the shipped
// catalog and adapter, `fetch` alone stubbed. All text is invented.
import { afterEach, describe, expect, test } from "bun:test";
import { loadCatalog } from "@waifucave/clover-provider-catalog";
import { createAnthropicMessagesAdapter } from "./messages.ts";
import { FAST_RETRY, collect, testContext } from "../openai/testing.ts";
import type { ProviderEvent, TurnRequest } from "../../types.ts";

const catalog = loadCatalog();
const adapter = createAnthropicMessagesAdapter({ catalog, retry: FAST_RETRY });

let restoreFetch: (() => void) | undefined;
afterEach(() => {
  restoreFetch?.();
  restoreFetch = undefined;
});

function stubFetch(stopReason = "end_turn"): { headers: Headers[]; bodies: Array<Record<string, unknown>> } {
  restoreFetch?.();
  const original = globalThis.fetch;
  const seen = { headers: [] as Headers[], bodies: [] as Array<Record<string, unknown>> };
  const frames = [
    { type: "message_start", message: { id: "msg_1", model: "m", usage: { input_tokens: 3, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: stopReason }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    seen.headers.push(new Headers(init?.headers));
    seen.bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(frames.map((f) => `event: ${f.type}\ndata: ${JSON.stringify(f)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  restoreFetch = () => {
    globalThis.fetch = original;
  };
  return seen;
}

async function turn(key: string, req: Partial<TurnRequest> = {}): Promise<ProviderEvent[]> {
  const row = catalog.models.find((m) => m.key === key);
  if (row === undefined) throw new Error(`no catalog row ${key}`);
  const base = catalog.providers.find((p) => p.id === row.providerId)!.defaultEndpoints["api"]!;
  return collect(adapter.streamTurn({ model: row.upstreamId, messages: [{ role: "user", content: "Hello." }], ...req }, testContext({ providerId: row.providerId, baseUrl: base })));
}

const stopOf = (events: ProviderEvent[]): string => {
  const last = events.at(-1)!;
  return last.type === "done" ? last.stopReason : last.type === "error" ? last.error.message : last.type;
};

describe("the key goes in the header the maker documents", () => {
  // https://platform.kimi.ai/docs/api/messages, https://mimo.mi.com/docs/zh-CN/api/chat/anthropic-api-post ("api-key" or "Authorization: Bearer")
  for (const key of ["moonshot-anthropic/kimi-k3", "moonshot-cn-anthropic/kimi-k3", "xiaomi-anthropic/mimo-v2.6-pro", "xiaomi-token-plan-cn-anthropic/mimo-v2.6-pro"]) {
    test(`${key}: Authorization Bearer`, async () => {
      const seen = stubFetch();
      expect(stopOf(await turn(key))).toBe("end_turn");
      expect([seen.headers[0]!.get("authorization")?.startsWith("Bearer "), seen.headers[0]!.get("x-api-key")]).toEqual([true, null]);
    });
  }
  test("the others keep x-api-key", async () => {
    for (const key of ["deepseek-anthropic/deepseek-flash", "tencent-tokenhub-anthropic/hy4", "qianfan-anthropic/ernie-5.1", "zhipu-anthropic/glm-5.3"]) {
      const seen = stubFetch();
      await turn(key);
      expect([key, seen.headers[0]!.get("x-api-key") !== null]).toEqual([key, true]);
    }
  });
});

describe("a maker's own stop reason", () => {
  test("MiMo: content_filter is a refusal and repetition_truncation a cut-off answer", async () => {
    stubFetch("content_filter");
    expect(stopOf(await turn("xiaomi-anthropic/mimo-v2.6-pro"))).toBe("refusal");
    stubFetch("repetition_truncation");
    expect(stopOf(await turn("xiaomi-anthropic/mimo-v2.6-pro"))).toBe("max_tokens");
  });
});

describe("a forced tool choice", () => {
  const tools = [{ name: "verdict", description: "Give the verdict.", inputSchema: { type: "object", properties: {} } }];
  const choice = async (key: string, toolChoice: TurnRequest["toolChoice"]) => {
    const seen = stubFetch();
    await turn(key, { tools, toolChoice: toolChoice! });
    return seen.bodies[0]!["tool_choice"];
  };
  test("MiMo takes only auto; Moonshot takes any but no named tool", async () => {
    expect([await choice("xiaomi-anthropic/mimo-v2.6-pro", { type: "any" }), await choice("moonshot-anthropic/kimi-k3", { type: "tool", name: "verdict" }), await choice("moonshot-anthropic/kimi-k3", { type: "any" })]).toEqual([
      { type: "auto" },
      { type: "auto" },
      { type: "any" },
    ]);
  });
});

// `any` and `tool` force a call "in non-thinking mode": https://api-docs.deepseek.com/guides/anthropic_api
describe("DeepSeek's forced choice on Messages", () => {
  const tools = [{ name: "verdict", description: "Give the verdict.", inputSchema: { type: "object", properties: {} } }];
  const named = { type: "tool" as const, name: "verdict" };
  const choice = async (toolChoice: TurnRequest["toolChoice"], thinking?: TurnRequest["thinking"]) => {
    const seen = stubFetch();
    await turn("deepseek-anthropic/deepseek-flash", { tools, toolChoice: toolChoice!, ...(thinking !== undefined ? { thinking } : {}) });
    return seen.bodies[0]!["tool_choice"];
  };
  test("stands with thinking off, and goes as auto while it thinks", async () => {
    expect([await choice(named, { type: "disabled" }), await choice({ type: "any" }, { type: "disabled" })]).toEqual([named, { type: "any" }]);
    expect([await choice(named), await choice(named, { type: "adaptive" })]).toEqual([{ type: "auto" }, { type: "auto" }]);
  });
});

// The makers' business codes are read on their Messages endpoints too (vendor-errors.ts names each page).
describe("a refusal's own code on a Messages endpoint", () => {
  const refused = async (key: string, status: number, error: Record<string, unknown>) => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({ type: "error", error }), { status, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
    restoreFetch = () => {
      globalThis.fetch = original;
    };
    const last = (await turn(key)).at(-1)!;
    restoreFetch();
    return last.type === "error" ? [last.error.code, last.error.retryable, (last.error as { contextOverflow?: boolean }).contextOverflow === true] : last.type;
  };
  test("an empty account, a used-up window and a prompt too long", async () => {
    expect(await refused("zai-anthropic/glm-5.3", 429, { code: "1113", message: "no balance" })).toEqual(["billing", false, false]);
    expect(await refused("zhipu-anthropic/glm-5.3", 429, { code: "1308", message: "limit reached" })).toEqual(["rate_limit", false, false]);
    expect(await refused("zhipu-anthropic/glm-5.3", 400, { code: "1261", message: "prompt too long" })).toEqual(["bad_request", false, true]);
    expect(await refused("moonshot-anthropic/kimi-k3", 429, { type: "exceeded_current_quota_error", message: "no quota" })).toEqual(["billing", false, false]);
    expect(await refused("alibaba-anthropic/qwen3-coder-plus", 400, { code: "Arrearage", message: "account in arrears" })).toEqual(["billing", false, false]);
  });
});
