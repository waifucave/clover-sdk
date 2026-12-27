// Claude on Google Cloud, on the wire: the Messages corpus over Vertex's URL and sign-in, and what only this host has.
import { afterEach, describe, expect, test } from "bun:test";
import { loadCatalog } from "@waifucave/clover-provider-catalog";
import { createMemoryCredentialStore, createRegistry, createVertexAnthropicAdapter, vertexEndpointUrl } from "@waifucave/clover-provider-runtime";
import type { ProviderContext } from "@waifucave/clover-provider-runtime";
import { anthropicBody, anthropicError, anthropicFakeRoutes, anthropicTurnResponse } from "../fakes/anthropic-messages.ts";
import { errorResponse, jsonResponse, noRequestContains, requestsTo, withFake, type FakeServer } from "../fakes/server.ts";
import { VERTEX_TEST_ACCESS_TOKEN } from "../fakes/vertex.ts";
import { ANTHROPIC_MODELS, anthropicCorpusRoutes, collectEvents, foldFailure, foldTurn } from "./anthropic.ts";
import { formatCorpusReport, runAdapterCorpus } from "./runner.ts";
import { testVertexAnthropicAdapter, vertexAnthropicContext, vertexAnthropicCorpusCases, vertexAnthropicPath, vertexAnthropicRoutes, vertexAnthropicTurns } from "./vertex-anthropic.ts";
import { VERTEX_PROJECT, createVertexHarness, type VertexHarness } from "./vertex.ts";

const OPUS = "claude-opus-5-6";
const hi = [{ role: "user" as const, content: "hi" }];
const quick = { retry: { maxRetries: 3, random: () => 0.5, sleep: async () => {} }, requestTimeoutMs: 5_000 };
/** The shipped rows over the fake: what a real session would send. */
const shipped = () => createVertexAnthropicAdapter({ catalog: loadCatalog(), ...quick });
const answers = (messages: Parameters<typeof anthropicFakeRoutes>[0]["messages"]) => anthropicFakeRoutes({ messages });
const ok = () => anthropicTurnResponse({ blocks: [{ type: "text", chunks: ["ok"] }] });

async function onVertex(routes: ReturnType<typeof anthropicFakeRoutes>, run: (fake: FakeServer, harness: VertexHarness) => Promise<void>): Promise<void> {
  const harness = await createVertexHarness();
  await withFake({ routes: vertexAnthropicRoutes(harness, routes) }, async (fake) => {
    harness.bind(fake.url);
    await run(fake, harness);
  });
}

const at = (harness: VertexHarness, fake: FakeServer, location: string | undefined, project: string | undefined = VERTEX_PROJECT): ProviderContext =>
  vertexAnthropicContext(harness, fake.url, { connection: { providerId: "vertex-anthropic", baseUrl: fake.url, local: true, ...(project !== undefined ? { project } : {}), ...(location !== undefined ? { location } : {}) } });

describe("Claude on Google Cloud: the Messages corpus", () => {
  test("every case passes, as on the Claude API", async () => {
    await onVertex(anthropicCorpusRoutes(), async (fake, harness) => {
      const report = await runAdapterCorpus({ adapter: "winter.vertex-anthropic", fake, model: ANTHROPIC_MODELS.main, cases: vertexAnthropicCorpusCases(harness) });
      if (!report.ok) throw new Error(formatCorpusReport(report));
      expect(report.outcomes.filter((o) => o.status !== "passed")).toEqual([]);
      expect(noRequestContains(fake, VERTEX_TEST_ACCESS_TOKEN)).toBe(true);
    });
  }, 30_000);
});

