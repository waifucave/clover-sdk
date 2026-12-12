// Clover A-M2, end to end through `query()`: a session whose providers are its host's model plugins. The host
// serves a code plugin's adapter over the control wire (`model_adapter_*`): the turn's request reaches the host's
// adapter, its events come back as the session's answer, and the session never asks for a credential for it.
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query, type CredentialResolveRequest } from "@waifucave/clover-agent-sdk";
import { catalogFromModelPlugins, loadCatalog, modelPluginForProvider } from "@waifucave/clover-provider-catalog";
import { createHostModelAdapterServer, parseSse, type HostModelAdapter, type ProviderEvent, type TurnRequest } from "@waifucave/clover-provider-runtime";
import { inMemoryProcess } from "../testing.ts";
import { getRegisteredTool, replaceExecutor } from "../tools/registry.ts";
import { ADVISOR_TOOL_NAME } from "../tools/impl/advisor.ts";
import { echoProvider } from "./mock.ts";

const sdk = loadCatalog();
const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("a turn on a host-served adapter: the request reaches the host's plugin, its text is the answer, no credential is asked", async () => {
  const home = mkdtempSync(join(tmpdir(), "clover-model-plugins-e2e-"));
  temps.push(home);
  const built = catalogFromModelPlugins(
    ["groq", "bedrock"].map((id) => {
      const { entry, file } = modelPluginForProvider(sdk, id);
      return { pluginId: `clover/model-${id}`, entry: { ...entry, auth: [] }, catalog: file, trusted: true };
    }),
    { families: sdk.families, catalogVersion: "e2e" },
  );
  const bytes = JSON.stringify(built.catalog);
  const catalogPath = join(home, "catalog.json");
  writeFileSync(catalogPath, bytes);

  const seen: TurnRequest[] = [];
  const plugin: HostModelAdapter = {
    async *streamTurn(req): AsyncGenerator<ProviderEvent> {
      seen.push(req);
      yield { type: "message_start", id: "m1", model: req.model };
      yield { type: "text_delta", text: "served " };
      yield { type: "text_delta", text: "by the plugin" };
      yield { type: "usage", inputTokens: 3, outputTokens: 4 } as ProviderEvent;
      yield { type: "done", stopReason: "end_turn" };
    },
    listModels: async () => ({ models: [], partial: false, cached: false, warnings: [] }),
    validateCredential: async () => ({ ok: true }),
  };
  const server = createHostModelAdapterServer((id) => (id === "winter.bedrock-converse" ? plugin : undefined));
  const asks: CredentialResolveRequest[] = [];
  const frames: string[] = [];
  // A session on a real catalog provider installs a live advisor executor in the process-wide registry; put the
  // module-load default back so no later test file inherits this session's (as host-credentials.test.ts does).
  const advisorBefore = getRegisteredTool(ADVISOR_TOOL_NAME)?.executor;
  const q = query({
    prompt: "hi",
    options: {
      model: "bedrock/amazon.nova-lite-v1:0",
      provider: { providerId: "bedrock", authRef: { kind: "none" }, connection: { region: "us-east-1" } },
      modelProviders: {
        catalog: { path: catalogPath, sha256: createHash("sha256").update(bytes).digest("hex") },
        hostAdapters: [{ id: "winter.bedrock-converse", version: "1", family: "bedrock", protocol: "bedrock-converse" }],
        serve: (subtype, payload) => server.handle(subtype, payload),
      },
      onCredentialResolve: async (req) => {
        asks.push(req);
        return { ok: false, reason: "not_found" };
      },
      spawnClaudeCodeProcess: (opts) => inMemoryProcess(opts.args, echoProvider, undefined, { WINTER_HOME: home, HOME: home }),
    },
  });
  try {
    for await (const msg of q) frames.push(JSON.stringify(msg));
  } finally {
    if (advisorBefore !== undefined) replaceExecutor(ADVISOR_TOOL_NAME, advisorBefore);
  }
  expect(seen.length).toBe(1);
  expect(seen[0]!.model).toBe("amazon.nova-lite-v1:0");
  expect(JSON.stringify(frames)).toContain("served by the plugin");
  expect(asks.filter((a) => a.ref.account.startsWith("bedrock"))).toEqual([]);
  expect(server.open).toBe(0);
}, 30_000);

