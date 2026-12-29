// The Asian makers' chat surfaces, row by row against their own API references (read 2026-12-29): the shipped
// catalog and adapters, `fetch` alone stubbed, with answers shaped as each page documents them. All text is invented.
import { afterEach, describe, expect, test } from "bun:test";
import { loadCatalog, modelEnded, successorOf } from "@waifucave/clover-provider-catalog";
import { createChatCompletionsAdapter } from "./chat-completions.ts";
import { assembledToMessage, foldProviderStream } from "../../stream-assembler.ts";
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

describe("thinking switched off and on", () => {
  /** The request body one turn sends. */
  const sent = async (key: string, req: Partial<TurnRequest> = {}) => {
    const seen = stubFetch(DONE_ANSWER);
    const events = await turn(key, req);
    const last = events.at(-1)!;
    if (last.type !== "done") throw new Error(last.type === "error" ? last.error.message : last.type);
    return seen.bodies[0]!;
  };

  // thinking.type: https://api-docs.deepseek.com/guides/thinking_mode/, https://docs.z.ai/guides/capabilities/thinking-mode,
  // https://platform.kimi.ai/docs/api/chat, https://mimo.mi.com/docs/en-US/quick-start/usage-guide/text-generation/deep-thinking,
  // https://docs.volcengine.com/docs/6492/2192000, https://platform.minimax.io/docs/api-reference/text/api/openapi-chat-openai.json
  const switched = ["deepseek/deepseek-flash", "zai/glm-5.2", "zhipu/glm-4.7", "moonshot/kimi-k2.6", "xiaomi/mimo-v2.6-pro", "doubao/doubao-seed-2-0-pro-260215", "minimax/MiniMax-M3"];
  for (const key of switched) {
    test(`${key}: thinking off is sent, not left to the maker's default (on)`, async () => {
      expect((await sent(key, { thinking: { type: "disabled" } }))["thinking"]).toEqual({ type: "disabled" });
    });
    test(`${key}: thinking on is accepted and sent`, async () => {
      expect(((await sent(key, { thinking: { type: "adaptive" } }))["thinking"] as { type: string }).type).toBe(key === "minimax/MiniMax-M3" ? "adaptive" : "enabled");
    });
  }

  // Alibaba's own field: https://www.alibabacloud.com/help/en/model-studio/qwen-api-via-openai-chat-completions
  test("Alibaba: thinking off and on go as enable_thinking", async () => {
    expect((await sent("alibaba/qwen3.7-plus", { thinking: { type: "disabled" } }))["enable_thinking"]).toBe(false);
    expect((await sent("alibaba/qwen3.7-plus", { thinking: { type: "adaptive" } }))["enable_thinking"]).toBe(true);
  });

  test("a model that always thinks is never sent the off switch", async () => {
    // Thinking-only there: MiniMax M3.1 (https://platform.minimax.io/docs/api-reference/text-anthropic-api.md) and
    // Alibaba's qwen3.8-2.4t-a95b (https://www.alibabacloud.com/help/en/model-studio/deep-thinking).
    for (const key of ["zai/glm-5.3", "zai/glm-5.4", "moonshot/kimi-k2.7-code", "moonshot/kimi-k3", "minimax/MiniMax-M4", "minimax/MiniMax-M3.1-Flash", "alibaba/glm-5.3", "alibaba/qwen3.8-2.4t-a95b", "alibaba/qwen3-coder-plus"]) {
      const body = await sent(key, { thinking: { type: "disabled" } });
      expect([key, body["thinking"], body["enable_thinking"]]).toEqual([key, undefined, undefined]);
    }
  });
  test("a model that always thinks takes thinking on", async () => {
    for (const key of ["moonshot/kimi-k2.7-code", "minimax/MiniMax-M2.7", "alibaba/qwen3.8-2.4t-a95b"]) expect([key, (await sent(key, { thinking: { type: "adaptive" } }))["model"]]).toEqual([key, key.split("/")[1]]);
  });

  test("Tencent TokenHub's Hunyuan takes the switch", async () => {
    expect((await sent("tencent-tokenhub/hy4", { thinking: { type: "disabled" } }))["thinking"]).toEqual({ type: "disabled" });
  });

  test("nothing about thinking is sent when the host says nothing", async () => {
    for (const key of ["deepseek/deepseek-flash", "moonshot/kimi-k2.6", "alibaba/qwen3.8-max"]) {
      const body = await sent(key);
      expect([key, body["thinking"], body["enable_thinking"]]).toEqual([key, undefined, undefined]);
    }
  });

  // "To enable on the standard API: set clear_thinking false" -- earlier GLM drops replayed reasoning otherwise.
  test("Z.ai's standard API keeps the replayed reasoning of GLM before 5.4", async () => {
    expect((await sent("zai/glm-5.2"))["thinking"]).toEqual({ type: "enabled", clear_thinking: false });
    expect((await sent("zai/glm-5.4"))["thinking"]).toBeUndefined();
    expect((await sent("zai/glm-5.2", { thinking: { type: "disabled" } }))["thinking"]).toEqual({ type: "disabled" });
  });
});

