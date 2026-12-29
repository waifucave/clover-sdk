// On Azure's `/openai/v1` surface the request's `model` is the DEPLOYMENT's name ("Replace with your model
// deployment name", https://learn.microsoft.com/azure/ai-foundry/openai/api-version-lifecycle). A connection serves
// every model a session moves to, so each model's deployment is named for it (`deployments`).
import { afterEach, describe, expect, test } from "bun:test";
import { loadCatalog } from "@waifucave/clover-provider-catalog";
import { createShippedAdapters } from "../index.ts";
import { collect, testContext } from "./testing.ts";
import type { ProviderContext, ProviderEvent } from "../../types.ts";

const azure = createShippedAdapters(loadCatalog()).find((a) => a.id === "winter.azure-openai")!;
const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});

async function turn(connection: Partial<ProviderContext["connection"]>, model = "gpt-5"): Promise<{ bodies: Array<Record<string, unknown>>; urls: string[]; events: ProviderEvent[] }> {
  const bodies: Array<Record<string, unknown>> = [];
  const urls: string[] = [];
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    urls.push(String(url));
    bodies.push(JSON.parse(init!.body as string) as Record<string, unknown>);
    return new Response(`data: ${JSON.stringify({ type: "response.completed", response: { id: "r", status: "completed", usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  const ctx = testContext({ providerId: "azure-openai", baseUrl: "https://example.openai.azure.com/openai/v1" });
  Object.assign(ctx.connection, connection);
  const events = await collect(azure.streamTurn({ model, messages: [{ role: "user", content: "go" }], ...(model === "gpt-5" ? { effort: "low" as const } : {}) }, ctx));
  return { bodies, urls, events };
}

const deployments = { "gpt-5": "prod-reasoner", "gpt-4.1": "prod-writer" };

describe("an Azure v1 turn's `model`", () => {
  test("is the deployment the connection names for that model, with the model's own settings", async () => {
    const reasoner = await turn({ deployments });
    expect(reasoner.bodies[0]!.model).toBe("prod-reasoner");
    expect(reasoner.bodies[0]!.reasoning).toMatchObject({ effort: "low" });
    expect((await turn({ deployments }, "gpt-4.1")).bodies[0]!.model).toBe("prod-writer");
  });

  test("never comes from the connection's one `deployment`, which can't say which model it serves", async () => {
    expect((await turn({ deployment: "prod-reasoner" }, "gpt-4.1")).bodies[0]!.model).toBe("gpt-4.1");
  });

  test("is refused by name for a model the map leaves out, with nothing sent", async () => {
    const left = await turn({ deployments }, "gpt-5-mini");
    expect(left.bodies).toEqual([]);
    expect(left.events.map((e) => e.type === "error" && e.error.message)).toEqual([expect.stringContaining("gpt-5-mini")]);
  });

  test("is the model's id where the connection names no deployment", async () => {
    expect((await turn({})).bodies[0]!.model).toBe("gpt-5");
  });
});

describe("the classic surface", () => {
  const classic = { baseUrl: "https://example.openai.azure.com", apiVersion: "2024-10-21" };
  test("addresses the model's own deployment, and the one `deployment` where no map is given", async () => {
    expect((await turn({ ...classic, deployments }, "gpt-4.1")).urls[0]).toContain("/deployments/prod-writer/");
    expect((await turn({ ...classic, deployment: "only" })).urls[0]).toContain("/deployments/only/");
  });
});
