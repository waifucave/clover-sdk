import { scaleBedrockPrice } from "./bedrock.ts";
import type { WinterModelDescriptor } from "./types.ts";

// CLAUDE ON GOOGLE CLOUD (provider `vertex-anthropic`): the place a connection names, and what it changes.
//
// On Bedrock a place is part of the model's wire id, so each place is a row. Here the id is the same everywhere and
// the place is the connection's `location`, so there is one row per model, at the global price, and the functions
// below give that row's terms in a place.
//
// The places are those of Google's model cards ("Model availability"), read 2026-12-27:
// https://docs.cloud.google.com/gemini/platform/models/partner-models/claude/<model>. "Multi-region endpoints support
// all Claude models with versions 4.7 and later" (.../partner-models/use-partner-models); a single region serves only
// Sonnet 4.6 and earlier (https://platform.claude.com/docs/en/build-with-claude/claude-on-vertex-ai).

export const VERTEX_CLAUDE_PROVIDER_ID = "vertex-anthropic";

const MULTI_REGION = ["global", "us", "eu"] as const;
const SINGLE_REGION: Readonly<Record<string, readonly string[]>> = {
  "claude-opus-4.6": ["global", "us-east5", "europe-west1", "asia-southeast1"],
  "claude-sonnet-4.6": ["global", "us-east5", "europe-west1", "asia-southeast1"],
  "claude-haiku-4.5": ["global", "us-east5", "europe-west1"],
};

/** The places a `vertex-anthropic` row is served in, `global` first. `undefined` for every other provider's row. */
export function vertexClaudeLocations(row: Pick<WinterModelDescriptor, "providerId" | "canonicalModelId">): readonly string[] | undefined {
  if (row.providerId !== VERTEX_CLAUDE_PROVIDER_ID) return undefined;
  return SINGLE_REGION[row.canonicalModelId] ?? MULTI_REGION;
}

/** Why a row can't be used in a place, in words for a person, or `undefined` where it can. */
export function vertexClaudeRefusal(row: Pick<WinterModelDescriptor, "providerId" | "canonicalModelId" | "displayName">, location: string): string | undefined {
  const served = vertexClaudeLocations(row);
  if (served === undefined || served.includes(location)) return undefined;
  return `${row.displayName} isn't offered in "${location}"; Google serves it in ${served.slice(0, -1).join(", ")} and ${served.at(-1)}`;
}

/**
 * A row with the prices of a place. The catalog holds the global ones; `us`, `eu` and every single region cost a tenth
 * more, on input, output, cache reads and writes (https://cloud.google.com/model-garden/partner-models/pricing). Its
 * key, limits and continuation stay what they are; a successor that isn't served there is left out.
 */
export function vertexClaudeModelForLocation(row: WinterModelDescriptor, location: string): WinterModelDescriptor {
  if (row.providerId !== VERTEX_CLAUDE_PROVIDER_ID || location === "global") return row;
  const { successor, ...rest } = row;
  return {
    ...rest,
    // Every successor is a model of 4.7 or later: a single region doesn't serve it, so it is no place to go from there.
    ...(successor !== undefined && (MULTI_REGION as readonly string[]).includes(location) ? { successor } : {}),
    ...(row.pricing !== undefined
      ? {
          pricing: {
            ...row.pricing,
            sourceRef: `https://cloud.google.com/model-garden/partner-models/pricing — ${row.upstreamId}, the multi-region and regional rates (1.1 times the global ones), in ${location}`,
            value: scaleBedrockPrice(row.pricing.value, 1.1),
          },
        }
      : {}),
  };
}