test("an interrupt drops the in-flight provider request of a host-served adapter: the provider sees the close, the turn ends interrupted, nothing fails later", async () => {
  const home = mkdtempSync(join(tmpdir(), "clover-model-plugins-e2e-"));
  temps.push(home);
  const built = catalogFromModelPlugins(
    ["groq", "bedrock"].map((id) => {
      const { entry, file } = modelPluginForProvider(sdk, id);
      return { pluginId: `clover/model-${id}`, entry: { ...entry, auth: [] }, catalog: file, trusted: true };
    }),
    { families: sdk.families, catalogVersion: "e2e" },
  );
  const bytes = JSON.stringify(built.catalog);
  const catalogPath = join(home, "catalog.json");
  writeFileSync(catalogPath, bytes);

  // The provider: an SSE stream held open (one comment, then silence) until the client drops the request.
  const seen: { closedAt?: number; hostOutcome?: string } = {};
  let markRequested!: () => void;
  const requested = new Promise<void>((resolve) => (markRequested = resolve));
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const closed = (): void => {
        seen.closedAt ??= Date.now();
      };
      req.signal.addEventListener("abort", closed, { once: true });
      markRequested();
      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new TextEncoder().encode(": open\n\n"));
          },
          cancel: closed,
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  // The host's plugin: its request goes out through the host's own fetch, and its stream is read with a short stall
  // window, so a request left open behind the interrupt would end in a stall here.
  const STALL_MS = 3000;
  const plugin: HostModelAdapter = {
    async *streamTurn(_req, ctx): AsyncGenerator<ProviderEvent> {
      try {
        const res = await fetch(`http://127.0.0.1:${provider.port}/v1/chat/completions`, { method: "POST", body: "{}", signal: ctx.signal });
        for await (const _event of parseSse(res.body!, { stallTimeoutMs: STALL_MS, signal: ctx.signal })) {
          /* the held stream sends no event */
        }
        seen.hostOutcome = "ended";
      } catch (err) {
        seen.hostOutcome = err instanceof Error ? err.name : String(err);
        throw err;
      }
      yield { type: "done", stopReason: "end_turn" };
    },
    listModels: async () => ({ models: [], partial: false, cached: false, warnings: [] }),
    validateCredential: async () => ({ ok: true }),
  };
  const server = createHostModelAdapterServer((id) => (id === "winter.bedrock-converse" ? plugin : undefined));
  const results: Array<Record<string, unknown>> = [];
  const advisorBefore = getRegisteredTool(ADVISOR_TOOL_NAME)?.executor;
  let interruptedAt = 0;
  try {
    const q = query({
      prompt: "hi",
      options: {
        model: "bedrock/amazon.nova-lite-v1:0",
        provider: { providerId: "bedrock", authRef: { kind: "none" }, connection: { region: "us-east-1" } },
        modelProviders: {
          catalog: { path: catalogPath, sha256: createHash("sha256").update(bytes).digest("hex") },
          hostAdapters: [{ id: "winter.bedrock-converse", version: "1", family: "bedrock", protocol: "bedrock-converse" }],
          serve: (subtype, payload) => server.handle(subtype, payload),
        },
        onCredentialResolve: async () => ({ ok: false, reason: "not_found" }),
        spawnClaudeCodeProcess: (opts) => inMemoryProcess(opts.args, echoProvider, undefined, { WINTER_HOME: home, HOME: home }),
      },
    });
    void (async () => {
      await requested;
      await Bun.sleep(100);
      interruptedAt = Date.now();
      await q.interrupt();
    })().catch(() => {});
    for await (const msg of q) if (msg.type === "result") results.push(msg as unknown as Record<string, unknown>);
    expect(results).toHaveLength(1);
    expect(results[0]!["interrupted"]).toBe(true);
    // The provider saw its connection close promptly after the interrupt.
    for (let i = 0; i < 200 && seen.closedAt === undefined; i++) await Bun.sleep(10);
    expect(seen.closedAt).toBeDefined();
    expect(seen.closedAt! - interruptedAt).toBeLessThan(2000);
    for (let i = 0; i < 50 && server.open > 0; i++) await Bun.sleep(10);
    expect(server.open).toBe(0);
    // Past the stall window: the host's read ended on the abort, never on a stall.
    await Bun.sleep(STALL_MS + 500);
    expect(seen.hostOutcome).toBe("AbortError");
  } finally {
    if (advisorBefore !== undefined) replaceExecutor(ADVISOR_TOOL_NAME, advisorBefore);
    provider.stop(true);
  }
}, 30_000);