describe("a forced tool choice where the maker refuses one", () => {
  const tools = [{ name: "verdict", description: "Give the verdict.", inputSchema: { type: "object", properties: {} } }];
  const named = { type: "tool" as const, name: "verdict" };
  const choiceSent = async (key: string, req: Partial<TurnRequest>) => {
    const seen = stubFetch(DONE_ANSWER);
    await turn(key, { tools, ...req });
    return seen.bodies[0]!["tool_choice"];
  };
  const forced = { type: "function", function: { name: "verdict" } };

  // "Only auto is allowed": https://docs.z.ai/api-reference/llm/chat-completion
  test("Z.ai and Zhipu take only auto", async () => {
    expect([await choiceSent("zai/glm-5.3", { toolChoice: named }), await choiceSent("zhipu/glm-4.7", { toolChoice: { type: "any" }, thinking: { type: "disabled" } })]).toEqual(["auto", "auto"]);
  });
  // "`required` and named choices return 400 in thinking mode": https://api-docs.deepseek.com/api/create-chat-completion/
  test("DeepSeek refuses one while thinking, and takes it with thinking off", async () => {
    expect([await choiceSent("deepseek/deepseek-flash", { toolChoice: named }), await choiceSent("deepseek/deepseek-flash", { toolChoice: named, thinking: { type: "disabled" } })]).toEqual(["auto", forced]);
  });
  // Qwen "don't currently support required"; thinking mode can't force a named tool.
  test("Alibaba: never `required` on Qwen, a named tool only with thinking off", async () => {
    expect([
      await choiceSent("alibaba/qwen3.7-plus", { toolChoice: { type: "any" }, thinking: { type: "disabled" } }),
      await choiceSent("alibaba/qwen3.7-plus", { toolChoice: named }),
      await choiceSent("alibaba/qwen3.7-plus", { toolChoice: named, thinking: { type: "disabled" } }),
    ]).toEqual(["auto", "auto", forced]);
  });
  // "Returns 400 when thinking is enabled": https://cloud.tencent.com/document/product/1823/135872
  test("Tencent TokenHub takes a forced choice only with thinking off", async () => {
    expect([await choiceSent("tencent-tokenhub/hy4", { toolChoice: named }), await choiceSent("tencent-tokenhub/hy4", { toolChoice: named, thinking: { type: "disabled" } })]).toEqual(["auto", forced]);
  });
  test("a maker that takes a forced choice still gets it", async () => {
    expect([await choiceSent("moonshot/kimi-k3", { toolChoice: named }), await choiceSent("minimax/MiniMax-M4", { toolChoice: { type: "any" } })]).toEqual([forced, "required"]);
  });
  test("the rows say so, for both dialects", () => {
    for (const key of ["deepseek/deepseek-flash", "deepseek-anthropic/deepseek-flash", "zai/glm-5.3", "zhipu-coding/glm-5.3", "alibaba-cn/qwen3.7-plus", "minimax/MiniMax-M3", "minimax-anthropic/MiniMax-M3", "tencent-tokenhub-intl/hy4"]) {
      const unsupported = catalog.models.find((m) => m.key === key)?.unsupportedParameters ?? [];
      expect([key, unsupported.includes("tool_choice.tool")]).toEqual([key, true]);
    }
  });
});

describe("reasoning goes back in a tool loop", () => {
  const tools = [{ name: "weather", description: "The weather.", inputSchema: { type: "object", properties: {} } }];
  const call = { index: 0, id: "call_1", type: "function", function: { name: "weather", arguments: "{}" } };
  /** Turn 1 thinks and calls a tool; the assistant message turn 2 sends back is returned. */
  const replayed = async (key: string, turn1: unknown[]) => {
    const seen = stubFetch({ chunks: turn1 }, DONE_ANSWER);
    const row = catalog.models.find((m) => m.key === key)!;
    const ctx = testContext({ providerId: row.providerId });
    const ask = { role: "user" as const, content: "What is the weather?" };
    const first = await foldProviderStream(adapter.streamTurn({ model: row.upstreamId, messages: [ask], tools }, ctx));
    const assistant = assembledToMessage(first, { providerId: row.providerId, modelKey: row.key, family: "openai" });
    await collect(adapter.streamTurn({ model: row.upstreamId, messages: [ask, assistant, { role: "tool", content: [{ type: "tool_result", tool_use_id: "call_1", content: "Rain." }] }], tools }, ctx));
    return (seen.bodies[1]!["messages"] as Array<Record<string, unknown>>).find((m) => m["role"] === "assistant")!;
  };
  const thinkAndCall = [chunk({ role: "assistant", reasoning_content: "Look it up." }), chunk({ tool_calls: [call] }), chunk({}, "tool_calls")];

  // Tencent TokenHub: https://cloud.tencent.com/document/product/1823/132252; Ark: https://docs.volcengine.com/docs/ark/deep-thinking.
  for (const key of ["tencent-tokenhub/hy4", "tencent-tokenhub-intl/hy4-flash", "doubao/doubao-seed-1-8-251228"]) {
    test(`${key} gets its reasoning_content back`, async () => {
      expect((await replayed(key, thinkAndCall))["reasoning_content"]).toBe("Look it up.");
    });
  }

  // Ark: the encrypted original arrives in a delta of its own, between the reasoning and the answer.
  // Seed 2.1 and later return a summary and the encrypted original: Ark asks for both back.
  for (const key of ["doubao/doubao-seed-2-1-pro-260915", "volcengine-agent-plan/doubao-seed-evolving"]) {
    test(`${key}: its encrypted_content goes back beside the summary`, async () => {
      const turn1 = [chunk({ role: "assistant", reasoning_content: "A summary." }), chunk({ encrypted_content: "b3BhcXVl" }), chunk({ tool_calls: [call] }), chunk({}, "tool_calls")];
      const message = await replayed(key, turn1);
      expect([message["reasoning_content"], message["encrypted_content"]]).toEqual(["A summary.", "b3BhcXVl"]);
    });
  }
  test("a row that replays nothing is sent no encrypted_content", async () => {
    const turn1 = [chunk({ role: "assistant", reasoning_content: "Look it up." }), chunk({ encrypted_content: "b3BhcXVl" }), chunk({ tool_calls: [call] }), chunk({}, "tool_calls")];
    expect((await replayed("volcengine-coding-plan/deepseek-v4-pro", turn1))["encrypted_content"]).toBeUndefined();
  });
  test("no other surface is sent an encrypted_content", async () => {
    const turn1 = [chunk({ role: "assistant", reasoning_content: "Look it up." }), chunk({ encrypted_content: "b3BhcXVl" }), chunk({ tool_calls: [call] }), chunk({}, "tool_calls")];
    expect((await replayed("deepseek/deepseek-flash", turn1))["encrypted_content"]).toBeUndefined();
  });
});