describe("Claude on Google Cloud: the address", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("each place has its own host, the model is in the path, and nothing of the Claude API's sign-in goes along", async () => {
    const seen: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      seen.push({ url: String(input instanceof Request ? input.url : input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return ok();
    }) as typeof fetch;
    const send = async (location: string, model: string) => {
      const ref = { kind: "keychain" as const, account: "vertex-anthropic:test" };
      await foldTurn(shipped(), { model, messages: hi }, {
        connection: { providerId: "vertex-anthropic", project: "my-project", location },
        credentials: createMemoryCredentialStore([[ref, { kind: "gcp-access-token", token: "test-token" }]]),
        authRef: ref,
        stallTimeoutMs: 2_000,
        log: () => {},
      });
      return seen.at(-1)!;
    };
    const path = (location: string, id: string) => `/v1/projects/my-project/locations/${location}/publishers/anthropic/models/${id}:streamRawPredict`;
    expect((await send("global", OPUS)).url).toBe(`https://aiplatform.googleapis.com${path("global", OPUS)}`);
    expect((await send("us", OPUS)).url).toBe(`https://aiplatform.us.rep.googleapis.com${path("us", OPUS)}`);
    expect((await send("eu", OPUS)).url).toBe(`https://aiplatform.eu.rep.googleapis.com${path("eu", OPUS)}`);
    expect((await send("europe-west1", "claude-sonnet-4-6")).url).toBe(`https://europe-west1-aiplatform.googleapis.com${path("europe-west1", "claude-sonnet-4-6")}`);
    // Haiku 4.5's id has its snapshot.
    expect((await send("global", "claude-haiku-4-5@20251001")).url).toBe(`https://aiplatform.googleapis.com${path("global", "claude-haiku-4-5@20251001")}`);
    for (const { headers, body } of seen) {
      expect(headers.get("authorization")).toBe("Bearer test-token");
      expect([headers.get("x-api-key"), headers.get("anthropic-version"), headers.get("x-goog-user-project")]).toEqual([null, null, null]);
      expect([body["anthropic_version"], "model" in body, body["stream"]]).toEqual(["vertex-2023-10-16", false, true]);
    }
  });

  test("Gemini gets the same hosts", () => {
    expect(["global", "us", "eu", "us-central1"].map(vertexEndpointUrl)).toEqual([
      "https://aiplatform.googleapis.com",
      "https://aiplatform.us.rep.googleapis.com",
      "https://aiplatform.eu.rep.googleapis.com",
      "https://us-central1-aiplatform.googleapis.com",
    ]);
  });

  test("a model that isn't served in the place, a missing place and a missing project are refused before a request", async () => {
    await onVertex(answers({ [OPUS]: ok }), async (fake, harness) => {
      const adapter = shipped();
      const elsewhere = await foldFailure(adapter, { model: OPUS, messages: hi }, at(harness, fake, "us-east5"));
      expect(elsewhere.message).toContain("Google serves it in global, us and eu");
      expect((await foldFailure(adapter, { model: OPUS, messages: hi }, at(harness, fake, undefined))).message).toContain('needs a "location"');
      expect((await foldFailure(adapter, { model: OPUS, messages: hi }, vertexAnthropicContext(harness, fake.url, { connection: { providerId: "vertex-anthropic", baseUrl: fake.url, local: true, location: "global" } }))).message).toContain('needs a "project"');
      expect(fake.requests).toEqual([]);
      // A model the catalog doesn't list yet is sent: Google knows its places.
      await foldFailure(adapter, { model: "claude-next", messages: hi }, at(harness, fake, "us-east5"));
      expect(fake.requests.at(-1)!.path).toBe(vertexAnthropicPath(VERTEX_PROJECT, "us-east5", "claude-next", "streamRawPredict"));
    });
  });
});

