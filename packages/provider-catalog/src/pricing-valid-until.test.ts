// A price the maker has announced a change to holds both rates: `validUntil` says when the first stops, `changes` what follows.
// `pricingAt` picks by the instant it is given. Every date here is written out: no row of this file reads the clock.
import { describe, expect, test } from "bun:test";
import catalogJson from "../generated/catalog.json" with { type: "json" };
import { loadCatalog, pricingAt, validateCatalog } from "./index.ts";
import type { ModelPricing, WinterCatalog } from "./types.ts";

const catalog = loadCatalog();
const priceOf = (key: string): ModelPricing => catalog.models.find((m) => m.key === key)!.pricing!.value;
const dated = catalog.models.filter((m) => m.pricing?.value.validUntil !== undefined);
const FLASH = ["google", "google-openai"].flatMap((p) => ["3.5-flash", "3.6-flash", "3.7-flash", "3.8-flash", "2.5-pro"].map((v) => `${p}/gemini-${v}`));
const ULTRAFAST = ["openai/gpt-6.2-astra-ultrafast", "openai/gpt-6.2-sol-ultrafast"];

describe("dated prices", () => {
  test("Gemini Flash, and the ids priced as it: the introductory rate through 31 December 2026, the announced one from 1 January 2027", () => {
    // https://aistudio.google.com/docs/pricing (read 2026-12-29): "through December 31, 2026", then "starting January 1, 2027"
    for (const key of FLASH) {
      const before = pricingAt(priceOf(key), new Date("2026-12-31T23:59:59Z"));
      const after = pricingAt(priceOf(key), new Date("2027-01-01T00:00:00Z"));
      expect([key, before.inputPerMTokUsd, before.outputPerMTokUsd, before.cacheReadPerMTokUsd]).toEqual([key, 0.75, 3.75, 0.075]);
      expect([key, after.inputPerMTokUsd, after.outputPerMTokUsd, after.cacheReadPerMTokUsd]).toEqual([key, 1.5, 7.5, 0.15]);
    }
  });

  test("OpenAI's GPT-6.2 ultrafast rows: 3x Standard through 28 February 2027, 6x from 1 March, long-context rates included", () => {
    // https://developers.openai.com/api/docs/guides/ultrafast-mode and the pricing page's Ultrafast table (read 2026-12-29)
    const times = (p: ModelPricing, n: number) => [p, ...(p.longContextTiers ?? [])].map((r) => [r.inputPerMTokUsd, r.outputPerMTokUsd, r.cacheReadPerMTokUsd, r.cacheWritePerMTokUsd].map((v) => Number((v! * n).toFixed(8))));
    for (const key of ULTRAFAST) {
      const standard = priceOf(key.replace("-ultrafast", ""));
      expect(times(pricingAt(priceOf(key), new Date("2027-02-28T23:59:59Z")), 1)).toEqual(times(standard, 3));
      expect(times(pricingAt(priceOf(key), new Date("2027-03-01T00:00:00Z")), 1)).toEqual(times(standard, 6));
    }
  });

  test("every shipped dated price has the rate that follows it, from the instant it stops", () => {
    expect(dated.map((m) => m.key).sort()).toEqual([...FLASH, ...ULTRAFAST].sort());
    for (const m of dated) expect([m.key, m.pricing!.value.changes?.[0]?.from]).toEqual([m.key, m.pricing!.value.validUntil]);
  });

  test("validUntil is an ISO-8601 instant, and changes are whole rates from the earliest instant on", () => {
    const withPrice = (patch: Record<string, unknown>): unknown => {
      const copy = structuredClone(catalogJson) as unknown as WinterCatalog;
      Object.assign(copy.models.find((m) => m.key === "openai/gpt-6.2-sol-ultrafast")!.pricing!.value, patch);
      return copy;
    };
    const change = (from: unknown, over: Record<string, unknown> = {}) => ({ from, inputPerMTokUsd: 1, outputPerMTokUsd: 2, ...over });
    expect(validateCatalog(withPrice({ validUntil: "2027-03-01T00:00:00Z", changes: [change("2027-03-01T00:00:00Z"), change("2027-04-01T00:00:00Z")] })).ok).toBe(true);
    for (const bad of ["2027-03-01", "soon", 20270301, "2027-13-45T00:00:00Z"]) expect(validateCatalog(withPrice({ validUntil: bad })).ok).toBe(false);
    for (const changes of [
      [],
      [change("soon")],
      [change("2027-03-01T00:00:00Z", { outputPerMTokUsd: undefined })],
      [change("2027-03-01T00:00:00Z", { note: "x" })],
      [change("2027-04-01T00:00:00Z"), change("2027-03-01T00:00:00Z")],
      [change("2027-04-01T00:00:00Z")], // not where validUntil says the price stops
    ]) expect([changes, validateCatalog(withPrice({ changes })).ok]).toEqual([changes, false]);
  });
});
