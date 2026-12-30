import { describe, expect, test } from "bun:test";
import catalog from "../generated/catalog.json" with { type: "json" };
import { IMAGE_MODELS, IMAGE_ONLY_PROVIDERS, imageModelEnded, imagePriceAt } from "./image.ts";

const providers = (catalog as unknown as { providers: { id: string }[] }).providers.map((p) => p.id);
const models = (catalog as unknown as { models: { upstreamId: string }[] }).models.map((m) => m.upstreamId);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const once = (list: readonly unknown[] | undefined): void => { if (list !== undefined) { expect(list.length).toBeGreaterThan(0); expect(new Set(list).size).toBe(list.length); } };

describe("the image catalogue", () => {
  test("every row is whole: its id, an https address, a price of one kind at least, a dated source", () => {
    expect(new Set(IMAGE_MODELS.map((m) => m.id)).size).toBe(IMAGE_MODELS.length);
    for (const m of IMAGE_MODELS) {
      expect(m.id).toBe(`${m.provider}/${m.upstreamId}`);
      expect(new URL(m.endpoint).protocol).toBe("https:");
      expect(m.price.length > 0 || m.tokens !== undefined || m.area !== undefined).toBe(true);
      expect([...m.price.map((p) => p.usd), ...Object.values(m.tokens ?? {}), ...Object.values(m.area ?? {})].every((usd) => usd > 0)).toBe(true);
      if (m.estimated === true) expect(m.tokens).toBeDefined();
      for (const list of [m.sizes.named, m.sizes.exact, m.aspectRatios, m.qualities, m.formats, m.takes.imageTypes]) once(list);
      expect((m.sizes.exact ?? []).every((s) => /^\d+x\d+$/.test(s))).toBe(true);
      expect((m.aspectRatios ?? []).every((s) => /^[\d.]+:[\d.]+$/.test(s))).toBe(true);
      if (m.takes.mask === true) expect(m.takes.images).not.toBe(0);
      if (m.endsOn !== undefined) expect([m.endsOn, m.successor]).toEqual([expect.stringMatching(DAY), expect.any(String)]);
      expect(m.sources.every((s) => new URL(s).protocol === "https:") && m.sources.length > 0).toBe(true);
      expect(m.readOn).toMatch(DAY);
    }
  });
  test("a price names a size and a quality of its row, and holds once for each day", () => {
    for (const m of IMAGE_MODELS) {
      for (const p of m.price) {
        if (p.size !== undefined) expect(m.sizes.named).toContain(p.size);
        if (p.quality !== undefined) expect(m.qualities).toContain(p.quality);
        if (p.from !== undefined) expect(p.from).toMatch(DAY);
      }
      once(m.price.length === 0 ? undefined : m.price.map((p) => [p.size, p.quality, p.from].join("|")));
    }
  });
  test("its providers are the catalogue's, but for those that only make pictures, and none of its models is one a session can pick", () => {
    for (const m of IMAGE_MODELS) {
      expect(providers.includes(m.provider)).toBe(!IMAGE_ONLY_PROVIDERS.includes(m.provider));
      expect(models).not.toContain(m.upstreamId);
    }
    for (const p of IMAGE_ONLY_PROVIDERS) expect(IMAGE_MODELS.some((m) => m.provider === p)).toBe(true);
  });
  test("what was read on the makers' pages on 2026-12-29", () => {
    const row = (id: string) => IMAGE_MODELS.find((m) => m.id === id);
    // Google's deprecations page and changelog name different replacements: none is named here.
    expect(row("google/gemini-3.1-flash-image")!.successor).toBeUndefined();
    expect(row("google/gemini-nano-banana-3")!.transparent).toBe(true);
    expect(row("ideogram/ideogram-4-5")!.takes).toEqual({ images: 5, mask: true });
    for (const id of ["openrouter/openai/gpt-image-2.6-sunburst", "openrouter/openai/gpt-image-2.6-flare"]) expect(row(id)!.tokens).toEqual({ textIn: 5, imageIn: 8, imageOut: 30 });
    // xAI bills Grok Imagine 2.0 by the quality it serves; its migration page of 2 November prices low quality alone, and a picture given to an edit.
    const grok = row("xai/grok-imagine-image-2.0")!;
    expect([grok.price, grok.perInputImageUsd]).toEqual([[{ usd: 0.04, size: "1k", quality: "low" }, { usd: 0.06, size: "2k", quality: "low" }], 0.01]);
    expect(row("xai/grok-imagine-image")!.price).toEqual([{ usd: 0.02 }]);
  });
  test("OpenAI's price per picture is its table's output tokens at the row's own price for them", () => {
    const row = (name: string) => IMAGE_MODELS.find((m) => m.id === `openai/${name}`)!;
    const at = (name: string, size?: string, quality?: string) => imagePriceAt(row(name), new Date("2026-12-30"), { ...(size !== undefined ? { size } : {}), ...(quality !== undefined ? { quality } : {}) });
    const come = (name: string, tokens: number) => Math.round(tokens * row(name).tokens!.imageOut) / 1e6;
    expect([at("gpt-image-2.6-flare", "1024x1024", "low"), at("gpt-image-2.6-sunburst", "1024x1536", "medium")]).toEqual([come("gpt-image-2.6-flare", 824), come("gpt-image-2.6-sunburst", 1132)]);
    expect([at("gpt-image-2.5-flare", "1024x1024", "medium"), at("gpt-image-2.5-sunburst", "1536x1024", "max")]).toEqual([come("gpt-image-2.5-flare", 439), come("gpt-image-2.5-sunburst", 5488)]);
    expect([at("gpt-image-2", "1024x1024", "medium"), at("gpt-image-2", "1024x1536", "high")]).toEqual([come("gpt-image-2", 1756), come("gpt-image-2", 5488)]);
    // Another size, and a size or a quality left to the model: OpenAI states no number.
    expect([at("gpt-image-2.6-flare", "1536x864", "low"), at("gpt-image-2.6-flare", "auto", "low"), at("gpt-image-2.6-flare", "1024x1024", "auto"), at("gpt-image-2.6-flare", "1024x1024"), at("gpt-image-2.6-flare", undefined, "low")]).toEqual([undefined, undefined, undefined, undefined, undefined]);
    for (const m of IMAGE_MODELS.filter((x) => x.provider === "openai")) expect([m.estimated, m.price.length]).toEqual([true, 3 * m.qualities!.length]);
  });
  test("Stability has no row: it retired its image API on 10 December 2026 (https://docs.stability.ai/release-notes)", () => {
    expect(IMAGE_MODELS.filter((m) => m.provider === "stability")).toEqual([]);
  });
  test("a price is found by size, quality and day, and an end holds from its day on", () => {
    const price = [{ usd: 1, size: "1K", quality: "low" }, { usd: 2, size: "1K", quality: "low", from: "2027-01-01" }, { usd: 3, size: "2K", quality: "low" }];
    const at = (d: string, size?: string) => imagePriceAt({ price }, new Date(d), { quality: "low", ...(size !== undefined ? { size } : {}) });
    expect([at("2026-12-31T23:59:59Z", "1K"), at("2027-01-01T00:00:00Z", "1K"), at("2026-12-31", "2K"), at("2026-12-31", "8K"), at("2026-12-31")]).toEqual([1, 2, 3, undefined, undefined]);
    expect(["2027-02-09T23:59:59Z", "2027-02-10T00:00:00Z"].map((d) => imageModelEnded({ endsOn: "2027-02-10" }, new Date(d)))).toEqual([false, true]);
  });
});
