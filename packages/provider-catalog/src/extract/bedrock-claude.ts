// One reviewed overlay row per model. The same model has the same limits and cache terms on
// each inference profile, but its identity, price and the route of its successor change together.
import { canonicalModelIdOf } from "../families.ts";
import { scaleBedrockPrice } from "../bedrock.ts";
import type { UnstampedModelDescriptor } from "./merge.ts";

// AWS's bedrock-runtime tables, read 2026-12-26. Do not infer a geography from a sibling model.
// The five older short keys in models.json remain valid for saved sessions. Only their wire IDs
// need completing. Opus 4.1 has no global profile. Mythos 5 only speaks bedrock-mantle.
const profiles: Record<string, { geo: string[]; local?: string; suffix?: string }> = {
  "opus-5-6":   { geo: ["us"] },
  "sonnet-5-6": { geo: ["us", "in"] },
  "fable-5-2":  { geo: ["us", "eu"] },
  "mythos-5-2": { geo: ["us", "eu"] },
  "haiku-5-5":  { geo: ["us", "ca", "eu", "au", "jp", "in"], local: "London" },
  "sonnet-5-5": { geo: ["us", "ca", "eu", "au", "jp"], local: "London" },
  "opus-5-5":   { geo: ["us", "eu", "au", "jp"], local: "London or Seoul" },
  "fable-5-1":  { geo: ["us"] },
  "mythos-5-1": { geo: ["us"] },
  "opus-5":     { geo: ["us", "eu", "au", "in"], local: "Seoul" },
  "sonnet-5":   { geo: ["us", "eu", "au", "in"], local: "London, Seoul or Singapore" },
  "fable-5":    { geo: ["us"] },
  "opus-4-8":   { geo: ["us", "eu", "au", "jp"] },
  "opus-4-7":   { geo: ["us", "eu", "au", "jp"] },
  "sonnet-4-6": { geo: ["us", "eu", "au", "jp"] },
  "opus-4-6":   { geo: ["us", "eu", "au"], local: "London", suffix: "-v1" },
  "opus-4-5":   { geo: ["us", "eu"], suffix: "-20251101-v1:0" },
  "sonnet-4-5": { geo: ["us", "eu", "au", "jp"], suffix: "-20250929-v1:0" },
  "haiku-4-5":  { geo: ["us", "eu", "au", "jp", "in"], suffix: "-20251001-v1:0" },
};

const labels: Record<string, string> = {
  global: "Global", us: "US", ca: "Canada", eu: "EU", au: "Australia", jp: "Japan", in: "India",
};

export function expandBedrockProfiles(models: UnstampedModelDescriptor[], overlayKeys: ReadonlySet<string>): UnstampedModelDescriptor[] {
  return models.flatMap((row) => {
    if (row.providerId !== "bedrock" || !overlayKeys.has(row.key)) return [row];
    const slug = /^(?:global\.)?anthropic\.claude-([a-z]+-\d(?:-\d)?)(?:-20251101-v1:0)?$/.exec(row.upstreamId)?.[1];
    const spec = slug && profiles[slug];
    if (!spec) return [row];
    const price = row.pricing;
    if (!price || !row.promptCache) throw new Error(`Missing Bedrock price or cache terms for ${row.key}`);
    const baseId = `anthropic.claude-${slug}${spec.suffix ?? ""}`;
    const fromGlobal = row.upstreamId.startsWith("global.");
    const name = row.displayName.replace(/ \(Bedrock\)$/, "");
    const canonicalModelId = canonicalModelIdOf(`claude-${slug}`);
    const rows = [{ ...row, canonicalModelId, displayName: `${name} (Bedrock · ${fromGlobal ? "Global" : "Automatic"})` }];
    const prefixes = [...spec.geo];
    if (!fromGlobal) prefixes.push("global");
    if (spec.local) prefixes.push("");
    for (const prefix of prefixes) {
      const upstreamId = prefix ? `${prefix}.${baseId}` : baseId;
      const key = `bedrock/${upstreamId}`;
      const label = prefix ? labels[prefix] : `In-Region · ${spec.local}`;
      const successor = row.successor;
      const domain = row.reasoning?.continuationDomain;
      const global = prefix === "global";
      rows.push({
        ...row, key, upstreamId, canonicalModelId, aliases: [], displayName: `${name} (Bedrock · ${label})`,
        ...(domain && row.reasoning ? { reasoning: { ...row.reasoning, continuationDomain: { ...domain, value: [key] } } } : {}),
        ...(successor ? { successor: { ...successor, value: `${prefix}.${successor.value.replace(/^global\./, "")}` } } : {}),
        pricing: {
          ...price,
          value: scaleBedrockPrice(price.value, fromGlobal === global ? 1 : global ? 1 / 1.1 : 1.1),
          sourceRef: `https://aws.amazon.com/bedrock/pricing/ — https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrockFoundationModels/current/us-east-1/index.json (2026-12-22), ${name}, standard ${global ? "global" : "commercial regional"} rates including cache reads and writes. AWS GovCloud has separate rates.`,
        },
      });
    }
    return rows;
  });
}
