// 0.0.108: faster modes' rows on the Responses wire -- OpenAI's `service_tier: "fast"` / `"ultrafast"`
// (https://developers.openai.com/api/docs/guides/fast-mode, .../ultrafast-mode) and the Codex backend's own tiers, which go
// out only where the ACCOUNT's model list shows them. The usage says what really ran.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { serve } from "bun";
import { loadCatalog } from "@waifucave/clover-provider-catalog";
import { createResponsesAdapter } from "./responses.ts";
import { createCodexOauthAdapter, parseAccountTiers } from "./codex-oauth.ts";
import { FAST_RETRY, testContext, testDiscoveryContext } from "./testing.ts";
import { createMemoryCredentialStore } from "../../credentials/memory.ts";
import type { ProviderContext, ProviderEvent } from "../../types.ts";

const catalog = loadCatalog();
const descriptors = (model: string, providerId?: string) => catalog.models.find((m) => m.providerId === (providerId ?? "openai") && m.upstreamId === model);

interface Server {
  url: string;
  bodies: Array<Record<string, unknown>>;
  paths: string[];
}
const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

// HERMETIC: nothing in this file may leave loopback.
const realFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const target = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (target.hostname !== "127.0.0.1") throw new Error(`hermetic test file: refused a request to ${target.origin}`);
    return await realFetch(input, init);
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

const frame = (payload: Record<string, unknown>): string => `event: ${String(payload["type"])}\ndata: ${JSON.stringify(payload)}\n\n`;
/** A completed turn whose response reports `served` as its service tier. */
const okStream = (served: string | undefined): Response =>
  new Response(
    frame({ type: "response.created", response: { id: "r1", status: "in_progress" } }) +
      frame({ type: "response.output_text.delta", delta: "ok" }) +
      frame({ type: "response.completed", response: { id: "r1", ...(served !== undefined ? { service_tier: served } : {}), usage: { input_tokens: 10, output_tokens: 2 } } }),
    { headers: { "content-type": "text/event-stream" } },
  );
const tooMany = (retryAfterSeconds?: number): Response =>
  new Response(JSON.stringify({ error: { message: "Rate limit reached for ultrafast", type: "requests", code: "rate_limit_exceeded" } }), {
    status: 429,
    headers: { "content-type": "application/json", ...(retryAfterSeconds !== undefined ? { "retry-after": String(retryAfterSeconds) } : {}) },
  });

function start(reply: (body: Record<string, unknown>, index: number, path: string) => Response): Server {
  const bodies: Server["bodies"] = [];
  const paths: string[] = [];
  const server = serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      paths.push(path);
      const text = await req.text();
      const body = text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {};
      if (req.method === "POST") bodies.push(body);
      return reply(body, bodies.length - 1, path);
    },
  });
  stops.push(async () => void (await server.stop(true)));
  return { url: `http://127.0.0.1:${server.port}`, bodies, paths };
}

async function openaiTurn(url: string, model: string): Promise<ProviderEvent[]> {
  const adapter = createResponsesAdapter({ generatedBaseUrl: url, retry: { ...FAST_RETRY, maxRetries: 0 }, descriptors });
  const events: ProviderEvent[] = [];
  for await (const e of adapter.streamTurn({ model, messages: [{ role: "user", content: "go" }] }, testContext())) events.push(e);
  return events;
}
const usageOf = (events: ProviderEvent[]) => events.find((e): e is Extract<ProviderEvent, { type: "usage" }> => e.type === "usage");

