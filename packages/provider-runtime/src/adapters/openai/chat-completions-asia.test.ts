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
