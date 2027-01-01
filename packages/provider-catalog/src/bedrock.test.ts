import { expect, test } from "bun:test";
import { scaleBedrockPrice } from "./bedrock.ts";
import { bedrockInferenceId, bedrockModelForRegion, bedrockUsesInvokeModel, loadCatalog, modelEnded, successorOf } from "./index.ts";

const catalog = loadCatalog();
const rows = catalog.models.filter((m) => m.providerId === "bedrock" && m.modelFamily === "claude" && m.status !== "deprecated");
const row = (id: string) => rows.find((m) => m.upstreamId === id)!;

// What Claude on InvokeModel documents beyond Converse, 1 January 2027: a feature is on a row only where AWS's page and
// Anthropic's page for bedrock-runtime both list the model (the addresses are in each row's own `sourceRef`).
test("each model carries what both makers document for InvokeModel, and no row asked through Converse carries any of it", () => {
  const all = (names: string): string[] => names.split(" ");
  const system = all("claude-fable-5 claude-fable-5.1 claude-fable-5.2 claude-haiku-5.5 claude-mythos-5.1 claude-mythos-5.2 claude-opus-4.8 claude-opus-5 claude-opus-5.5 claude-opus-5.6 claude-sonnet-5.5 claude-sonnet-5.6");
  const withEvidence = (has: (m: (typeof rows)[number]) => boolean): string[] => [...new Set(rows.filter(has).map((m) => m.canonicalModelId))].sort();
  expect(withEvidence((m) => m.midConversationSystem?.value === true)).toEqual(system);
  expect(withEvidence((m) => m.midConversationToolChanges !== undefined)).toEqual(system.filter((id) => id !== "claude-haiku-5.5"));
  expect(withEvidence((m) => m.reasoning?.perMessageEffort !== undefined)).toEqual(all("claude-fable-5.1 claude-fable-5.2 claude-mythos-5.2 claude-opus-5.5 claude-opus-5.6 claude-sonnet-5.6"));
  expect(withEvidence((m) => m.reasoning?.blockBinding !== undefined)).toEqual(all("claude-fable-5.1 claude-fable-5.2 claude-haiku-5.5 claude-mythos-5.2 claude-opus-5.5 claude-opus-5.6 claude-sonnet-5.5 claude-sonnet-5.6"));
  expect(withEvidence((m) => m.inlineToolDefinitions !== undefined)).toEqual([]);
  expect(withEvidence((m) => !bedrockUsesInvokeModel(m))).toEqual(["claude-opus-4.1"]);
  for (const m of catalog.models.filter((m) => m.providerId === "bedrock")) {
    expect([m.key, m.deferredToolLoading?.value === true]).toEqual([m.key, bedrockUsesInvokeModel(m)]);
    if (!bedrockUsesInvokeModel(m)) expect([m.key, m.reasoning?.blockBinding]).toEqual([m.key, undefined]);
  }
});

