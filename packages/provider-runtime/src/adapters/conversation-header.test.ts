// 2026-11-18: a provider row's `conversationIdHeader` names a request header that carries the
// conversation's stable id. Every adapter that builds a turn's headers sends the turn's cache key in it,
// and sends nothing for a row that names none or a turn that has no key. Driven offline: `fetch` records
// the headers and answers 400, so no model is called.
import { afterEach, describe, expect, test } from "bun:test";
import { loadCatalog } from "@waifucave/clover-provider-catalog";
import { createShippedAdapters } from "./index.ts";
import { foldProviderStream } from "../stream-assembler.ts";
import { testContext } from "./openai/testing.ts";
import type { TurnRequest } from "../types.ts";

const catalog = loadCatalog();
let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
});

function recordHeaders(): Array<Record<string, string>> {
  const original = globalThis.fetch;
  const seen: Array<Record<string, string>> = [];
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    seen.push(Object.fromEntries(new Headers(init?.headers).entries()));
    return new Response("{}", { status: 400, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  restore = () => {
    globalThis.fetch = original;
  };
  return seen;
}

async function send(adapterId: string, providerId: string, model: string, over: Partial<TurnRequest>): Promise<void> {
  const adapter = createShippedAdapters(catalog).find((a) => a.id === adapterId)!;
  await foldProviderStream(adapter.streamTurn({ model, messages: [{ role: "user", content: "hi" }], ...over }, testContext({ providerId }))).catch(() => undefined);
}

describe("conversationIdHeader", () => {
  test("only the documented Cloudflare, Vercel, OpenCode and TokenHub routes name a session header", () => {
    const named = catalog.providers.filter((p) => p.conversationIdHeader !== undefined).map((p) => [p.id, p.conversationIdHeader]);
    expect(named).toEqual([["cloudflare-workers-ai", "x-session-affinity"], ["opencode", "x-opencode-session"], ["opencode-go", "x-opencode-session"], ["opencode-go-anthropic", "x-opencode-session"], ["tencent-tokenhub", "x-session-id"], ["vercel-ai-gateway", "x-session-affinity"]]);
  });

  test("the China TokenHub Chat route sends a stable opaque session ID", async () => {
    const seen = recordHeaders();
    for (const provider of ["tencent-tokenhub", "tencent-tokenhub", "tencent-tokenhub-intl"]) {
      await send("winter.openai-chat-completions", provider, "hy4", { cacheKey: "fixture session" });
    }
    expect(seen).toHaveLength(3);
    expect(seen[0]!["x-session-id"]).toMatch(/^[a-f0-9]{64}$/);
    expect(seen[1]!["x-session-id"]).toBe(seen[0]!["x-session-id"]);
    expect(seen[2]!["x-session-id"]).toBeUndefined();
  });

  test("Chat Completions: the cache key rides in x-opencode-session beside the runtime's own user agent", async () => {
    const seen = recordHeaders();
    await send("winter.openai-chat-completions", "opencode-go", "kimi-k3.1-pro", { cacheKey: "0f8fad5b-d9cb-469f-a165-70867728950e" });
    expect(seen).toHaveLength(1);
    expect(seen[0]!["x-opencode-session"]).toBe("0f8fad5b-d9cb-469f-a165-70867728950e");
    expect(seen[0]!["user-agent"]).toMatch(/^[^/\s]+\/\S+/);
  });

  test("Anthropic Messages: the same header on the Anthropic-dialect provider", async () => {
    const seen = recordHeaders();
    await send("winter.anthropic-messages", "opencode-go-anthropic", "qwen4-max", { cacheKey: "7c9e6679-7425-40de-944b-e07fc1f90ae7:0f8fad5b-d9cb-469f-a165-70867728950e" });
    expect(seen).toHaveLength(1);
    expect(seen[0]!["x-opencode-session"]).toBe("7c9e6679-7425-40de-944b-e07fc1f90ae7:0f8fad5b-d9cb-469f-a165-70867728950e");
  });

  test("no cache key, no header; a provider that names none never sends one", async () => {
    const seen = recordHeaders();
    await send("winter.openai-chat-completions", "opencode-go", "kimi-k3.1-pro", {});
    await send("winter.openai-chat-completions", "openrouter", "deepseek/deepseek-v4.1-flash", { cacheKey: "session-3" });
    await send("winter.anthropic-messages", "anthropic", "claude-sonnet-5-5", { cacheKey: "session-3" });
    expect(seen.length).toBeGreaterThanOrEqual(3);
    for (const h of seen) expect("x-opencode-session" in h).toBe(false);
  });
});