describe("Claude on Google Cloud: what the shipped rows send", () => {
  const read = { name: "Read", description: "read", inputSchema: { type: "object" as const } };

  test("effort, adaptive thinking, cache marks and pictures go as on the Claude API; the betas share one header", async () => {
    await onVertex(answers({ [OPUS]: ok }), async (fake, harness) => {
      const picture = { type: "image" as const, source: { type: "base64" as const, media_type: "image/png", data: "aGVsbG8=" } };
      await foldTurn(shipped(), { model: OPUS, system: "be brief", systemBlocks: [{ text: "be brief", cacheScope: "org" }], cacheTtl: "1h", messages: [{ role: "user", content: [picture] }], tools: [read], effort: "high" }, vertexAnthropicContext(harness, fake.url));
      const sent = vertexAnthropicTurns(fake)[0]!;
      const body = anthropicBody(sent);
      expect([body["model"], (body["thinking"] as { type: string }).type, body["output_config"]]).toEqual([OPUS, "adaptive", { effort: "high" }]);
      expect(body["system"]).toEqual([{ type: "text", text: "be brief", cache_control: { type: "ephemeral", ttl: "1h" } }]);
      expect(JSON.stringify(body["messages"])).toContain('"type":"base64"');
      const betas = (sent.headers["anthropic-beta"] ?? "").split(",").filter((b) => b.length > 0);
      expect(betas).toContain("thinking-binding-controls-2026-08-01");
      // Not offered there: definitions inline, message threads, cache diagnostics.
      expect(betas.filter((b) => /inline-tools|threads|diagnos/.test(b))).toEqual([]);
      expect([body["thread"], body["diagnostics"]]).toEqual([undefined, undefined]);
    });
  });

  test("Haiku 4.5 goes under its dated id and has no effort field", async () => {
    await onVertex(answers({ "claude-haiku-4-5@20251001": ok }), async (fake, harness) => {
      await foldTurn(shipped(), { model: "claude-haiku-4-5@20251001", messages: hi }, vertexAnthropicContext(harness, fake.url));
      expect(anthropicBody(vertexAnthropicTurns(fake)[0]!)["output_config"]).toBeUndefined();
      const refused = await foldFailure(shipped(), { model: "claude-haiku-4-5@20251001", messages: hi, effort: "high" }, vertexAnthropicContext(harness, fake.url));
      expect(refused.message).toContain("effort");
      expect(vertexAnthropicTurns(fake).length).toBe(1);
    });
  });

  test("Haiku 4.5's short name reaches the same row and the same id", () => {
    const registry = createRegistry(loadCatalog());
    registry.register(shipped());
    const resolved = registry.resolve({ model: "claude-haiku-4-5", provider: { providerId: "vertex-anthropic" } });
    if (resolved instanceof Error) throw resolved;
    expect([resolved.modelKey, resolved.providerModelId]).toEqual(["vertex-anthropic/claude-haiku-4-5@20251001", "claude-haiku-4-5@20251001"]);
  });

  test("fast mode is a field of the body at the base model's address, without a beta; at its limit the turn goes on at standard speed", async () => {
    const limited = () => errorResponse(429, { error: { code: 429, message: "Quota exceeded for fast mode", status: "RESOURCE_EXHAUSTED" } }, { "retry-after": "600" });
    await onVertex(answers({ [OPUS]: [ok(), limited(), ok()] }), async (fake, harness) => {
      const adapter = shipped();
      const ctx = vertexAnthropicContext(harness, fake.url);
      await foldTurn(adapter, { model: `${OPUS}-fast`, messages: hi }, ctx);
      await foldTurn(adapter, { model: `${OPUS}-fast`, messages: hi }, ctx);
      const turns = vertexAnthropicTurns(fake);
      expect(turns.map((t) => [anthropicBody(t)["model"], anthropicBody(t)["speed"]])).toEqual([[OPUS, "fast"], [OPUS, "fast"], [OPUS, undefined]]);
      expect(turns[0]!.headers["anthropic-beta"] ?? "").not.toContain("fast-mode");
    });
  });

  test("tokens are counted at Google's own address, and only where Google counts", async () => {
    const counting = anthropicFakeRoutes({ messages: {}, countTokens: () => jsonResponse({ input_tokens: 321 }) });
    await onVertex(counting, async (fake, harness) => {
      const adapter = shipped();
      expect(await adapter.countTokens!({ model: OPUS, messages: hi }, at(harness, fake, "eu"))).toBe(321);
      const sent = fake.requests.at(-1)!;
      expect(sent.path).toBe(`/v1/projects/${VERTEX_PROJECT}/locations/eu/publishers/anthropic/models/count-tokens:rawPredict`);
      expect([anthropicBody(sent)["model"], anthropicBody(sent)["stream"]]).toEqual([OPUS, undefined]);
      const before = fake.requests.length;
      await expect(adapter.countTokens!({ model: "claude-sonnet-4-6", messages: hi }, at(harness, fake, "europe-west1"))).rejects.toThrow("counts Claude's tokens in");
      expect(fake.requests.length).toBe(before);
    });
  });
});

