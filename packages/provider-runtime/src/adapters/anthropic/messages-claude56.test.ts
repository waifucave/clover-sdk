// Claude Opus 5.6 and Sonnet 5.6 (2026-12-23): the Messages adapter decides thinking, effort, betas and refused
// parameters from the catalog row, so a new Claude whose row missed a field would silently lose its thinking
// summaries, its caching or its mid-conversation changes. These rows are run against the COMPILED catalog and
// compared with their 5.5 predecessors: the same request, bar the model id.
import { describe, expect, test } from "bun:test";
import { blockBindingBetaFor, buildRequestBody, perMessageEffortBetaFor, toolChangesBetaFor } from "./messages.ts";
import { MESSAGE_THREAD_MODELS } from "./threads.ts";
import type { ProviderMessageLike, TurnRequest } from "../../types.ts";
import type { WinterModelDescriptor } from "@waifucave/clover-provider-catalog";
import { loadCatalog } from "@waifucave/clover-provider-catalog";

const catalog = loadCatalog();
const compiled = (key: string): WinterModelDescriptor => {
  const row = catalog.models.find((m) => m.key === key);
  if (row === undefined) throw new Error(`fixture: no compiled catalog row ${key}`);
  return row;
};
const tool = (name: string) => ({ name, description: `${name} tool`, inputSchema: { type: "object" } });

/** One request that uses everything a coding session sends: thinking, a summary, effort, tools, caching, a mid-conversation change. */
const history: ProviderMessageLike[] = [
  { role: "user", content: "plan it" },
  { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "sig-1" }, { type: "text", text: "1. export" }] },
  { role: "system", content: [], outputConfig: { effort: "low" } },
  { role: "user", content: "go on" },
  { role: "system", content: [], toolChanges: { remove: ["B"], add: [{ type: "definition", name: "D", description: "D tool", inputSchema: { type: "object" } }] } },
];
const request = (model: string, extra: Partial<TurnRequest> = {}): TurnRequest => ({
  model, messages: history, systemBlocks: [{ text: "You are a test.", cacheScope: "org" }], tools: [tool("A"), tool("B")], effort: "high", requestSummary: true, ...extra,
});

for (const line of ["opus", "sonnet"] as const) {
  for (const provider of ["anthropic", "console"] as const) {
    const id = `claude-${line}-5-6`;
    const row = compiled(`${provider}/${id}`);
    const before = compiled(`${provider}/claude-${line}-5-5`);

    describe(`${provider}/${id} on the Messages adapter`, () => {
      test("adaptive thinking with summaries, effort and the block-binding opt-in", () => {
        const body = buildRequestBody(request(id), row, {});
        expect(body["model"]).toBe(id);
        expect(body["thinking"]).toEqual({ type: "adaptive", display: "summarized", block_binding: { prefix_mismatch_behavior: "drop_block" } });
        expect(body["output_config"]).toEqual({ effort: "high" });
        expect(blockBindingBetaFor(body, row)).toBe("thinking-binding-controls-2026-08-01");
        expect(perMessageEffortBetaFor(body, row)).toBe("mid-conversation-output-config-2026-07-01");
        expect(toolChangesBetaFor(body, row)).toBe("inline-tools-2026-09-15");
      });

      test("the whole request is its 5.5 predecessor's, bar the model id", () => {
        const now = buildRequestBody(request(id), row, {});
        const then = buildRequestBody(request(`claude-${line}-5-5`), before, {});
        expect({ ...now, model: "" }).toEqual({ ...then, model: "" });
      });

      test("an empty thinking block goes back in its place with its signature", () => {
        const wire = buildRequestBody(request(id), row, {})["messages"] as Array<{ role: string; content: unknown[] }>;
        expect(wire[1]!.content[0]).toMatchObject({ type: "thinking", thinking: "", signature: "sig-1" });
      });

      test("what the model refuses is never sent: thinking off, a thinking budget, a forced tool", () => {
        const adaptive = { type: "adaptive", display: "summarized", block_binding: { prefix_mismatch_behavior: "drop_block" } };
        expect(buildRequestBody(request(id, { thinking: { type: "disabled" } }), row, {})["thinking"]).toEqual(adaptive);
        expect(buildRequestBody(request(id, { thinking: { type: "enabled", budgetTokens: 4000 } }), row, {})["thinking"]).toEqual(adaptive);
        expect(buildRequestBody(request(id, { toolChoice: { type: "any" } }), row, {})["tool_choice"]).toEqual({ type: "auto" });
        expect(buildRequestBody(request(id, { toolChoice: { type: "tool", name: "A" } }), row, {})["tool_choice"]).toEqual({ type: "auto" });
      });

      test("message threads take it, and prompt caching is laid out for it", () => {
        expect(MESSAGE_THREAD_MODELS.has(id)).toBe(true);
        expect(JSON.stringify(buildRequestBody(request(id), row, {}))).toContain('"cache_control"');
      });
    });
  }
}
