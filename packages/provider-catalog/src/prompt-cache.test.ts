// How long a prompt cache lives: the records the catalog ships, and the one reading of them.
import { describe, expect, test } from "bun:test";
import { CAREFUL_PROMPT_CACHE_LIFE_SECONDS, loadCatalog, promptCacheLifeOf, validateCatalogRows, type WinterModelDescriptor } from "./index.ts";

const models = loadCatalog().models;
const row = (key: string): WinterModelDescriptor => models.find((m) => m.key === key) ?? (() => { throw new Error(`no row ${key}`); })();
const hour = { upToSeconds: 3600 };

describe("promptCacheLifeOf", () => {
  test("Claude: five minutes, or the hour that is asked for", () => {
    for (const key of ["anthropic/claude-opus-5-6", "console/claude-haiku-5-5", "openrouter/anthropic/claude-sonnet-5.6"]) {
      expect(promptCacheLifeOf(row(key))).toMatchObject({ lifeSeconds: 300, stated: true, basis: "minimum", renewedByRead: true });
      expect(promptCacheLifeOf(row(key)).asked).toBeUndefined();
      expect(promptCacheLifeOf(row(key), hour)).toMatchObject({ lifeSeconds: 3600, stated: true, asked: { id: "1h", by: "cache_control.ttl" } });
    }
  });

  test("OpenAI from GPT-5.6: thirty minutes, and twelve hours only for who allows that much", () => {
    const gpt = row("openai/gpt-6.2-sol");
    expect(promptCacheLifeOf(gpt)).toMatchObject({ lifeSeconds: 1800, stated: true, renewedByRead: true });
    expect(promptCacheLifeOf(gpt, hour)).toEqual(promptCacheLifeOf(gpt));
    expect(promptCacheLifeOf(gpt, { upToSeconds: 43_200 })).toMatchObject({ lifeSeconds: 43_200, renewedByRead: false, asked: { id: "12h", by: "prompt_cache_options.ttl" } });
  });

  test("a maker that states no life has no number in its record; the careful value is said not to be stated", () => {
    for (const key of ["xai/grok-4.7", "zai/glm-5.4", "mistral/mistral-large-4", "meta/muse-wonder-1.0", "minimax/MiniMax-M4", "deepseek/deepseek-flash"]) {
      const { seconds, atMostSeconds } = row(key).promptCache!.value.life;
      expect([key, seconds, atMostSeconds]).toEqual([key, undefined, undefined]);
      expect(promptCacheLifeOf(row(key), hour)).toMatchObject({ lifeSeconds: CAREFUL_PROMPT_CACHE_LIFE_SECONDS, stated: false });
    }
    expect(promptCacheLifeOf(undefined)).toEqual({ lifeSeconds: CAREFUL_PROMPT_CACHE_LIFE_SECONDS, stated: false });
  });

  test("a ChatGPT plan: thirty minutes as our assumption, nothing in the record, nothing to ask for", () => {
    const plan = row("codex-oauth/gpt-6.3-astra");
    expect(plan.promptCache!.value).toEqual({ how: "automatic", life: {} });
    expect(promptCacheLifeOf(plan, { upToSeconds: 86_400 })).toEqual({ lifeSeconds: 1800, stated: false });
  });

  test("Gemini 4 changes by itself on 12 January 2027", () => {
    const gemini = row("google/gemini-4-carbon");
    expect(promptCacheLifeOf(gemini, { at: new Date("2027-01-11T23:59:59Z") })).toMatchObject({ stated: false, atMostSeconds: 86_400 });
    expect(promptCacheLifeOf(gemini, { at: new Date("2027-01-12T00:00:00Z") })).toMatchObject({ lifeSeconds: 300, stated: true, renewedByRead: true });
  });
});

describe("the shipped records", () => {
  test("model-specific search exclusions override the general GPT-5.4 floor, independently of retention", () => {
    for (const key of ["openai/gpt-5.4-nano", "azure-openai/gpt-5.4-nano", "openai/gpt-5.5-pro"]) {
      expect(row(key).clientToolSearch).toBeUndefined();
      expect(row(key).additionalToolsItem).toBeUndefined();
      expect(row(key).allowedToolsChoice?.value).toBe(true);
    }
    expect(row("openai/gpt-5.4-pro").clientToolSearch?.value).toBe(true);
    expect(row("openai/gpt-5.5-pro").promptCache?.value).toEqual(row("openai/gpt-5.5").promptCache!.value);
    for (const id of ["gpt-5-pro", "gpt-5.2-pro", "gpt-5.4-pro"]) expect(row(`openai/${id}`).promptCaching).toBeUndefined();
  });

  test("every Claude and OpenAI row that caches has one, so a new model isn't forgotten", () => {
    const without = models.filter((m) => ["anthropic", "console", "openai", "codex-oauth"].includes(m.providerId) && m.promptCache === undefined && (m.promptCaching?.value === true || m.providerId === "codex-oauth"));
    expect(without.map((m) => m.key)).toEqual([]);
  });

  test("a longer life states what writing it costs", () => {
    for (const m of models) for (const choice of m.promptCache?.value.longer ?? []) expect([m.key, choice.id, typeof choice.writeInputMultiplier]).toEqual([m.key, choice.id, "number"]);
  });

  test("a record's write price is the row's own, wherever both state one", () => {
    const differ = models.flatMap((m) => {
      const times = m.promptCache?.value.life.writeInputMultiplier;
      const price = m.pricing?.value;
      if (times === undefined || price?.cacheWritePerMTokUsd === undefined) return [];
      return Math.abs(price.inputPerMTokUsd * times - price.cacheWritePerMTokUsd) < 1e-9 ? [] : [m.key];
    });
    expect(differ).toEqual([]);
  });

  test("the validator refuses a life without its basis, lives out of order, and terms that no page states", () => {
    const refused = (change: (record: Record<string, any>) => void): boolean => {
      const copy = structuredClone(row("anthropic/claude-opus-5-6")) as WinterModelDescriptor;
      change(copy.promptCache as unknown as Record<string, any>);
      return !validateCatalogRows([copy], { providerId: "anthropic" }).ok;
    };
    expect(refused(() => {})).toBe(false);
    expect(refused((r) => { delete r["value"].life.basis; })).toBe(true);
    expect(refused((r) => { r["value"].longer[0].seconds = 60; })).toBe(true);
    expect(refused((r) => { r["value"].longer[0].ask = "headers"; })).toBe(true);
    expect(refused((r) => { r["value"].changes = [{ from: "soon", how: "marks", life: {} }]; })).toBe(true);
    expect(refused((r) => { r["source"] = "winter-default"; r["confidence"] = "inferred"; })).toBe(true);
  });
});