describe("Claude on Google Cloud: answers that say no", () => {
  test("a quota in Google's own words is waited for and tried again", async () => {
    const quota = () => errorResponse(429, { error: { code: 429, message: "Resource has been exhausted (e.g. check quota).", status: "RESOURCE_EXHAUSTED" } });
    await onVertex(answers({ [OPUS]: [quota(), ok()] }), async (fake, harness) => {
      const events = await collectEvents(shipped(), { model: OPUS, messages: hi }, vertexAnthropicContext(harness, fake.url));
      expect(events.filter((e) => e.type === "retry").length).toBe(1);
      expect(events.at(-1)!.type).toBe("done");
    });
  });

  test("a project that doesn't share data with Anthropic gets Google's reason, once", async () => {
    const closed = () => errorResponse(403, { error: { code: 403, message: "Access to this model requires data sharing to be enabled for the project.", status: "PERMISSION_DENIED" } });
    await onVertex(answers({ [OPUS]: closed }), async (fake, harness) => {
      const error = await foldFailure(shipped(), { model: OPUS, messages: hi }, vertexAnthropicContext(harness, fake.url));
      expect([error.status, error.message.includes("requires data sharing")]).toEqual([403, true]);
      expect(vertexAnthropicTurns(fake).length).toBe(1);
    });
  });

  test("a prompt that is too long is told apart, so that the conversation can be made shorter", async () => {
    await onVertex(answers({ [OPUS]: () => anthropicError(400, "invalid_request_error", "prompt is too long: 1000001 tokens > 1000000 maximum") }), async (fake, harness) => {
      const events = await collectEvents(shipped(), { model: OPUS, messages: hi }, vertexAnthropicContext(harness, fake.url));
      expect(events.at(-1)).toMatchObject({ type: "error", error: { contextOverflow: true } });
    });
  });

  test("what the cache read and wrote is counted", async () => {
    const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 900, cache_creation_input_tokens: 40 };
    await onVertex(answers({ [OPUS]: () => anthropicTurnResponse({ blocks: [{ type: "text", chunks: ["ok"] }], usage }) }), async (fake, harness) => {
      const events = await collectEvents(shipped(), { model: OPUS, messages: hi }, vertexAnthropicContext(harness, fake.url));
      expect(JSON.stringify(events.filter((e) => e.type === "usage"))).toContain("900");
      expect(JSON.stringify(events.filter((e) => e.type === "usage"))).toContain("40");
    });
  });
});

describe("Claude on Google Cloud: the sign-in", () => {
  test("a service account is exchanged once for a conversation; its key never goes to the model's address", async () => {
    await onVertex(answers({ [OPUS]: ok }), async (fake, harness) => {
      const adapter = shipped();
      await foldTurn(adapter, { model: OPUS, messages: hi }, vertexAnthropicContext(harness, fake.url));
      await foldTurn(adapter, { model: OPUS, messages: hi }, vertexAnthropicContext(harness, fake.url));
      expect([requestsTo(fake, "/token").length, vertexAnthropicTurns(fake).length, harness.verified.length]).toEqual([1, 2, 1]);
      expect(noRequestContains(fake, "PRIVATE KEY")).toBe(true);
    });
  });

  test("an access token its host has renewed is the one that is sent", async () => {
    const harness = await createVertexHarness();
    let current = "test-token-1";
    await withFake({ routes: vertexAnthropicRoutes(harness, answers({ [OPUS]: ok }), () => current) }, async (fake) => {
      const adapter = shipped();
      const ref = { kind: "keychain" as const, account: "vertex-anthropic:test" };
      const ctx = () => vertexAnthropicContext(harness, fake.url, { credentials: createMemoryCredentialStore([[ref, { kind: "gcp-access-token", token: current }]]), authRef: ref });
      await foldTurn(adapter, { model: OPUS, messages: hi }, ctx());
      current = "test-token-2";
      await foldTurn(adapter, { model: OPUS, messages: hi }, ctx());
      expect(vertexAnthropicTurns(fake).length).toBe(2);
    });
  });

  test("a key of the Claude API is refused, and a check of the sign-in says that it can't be checked alone", async () => {
    await onVertex(answers({ [OPUS]: ok }), async (fake, harness) => {
      const adapter = testVertexAnthropicAdapter();
      const inline = vertexAnthropicContext(harness, fake.url, { credentials: createMemoryCredentialStore(), authRef: { kind: "inline", value: "test-key-anthropic" } });
      expect((await foldFailure(shipped(), { model: OPUS, messages: hi }, inline)).message).toContain("cannot authenticate with credential material");
      expect(await adapter.validateCredential(inline.authRef, inline)).toMatchObject({ ok: false, code: "unsupported" });
      const own = vertexAnthropicContext(harness, fake.url);
      expect(await adapter.validateCredential(own.authRef, own)).toMatchObject({ ok: false, code: "unsupported" });
      expect(fake.requests).toEqual([]);
    });
  });
});
