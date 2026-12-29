// Claude in Microsoft Foundry (provider `azure-anthropic`) on this adapter.
import { afterEach, expect, test } from "bun:test";
import { serve } from "bun";
import { loadCatalog } from "@waifucave/clover-provider-catalog";
import { createAnthropicMessagesAdapter } from "./messages.ts";
import { createMemoryCredentialStore } from "../../credentials/memory.ts";
import type { ProviderContext } from "../../types.ts";

const stops: Array<() => unknown> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

test("a Foundry key is not checked by listing models, which Foundry doesn't have: the answer is `unsupported`, and nothing is asked", async () => {
  const seen: string[] = [];
  const server = serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => (seen.push(new URL(req.url).pathname), new Response("not found", { status: 404 })) });
  stops.push(() => server.stop(true));
  const ctx: ProviderContext = {
    connection: { providerId: "azure-anthropic", baseUrl: `http://127.0.0.1:${server.port}`, local: true },
    credentials: createMemoryCredentialStore(),
    authRef: { kind: "inline", value: "fixture" },
    stallTimeoutMs: 2_000,
    log: () => {},
  };
  const status = await createAnthropicMessagesAdapter({ catalog: loadCatalog() }).validateCredential(ctx.authRef, ctx);
  expect(status).toMatchObject({ ok: false, code: "unsupported" });
  expect(seen).toEqual([]);
});
