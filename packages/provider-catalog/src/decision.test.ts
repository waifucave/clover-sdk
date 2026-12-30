import { describe, expect, test } from "bun:test";
import catalog from "../generated/catalog.json" with { type: "json" };
import { DECISION_MODELS, DECISION_ONLY_PROVIDERS, decisionModelEnded, decisionModelsOf, decisionPriceAt } from "./decision.ts";

const providers = new Set((catalog as unknown as { providers: { id: string }[] }).providers.map((p) => p.id));

describe("the decision catalogue", () => {
  test("every row is whole: its id, a known provider, one way to its address, a key's place, a price or none, a dated source", () => {
    expect(new Set(DECISION_MODELS.map((m) => m.id)).size).toBe(DECISION_MODELS.length);
    for (const m of DECISION_MODELS) {
      expect(m.id).toBe(`${m.provider}/${m.upstreamId}`);
      expect([m.id, providers.has(m.provider) !== DECISION_ONLY_PROVIDERS.includes(m.provider)]).toEqual([m.id, true]);
      expect([m.id, (m.endpoint === undefined) !== (m.ownAddress === undefined)]).toEqual([m.id, true]);
      const local = m.authKinds.includes("none");
      if (m.endpoint !== undefined) expect(new URL(m.endpoint).protocol).toBe(local ? "http:" : "https:");
      else expect(m.ownAddress).toMatch(/^https:\/\/.*<[a-z ]+>/);
      expect(m.path.startsWith("/")).toBe(true);
      expect(m.keyHeader === undefined).toBe(local);
      for (const s of m.sends) expect(m.inputs).toContain(s);
      expect(m.price.every((p) => p.usdPerMillion > 0)).toBe(true);
      expect(m.price[0]?.from).toBeUndefined();
      expect(m.sources.length).toBeGreaterThan(0);
      for (const s of m.sources) expect(new URL(s).protocol).toBe("https:");
      expect(m.readOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });
  test("a price that changes on a day, one that isn't stated, and a model that is over", () => {
    const jev = decisionModelsOf("typesafe")[0]!;
    expect([decisionPriceAt(jev, new Date("2026-12-31T23:59:59Z")), decisionPriceAt(jev, new Date("2027-01-01T00:00:00Z"))]).toEqual([0.021, 0.042]);
    expect(decisionPriceAt(decisionModelsOf("llama-cpp")[0]!, new Date())).toBeUndefined();
    expect([decisionModelEnded(jev), decisionModelEnded({ endsOn: "2027-01-01" }, new Date("2027-01-01")), decisionModelEnded({ endsOn: "2027-01-01" }, new Date("2026-12-31"))]).toEqual([false, true, false]);
  });
});
