import { describe, expect, test } from "bun:test";
import catalog from "../generated/catalog.json" with { type: "json" };
import { CONVERSATION_MODELS, conversationModelsOf, conversationPriceAt } from "./conversation.ts";

const models = (catalog as unknown as { models: { upstreamId: string }[] }).models.map((m) => m.upstreamId);

describe("the conversation catalogue", () => {
  test("every row is whole: its id, an https address, a price by the hour from the start on or by tokens, voices of one name each, a dated source", () => {
    expect(new Set(CONVERSATION_MODELS.map((m) => m.id)).size).toBe(CONVERSATION_MODELS.length);
    for (const m of CONVERSATION_MODELS) {
      expect(m.id).toBe(`${m.provider}/${m.upstreamId}`);
      expect(new URL(m.endpoint).protocol).toBe("https:");
      if (m.tokens !== undefined) expect([m.price, Object.values(m.tokens).every((usd) => usd > 0)]).toEqual([[], true]);
      else expect([m.price[0]!.from, new Set(m.price.map((p) => p.per))]).toEqual([undefined, new Set(["hour"])]);
      // Whoever speaks the agent's words is told nothing to be; whoever talks by itself is.
      expect(m.settings.includes("instructions")).toBe(m.words === "itself");
      expect(new Set(m.voices.map((v) => v.id)).size).toBe(m.voices.length);
      if (m.defaultVoice !== undefined) expect(m.voices.map((v) => v.id)).toContain(m.defaultVoice);
      expect(m.readOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(m.sources.length).toBeGreaterThan(0);
      expect(models).not.toContain(m.upstreamId);
    }
  });
  test("what an hour costs, and the voices as their provider spells them", () => {
    expect(CONVERSATION_MODELS.map((m) => conversationPriceAt(m, new Date("2026-12-23")))).toEqual([1, 3, 3, undefined, undefined, undefined, 4.8, 1.2, undefined, 5.4, 4.8, 4.8]);
    const voices = conversationModelsOf("openai").find((m) => m.upstreamId === "gpt-live-1.2")!.voices;
    expect(voices.length).toBe(39);
    expect(voices.filter((v) => v.language === "es").map((v) => v.id)).toEqual(["calandria", "compas", "hornero", "luciernaga", "destello", "senda", "lino"]);
  });
});