// Programmatic Access on each AWS card, 26 December 2026. A profile is a separate choice even
// where a host groups all the routes to one canonical model under a single name.
test("Converse profiles, limits, cache thresholds and USD per million tokens match the AWS tables", () => {
  const expected: string[] = [];
  for (const [model, prefixes, contextK, outputK, min, input, read] of [
    ["opus-5-6", "global us", 1000, 128, 512, 4, 0.2],
    ["sonnet-5-6", "global us in", 1000, 128, 512, 2, 0.1],
    ["fable-5-2", "global us eu", 1000, 128, 512, 8, 0.2],
    ["mythos-5-2", "global us eu", 1000, 128, 512, 8, 0.2],
    ["haiku-5-5", "global us ca eu au jp in local", 1000, 128, 512, 0.1, 0.01],
    ["sonnet-5-5", "global us ca eu au jp local", 1000, 128, 512, 2, 0.1],
    ["opus-5-5", "global us eu au jp local", 1000, 128, 512, 4, 0.2],
    ["fable-5-1", "global us", 1000, 128, 512, 10, 0.25],
    ["mythos-5-1", "global us", 1000, 128, 512, 10, 0.25],
    ["opus-5", "global us eu au in local", 1000, 128, 512, 5, 0.5],
    ["sonnet-5", "global us eu au in local", 1000, 128, 1024, 2, 0.2],
    ["fable-5", "global us", 1000, 128, 512, 10, 1],
    ["opus-4-8", "global us eu au jp", 1000, 128, 1024, 5, 0.5],
    ["opus-4-7", "global us eu au jp auto", 1000, 128, 4096, 5, 0.5],
    ["sonnet-4-6", "global us eu au jp auto", 1000, 64, 1024, 3, 0.3],
    ["opus-4-6-v1", "global us eu au local auto", 1000, 128, 4096, 5, 0.5],
    ["opus-4-5-20251101-v1:0", "global us eu", 200, 64, 4096, 5, 0.5],
    ["sonnet-4-5-20250929-v1:0", "global us eu au jp auto", 200, 64, 1024, 3, 0.3],
    ["haiku-4-5-20251001-v1:0", "global us eu au jp in auto", 200, 64, 4096, 1, 0.1],
    ["opus-4-1-20250805-v1:0", "us", 200, 32, 1024, 15, 1.5],
  ] as const) {
    const slug = model.replace(/-(?:\d{8}-)?v1(?::0)?$/, "");
    for (const prefix of prefixes.split(" ")) {
      const id = prefix === "auto" ? `anthropic.claude-${slug}` : `${prefix === "local" ? "" : prefix + "."}anthropic.claude-${model}`;
      expected.push(id);
      const m = row(id);
      expect([id, m.canonicalModelId, m.contextWindow?.value, m.maxOutputTokens?.value]).toEqual([
        id, "claude-" + slug.replace(/-(\d)-(\d)$/, "-$1.$2"), contextK * 1000, outputK * 1000,
      ]);
      expect(m.reasoning?.continuationDomain?.value).toEqual([m.key]);
      expect([id, m.promptCache?.value.minPrefixTokens]).toEqual([id, min]);
      expect(m.promptCache?.value.longer?.[0]?.writeInputMultiplier).toBe(slug === "opus-4-1" ? undefined : 2);
      const price = m.pricing!.value;
      const ratio = prefix === "global" || slug === "opus-4-1" ? 1 : 1.1;
      expect(price.inputPerMTokUsd).toBeCloseTo(input * ratio, 8);
      expect(price.outputPerMTokUsd).toBeCloseTo(input * 5 * ratio, 8);
      expect(price.cacheReadPerMTokUsd!).toBeCloseTo(read * ratio, 8);
      expect(price.cacheWritePerMTokUsd!).toBeCloseTo(input * 1.25 * ratio, 8);
    }
  }
  expect(rows.map((m) => m.upstreamId).sort()).toEqual(expected.sort());
  expect(new Set(rows.map((m) => m.displayName)).size).toBe(rows.length);
  expect(row("ca.anthropic.claude-haiku-5-5").pricing!.value.longContextTiers).toEqual([{
    minPromptTokens: 100001, inputPerMTokUsd: 0.55, outputPerMTokUsd: 2.75, cacheReadPerMTokUsd: 0.055, cacheWritePerMTokUsd: 0.6875,
  }]);
});

test("retirement keeps the same geography and starts on the AWS date", () => {
  for (const m of rows.filter((m) => m.endsOn)) {
    const at = new Date(m.endsOn!.value);
    expect(successorOf(catalog, m.key, new Date(at.getTime() - 1))).toBeUndefined();
    const next = successorOf(catalog, m.key, at)!;
    expect(next.upstreamId.split(".")[0]).toBe(m.upstreamId.split(".")[0]);
    expect(next.endsOn).toBeUndefined();
  }
  const sonnet = row("us.anthropic.claude-sonnet-4-5-20250929-v1:0");
  expect(modelEnded(sonnet, new Date("2027-04-08"))).toBe(true);
  const gov = bedrockModelForRegion(sonnet, "us-gov-west-1");
  expect(gov.endsOn?.value).toBe("2027-04-27");
  expect(gov.successor?.value).toBe("us.anthropic.claude-sonnet-5-5");
  expect(gov.pricing?.value.inputPerMTokUsd).toBe(3.6);
  expect(modelEnded(gov, new Date("2027-04-08"))).toBe(false);
});

test("saved short keys have a matching wire profile and price, explicit choices remain exact", () => {
  for (const [id, region, expected] of [
    ["haiku-4-5", "ap-south-1", "in.anthropic.claude-haiku-4-5-20251001-v1:0"],
    ["sonnet-4-5", "ap-northeast-1", "jp.anthropic.claude-sonnet-4-5-20250929-v1:0"],
    ["sonnet-4-6", "eu-west-2", "anthropic.claude-sonnet-4-6"],
    ["opus-4-6", "eu-central-1", "eu.anthropic.claude-opus-4-6-v1"],
    ["opus-4-7", "ap-southeast-2", "au.anthropic.claude-opus-4-7"],
    ["opus-4-6", "ap-northeast-1", "global.anthropic.claude-opus-4-6-v1"],
  ] as const) {
    const old = row("anthropic.claude-" + id);
    expect(bedrockInferenceId(old.upstreamId, region)).toBe(expected);
    expect(bedrockModelForRegion(old, region).pricing?.value).toEqual(row(expected).pricing?.value);
  }
  for (const m of rows.filter((m) => !m.displayName.includes("Automatic"))) {
    expect(bedrockInferenceId(m.upstreamId, "us-east-1")).toBe(m.upstreamId);
  }
});

test("an announced price change is scaled for a place with the rest of the price", () => {
  const from = "2027-01-01T00:00:00Z";
  const price = { inputPerMTokUsd: 1, outputPerMTokUsd: 2, changes: [{ from, inputPerMTokUsd: 2, outputPerMTokUsd: 4 }] };
  expect(scaleBedrockPrice(price, 1.1).changes).toEqual([{ from, inputPerMTokUsd: 2.2, outputPerMTokUsd: 4.4 }]);
});
