// Exercise each admitted row at the transport boundary. No network, engine,
// persisted material or claim that a vendor accepts a particular account.
import { expect, test } from "bun:test";
import { loadCatalog } from "@waifucave/clover-provider-catalog";
import { createShippedAdapters } from "./adapters/index.ts";
import { testContext, collect } from "./adapters/openai/testing.ts";
import { createHistoryRenderer } from "./continuity/renderer.ts";
import { createMemoryCredentialStore } from "./credentials/memory.ts";
import { runWithProviderTransport } from "./http.ts";
import { createRegistry } from "./registry.ts";
import type { CredentialMaterial, ProviderMessageLike } from "./types.ts";

const catalog = loadCatalog();
const registry = createRegistry(catalog);
const adapters = new Map(createShippedAdapters(catalog).map(a => [a.id, a]));
for (const adapter of adapters.values()) registry.register(adapter);
const renderer = createHistoryRenderer(registry);
const long = "long result ".repeat(2048) + "result-end";
const history: ProviderMessageLike[] = [
  ...Array.from({ length: 60 }, (_, i) => ({ role: i % 2 ? "assistant" as const : "user" as const, content: "entry " + i })),
  { role: "user", content: "inspect" },
  { role: "assistant", origin: { providerId: "previous", modelKey: "previous/model", family: "anthropic" }, content: [
    { type: "thinking", thinking: "foreign-thought", signature: "foreign-signature" },
    { type: "tool_use", id: "c-1", name: "Read", input: {} },
  ] },
  { role: "tool", content: [{ type: "tool_result", tool_use_id: "c-1", content: [
    { type: "text", text: long }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AQID" } },
  ] }] },
  { role: "user", content: "what happened?" },
];

function material(provider: string, kind: string): CredentialMaterial | null {
  if (kind === "local-none") return null;
  if (kind === "oauth-approved") return { kind: "oauth", accessToken: "fixture", accountId: "fixture" };
  if (kind === "console-profile" || (kind === "cloud-credential-chain" && provider === "azure-openai")) return { kind: "bearer", token: "fixture" };
  if (provider === "bedrock") return { kind: "aws", accessKeyId: "fixture", secretAccessKey: "fixture" };
  if (provider.startsWith("vertex")) return { kind: "gcp-access-token", token: "fixture" };
  if (kind === "api-key") return { kind: "api-key", key: "fixture" };
  throw new Error("Missing fixture for " + kind);
}

for (const row of catalog.providers) {
  if (row.risk.class === "blocked") continue;
  for (const kind of row.authKinds) test(row.id + " / " + kind + " carries a transferred history and reports a refusal once", async () => {
    const adapter = adapters.get(row.adapterId)!;
    const providerId = row.id;
    const rows = catalog.models.filter(m => m.providerId === providerId);
    const model = rows.find(m => m.inputModalities.value.includes("image") && !m.variant) ?? rows[0];
    const readsImages = model?.inputModalities.value.includes("image") ?? true;
    const messages = renderer.render(history, { get: () => undefined }, {
      providerId, modelKey: model?.key ?? providerId + "/fixture", family: adapter.family, readableState: "none", readsImages,
    });
    const ctx = testContext({ providerId, local: true, baseUrl: "http://127.0.0.1:9321", apiVersion: "preview" });
    Object.assign(ctx.connection, { region: "us-east-1", location: "global", project: "fixture" });
    const auth = material(providerId, kind);
    const ref = { kind: "keychain" as const, account: kind === "console-profile" ? "anthropic:console" : "fixture" };
    ctx.authRef = auth ? ref : { kind: "none" };
    ctx.credentials = createMemoryCredentialStore(auth ? [[ref, auth]] : []);
    const requests: string[] = [];
    let authenticated = false;
    const events = await runWithProviderTransport(async (_, init) => {
      const headers = new Headers(init.headers);
      authenticated = ["authorization", "x-api-key", "api-key", "x-goog-api-key"].some(h => headers.has(h));
      requests.push(await new Response(init.body).text());
      return new Response(null, { status: 403 });
    }, () => collect(adapter.streamTurn({ model: model?.upstreamId ?? "fixture", messages }, ctx)));
    expect(events.at(-1)).toMatchObject({ type: "error", error: { code: "auth", status: 403, retryable: false } });
    expect(requests.length).toBe(1);
    expect(authenticated).toBe(auth !== null);
    const body = requests[0]!;
    for (const marker of ["entry 0", "result-end", "what happened?", readsImages ? "AQID" : "cannot read images"]) {
      expect(body.split(marker).length).toBe(2);
    }
    expect(body.includes("foreign-")).toBe(false);
  });
}