// https://mimo.mi.com/docs/zh-CN/api/chat/openai-api-post
describe("MiMo", () => {
  test("repetition_truncation is a cut-off answer, not a finished one", async () => {
    stubFetch({ chunks: [chunk({ role: "assistant", content: "la la" }), chunk({}, "repetition_truncation")] });
    expect(ending(await turn("xiaomi/mimo-v2.6-pro"))).toBe("max_tokens");
  });
  test("its rows say a forced tool choice is not taken", () => {
    const unsupported = catalog.models.find((m) => m.key === "xiaomi/mimo-v2.6-pro")!.unsupportedParameters;
    expect([unsupported.includes("tool_choice.any"), unsupported.includes("tool_choice.tool")]).toEqual([true, true]);
  });
});

describe("the output limit", () => {
  const limits = async (key: string, req: Partial<TurnRequest> = {}) => {
    const seen = stubFetch(DONE_ANSWER);
    await turn(key, req);
    return [seen.bodies[0]!["max_tokens"], seen.bodies[0]!["max_completion_tokens"]];
  };
  // Ark: left out, the answer stops at 4,096 tokens; `max_completion_tokens` is 1 to 65536.
  // https://docs.volcengine.com/docs/ark/chat-api
  test("Ark is asked for a full answer when the host sets no limit", async () => {
    expect(await limits("doubao/doubao-seed-2-1-pro-260915")).toEqual([undefined, 65536]);
    expect(await limits("doubao/doubao-seed-1-8-251228")).toEqual([undefined, 64000]);
    expect(await limits("doubao/doubao-seed-2-1-pro-260915", { maxOutputTokens: 1000 })).toEqual([undefined, 1000]);
  });
  // Above the range of `max_completion_tokens`, the answer limit (`max_tokens`, the model's own range) carries it.
  test("a host's limit above 65536 is not cut", async () => {
    expect(await limits("doubao/doubao-seed-2-1-pro-260915", { maxOutputTokens: 200000 })).toEqual([200000, undefined]);
  });
  // Its own default is 262,144: nothing is sent that would lower it.
  test("Seed 2.2 Turbo keeps its own default", async () => {
    expect(await limits("doubao/doubao-seed-2-2-turbo-261215")).toEqual([undefined, undefined]);
  });
  test("others are sent a limit only when the host sets one", async () => {
    expect(await limits("moonshot/kimi-k3")).toEqual([undefined, undefined]);
  });
  // "max_tokens", no max_completion_tokens: https://platform.stepfun.ai/docs/en/api-reference/chat/chat-completion-create
  test("StepFun takes max_tokens", async () => {
    expect(await limits("stepfun/step-5", { maxOutputTokens: 1000 })).toEqual([1000, undefined]);
  });
});

// https://platform.kimi.ai/docs/models and https://platform.kimi.com/docs/models
describe("Kimi's models", () => {
  test("K3.2 Flash is offered, takes its effort levels and gets its reasoning back", async () => {
    for (const providerId of ["moonshot", "moonshot-cn"]) {
      const row = catalog.models.find((m) => m.key === `${providerId}/kimi-k3.2-flash`);
      expect([providerId, row?.reasoning?.efforts, row?.reasoning?.continuation]).toEqual([providerId, ["low", "medium", "high", "xhigh", "max"], "plaintext"]);
    }
    const seen = stubFetch(DONE_ANSWER);
    expect(ending(await turn("moonshot/kimi-k3.2-flash", { effort: "xhigh", maxOutputTokens: 4000 }))).toBe("end_turn");
    expect([seen.bodies[0]!["reasoning_effort"], seen.bodies[0]!["max_completion_tokens"], seen.bodies[0]!["thinking"]]).toEqual(["xhigh", 4000, undefined]);
  });
  // Still served to accounts from before November, with the end only "expected": announced, not ended.
  test("the K2 models are not marked ended yet, and say when they are expected to be", () => {
    for (const providerId of ["moonshot", "moonshot-cn"]) {
      for (const id of ["kimi-k2.6", "kimi-k2.7-code", "kimi-k2.7-code-highspeed"]) {
        const row = catalog.models.find((m) => m.key === `${providerId}/${id}`)!;
        expect([providerId, id, modelEnded(row, new Date("2027-01-15")), row.endsOn?.value]).toEqual([providerId, id, false, "2026-12-31"]);
      }
    }
  });
});

