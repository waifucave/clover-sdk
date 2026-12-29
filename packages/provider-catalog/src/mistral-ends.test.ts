// Mistral's announced ends (https://docs.mistral.ai/models.md, the deprecation table), on the compiled rows.
import { describe, expect, test } from "bun:test";
import { loadCatalog } from "./index.ts";

const rows = loadCatalog().models.filter((m) => m.providerId === "mistral");
const row = (id: string) => rows.find((m) => m.upstreamId === id)!;

describe("a Mistral model with a retirement date", () => {
  for (const [id, endsOn, successor] of [
    ["codestral-2508", "2026-12-31", undefined],
    ["codestral-latest", "2026-12-31", undefined],
    ["mistral-large-2512", "2027-04-30", "mistral-large-4"],
    ["mistral-medium-3-5", "2027-04-30", "mistral-large-4"],
    ["mistral-medium-latest", "2027-04-30", "mistral-large-4"],
  ] as const) {
    test(id, () => {
      expect([row(id).endsOn?.value, row(id).successor?.value]).toEqual([endsOn, successor]);
    });
  }
});
