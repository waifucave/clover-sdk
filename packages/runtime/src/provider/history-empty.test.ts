import { expect, test } from "bun:test";
import type { ProviderMessageLike } from "@waifucave/clover-provider-runtime";
import { checked, wireNames, wires } from "./history-check.test-support.ts";

for (const w of wireNames) {
  test(w + " an empty assistant entry between split results keeps both real outputs", async () => {
    const body = await checked(w, { model: "fixture", messages: [
      { role: "user", content: "begin" },
      { role: "assistant", content: [{ type: "tool_use", id: "x", name: "Read", input: {} }, { type: "tool_use", id: "y", name: "Write", input: {} }] },
      { role: "tool", content: [{ type: "tool_result", tool_use_id: "x", content: "first output" }] },
      { role: "assistant", content: [] },
      { role: "tool", content: [{ type: "tool_result", tool_use_id: "y", content: "second output" }] },
    ] });
    expect(JSON.stringify(body)).toContain("first output");
    expect(JSON.stringify(body)).toContain("second output");
    expect(JSON.stringify(body)).not.toContain("[interrupted]");
  });

  test(w + " omits empty text without losing an empty result or its picture", async () => {
    const messages: ProviderMessageLike[] = [
      { role: "user", content: [{ type: "text", text: "" }, { type: "text", text: "read" }] },
      { role: "assistant", content: [
        { type: "text", text: "" },
        { type: "tool_use", id: "x", name: "Read", input: {} },
        { type: "tool_use", id: "y", name: "Read", input: {} },
      ] },
      { role: "tool", content: [
        { type: "tool_result", tool_use_id: "x", content: "" },
        { type: "tool_result", tool_use_id: "y", content: [
          { type: "text", text: "" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } },
        ] },
      ] },
      { role: "assistant", content: "" },
      { role: "user", content: "follow up" },
    ];
    const body = await checked(w, { model: "fixture", messages });
    expect(JSON.stringify(body)).toContain("AA==");
    expect(JSON.stringify(body)).toContain("follow up");
  });

  if (wires[w].protocol === "openai-responses" || w === "azure") test(w + " keeps the reasoning of the completed answer only", async () => {
    const state = (id: string) => ({ family: "openai", continuationDomain: "test", items: [{ type: "reasoning", id, summary: [], encrypted_content: id }] });
    const body = await checked(w, { model: "fixture", messages: [
      { role: "user", content: "one" },
      { role: "assistant", content: "done", nativeState: state("rs_keep") },
      { role: "user", content: "two" },
      { role: "assistant", content: "", nativeState: state("rs_partial") },
      { role: "user", content: "continue" },
    ] });
    expect(JSON.stringify(body)).toContain("rs_keep");
    expect(JSON.stringify(body)).not.toContain("rs_partial");
  });
}
