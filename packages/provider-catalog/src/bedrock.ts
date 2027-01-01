import type { ModelPricing, PricingTier, WinterModelDescriptor, PricingRates } from "./types.ts";

// Only the five short keys shipped before inference profiles were listed. A chosen profile,
// an ARN, a custom model or a single-Region ID is already a wire ID and must never be rerouted.
const legacyIds = new Map([
  ["anthropic.claude-haiku-4-5", "anthropic.claude-haiku-4-5-20251001-v1:0"],
  ["anthropic.claude-opus-4-6", "anthropic.claude-opus-4-6-v1"],
  ["anthropic.claude-opus-4-7", "anthropic.claude-opus-4-7"],
  ["anthropic.claude-sonnet-4-5", "anthropic.claude-sonnet-4-5-20250929-v1:0"],
  ["anthropic.claude-sonnet-4-6", "anthropic.claude-sonnet-4-6"],
]);

/** Complete a saved short key using the model card's source Regions. No retry across geographies. */
export function bedrockInferenceId(id: string, region: string): string {
  const base = legacyIds.get(id);
  if (!base) return id;
  if (region === "eu-west-2" && id.endsWith("-4-6")) return base;
  if (region.startsWith("us-") || region === "ca-central-1" || (region === "ca-west-1" && !id.endsWith("-4-5"))) return `us.${base}`;
  if (region.startsWith("eu-")) return `eu.${base}`;
  if (/^ap-southeast-[24]$/.test(region) || (region === "ap-southeast-6" && !id.endsWith("-4-7"))) return `au.${base}`;
  if (/^ap-northeast-[13]$/.test(region) && !id.endsWith("opus-4-6")) return `jp.${base}`;
  if (/^ap-south-[12]$/.test(region) && id.endsWith("haiku-4-5")) return `in.${base}`;
  return `global.${base}`;
}

/**
 * Whether Claude on this row is asked through InvokeModel (the Messages body) instead of Converse. The row's own evidence
 * says so: what it names -- tools declared but withheld, later instructions, tool changes, an effort per message -- exists
 * on InvokeModel alone (https://docs.aws.amazon.com/bedrock/latest/userguide/model-parameters-anthropic-claude-messages-tool-use.html,
 * https://platform.claude.com/docs/en/build-with-claude/claude-on-amazon-bedrock-legacy, read 2027-01-01). One reading for
 * the engine, which composes a request from that evidence, and the adapter, which sends it.
 */
export function bedrockUsesInvokeModel(row: WinterModelDescriptor): boolean {
  return row.providerId === "bedrock" && (row.deferredToolLoading?.value === true || row.midConversationSystem?.value === true || row.midConversationToolChanges !== undefined || row.inlineToolDefinitions !== undefined || row.reasoning?.perMessageEffort !== undefined);
}

/** The same price ratio applies to reads, writes and both Haiku tiers. */
export function scaleBedrockPrice(price: ModelPricing, factor: number): ModelPricing {
  const rate = (n: number) => Number((n * factor).toFixed(8));
  const scale = <T extends PricingRates>(p: T): T => ({
    ...p,
    inputPerMTokUsd: rate(p.inputPerMTokUsd),
    outputPerMTokUsd: rate(p.outputPerMTokUsd),
    ...(p.cacheReadPerMTokUsd !== undefined ? { cacheReadPerMTokUsd: rate(p.cacheReadPerMTokUsd) } : {}),
    ...(p.cacheWritePerMTokUsd !== undefined ? { cacheWritePerMTokUsd: rate(p.cacheWritePerMTokUsd) } : {}),
    ...(p.longContextTiers !== undefined ? { longContextTiers: p.longContextTiers.map(scale) } : {}),
  });
  return { ...scale(price), ...(price.changes !== undefined ? { changes: price.changes.map(scale) } : {}) };
}

/** The catalog holds commercial rates. Apply the connection's price and retirement date to a
 * catalog row before quoting a session. Its key and continuation domain stay the user's own. */
export function bedrockModelForRegion(row: WinterModelDescriptor, region: string): WinterModelDescriptor {
  if (row.providerId !== "bedrock") return row;
  const id = bedrockInferenceId(row.upstreamId, region);
  const global = id.startsWith("global.") && legacyIds.has(row.upstreamId);
  const gov = /^us-gov-(east|west)-1$/.test(region) &&
    /^us\.anthropic\.claude-(?:fable-5-[12]|mythos-5-2|haiku-5-5|opus-4-8|(?:opus|sonnet)-5(?:-[56])?|sonnet-4-5-20250929-v1:0)$/.test(id);
  if (!global && !gov) return row;
  const price = row.pricing;
  const sonnet = gov && id === "us.anthropic.claude-sonnet-4-5-20250929-v1:0";
  return {
    ...row,
    ...(price ? { pricing: {
      ...price,
      sourceRef: `https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrockFoundationModels/current/${gov ? "us-gov-west-1" : "us-east-1"}/index.json — ${id}, standard ${gov ? "GovCloud" : "global"} rates`,
      value: scaleBedrockPrice(price.value, (gov ? 1.2 : 1) / 1.1),
    } } : {}),
    ...(sonnet && row.endsOn ? { endsOn: { ...row.endsOn, value: "2027-04-27" } } : {}),
    ...(sonnet && row.successor ? { successor: { ...row.successor, value: "us.anthropic.claude-sonnet-5-5" } } : {}),
  };
}
