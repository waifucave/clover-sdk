import { describe, expect, test } from "bun:test";
import catalog from "../generated/catalog.json" with { type: "json" };
import { SPEECH_KEY_ONLY, SPEECH_MODELS, speechModelsOf, speechPriceAt } from "./speech.ts";

const providers = (catalog as unknown as { providers: { id: string }[] }).providers.map((p) => p.id);
const models = (catalog as unknown as { models: { upstreamId: string }[] }).models.map((m) => m.upstreamId);

describe("the speech catalogue", () => {
  test("every row is whole: its id, an https address, a price from the start on, a dated source", () => {
    expect(new Set(SPEECH_MODELS.map((m) => m.id)).size).toBe(SPEECH_MODELS.length);
    for (const m of SPEECH_MODELS) {
      expect(m.id).toBe(`${m.provider}/${m.upstreamId}`);
      expect(new URL(m.endpoint).protocol).toBe("https:");
      for (const prices of [m.recording.price, ...(m.live !== undefined ? [m.live.price] : [])]) {
        expect(prices[0]!.from).toBeUndefined();
        expect(prices.every((p) => p.perHourUsd > 0)).toBe(true);
        const days = prices.slice(1).map((p) => p.from!);
        expect(days.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))).toBe(true);
        expect(days).toEqual([...days].sort());
      }
      expect(m.sources.length).toBeGreaterThan(0);
      expect(m.readOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      if (m.languages !== undefined) expect(new Set(m.languages).size).toBe(m.languages.length);
    }
  });
  test("its providers are the catalogue's, but for Fish Audio, and none of its models is one a session can pick", () => {
    for (const m of SPEECH_MODELS) {
      if (m.provider !== "fish-audio") expect(providers).toContain(m.provider);
      expect(models).not.toContain(m.upstreamId);
    }
    for (const [signIn, provider] of Object.entries(SPEECH_KEY_ONLY)) {
      expect(providers).toContain(signIn);
      expect(speechModelsOf(signIn)).toEqual([]);
      expect(speechModelsOf(provider)).not.toEqual([]);
    }
  });
  test("a price that changes holds from its day on", () => {
    const fish = speechModelsOf("fish-audio")[0]!.recording.price;
    expect(["2026-12-31T23:59:59Z", "2027-01-01T00:00:00Z"].map((d) => speechPriceAt(fish, new Date(d)))).toEqual([0.06, 0.16]);
  });
});
