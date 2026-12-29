// The Asian makers' chat surfaces, row by row against their own API references (read 2026-12-29): the shipped
// catalog and adapters, `fetch` alone stubbed, with answers shaped as each page documents them. All text is invented.
import { afterEach, describe, expect, test } from "bun:test";
import { loadCatalog } from "@waifucave/clover-provider-catalog";
import { createChatCompletionsAdapter } from "./chat-completions.ts";
import type { ProviderContext, ProviderEvent, TurnRequest } from "../../types.ts";
import { FAST_RETRY, collect, testContext } from "./testing.ts";

const catalog = loadCatalog();

let restoreFetch: (() => void) | undefined;
afterEach(() => {
  restoreFetch?.();
  restoreFetch = undefined;
});

interface Answer {
  status?: number;
  headers?: Record<string, string>;
  /** A refusal's JSON body. */
  body?: unknown;
  /** A 200 stream's chunks. */
  chunks?: unknown[];
}

/** Stubs `fetch` with one answer per request (the last one repeats), and records the request bodies and URLs. */
function stubFetch(...answers: Answer[]): { bodies: Array<Record<string, unknown>>; urls: string[] } {
  restoreFetch?.();
  const original = globalThis.fetch;
  const seen = { bodies: [] as Array<Record<string, unknown>>, urls: [] as string[] };
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const answer = answers[Math.min(seen.bodies.length, answers.length - 1)]!;
    seen.urls.push(String(input));
    seen.bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    if (answer.body !== undefined) return new Response(JSON.stringify(answer.body), { status: answer.status ?? 400, headers: { "content-type": "application/json", ...answer.headers } });
    const text = (answer.chunks ?? []).map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
    return new Response(text, { status: answer.status ?? 200, headers: { "content-type": "text/event-stream", ...answer.headers } });
  }) as unknown as typeof fetch;
  restoreFetch = () => {
    globalThis.fetch = original;
  };
  return seen;
}

const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({ id: "cmpl-1", model: "m", choices: [{ index: 0, delta, finish_reason: finish }] });
const DONE_ANSWER: Answer = { chunks: [chunk({ role: "assistant", content: "ok" }), chunk({}, "stop")] };

/** The chat adapter over the shipped catalog, as `createShippedAdapters` builds it, with a retry policy that doesn't wait. */
const adapter = createChatCompletionsAdapter({
  descriptors: (model, providerId) => catalog.models.find((m) => m.providerId === providerId && m.upstreamId === model),
  generatedBaseUrls: (providerId) => catalog.providers.find((p) => p.id === providerId)?.defaultEndpoints["api"],
  retry: FAST_RETRY,
});

/** One turn on a shipped catalog row. */
async function turn(key: string, req: Partial<TurnRequest> = {}, ctx: Partial<ProviderContext> = {}): Promise<ProviderEvent[]> {
  const row = catalog.models.find((m) => m.key === key);
  if (row === undefined) throw new Error(`no catalog row ${key}`);
  return collect(adapter.streamTurn({ model: row.upstreamId, messages: [{ role: "user", content: "Hello." }], ...req }, { ...testContext({ providerId: row.providerId }), ...ctx }));
}

const ending = (events: ProviderEvent[]): string => {
  const last = events.at(-1)!;
  return last.type === "done" ? last.stopReason : last.type === "error" ? `error:${last.error.code}` : last.type;
};

describe("a maker's own finish_reason", () => {
  // https://docs.z.ai/api-reference/llm/chat-completion and https://api-docs.deepseek.com/api/create-chat-completion/
  const cases: Array<[string, string, string]> = [
    ["zai/glm-5.3", "sensitive", "refusal"],
    ["zai/glm-5.3", "model_context_window_exceeded", "model_context_window_exceeded"],
    ["zai/glm-5.3", "network_error", "error:server"],
    ["deepseek/deepseek-flash", "insufficient_system_resource", "error:server"],
    ["deepseek/deepseek-flash", "aborted", "error:server"],
  ];
  for (const [key, finish, expected] of cases) {
    test(`${key}: "${finish}" ends the turn as ${expected}`, async () => {
      stubFetch({ chunks: [chunk({ role: "assistant", content: "Half an ans" }), chunk({}, finish)] });
      expect(ending(await turn(key))).toBe(expected);
    });
  }
});

