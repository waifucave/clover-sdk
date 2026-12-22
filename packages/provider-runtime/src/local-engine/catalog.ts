// The catalog of a session on a host's own model: the provider `local` and that one model, described from the facts the host brought
// (`LocalModelPin`). This package's catalog names no local model, so a host writes this one to a file and names it as the session's
// (`Options.modelProviders.catalog`).
import { loadCatalog, validateCatalog, type WinterCatalog } from "@waifucave/clover-provider-catalog";
import { LOCAL_PROVIDER_ID, type LocalModelPin } from "./pins.ts";

export function localModelCatalog(model: LocalModelPin): WinterCatalog {
  const own = loadCatalog();
  const said = <T>(value: T, sourceRef: string) => ({ value, source: "winter-default" as const, sourceRef, confidence: "declared" as const, observedAt: "2026-12-22T00:00:00Z" });
  const maker = `the host's own words for ${model.repository}@${model.revision}`;
  const checked = validateCatalog({
    schemaVersion: 2, catalogVersion: `${own.catalogVersion}+local.${model.id}`, upstream: own.upstream,
    providers: own.providers.filter((p) => p.id === LOCAL_PROVIDER_ID),
    models: [{
      key: `${LOCAL_PROVIDER_ID}/${model.id}`, providerId: LOCAL_PROVIDER_ID, upstreamId: model.id, displayName: model.displayName, aliases: [], endpoints: ["chat"],
      inputModalities: said(model.vision === undefined ? ["text"] : ["text", "image"], maker), outputModalities: said(["text"], maker),
      toolCalling: said("native", maker), nativeTools: said(true, maker), unsupportedParameters: [], status: "candidate",
      contextWindow: said(model.contextTokens, "the context the engine is started with (`--ctx-size`), not the model's own limit"),
      maxOutputTokens: said(Math.floor(model.contextTokens / 4), "a quarter of that context, so an answer always has room"),
      reasoning: { supported: said(false, "the engine starts the model with thinking off (`--reasoning off`)"), efforts: [], continuation: "none" },
      canonicalModelId: model.id, modelFamily: "other", strength: "weak",
    }],
    families: [],
  });
  if (!checked.ok) throw new Error(`localModelCatalog: ${model.id} can't be described: ${checked.errors.slice(0, 3).map((e) => e.message).join("; ")}`);
  return checked.catalog;
}
