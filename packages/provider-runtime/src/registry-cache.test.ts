// WS-23 item 6: a 1-hour cache write is priced at twice the input rate; the rest of the writes keep
// the row's own cache-write rate.
import { describe, expect, test } from "bun:test";
import type { WinterModelDescriptor } from "@waifucave/clover-provider-catalog";
import { loadCatalog, stampFamilyFields } from "@waifucave/clover-provider-catalog";
import { estimateCostUsd, ONE_HOUR_CACHE_WRITE_INPUT_MULTIPLIER } from "./registry.ts";

const row = (): WinterModelDescriptor =>
  stampFamilyFields(
    [
      <Omit<WinterModelDescriptor, "modelFamily" | "canonicalModelId">>{
        key: "anthropic/claude-opus-5-5",
        providerId: "anthropic",
        upstreamId: "claude-opus-5-5",
        displayName: "Claude Opus 5.5",
        aliases: [],
        endpoints: ["chat"],
        inputModalities: { value: ["text"], source: "official-doc", confidence: "declared" },
        outputModalities: { value: ["text"], source: "official-doc", confidence: "declared" },
        toolCalling: { value: "native", source: "official-doc", confidence: "declared" },
        nativeTools: { value: true, source: "official-doc", confidence: "declared" },
        pricing: { value: { inputPerMTokUsd: 10, outputPerMTokUsd: 50, cacheReadPerMTokUsd: 1, cacheWritePerMTokUsd: 12.5 }, source: "official-doc", confidence: "declared" },
        unsupportedParameters: [],
        status: "candidate",
      },
    ],
    [],
  )[0]!;

describe("a longer cache life is priced by its own maker (0.0.154)", () => {
  const shipped = (key: string) => loadCatalog().models.find((m) => m.key === key)!;
  const million = { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 1_000_000 };
  /** Under the long prompts' own price tier. */
  const tenth = { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 100_000 };

  test("OpenAI: thirty minutes 1.25x, twelve hours 2.5x the input price", () => {
    const sol = shipped("openai/gpt-6.2-sol");
    expect(estimateCostUsd(tenth, sol).costUsd).toBeCloseTo(0.25, 10);
    expect(estimateCostUsd({ ...tenth, cacheWrite12hTokens: 100_000 }, sol).costUsd).toBeCloseTo(0.5, 10);
    expect(estimateCostUsd({ ...tenth, cacheWrite12hTokens: 40_000 }, sol).costUsd).toBeCloseTo(0.06 * 2.5 + 0.04 * 5, 10);
  });

  test("Kimi: the default life at the input price, the hour at twice it", () => {
    const kimi = shipped("moonshot/kimi-k3.1-pro");
    expect(estimateCostUsd(million, kimi).costUsd).toBeCloseTo(2, 10);
    expect(estimateCostUsd({ ...million, cacheWrite1hTokens: 1_000_000 }, kimi).costUsd).toBeCloseTo(4, 10);
  });

  // The rule alone: Google's answers don't name written tokens (read 2026-12-26), so no session's cost shows this yet.
  test("Gemini 4: a write costs what plain input does until 12 January 2027, and 1.25x from then on", () => {
    const carbon = shipped("google/gemini-4-carbon");
    expect(estimateCostUsd(million, carbon, new Date("2027-01-11T00:00:00Z")).costUsd).toBeCloseTo(4, 10);
    expect(estimateCostUsd(million, carbon, new Date("2027-01-12T00:00:00Z")).costUsd).toBeCloseTo(5, 10);
  });
});

describe("1-hour cache writes (WS-23 item 6)", () => {
  test("the 1-hour share of the writes costs 2x input; the rest the row's own 5-minute write rate", () => {
    expect(ONE_HOUR_CACHE_WRITE_INPUT_MULTIPLIER).toBe(2);
    const { costUsd } = estimateCostUsd({ inputTokens: 0, outputTokens: 0, cacheWriteTokens: 3_000_000, cacheWrite1hTokens: 1_000_000 }, row());
    // 2M x $12.50 (5-minute) + 1M x $20 (2 x $10 input)
    expect(costUsd).toBeCloseTo(25 + 20, 10);
  });

  test("with no 1-hour share the price is exactly what it was before", () => {
    expect(estimateCostUsd({ inputTokens: 0, outputTokens: 0, cacheWriteTokens: 1_000_000 }, row()).costUsd).toBeCloseTo(12.5, 10);
  });

  test("a malformed 1-hour count larger than the writes is clamped, never priced twice", () => {
    expect(estimateCostUsd({ inputTokens: 0, outputTokens: 0, cacheWriteTokens: 1_000_000, cacheWrite1hTokens: 5_000_000 }, row()).costUsd).toBeCloseTo(20, 10);
  });
});