describe("OpenAI's fast and ultrafast rows (0.0.108)", () => {
  test("`x-should-retry: false` is about that request: standard speed is still tried, without the wait", async () => {
    const s = start((_body, index) => (index === 0 ? new Response(JSON.stringify({ error: { message: "Rate limit reached", code: "rate_limit_exceeded" } }), { status: 429, headers: { "x-should-retry": "false", "retry-after": "1" } }) : okStream("default")));
    const fast = catalog.models.find((m) => m.providerId === "openai" && m.variant?.value.field === "service_tier")!;
    const events = await openaiTurn(s.url, fast.upstreamId);
    expect(s.bodies.map((b) => b["service_tier"] !== undefined)).toEqual([true, false]);
    expect(events.some((e) => e.type === "error")).toBe(false);
  });

  test("an exhausted account never resends a fast request at either speed", async () => {
    for (const code of ["insufficient_quota", "usage_limit_reached"]) {
      const s = start(() => Response.json({ error: { code } }, { status: 429 }));
      const events = await openaiTurn(s.url, "gpt-6.2-sol-fast");
      expect(s.bodies).toHaveLength(1);
      expect(events.at(-1)).toMatchObject({ type: "error", error: { providerCode: code, retryable: false } });
    }
  });

  test("the fast row sends its base model with service_tier \"fast\"; the base row sends no tier", async () => {
    const s = start(() => okStream("priority"));
    await openaiTurn(s.url, "gpt-6.2-sol-fast");
    await openaiTurn(s.url, "gpt-6.2-sol");
    expect(s.bodies.map((b) => [b["model"], b["service_tier"]])).toEqual([["gpt-6.2-sol", "fast"], ["gpt-6.2-sol", undefined]]);
  });

  test("GPT-6.3 Astra: the fast row sends the base id with the tier; both advertise low..max and carry the over-272K rates", async () => {
    const s = start(() => okStream("priority"));
    const usage = usageOf(await openaiTurn(s.url, "gpt-6.3-astra-fast"));
    await openaiTurn(s.url, "gpt-6.3-astra");
    expect(s.bodies.map((b) => [b["model"], b["service_tier"]])).toEqual([["gpt-6.3-astra", "fast"], ["gpt-6.3-astra", undefined]]);
    expect(usage?.speed).toBe("fast");
    // Same request as its predecessor's, bar the model id.
    await openaiTurn(s.url, "gpt-6.2-astra");
    expect({ ...s.bodies[1]!, model: "" }).toEqual({ ...s.bodies[2]!, model: "" });
  });

  test("the ultrafast row sends service_tier \"ultrafast\" and its usage says ultrafast", async () => {
    const s = start(() => okStream("ultrafast"));
    const usage = usageOf(await openaiTurn(s.url, "gpt-6.2-sol-ultrafast"));
    expect(s.bodies[0]!["service_tier"]).toBe("ultrafast");
    expect(usage?.speed).toBe("ultrafast");
    expect(usage?.speedNote).toBeUndefined();
  });

  test("a quiet downgrade (the response answers service_tier \"default\") is recorded as standard, with a note", async () => {
    const s = start(() => okStream("default"));
    const usage = usageOf(await openaiTurn(s.url, "gpt-6.2-sol-fast"));
    expect(usage?.speed).toBe("standard");
    expect(usage?.speedNote).toBe("ran at standard speed: the provider served this fast request at standard speed");
  });

  test("a 429 with no short retry-after re-sends at once without the tier; the turn does not fail", async () => {
    const s = start((_body, index) => (index === 0 ? tooMany() : okStream("default")));
    const events = await openaiTurn(s.url, "gpt-6.2-sol-ultrafast");
    expect(s.bodies.map((b) => b["service_tier"])).toEqual(["ultrafast", undefined]);
    expect(s.bodies[1]!["model"]).toBe("gpt-6.2-sol");
    const usage = usageOf(events);
    expect(usage?.speed).toBe("standard");
    expect(usage?.speedNote).toBe("ran at standard speed: the ultrafast limit was reached");
    expect(events.some((e) => e.type === "error")).toBe(false);
  });

  test("a 429 with a short retry-after is waited out once, and the retry keeps the tier", async () => {
    const s = start((_body, index) => (index === 0 ? tooMany(1) : okStream("ultrafast")));
    const events = await openaiTurn(s.url, "gpt-6.2-sol-ultrafast");
    expect(s.bodies.map((b) => b["service_tier"])).toEqual(["ultrafast", "ultrafast"]);
    expect(usageOf(events)?.speed).toBe("ultrafast");
  });

  test("a refusal that is not a limit (an account without ultrafast access) is reported plainly", async () => {
    const s = start(() => new Response(JSON.stringify({ error: { message: "Your organization does not have access to service_tier ultrafast", type: "invalid_request_error", param: "service_tier", code: null } }), { status: 403, headers: { "content-type": "application/json" } }));
    const events = await openaiTurn(s.url, "gpt-6.2-sol-ultrafast");
    const error = events.find((e): e is Extract<ProviderEvent, { type: "error" }> => e.type === "error");
    expect(error?.error.message).toContain("ultrafast");
    expect(s.bodies).toHaveLength(1);
  });

  test("an ordinary row's usage carries no speed", async () => {
    const s = start(() => okStream("default"));
    expect(usageOf(await openaiTurn(s.url, "gpt-6.2-sol"))?.speed).toBeUndefined();
  });
});

