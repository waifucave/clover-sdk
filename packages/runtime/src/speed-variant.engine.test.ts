// 0.0.108: a faster mode's row (the catalog's `variant`) in the engine -- the result's `usage.speed` says what really
// ran, a generation that ran at standard speed is priced and recorded under the BASE row, and why it ran at standard is
// shown once as a notice. Driven through `runEngine` with a scripted provider; ground truth is what the engine writes.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { WinterFrame } from "@waifucave/clover-agent-sdk";
import { createInMemoryChannel } from "./protocol/channel.ts";
import { runEngine, type ModelDescription, type ProviderTurn, type ProviderUsage } from "./engine.ts";
import { stubExecutor } from "./provider/mock.ts";
import { describeCatalogModel } from "./production-wiring.ts";
import { loadCatalog } from "@waifucave/clover-provider-catalog";

let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "clover-speed-engine-"));
});
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

const tick = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms));
const FAST = "acme/model-x-fast";
const BASE = "acme/model-x";
const describeModel = (model: string): ModelDescription | undefined =>
  model === FAST ? { displayName: "Model X (fast)", variantOf: { key: BASE, label: "fast" } } : model === BASE ? { displayName: "Model X" } : undefined;

async function oneTurn(model: string, usage: ProviderUsage): Promise<{ messages: Array<Record<string, unknown>>; priced: string[] }> {
  const frames: WinterFrame[] = [];
  const priced: string[] = [];
  const { host, runtime } = createInMemoryChannel();
  const done = runEngine({
    config: { sessionId: `speed-${randomUUID()}`, cwd, model, permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true },
    input: runtime.input,
    output: runtime.output,
    provider: { generate: async (): Promise<ProviderTurn> => ({ kind: "text", text: "ok", usage }) },
    tools: stubExecutor,
    store: { recordUserEntry: async () => {}, recordAssistantEntry: () => {}, recordAttachmentEntry: async () => {} },
    describeModel,
    priceUsage: (key) => {
      priced.push(key);
      return { costUsd: 1, costBasis: "list", canonicalModel: key };
    },
  });
  const reader = (async () => {
    for await (const f of host.input) frames.push(f);
  })();
  host.output.write({ type: "user", text: "go" });
  const messages = (): Array<Record<string, unknown>> => frames.flatMap((f) => (f.type === "data" ? [(f as { message: Record<string, unknown> }).message] : []));
  for (let n = 0; n < 1000 && !messages().some((m) => m["type"] === "result"); n++) await tick();
  host.output.write({ type: "control_request", requestId: "end", subtype: "end_input", payload: undefined });
  await done;
  await reader;
  return { messages: messages(), priced };
}

const resultUsage = (messages: Array<Record<string, unknown>>) => (messages.find((m) => m["type"] === "result")!["usage"] as { speed: string });
const notices = (messages: Array<Record<string, unknown>>) => messages.filter((m) => m["type"] === "system" && m["subtype"] === "informational").map((m) => m["content"]);

describe("a faster mode's row in the engine (0.0.108)", () => {
  test("it ran fast: usage.speed is fast, priced under the fast row, no notice", async () => {
    const { messages, priced } = await oneTurn(FAST, { inputTokens: 10, outputTokens: 2, speed: "fast" });
    expect(resultUsage(messages).speed).toBe("fast");
    expect(priced).toEqual([FAST]);
    expect(notices(messages)).toEqual([]);
  });

  test("it ran at standard: usage.speed tells the truth, the generation is priced under the BASE row, and the turn says why", async () => {
    const note = "ran at standard speed: the fast limit was reached";
    const { messages, priced } = await oneTurn(FAST, { inputTokens: 10, outputTokens: 2, speed: "standard", speedNote: note });
    expect(resultUsage(messages).speed).toBe("standard");
    expect(priced).toEqual([BASE]);
    expect(notices(messages)).toEqual([note]);
  });

  test("an ordinary row: standard, priced as itself", async () => {
    const { messages, priced } = await oneTurn(BASE, { inputTokens: 10, outputTokens: 2 });
    expect(resultUsage(messages).speed).toBe("standard");
    expect(priced).toEqual([BASE]);
  });
});

test("the catalog's description names a variant's base by its field, never by its id's ending", () => {
  const catalog = loadCatalog();
  expect(describeCatalogModel(catalog, "anthropic/claude-opus-5-5-fast")?.variantOf).toEqual({ key: "anthropic/claude-opus-5-5", label: "fast" });
  expect(describeCatalogModel(catalog, "openai/gpt-6.2-sol-ultrafast")?.variantOf).toEqual({ key: "openai/gpt-6.2-sol", label: "ultrafast" });
  expect(describeCatalogModel(catalog, "anthropic/claude-opus-5-5")?.variantOf).toBeUndefined();
  // A real model whose name ends in "-fast" is an ordinary model.
  const ordinary = catalog.models.find((m) => m.variant === undefined && /-fast(-|$)/.test(m.upstreamId));
  if (ordinary !== undefined) expect(describeCatalogModel(catalog, ordinary.key)?.variantOf).toBeUndefined();
});