describe("a maker's own refusal codes", () => {
  const refused = async (key: string, status: number, body: unknown) => {
    const seen = stubFetch({ status, body });
    const events = await turn(key);
    const last = events.at(-1)!;
    if (last.type !== "error") throw new Error(`expected an error, got ${last.type}`);
    return { error: last.error, requests: seen.bodies.length };
  };

  // https://docs.z.ai/api-reference/api-code and https://docs.bigmodel.cn/cn/api/api-code: everything on 429.
  test("Z.ai: an empty account (1113) is billing, sent once", async () => {
    const { error, requests } = await refused("zai/glm-5.3", 429, { error: { code: "1113", message: "Insufficient balance or no resource package. Please recharge." } });
    expect([error.code, error.retryable, requests]).toEqual(["billing", false, 1]);
  });
  for (const code of ["1308", "1310"]) {
    test(`Zhipu: a used-up usage window (${code}) is a rate limit that is not retried`, async () => {
      const { error, requests } = await refused("zhipu/glm-5.3", 429, { error: { code, message: "Usage limit reached. Resets at 18:00." } });
      expect([error.code, error.retryable, requests]).toEqual(["rate_limit", false, 1]);
    });
  }
  test("Z.ai: an ordinary request limit (1302) is still retried", async () => {
    const { error, requests } = await refused("zai/glm-5.3", 429, { error: { code: "1302", message: "Rate limit reached." } });
    expect([error.code, error.retryable]).toEqual(["rate_limit", true]);
    expect(requests).toBeGreaterThan(1);
  });
  test("Z.ai: a prompt too long (1261) asks for compaction", async () => {
    const { error } = await refused("zai/glm-5.3", 400, { error: { code: "1261", message: "Prompt exceeds max length" } });
    expect([error.code, (error as { contextOverflow?: boolean }).contextOverflow]).toEqual(["bad_request", true]);
  });

  // https://platform.kimi.ai/docs/api/errors
  test("Kimi: no balance left (exceeded_current_quota_error) is billing, sent once", async () => {
    const { error, requests } = await refused("moonshot/kimi-k3", 429, { error: { type: "exceeded_current_quota_error", message: "Your account balance is insufficient." } });
    expect([error.code, error.retryable, requests]).toEqual(["billing", false, 1]);
  });
  test("Kimi: an input too long asks for compaction", async () => {
    const { error } = await refused("moonshot/kimi-k3", 400, { error: { type: "invalid_request_error", message: "Input token length too long" } });
    expect((error as { contextOverflow?: boolean }).contextOverflow).toBe(true);
  });

  // https://www.alibabacloud.com/help/en/model-studio/error-code
  test("Alibaba: insufficient_quota is its per-minute token limit, and is retried", async () => {
    const { error, requests } = await refused("alibaba/qwen3.7-plus", 429, { error: { code: "insufficient_quota", type: "insufficient_quota", message: "You exceeded your current quota, please check your plan and billing details." } });
    expect([error.code, error.retryable]).toEqual(["rate_limit", true]);
    expect(requests).toBeGreaterThan(1);
  });
  for (const code of ["Arrearage", "PostpaidBillOverdue", "BudgetLimitExceeded", "AllocationQuota.FreeTierOnly"]) {
    test(`Alibaba: ${code} is billing, sent once`, async () => {
      const { error, requests } = await refused("alibaba/qwen3.7-plus", code === "AllocationQuota.FreeTierOnly" ? 403 : 429, { error: { code, message: "Refused for the account." } });
      expect([error.code, error.retryable, requests]).toEqual(["billing", false, 1]);
    });
  }
  test("Alibaba Coding Plan: a used-up window is not retried", async () => {
    const { error, requests } = await refused("qwen-coding/qwen3.7-plus", 429, { error: { code: "Throttling", message: "week allocated quota exceeded" } });
    expect([error.code, error.retryable, requests]).toEqual(["rate_limit", false, 1]);
  });
  test("Alibaba: an input over the range asks for compaction", async () => {
    const { error } = await refused("alibaba/qwen3.7-plus", 400, { error: { code: "invalid_parameter_error", message: "<400> InternalError.Algo.InvalidParameter: Range of input length should be [1, 991808]" } });
    expect((error as { contextOverflow?: boolean }).contextOverflow).toBe(true);
  });
  test("another provider's insufficient_quota stays billing", async () => {
    const { error } = await refused("deepseek/deepseek-flash", 429, { error: { code: "insufficient_quota", message: "You exceeded your current quota." } });
    expect([error.code, error.retryable]).toEqual(["billing", false]);
  });

  // https://platform.minimax.io/docs/api-reference/errorcode -- its own envelope, `base_resp`, on a 200.
  test("MiniMax: a refusal carried in base_resp is told, not read as a cut stream", async () => {
    stubFetch({ chunks: [{ id: "1", choices: null, base_resp: { status_code: 1008, status_msg: "insufficient balance" } }] });
    const last = (await turn("minimax/MiniMax-M3")).at(-1)!;
    expect(last.type === "error" ? [last.error.code, last.error.message] : last.type).toEqual(["billing", "insufficient balance (1008)"]);
  });
  test("MiniMax: an ordinary answer carries base_resp 0", async () => {
    stubFetch({ chunks: [{ ...chunk({ role: "assistant", content: "ok" }, "stop"), base_resp: { status_code: 0, status_msg: "" } }] });
    expect(ending(await turn("minimax/MiniMax-M3"))).toBe("end_turn");
  });
});