describe("the Codex backend's tiers, per account (0.0.108)", () => {
  const ref = { kind: "keychain" as const, account: "codex-oauth:acct", service: "com.clover.test.hermetic" };
  const codexCtx = (): ProviderContext => ({
    ...testContext({ providerId: "codex-oauth" }),
    credentials: createMemoryCredentialStore([[ref, { kind: "oauth", accessToken: "fixture-token", accountId: "acct", expiresAt: Date.now() + 3_600_000 }]]),
    authRef: ref,
  });
  const modelList = (tiers: Record<string, string[]>): Response => Response.json({ models: Object.entries(tiers).map(([slug, ids]) => ({ slug, service_tiers: ids.map((id) => ({ id, name: id, description: "" })) })) });

  async function codexTurn(url: string, model: string, adapter = createCodexOauthAdapter({ generatedBaseUrl: url, descriptors: (m) => descriptors(m, "codex-oauth") })): Promise<ProviderEvent[]> {
    const events: ProviderEvent[] = [];
    for await (const e of adapter.streamTurn({ model, messages: [{ role: "user", content: "go" }] }, codexCtx())) events.push(e);
    return events;
  }

  test("a tier the account's list shows goes out as the backend's own id (Fast = \"priority\")", async () => {
    const s = start((_b, _i, path) => (path.endsWith("/models") ? modelList({ "gpt-6.2-sol": ["priority", "ultrafast"] }) : okStream("priority")));
    const usage = usageOf(await codexTurn(s.url, "gpt-6.2-sol-fast"));
    expect(s.bodies[0]!["model"]).toBe("gpt-6.2-sol");
    expect(s.bodies[0]!["service_tier"]).toBe("priority");
    expect(usage?.speed).toBe("fast");
  });

  test("a tier the account's list does NOT show is never sent: the request runs at standard and says why", async () => {
    const s = start((_b, _i, path) => (path.endsWith("/models") ? modelList({ "gpt-6.2-sol": ["priority"] }) : okStream(undefined)));
    const usage = usageOf(await codexTurn(s.url, "gpt-6.2-sol-ultrafast"));
    expect(s.bodies[0]!["service_tier"]).toBeUndefined();
    expect(usage?.speed).toBe("standard");
    expect(usage?.speedNote).toBe("ran at standard speed: ultrafast is not offered for this account");
  });

  test("an unreadable list sends no tier either", async () => {
    const s = start((_b, _i, path) => (path.endsWith("/models") ? new Response("nope", { status: 500 }) : okStream(undefined)));
    const usage = usageOf(await codexTurn(s.url, "gpt-6.2-sol-fast"));
    expect(s.bodies[0]!["service_tier"]).toBeUndefined();
    expect(usage?.speedNote).toContain("could not be read");
  });

  test("the list is read once per account while it is fresh", async () => {
    const s = start((_b, _i, path) => (path.endsWith("/models") ? modelList({ "gpt-6.2-sol": ["priority"] }) : okStream("priority")));
    const adapter = createCodexOauthAdapter({ generatedBaseUrl: s.url, descriptors: (m) => descriptors(m, "codex-oauth") });
    await codexTurn(s.url, "gpt-6.2-sol-fast", adapter);
    await codexTurn(s.url, "gpt-6.2-sol-fast", adapter);
    expect(s.paths.filter((p) => p.endsWith("/models"))).toHaveLength(1);
  });

  test("listModels reports each model's tiers for the account", async () => {
    const s = start(() => modelList({ "gpt-5.6-sol": ["priority"], "gpt-5.6-luna": [] }));
    const adapter = createCodexOauthAdapter({ generatedBaseUrl: s.url, descriptors: (m) => descriptors(m, "codex-oauth") });
    const listed = await adapter.listModels({ ...testDiscoveryContext({ providerId: "codex-oauth" }), credentials: codexCtx().credentials, authRef: ref });
    expect(listed.models.find((m) => m.id === "gpt-5.6-sol")?.serviceTiers).toEqual(["priority"]);
    expect(listed.models.find((m) => m.id === "gpt-5.6-luna")?.serviceTiers).toEqual([]);
  });

  test("the list is read defensively: the deprecated additional_speed_tiers \"fast\" is Fast's \"priority\"; junk is skipped", () => {
    const tiers = parseAccountTiers({ models: [{ slug: "a", additional_speed_tiers: ["fast"] }, { slug: 7 }, null, { slug: "b", service_tiers: [{ id: "ultrafast" }, { id: 3 }] }] });
    expect([...tiers.get("a")!]).toEqual(["priority"]);
    expect([...tiers.get("b")!]).toEqual(["ultrafast"]);
    expect(tiers.has("7")).toBe(false);
    expect(parseAccountTiers("nonsense").size).toBe(0);
  });
});
