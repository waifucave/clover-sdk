import { expect, test } from "bun:test";
import { loadCatalog, successorOf, vertexClaudeLocations, vertexClaudeModelForLocation, vertexClaudeRefusal } from "./index.ts";

const catalog = loadCatalog();
const rows = catalog.models.filter((m) => m.providerId === "vertex-anthropic");
const row = (id: string) => rows.find((m) => m.upstreamId === id)!;

// Google's model cards and its price list, 27 December 2026.
test("Claude on Google Cloud: ids, limits, places, cache thresholds and USD per million tokens match the makers' tables", () => {
  const multi = ["global", "us", "eu"];
  const table = [
    ["claude-fable-5-2", 1000, 128, 512, 8, 0.2, multi],
    ["claude-fable-5-1", 1000, 128, 512, 10, 0.25, multi],
    ["claude-fable-5", 1000, 128, 512, 10, 1, multi],
    ["claude-opus-5-6", 1000, 128, 512, 4, 0.2, multi],
    ["claude-opus-5-5", 1000, 128, 512, 4, 0.2, multi],
    ["claude-opus-5", 1000, 128, 512, 5, 0.5, multi],
    ["claude-opus-4-8", 1000, 128, 1024, 5, 0.5, multi],
    ["claude-opus-4-7", 1000, 128, 2048, 5, 0.5, multi],
    ["claude-opus-4-6", 1000, 128, 4096, 5, 0.5, ["global", "us-east5", "europe-west1", "asia-southeast1"]],
    ["claude-sonnet-5-6", 1000, 128, 512, 2, 0.1, multi],
    ["claude-sonnet-5-5", 1000, 128, 512, 2, 0.1, multi],
    ["claude-sonnet-5", 1000, 128, 1024, 2, 0.2, multi],
    ["claude-sonnet-4-6", 1000, 128, 1024, 3, 0.3, ["global", "us-east5", "europe-west1", "asia-southeast1"]],
    ["claude-haiku-5-5", 1000, 128, 512, 0.1, 0.01, multi],
    ["claude-haiku-4-5@20251001", 200, 64, 4096, 1, 0.1, ["global", "us-east5", "europe-west1"]],
    ["claude-fable-5-2-fast", 1000, 128, 512, 16, 0.4, multi],
    ["claude-opus-5-6-fast", 1000, 128, 512, 8, 0.4, multi],
  ] as const;
  expect(rows.map((m) => m.upstreamId).sort()).toEqual(table.map((t) => t[0]).sort());
  for (const [id, contextK, outputK, min, input, read, places] of table) {
    const m = row(id);
    expect([id, m.contextWindow?.value, m.maxOutputTokens?.value, m.promptCache?.value.minPrefixTokens]).toEqual([id, contextK * 1000, outputK * 1000, min]);
    expect([id, vertexClaudeLocations(m)]).toEqual([id, [...places]]);
    for (const [place, ratio] of [["global", 1], ["us", 1.1], ["eu", 1.1], ["us-east5", 1.1]] as const) {
      const price = vertexClaudeModelForLocation(m, place).pricing!.value;
      expect(price.inputPerMTokUsd).toBeCloseTo(input * ratio, 8);
      expect(price.outputPerMTokUsd).toBeCloseTo(input * 5 * ratio, 8);
      expect(price.cacheReadPerMTokUsd!).toBeCloseTo(read * ratio, 8);
      expect(price.cacheWritePerMTokUsd!).toBeCloseTo(input * 1.25 * ratio, 8);
    }
  }
  // Google's second price of Haiku 5.5 begins AT 100,000 tokens; Anthropic's and AWS's just over it.
  expect(vertexClaudeModelForLocation(row("claude-haiku-5-5"), "eu").pricing!.value.longContextTiers).toEqual([
    { minPromptTokens: 100000, inputPerMTokUsd: 0.55, outputPerMTokUsd: 2.75, cacheReadPerMTokUsd: 0.055, cacheWritePerMTokUsd: 0.6875 },
  ]);
});

test("a row is the model of the same name on the Claude API, without what Google doesn't take", () => {
  for (const m of rows) {
    const id = m.canonicalModelId;
    const fast = m.variant !== undefined;
    const own = catalog.models.find((x) => x.providerId === "anthropic" && x.canonicalModelId === id && x.variant === undefined)!;
    expect([m.key, m.contextWindow!.value, m.maxOutputTokens!.value, m.unsupportedParameters]).toEqual([m.key, own.contextWindow!.value, own.maxOutputTokens!.value, own.unsupportedParameters]);
    if (own.reasoning !== undefined) expect([m.key, m.reasoning!.efforts, m.reasoning!.defaultEffort]).toEqual([m.key, own.reasoning.efforts, own.reasoning.defaultEffort]);
    // Thinking stays in the project that produced it: never the Claude API's domain.
    expect(m.reasoning!.continuationDomain!.value.every((k) => k.startsWith("vertex-anthropic/"))).toBe(true);
    expect([m.key, m.inlineToolDefinitions, m.undeclaredToolCalls]).toEqual([m.key, undefined, undefined]);
    if (!fast) expect(m.displayName).toEndWith("(Google Cloud)");
  }
  const provider = catalog.providers.find((p) => p.id === "vertex-anthropic")!;
  expect([provider.adapterId, provider.continuity, provider.defaultEndpoints]).toEqual(["winter.vertex-anthropic", undefined, {}]);
  expect(row("claude-haiku-4-5@20251001").canonicalModelId).toBe("claude-haiku-4.5");
});

test("a place that doesn't serve a model is named, with the ones that do", () => {
  expect(vertexClaudeRefusal(row("claude-opus-5-6"), "us-east5")).toBe('Claude Opus 5.6 (Google Cloud) isn\'t offered in "us-east5"; Google serves it in global, us and eu');
  expect(vertexClaudeRefusal(row("claude-sonnet-4-6"), "eu")).toContain("us-east5, europe-west1 and asia-southeast1");
  expect(vertexClaudeRefusal(row("claude-sonnet-4-6"), "europe-west1")).toBeUndefined();
  const elsewhere = catalog.models.find((m) => m.key === "anthropic/claude-opus-5-6")!;
  expect([vertexClaudeLocations(elsewhere), vertexClaudeRefusal(elsewhere, "us-east5"), vertexClaudeModelForLocation(elsewhere, "us")]).toEqual([undefined, undefined, elsewhere]);
});

test("Haiku 4.5 ends on Google's day, and has its successor only where that is served", () => {
  const haiku = row("claude-haiku-4-5@20251001");
  expect(successorOf(catalog, haiku.key, new Date("2027-02-27T12:00:00Z"))).toBeUndefined();
  expect(successorOf(catalog, haiku.key, new Date("2027-02-28T12:00:00Z"))?.key).toBe("vertex-anthropic/claude-haiku-5-5");
  expect(vertexClaudeModelForLocation(haiku, "global").successor?.value).toBe("claude-haiku-5-5");
  expect(vertexClaudeModelForLocation(haiku, "us-east5").successor).toBeUndefined();
});
