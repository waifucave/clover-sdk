import { expect, test } from "bun:test";
import { loadCatalog } from "./index.ts";

const catalog = loadCatalog();
const rows = catalog.models.filter((m) => m.providerId === "azure-anthropic");

test("Claude in Microsoft Foundry: the resource's own address, the key's own provider, no faster mode and no Mythos", () => {
  const provider = catalog.providers.find((p) => p.id === "azure-anthropic")!;
  expect([provider.adapterId, provider.requiresUserEndpoint, provider.defaultEndpoints, provider.authKinds]).toEqual(["winter.anthropic-messages", true, {}, ["api-key"]]);
  expect(rows).toHaveLength(16);
  // A Foundry deployment refuses a `speed` it doesn't have, and Mythos signs in with Entra ID only.
  expect(rows.filter((m) => m.variant !== undefined || /mythos|-fast$/.test(m.upstreamId))).toEqual([]);
});

test("a Foundry row is the model of the same name on the Claude API: limits, efforts, refusals and price", () => {
  for (const m of rows) {
    const own = catalog.models.find((x) => x.providerId === "anthropic" && x.canonicalModelId === m.canonicalModelId && x.variant === undefined)!;
    expect([m.key, own !== undefined]).toEqual([m.key, true]);
    expect([m.key, m.contextWindow!.value, m.maxOutputTokens!.value, m.unsupportedParameters, m.pricing!.value]).toEqual([m.key, own.contextWindow!.value, own.maxOutputTokens!.value, own.unsupportedParameters, own.pricing!.value]);
    if (own.reasoning !== undefined) expect([m.key, m.reasoning!.efforts, m.reasoning!.defaultEffort]).toEqual([m.key, own.reasoning.efforts, own.reasoning.defaultEffort]);
    // Thinking stays in the organization that produced it: never the Claude API's row.
    expect(m.reasoning!.continuationDomain!.value).toEqual([m.key]);
    expect([m.key, m.promptCache?.value]).toEqual([m.key, own.promptCache?.value]);
  }
});
