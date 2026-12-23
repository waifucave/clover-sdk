import { describe, expect, test } from "bun:test";
import catalog from "../generated/catalog.json" with { type: "json" };
import { VOICE_MODELS, voiceModelEnded, voiceModelsOf, voicePriceAt } from "./voice.ts";

const providers = (catalog as unknown as { providers: { id: string }[] }).providers.map((p) => p.id);
const models = (catalog as unknown as { models: { upstreamId: string }[] }).models.map((m) => m.upstreamId);
const DAY = /^\d{4}-\d{2}-\d{2}$/;

describe("the voice catalogue", () => {
  test("every row is whole: its id, an https address, a price from the start on counted one way, a dated source", () => {
    expect(new Set(VOICE_MODELS.map((m) => m.id)).size).toBe(VOICE_MODELS.length);
    for (const m of VOICE_MODELS) {
      expect(m.id).toBe(`${m.provider}/${m.upstreamId}`);
      expect(new URL(m.endpoint).protocol).toBe("https:");
      expect(m.price[0]!.from).toBeUndefined();
      expect(new Set(m.price.map((p) => p.per)).size).toBe(1);
      const days = m.price.slice(1).map((p) => p.from!);
      expect(days.every((d) => DAY.test(d))).toBe(true);
      expect(days).toEqual([...days].sort());
      expect(m.sampleRates).toContain(24_000);
      expect(m.sources.length).toBeGreaterThan(0);
      expect(m.readOn).toMatch(DAY);
      if (m.endsOn !== undefined) expect([m.endsOn, m.successor]).toEqual([expect.stringMatching(DAY), expect.any(String)]);
      if (m.languages !== undefined) expect(new Set(m.languages).size).toBe(m.languages.length);
    }
  });
  test("its providers are the catalogue's, but for the two that only speak, and none of its models is one a session can pick", () => {
    for (const m of VOICE_MODELS) {
      if (!["fish-audio", "elevenlabs"].includes(m.provider)) expect(providers).toContain(m.provider);
      expect(models).not.toContain(m.upstreamId);
    }
  });
  test("a price that changes and an end that was announced hold from their day on", () => {
    const [last, first] = [new Date("2026-12-31T23:59:59Z"), new Date("2027-01-01T00:00:00Z")];
    const lite = voiceModelsOf("google").find((m) => m.upstreamId === "gemini-3.8-flash-lite-tts")!;
    expect([last, first].map((d) => voicePriceAt(lite.price, d).usd)).toEqual([0.54, 1.08]);
    for (const m of voiceModelsOf("openai")) {
      expect(m.built).toBe(false);
      expect(["2027-01-05T23:59:59Z", "2027-01-06T00:00:00Z"].map((d) => voiceModelEnded(m, new Date(d)))).toEqual([false, true]);
    }
  });
});
