import { expect, test } from "bun:test";
import type { ProviderMessageLike } from "@waifucave/clover-provider-runtime";
import { checked } from "./history-check.test-support.ts";

for (const w of ["google", "vertex"] as const) {
  test(w + " carries only the first imported call in each active step with Google's transfer marker", async () => {
    const origin = { family: "openai", providerId: "openai", modelKey: "openai/fixture" };
    const round = (id: string): ProviderMessageLike[] => [
      { role: "assistant", origin, content: [{ type: "tool_use", id, name: "Read", input: {} }, { type: "tool_use", id: id + "b", name: "Write", input: {} }] },
      { role: "tool", content: [{ type: "tool_result", tool_use_id: id, content: "output" }, { type: "tool_result", tool_use_id: id + "b", content: "ok" }] },
    ];
    const messages: ProviderMessageLike[] = [
      { role: "user", content: "earlier" }, ...round("old"), { role: "assistant", content: "done" },
      { role: "user", content: "now" }, ...round("x"), ...round("y"),
      { role: "assistant", nativeState: { family: "google", continuationDomain: "current", items: [
        { kind: "function-call", partIndex: 0, signature: "native", callId: "z" },
      ] }, content: [{ type: "tool_use", id: "z", name: "Read", input: {} }] },
      { role: "tool", content: [{ type: "tool_result", tool_use_id: "z", content: "real" }] },
    ];
    const signatures = async (model: string) => {
      const body = await checked(w, { model, messages });
      return (body.contents as { parts: Record<string, unknown>[] }[]).flatMap((m) =>
        m.parts.filter((p) => p.functionCall).map((p) => p.thoughtSignature));
    };
    const marker = "context_engineering_is_the_way_to_go";
    expect(await signatures("gemini-3-fixture")).toEqual([undefined, undefined, marker, undefined, marker, undefined, "native"]);
    expect(await signatures("gemini-2.5-fixture")).toEqual([undefined, undefined, undefined, undefined, undefined, undefined, "native"]);
    expect(JSON.stringify(messages)).not.toContain(marker);
  });
}