describe("answers that are not the usual shape", () => {
  // https://platform.minimax.io/docs/api-reference/text/api/openapi-chat-openai.json: `base_resp` on the response.
  test("MiniMax: a refusal sent as one JSON document on a 200 is told", async () => {
    stubFetch({ status: 200, body: { id: "1", choices: null, base_resp: { status_code: 1004, status_msg: "login fail" } } });
    const last = (await turn("minimax/MiniMax-M3")).at(-1)!;
    expect(last.type === "error" ? [last.error.code, last.error.message] : last.type).toEqual(["auth", "login fail (1004)"]);
  });
  // "cached_tokens" beside prompt_tokens: https://platform.stepfun.ai/docs/en/api-reference/chat/chat-completion-create
  test("StepFun: cache hits are counted as read from the cache", async () => {
    stubFetch({ chunks: [chunk({ role: "assistant", content: "ok" }, "stop"), { id: "1", choices: [], usage: { prompt_tokens: 100, cached_tokens: 80, completion_tokens: 5, total_tokens: 105 } }] });
    const usage = (await turn("stepfun/step-5")).find((e) => e.type === "usage");
    expect(usage).toMatchObject({ inputTokens: 20, cacheReadTokens: 80, outputTokens: 5 });
  });
});

// `base_resp` is MiniMax's envelope: no other maker's answer is read for it.
describe("a frame's own status fields", () => {
  test("only MiniMax's base_resp refuses an answer", async () => {
    stubFetch({ chunks: [{ ...chunk({ role: "assistant", content: "ok" }, "stop"), base_resp: { status_code: 1, status_msg: "not ours" } }] });
    expect(ending(await turn("deepseek/deepseek-flash"))).toBe("end_turn");
  });
});

// iFlytek Spark: https://www.xfyun.cn/doc/spark/HTTP%E8%B0%83%E7%94%A8%E6%96%87%E6%A1%A3.html
describe("Spark", () => {
  const tools = [{ name: "weather", description: "The weather.", inputSchema: { type: "object", properties: {} } }];
  // `tool_calls_switch`, default false, returns the calls as one object instead of OpenAI's array.
  test("asks for tool calls as an array", async () => {
    for (const providerId of ["iflytek", "sparkdesk"]) {
      const seen = stubFetch(DONE_ANSWER);
      await turn(`${providerId}/4.0Ultra`, { tools });
      expect([providerId, seen.bodies[0]!["tool_calls_switch"]]).toEqual([providerId, true]);
    }
    const seen = stubFetch(DONE_ANSWER);
    await turn("deepseek/deepseek-flash", { tools });
    expect(seen.bodies[0]!["tool_calls_switch"]).toBeUndefined();
  });
});

// A nonzero `code` beside `sid` is Spark's refusal (same page, its error code table).
describe("Spark's refusals", () => {
  test("a history too long (10907) asks for compaction, and success frames carry code 0", async () => {
    stubFetch({ chunks: [{ code: 10907, message: "Token count exceeds the limit", sid: "cha1" }] });
    const last = (await turn("iflytek/4.0Ultra")).at(-1)!;
    expect(last.type === "error" ? [last.error.code, (last.error as { contextOverflow?: boolean }).contextOverflow] : last.type).toEqual(["bad_request", true]);
    stubFetch({ chunks: [{ code: 0, message: "Success", sid: "cha1", ...chunk({ role: "assistant", content: "ok" }, "stop") }] });
    expect(ending(await turn("iflytek/4.0Ultra"))).toBe("end_turn");
  });
  test("a rate limit sent as one document is told", async () => {
    stubFetch({ status: 200, body: { code: 11202, message: "qps limit", sid: "cha1" } });
    expect(ending(await turn("sparkdesk/4.0Ultra"))).toBe("error:rate_limit");
  });
});

// These define `max_tokens` and no `max_completion_tokens` (each maker's chat reference).
describe("makers that only define max_tokens", () => {
  test("their reasoning rows send the host's limit as max_tokens", async () => {
    for (const key of ["iflytek/4.0Ultra", "sparkdesk/4.0Ultra", "internlm/intern-s1", "siliconflow/Qwen/Qwen3-32B", "longcat/LongCat-2.5", "sarvam/sarvam-105b"]) {
      const seen = stubFetch(DONE_ANSWER);
      await turn(key, { maxOutputTokens: 1000 });
      expect([key, seen.bodies[0]!["max_tokens"], seen.bodies[0]!["max_completion_tokens"]]).toEqual([key, 1000, undefined]);
    }
  });
});

