// A dated (promotional) price carries `validUntil`; this fails once the date has passed so the row is
// re-read against the vendor's page instead of silently pricing a lapsed promotion.
import { describe, expect, test } from "bun:test";
import catalogJson from "../generated/catalog.json" with { type: "json" };
import { loadCatalog, validateCatalog } from "./index.ts";
import type { WinterCatalog } from "./types.ts";

const catalog = loadCatalog();
const dated = catalog.models.filter((m) => m.pricing?.value.validUntil !== undefined);

describe("pricing.value.validUntil", () => {
  test("OpenAI's GPT-6.2 ultrafast rows record the promotion's end: 3x Standard until 2027-03-01, then 6x", () => {
    // https://developers.openai.com/api/docs/guides/ultrafast-mode (read 2026-12-10)
    for (const id of ["gpt-6.2-astra", "gpt-6.2-sol"]) {
      const base = catalog.models.find((m) => m.key === `openai/${id}`)!.pricing!.value;
      const row = catalog.models.find((m) => m.key === `openai/${id}-ultrafast`)!.pricing!.value;
      expect(row.validUntil).toBe("2027-03-01T00:00:00Z");
      expect(row.inputPerMTokUsd).toBe(base.inputPerMTokUsd * 3);
      expect(row.outputPerMTokUsd).toBe(base.outputPerMTokUsd * 3);
    }
    expect(dated.filter((m) => m.providerId === "openai").map((m) => m.key).sort()).toEqual(["openai/gpt-6.2-astra-ultrafast", "openai/gpt-6.2-sol-ultrafast"]);
  });

  test("Gemini 3.6, 3.7 and 3.8 Flash, and the ids priced as them, record the introductory price's end: 2027-01-01", () => {
    // https://aistudio.google.com/docs/pricing (read 2026-12-29): "through December 31, 2026", then "starting January 1, 2027"
    const keys = ["google", "google-openai"].flatMap((p) => ["3.5-flash", "3.6-flash", "3.7-flash", "3.8-flash", "2.5-pro"].map((v) => `${p}/gemini-${v}`));
    for (const key of keys) expect([key, catalog.models.find((m) => m.key === key)!.pricing!.value.validUntil]).toEqual([key, "2027-01-01T00:00:00Z"]);
    expect(dated.filter((m) => m.providerId !== "openai").map((m) => m.key).sort()).toEqual([...keys].sort());
  });

  test("no shipped price is past its validUntil: when this fails, re-read the vendor's page and update the row", () => {
    const now = Date.now();
    const lapsed = dated.filter((m) => Date.parse(m.pricing!.value.validUntil!) <= now).map((m) => `${m.key} (until ${m.pricing!.value.validUntil})`);
    expect(lapsed).toEqual([]);
  });

  test("validUntil must be an ISO-8601 instant", () => {
    const withValue = (validUntil: unknown): unknown => {
      const copy = structuredClone(catalogJson) as unknown as WinterCatalog;
      const row = copy.models.find((m) => m.key === "openai/gpt-6.2-sol-ultrafast")!;
      (row.pricing!.value as { validUntil?: unknown }).validUntil = validUntil;
      return copy;
    };
    expect(validateCatalog(withValue("2027-03-01T00:00:00Z")).ok).toBe(true);
    for (const bad of ["2027-03-01", "soon", 20270301, "2027-13-45T00:00:00Z"]) expect(validateCatalog(withValue(bad)).ok).toBe(false);
  });
});
