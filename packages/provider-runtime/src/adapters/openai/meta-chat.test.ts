// Meta's Model API, OpenAI dialect (`meta`), against the COMPILED catalog.
import { describe, expect, test } from "bun:test";
import { loadCatalog } from "@waifucave/clover-provider-catalog";
import { resolveReasoning } from "./shared.ts";

const rows = loadCatalog().models.filter((m) => m.providerId === "meta" && m.status !== "deprecated");

// "Defaults when the parameter is omitted": Wonder and Ember `max`, Spark `high` (https://dev.meta.ai/docs/reasoning).
describe("thinking asked for on a meta turn that names no effort", () => {
  for (const row of rows) {
    test(`${row.upstreamId} takes the maker's default`, () => {
      const plan = resolveReasoning({ model: row.upstreamId, messages: [], thinking: { type: "adaptive" } }, row);
      expect(plan.effort).toBe(row.upstreamId.startsWith("muse-spark") ? "high" : "max");
    });
  }
});