// "No streaming when tools are used": https://internlm.intern-ai.org.cn/doc/docs/Chat/
describe("InternLM with tools", () => {
  const tools = [{ name: "weather", description: "The weather.", inputSchema: { type: "object", properties: {} } }];
  const whole = {
    id: "1",
    model: "intern-s1",
    choices: [{ index: 0, message: { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "weather", arguments: "{}" } }] }, finish_reason: "tool_calls" }],
    usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
  };
  test("asks for the answer whole and reads its tool call", async () => {
    const seen = stubFetch({ status: 200, body: whole });
    const events = await turn("internlm/intern-s1", { tools });
    expect([seen.bodies[0]!["stream"], seen.bodies[0]!["stream_options"], ending(events)]).toEqual([false, undefined, "tool_use"]);
    expect(events.filter((e) => e.type === "tool_call_start" || e.type === "usage").map((e) => e.type).sort()).toEqual(["tool_call_start", "usage"]);
  });
  test("streams when there are no tools", async () => {
    const seen = stubFetch(DONE_ANSWER);
    await turn("internlm/intern-s1");
    expect(seen.bodies[0]!["stream"]).toBe(true);
  });
});

/** The body one turn sends, for the switches below. */
const bodyOf = async (key: string, req: Partial<TurnRequest> = {}) => {
  const seen = stubFetch(DONE_ANSWER);
  expect([key, ending(await turn(key, req))]).toEqual([key, "end_turn"]);
  return seen.bodies[0]!;
};
const OFF = { thinking: { type: "disabled" as const } };
const ON = { thinking: { type: "adaptive" as const } };

// https://internlm.intern-ai.org.cn/doc/docs/Chat/
describe("InternLM's thinking_mode", () => {
  test("carries thinking off and on", async () => {
    expect([(await bodyOf("internlm/intern-s1", OFF))["thinking_mode"], (await bodyOf("internlm/intern-s1", ON))["thinking_mode"], (await bodyOf("internlm/intern-s1"))["thinking_mode"]]).toEqual([false, true, undefined]);
  });
});

// `thinking.type`: https://longcat.chat/platform/docs/api/chat
describe("LongCat's thinking", () => {
  test("off and on are sent", async () => {
    expect([(await bodyOf("longcat/LongCat-2.5", OFF))["thinking"], (await bodyOf("longcat/LongCat-2.5", ON))["thinking"]]).toEqual([{ type: "disabled" }, { type: "enabled" }]);
  });
});

// `thinking.type`, "the 3.0, 3.1 and 3.2 series": https://developer.ant-ling.com/zh-CN/docs/api-reference/chat/openai/
describe("Ant Ling's thinking", () => {
  test("off and on are sent on the Ling 3 series only", async () => {
    expect([(await bodyOf("ant-ling/Ling-3.1-flash", OFF))["thinking"], (await bodyOf("ant-ling/Ling-3.0-flash", ON))["thinking"], (await bodyOf("ant-ling/Ring-2.6-1T", OFF))["thinking"]]).toEqual([{ type: "disabled" }, { type: "enabled" }, undefined]);
  });
});

// `enable_thinking`, default true: https://docs.siliconflow.com/en/api-reference/chat-completions/chat-completions
describe("SiliconFlow's enable_thinking", () => {
  test("off and on are sent for its Qwen3", async () => {
    expect([(await bodyOf("siliconflow/Qwen/Qwen3-32B", OFF))["enable_thinking"], (await bodyOf("siliconflow/Qwen/Qwen3-32B", ON))["enable_thinking"]]).toEqual([false, true]);
  });
});

// "To turn reasoning off, set reasoning_effort to null": https://docs.sarvam.ai/api-reference-docs/chat/chat-completions
describe("Sarvam's reasoning off", () => {
  test("is sent as reasoning_effort null, and a named effort as it is", async () => {
    const off = await bodyOf("sarvam/sarvam-105b", OFF);
    expect(["reasoning_effort" in off, off["reasoning_effort"]]).toEqual([true, null]);
    expect((await bodyOf("sarvam/sarvam-105b", { effort: "high" }))["reasoning_effort"]).toBe("high");
    expect("reasoning_effort" in (await bodyOf("sarvam/sarvam-105b"))).toBe(false);
  });
});

// Sent no limit, Sarvam stops at 2,048 tokens and CLOVA Studio at 512, thinking included.
// https://docs.sarvam.ai/api-reference-docs/chat/chat-completions, https://api.ncloud-docs.com/docs/en/clovastudio-openaicompatibility
describe("Sarvam's short default", () => {
  test("is replaced by the row's own limit, and the host's limit stands", async () => {
    expect((await bodyOf("sarvam/sarvam-105b"))["max_tokens"]).toBe(4096);
    expect((await bodyOf("sarvam/sarvam-105b", { maxOutputTokens: 100 }))["max_tokens"]).toBe(100);
  });
});

