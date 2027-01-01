import { expect, test } from "bun:test";
import catalog from "../generated/catalog.json" with { type: "json" };
import {
  CONVERSATION_MODELS, DECISION_MODELS, IMAGE_MODELS, SPEECH_MODELS, VOICE_MODELS,
  specialtyAlternatives, specialtyFamiliesOf, specialtyModelsOfFamily, type SpecialtyKind,
} from "./index.ts";

const lists = { decision: DECISION_MODELS, image: IMAGE_MODELS, voice: VOICE_MODELS, speech: SPEECH_MODELS, conversation: CONVERSATION_MODELS };

for (const kind of Object.keys(lists) as SpecialtyKind[]) {
  test(`${kind} families partition the catalog and honor migration order`, () => {
    const families = specialtyFamiliesOf(kind);
    const rows = lists[kind];
    const ids = families.flatMap((f) => f.canonicalModelIds);
    expect(new Set(ids).size).toBe(ids.length);
    expect(families.flatMap((f) => specialtyModelsOfFamily(kind, f.id).map((m) => m.id)).sort()).toEqual(rows.map((m) => m.id).sort());
    for (const f of families) {
      const models = specialtyModelsOfFamily(kind, f.id);
      expect(models.length).toBeGreaterThan(0);
      for (const m of models) {
        expect(m.maker).toBe(f.vendor);
        expect(m.canonicalModelId.length).toBeGreaterThan(0);
        expect(f.canonicalModelIds).toContain(m.canonicalModelId);
        if ("successor" in m && m.successor) {
          const next = models.find((n) => n.upstreamId === m.successor && n.provider === m.provider);
          if (next) expect(models.indexOf(next)).toBeLessThan(models.indexOf(m));
          else {
            expect(kind).toBe("voice");
            expect(CONVERSATION_MODELS.some((n) => n.provider === m.provider && n.upstreamId === m.successor)).toBe(true);
          }
        }
      }
    }
  });
}

test("only the known provider routes and free tiers share identities", () => {
  const groups = new Map<string, string[]>();
  for (const rows of Object.values(lists)) {
    for (const m of rows) groups.set(m.canonicalModelId, [...(groups.get(m.canonicalModelId) ?? []), m.id]);
  }
  expect([...groups.values()].filter((g) => g.length > 1)).toEqual([
    ["openai/gpt-6-luna", "azure-openai/gpt-6-luna"],
    ["google/gemini-decision-2", "vertex/gemini-decision-2"],
    ["typesafe/jev-1.16.0", "openrouter/typesafe/jev-1.16"],
    ["liquid/d1.3", "openrouter/liquid/d1.3"],
    ["cloudflare-workers-ai/@cf/cloudflare/clef", "deepinfra/Cloudflare/clef"],
    ["cloudflare-workers-ai/@cf/cloudflare/clef-flash", "deepinfra/Cloudflare/clef-flash"],
    ["openai/gpt-image-2.6-sunburst", "openrouter/openai/gpt-image-2.6-sunburst"],
    ["openai/gpt-image-2.6-flare", "openrouter/openai/gpt-image-2.6-flare"],
    ["fish-audio/s3-pro", "fish-audio/s3-pro-free"],
    ["fish-audio/s2.1-pro", "fish-audio/s2.1-pro-free"],
    ["openai/gpt-transcribe", "openrouter/openai/gpt-transcribe"],
    ["openai/gpt-realtime-2.1", "azure-openai/gpt-realtime-2.1"],
    ["openai/gpt-realtime-2.1-mini", "azure-openai/gpt-realtime-2.1-mini"],
  ]);
});

test("live speech keeps its own identity within the recording family", () => {
  for (const row of SPEECH_MODELS) {
    if (!row.live) continue;
    expect(row.live.modelFamily).toBe(row.modelFamily);
    expect(row.live.maker).toBe(row.maker);
    expect(row.live.canonicalModelId).toBe(row.live.upstreamId);
  }
});

test("Luna agrees with the language catalog", () => {
  const luna = catalog.models.find((m) => m.key === "openai/gpt-6-luna")!;
  expect(specialtyModelsOfFamily("decision", luna.modelFamily)).toHaveLength(2);
  for (const row of specialtyModelsOfFamily("decision", luna.modelFamily)) expect(row.canonicalModelId).toBe(luna.canonicalModelId);
});

test("picker order keeps routes together and alternatives exclude the current provider", () => {
  expect(specialtyFamiliesOf("image").map((f) => f.id)).toEqual(["gpt-image", "nano-banana", "grok-imagine", "flux", "recraft", "ideogram"]);
  const jev = specialtyModelsOfFamily("decision", "jev");
  expect(jev.map((m) => m.upstreamId)).toEqual(["jev-1.16.0", "typesafe/jev-1.16", "jev-1.14.0"]);
  expect(specialtyAlternatives("decision", jev[1]!)).toEqual([jev[0]!]);
  expect(specialtyAlternatives("voice", specialtyModelsOfFamily("voice", "fish-tts")[0]!)).toEqual([]);
  expect(specialtyModelsOfFamily("image", "gpt")).toEqual([]);
});
