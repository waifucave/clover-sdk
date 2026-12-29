// Meta's Model API in its Anthropic dialect (`meta-anthropic`): what its Messages reference takes and refuses
// (https://dev.meta.ai/docs/protocols/messages and https://dev.meta.ai/docs/api-reference/messages/create-message).
// Run against the COMPILED catalog, so a row that lost one of these facts fails here.
import { describe, expect, test } from "bun:test";
import { buildRequestBody } from "./messages.ts";
import type { TurnRequest } from "../../types.ts";
import { loadCatalog } from "@waifucave/clover-provider-catalog";

const rows = loadCatalog().models.filter((m) => m.providerId === "meta-anthropic");
const request = (model: string, extra: Partial<TurnRequest> = {}): TurnRequest => ({
  model, messages: [{ role: "user", content: "hello" }], systemBlocks: [{ text: "You are a test.", cacheScope: "org" }], tools: [{ name: "A", description: "A tool", inputSchema: { type: "object" } }], ...extra,
});

describe("a meta-anthropic request", () => {
  for (const row of rows) {
    const body = (extra: Partial<TurnRequest> = {}) => buildRequestBody(request(row.upstreamId, extra), row, {});

    test(`${row.upstreamId}: a chosen effort goes in \`output_config.effort\` with adaptive thinking, and a summary is asked for`, () => {
      const sent = body({ effort: "xhigh", requestSummary: true });
      expect(sent["output_config"]).toEqual({ effort: "xhigh" });
      expect(sent["thinking"]).toEqual({ type: "adaptive", display: "summarized" });
    });

    test(`${row.upstreamId}: thinking off and a named tool, both refused there, are not sent`, () => {
      const sent = body({ thinking: { type: "disabled" }, toolChoice: { type: "tool", name: "A" } });
      expect(sent).not.toHaveProperty("thinking");
      expect(sent["tool_choice"]).toEqual({ type: "auto" });
      expect(body({ toolChoice: { type: "any" } })["tool_choice"]).toEqual({ type: "any" });
    });

    test(`${row.upstreamId}: an answer has room after the thinking where no cap was asked for`, () => {
      expect(body()["max_tokens"]).toBe(64_000);
    });

    test(`${row.upstreamId}: a longer cache life, which it doesn't have, is not asked for`, () => {
      const sent = JSON.stringify(buildRequestBody({ ...request(row.upstreamId), cacheTtl: "1h", messageCacheTtl: { rolling: "1h" } }, row, {}));
      expect(sent).toContain('"cache_control":{"type":"ephemeral"}');
      expect(sent).not.toContain('"ttl"');
    });
  }
});