describe("CLOVA Studio's short default", () => {
  test("is replaced by the row's own limit, in the field its model takes", async () => {
    const thinking = await bodyOf("clova-studio/HCX-007");
    expect([thinking["max_completion_tokens"], thinking["max_tokens"]]).toEqual([32768, undefined]);
    expect((await bodyOf("clova-studio/HCX-005"))["max_tokens"]).toBe(4096);
  });
});

// `stream_options` is on CLOVA Studio's unsupported list (same page).
describe("CLOVA Studio's stream", () => {
  test("is asked for without stream_options", async () => {
    expect("stream_options" in (await bodyOf("clova-studio/HCX-005"))).toBe(false);
    expect("stream_options" in (await bodyOf("deepseek/deepseek-flash"))).toBe(true);
  });
});

// Max-32K and Pro-128K take max_tokens up to 32,768: https://www.xfyun.cn/doc/spark/HTTP%E8%B0%83%E7%94%A8%E6%96%87%E6%A1%A3.html
describe("Spark's output ceilings", () => {
  test("are the maker's, so a host's larger limit is not refused here", async () => {
    for (const key of ["iflytek/max-32k", "iflytek/pro-128k", "sparkdesk/pro-128k"]) {
      expect([key, (await bodyOf(key, { maxOutputTokens: 32768 }))["max_tokens"]]).toEqual([key, 32768]);
    }
  });
});

// https://developer.ant-ling.com/en/docs/models/deprecation
describe("Ant Ling's retirements", () => {
  const row = (id: string) => catalog.models.find((m) => m.key === `ant-ling/${id}`)!;
  test("the 2.6 models, retired on 15 November, are ended and name their replacement", () => {
    for (const id of ["Ling-2.6-1T", "Ring-2.6-1T", "Ling-2.6-flash"]) {
      expect([id, modelEnded(row(id)), successorOf(catalog, `ant-ling/${id}`)?.upstreamId]).toEqual([id, true, "Ling-3.3-flash"]);
    }
  });
  test("the 3.0 Flash models end on 31 December, each with the model the page names", () => {
    for (const [id, to] of [["Ling-3.0-flash", "Ling-3.3-flash"], ["Ling-3.0-flash-VL", "Ling-3.2-flash"]] as const) {
      const after = new Date("2027-01-01T00:00:00Z");
      expect([id, modelEnded(row(id), new Date("2026-12-30T00:00:00Z")), modelEnded(row(id), after), successorOf(catalog, `ant-ling/${id}`, after)?.upstreamId]).toEqual([id, false, true, to]);
    }
  });
});

// https://developer.ant-ling.com/en/docs/models/ling and .../models/price (CNY, converted at the catalog's 0.149)
describe("Ant Ling's current models", () => {
  test("3.3 Flash, 3.2 Flash and 3.2 Air are offered with their prices and 1M context", async () => {
    const rows = ["Ling-3.3-flash", "Ling-3.2-flash", "Ling-3.2-air"].map((id) => catalog.models.find((m) => m.key === `ant-ling/${id}`));
    expect(rows.map((r) => [r?.contextWindow?.value, r?.pricing?.value.inputPerMTokUsd, r?.pricing?.value.outputPerMTokUsd])).toEqual([
      [1000000, 0.3278, 1.3112],
      [1000000, 0.298, 0.894],
      [1000000, 0.0745, 0.2235],
    ]);
    expect((await bodyOf("ant-ling/Ling-3.2-flash", OFF))["thinking"]).toEqual({ type: "disabled" });
  });
});

// "Requests to other model IDs are routed to Intern-S2" from 9 November: https://internlm.intern-ai.org.cn/docEn/docs/Models/
describe("InternLM's models", () => {
  test("Intern-S2 is offered and takes the S1 rows' place", async () => {
    for (const id of ["intern-s1", "intern-s1-mini", "intern-s1-pro", "internvl3.5-latest"]) {
      const row = catalog.models.find((m) => m.key === `internlm/${id}`)!;
      expect([id, modelEnded(row), successorOf(catalog, `internlm/${id}`, new Date("2026-12-30T00:00:00Z"))?.upstreamId]).toEqual([id, true, "intern-s2"]);
    }
    expect((await bodyOf("internlm/intern-s2", OFF))["thinking_mode"]).toBe(false);
  });
});

// GLM-4.5 takes the switch too: https://docs.bigmodel.cn/api-reference, https://docs.z.ai/guides/llm/glm-4.5
describe("GLM-4.5's thinking", () => {
  test("off and on are sent on every 4.5 row", async () => {
    for (const key of ["zai/glm-4.5", "zai/glm-4.5-air", "zai/glm-4.5-airx", "zai/glm-4.5-x", "zhipu/glm-4.5-air"]) {
      expect([key, (await bodyOf(key, OFF))["thinking"], (await bodyOf(key, ON))["thinking"]]).toEqual([key, { type: "disabled" }, { type: "enabled" }]);
    }
  });
});

// M3 is "`adaptive` / `disabled`": https://platform.minimax.io/docs/guides/text-models-matrix.md
describe("MiniMax M3's thinking on", () => {
  test("is sent as adaptive, whichever way the host asks", async () => {
    for (const thinking of [{ type: "adaptive" as const }, { type: "enabled" as const }]) {
      expect([thinking.type, (await bodyOf("minimax/MiniMax-M3", { thinking }))["thinking"]]).toEqual([thinking.type, { type: "adaptive" }]);
    }
  });
});

