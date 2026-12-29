// On Azure's `/openai/v1` surface the request's `model` is the DEPLOYMENT's name ("Replace with your model
// deployment name", https://learn.microsoft.com/azure/ai-foundry/openai/api-version-lifecycle).
import { afterEach, describe, expect, test } from "bun:test";
import { loadCatalog } from "@waifucave/clover-provider-catalog";
import { createShippedAdapters } from "../index.ts";
import { collect, testContext } from "./testing.ts";

const azure = createShippedAdapters(loadCatalog()).find((a) => a.id === "winter.azure-openai")!;
const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});

async function sent(deployment: string | undefined): Promise<Record<string, unknown>> {
  let body: Record<string, unknown> = {};
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    body = JSON.parse(init!.body as string) as Record<string, unknown>;
    return new Response(`data: ${JSON.stringify({ type: "response.completed", response: { id: "r", status: "completed", usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  const ctx = testContext({ providerId: "azure-openai", baseUrl: "https://example.openai.azure.com/openai/v1", ...(deployment !== undefined ? { deployment } : {}) });
  await collect(azure.streamTurn({ model: "gpt-5", messages: [{ role: "user", content: "go" }], effort: "low" }, ctx));
  return body;
}

describe("an Azure v1 turn's `model`", () => {
  test("is the connection's deployment, with the model's own settings", async () => {
    const body = await sent("prod-reasoner");
    expect(body.model).toBe("prod-reasoner");
    expect(body.reasoning).toMatchObject({ effort: "low" });
  });

  test("is the model's id where the connection names no deployment", async () => {
    expect((await sent(undefined)).model).toBe("gpt-5");
  });
});