// The MiMo pages name the V2.6 series only.
describe("MiMo V2.5's thinking", () => {
  test("is not switched: the pages don't name it", async () => {
    expect((await bodyOf("xiaomi/mimo-v2.5-pro", OFF))["thinking"]).toBeUndefined();
  });
});

// Alibaba refuses a named tool only while thinking, and its thinking page lists no Coder model and no VL model:
// https://www.alibabacloud.com/help/en/model-studio/qwen-api-via-openai-chat-completions
describe("Alibaba's Coder and VL models", () => {
  const tools = [{ name: "verdict", description: "Give the verdict.", inputSchema: { type: "object", properties: {} } }];
  test("are sent the named tool the host forces, and still no `required`", async () => {
    for (const key of ["alibaba/qwen3-coder-next", "alibaba/qwen3-coder-plus", "alibaba-cn/qwen3-coder-next", "alibaba-cn/qwen3-coder-plus", "alibaba/qwen3-vl-plus"]) {
      expect([key, (await bodyOf(key, { tools, toolChoice: { type: "tool", name: "verdict" } }))["tool_choice"]]).toEqual([key, { type: "function", function: { name: "verdict" } }]);
      expect([key, (await bodyOf(key, { tools, toolChoice: { type: "any" } }))["tool_choice"]]).toEqual([key, "auto"]);
    }
  });
});

// "`auto` only": https://platform.minimax.io/docs/guides/text-models-matrix.md
describe("MiniMax M4 Highspeed's tool choice", () => {
  test("goes as auto on every row, and M4 keeps the forced one", async () => {
    for (const providerId of ["minimax", "minimax-cn", "minimax-anthropic", "minimax-cn-anthropic"]) {
      const unsupported = catalog.models.find((m) => m.key === `${providerId}/MiniMax-M4-Highspeed`)!.unsupportedParameters;
      expect([providerId, unsupported.includes("tool_choice.any"), unsupported.includes("tool_choice.tool")]).toEqual([providerId, true, true]);
      expect(catalog.models.find((m) => m.key === `${providerId}/MiniMax-M4`)!.unsupportedParameters.includes("tool_choice.tool")).toBe(false);
    }
  });
});

// Taken only "in non-thinking mode": where no off switch is sent, the model is thinking and the choice goes as auto.
describe("a forced choice on a model whose thinking was never switched off", () => {
  const tools = [{ name: "verdict", description: "Give the verdict.", inputSchema: { type: "object", properties: {} } }];
  test("goes as auto, though the host asked for thinking off", async () => {
    for (const key of ["alibaba/qwen3.8-2.4t-a95b", "alibaba/qwen3.5-397b-a17b", "tencent-tokenhub/hy4-preview"]) {
      expect([key, (await bodyOf(key, { tools, toolChoice: { type: "tool", name: "verdict" }, ...OFF }))["tool_choice"]]).toEqual([key, "auto"]);
    }
  });
});

// \`type: enabled\` with no budget is filled in with 8,192 thinking tokens; these think by default, at "high".
// https://cloud.tencent.com/document/product/1823/135872, .../1823/131208
describe("Tencent's thinking on", () => {
  test("sends no thinking object, so the effort alone decides how long it thinks", async () => {
    for (const key of ["tencent-tokenhub/hy3", "tencent-tokenhub/hy4", "tencent-tokenhub-intl/hy4-flash"]) {
      const body = await bodyOf(key, { ...ON, effort: "high" });
      expect([key, body["thinking"], body["reasoning_effort"]]).toEqual([key, undefined, "high"]);
      expect([key, (await bodyOf(key, ON))["thinking"], (await bodyOf(key, OFF))["thinking"]]).toEqual([key, undefined, { type: "disabled" }]);
    }
  });
});

// Retired 2026-10-21: https://mimo.mi.com/docs/zh-CN/updates/deprecate
describe("Xiaomi's retired V2.5 models", () => {
  test("are ended everywhere Xiaomi serves them, and name what took their place", () => {
    const retired = catalog.models.filter((m) => m.providerId.startsWith("xiaomi") && /^mimo-v2\.5(-pro)?$/.test(m.upstreamId));
    expect(retired.length).toBeGreaterThan(0);
    for (const row of retired) {
      const to = row.upstreamId.endsWith("-pro") ? "mimo-v2.6-pro" : "mimo-v2.6-flash";
      expect([row.key, modelEnded(row), successorOf(catalog, row.key)?.upstreamId]).toEqual([row.key, true, to]);
    }
  });
});

// Same API as the China site: https://platform.stepfun.ai/docs/en/api-reference/chat/chat-completion-create
describe("StepFun International's limit field", () => {
  test("is max_tokens", async () => {
    const body = await bodyOf("stepfun-intl/step-5", { maxOutputTokens: 1000 });
    expect([body["max_tokens"], body["max_completion_tokens"]]).toEqual([1000, undefined]);
  });
});

// `max_tokens` is its field: https://docs.siliconflow.cn/cn/api-reference/chat-completions/chat-completions
describe("SiliconFlow China's limit field", () => {
  test("is max_tokens on a discovered model", async () => {
    const seen = stubFetch(DONE_ANSWER);
    await collect(adapter.streamTurn(
      { model: "deepseek-ai/DeepSeek-V4-Flash", messages: [{ role: "user", content: "Hello." }], maxOutputTokens: 1000 },
      testContext({ providerId: "siliconflow-cn", baseUrl: "https://api.siliconflow.cn/v1" }),
    ));
    expect([seen.bodies[0]!["max_tokens"], seen.bodies[0]!["max_completion_tokens"]]).toEqual([1000, undefined]);
  });
});

// A whole answer's tool calls carry no `index`; two of them stay two.
describe("InternLM's whole answer with two tool calls", () => {
  test("reads both, each with its own id and arguments", async () => {
    const calls = [
      { id: "call_1", type: "function", function: { name: "weather", arguments: '{"city":"Oslo"}' } },
      { id: "call_2", type: "function", function: { name: "weather", arguments: '{"city":"Lima"}' } },
    ];
    stubFetch({ status: 200, body: { id: "1", model: "intern-s2", choices: [{ index: 0, message: { role: "assistant", content: "", tool_calls: calls }, finish_reason: "tool_calls" }] } });
    const tools = [{ name: "weather", description: "The weather.", inputSchema: { type: "object", properties: {} } }];
    const message = assembledToMessage(await foldProviderStream(adapter.streamTurn({ model: "intern-s2", messages: [{ role: "user", content: "Both?" }], tools }, testContext({ providerId: "internlm" }))), { providerId: "internlm", modelKey: "internlm/intern-s2", family: "openai" });
    const used = (message.content as Array<{ type: string; id?: string; input?: unknown }>).filter((b) => b.type === "tool_use").map((b) => [b.id, b.input]);
    expect(used).toEqual([["call_1", { city: "Oslo" }], ["call_2", { city: "Lima" }]]);
  });
});

// `max_tokens` is the one limit its reference lists: https://github.com/OpenSenseNova/SenseNova6.8/blob/main/API.md
describe("SenseNova's limit field", () => {
  test("is max_tokens", async () => {
    for (const key of ["sensenova/deepseek-v4-flash", "sensenova/glm-5.2"]) {
      const body = await bodyOf(key, { maxOutputTokens: 1000 });
      expect([key, body["max_tokens"], body["max_completion_tokens"]]).toEqual([key, 1000, undefined]);
    }
  });
});

// Model Studio's codes are the same in every region: https://www.alibabacloud.com/help/en/model-studio/error-code
describe("Alibaba US's refusals", () => {
  test("an account in arrears is told as billing", async () => {
    stubFetch({ status: 400, body: { error: { code: "Arrearage", message: "account in arrears" } } });
    const events = await collect(adapter.streamTurn({ model: "qwen3.8-max", messages: [{ role: "user", content: "Hello." }] }, testContext({ providerId: "alibaba-us", baseUrl: "https://ws-1.us-east-1.maas.aliyuncs.com/compatible-mode/v1" })));
    expect(ending(events)).toBe("error:billing");
  });
});

// "The existing API entry point will be discontinued" on 2027-01-26: https://internlm.intern-ai.org.cn/docEn/docs/Models/
describe("InternLM's current address", () => {
  test("its rows end with it", () => {
    for (const id of ["intern-s2", "intern-latest"]) {
      const row = catalog.models.find((m) => m.key === `internlm/${id}`)!;
      expect([id, modelEnded(row, new Date("2027-01-25T00:00:00Z")), modelEnded(row, new Date("2027-01-26T00:00:00Z")), row.endsOn?.value]).toEqual([id, false, true, "2027-01-26"]);
    }
  });
});

// 3.3 Flash takes 3.0 Flash's place on 31 December. No page says whether it takes `thinking`, so none is sent, and a
// session that asks for it is not refused.
describe("Ling 3.3 Flash and a thinking request", () => {
  test("goes through, on or off, with no switch sent", async () => {
    expect([(await bodyOf("ant-ling/Ling-3.3-flash", ON))["thinking"], (await bodyOf("ant-ling/Ling-3.3-flash", OFF))["thinking"]]).toEqual([undefined, undefined]);
  });
});

// The international site's rows are the same service as `tencent-tokenhub-intl` at another address.
describe("Tencent TokenHub's international-site rows", () => {
  const tools = [{ name: "verdict", description: "Give the verdict.", inputSchema: { type: "object", properties: {} } }];
  const toolChoice = { type: "tool" as const, name: "verdict" };
  test("send the thinking switch and the tool choice as the other international rows do", async () => {
    for (const providerId of ["tencent-tokenhub-intl", "tencent-tokenhub-intlsite"]) {
      const on = await bodyOf(`${providerId}/hy4`, { ...ON, tools, toolChoice });
      const off = await bodyOf(`${providerId}/hy4`, { ...OFF, tools, toolChoice });
      expect([providerId, on["thinking"], on["tool_choice"], off["thinking"], off["tool_choice"]]).toEqual([providerId, undefined, "auto", { type: "disabled" }, { type: "function", function: { name: "verdict" } }]);
    }
  });
});
