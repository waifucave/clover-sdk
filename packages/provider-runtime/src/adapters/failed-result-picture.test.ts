// A tool that showed a picture and then failed. Claude refuses a failed result that holds anything but text, and with it the
// whole conversation, on that turn and every later one.
import { describe, expect, test } from "bun:test";
import { buildRequestBody } from "./anthropic/messages.ts";
import { buildConverseBody } from "./bedrock/converse.ts";
import type { ProviderMessageLike } from "../types.ts";

const picture = { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } } as const;
const call = (...ids: string[]): ProviderMessageLike => ({ role: "assistant", content: ids.map((id) => ({ type: "tool_use" as const, id, name: "js", input: {} })) });
const result = (id: string, content: unknown, failed: boolean) => ({ type: "tool_result", tool_use_id: id, content, ...(failed ? { is_error: true } : {}) });
const talk = (...results: unknown[]): ProviderMessageLike[] => [
  { role: "user", content: "Look at it" }, call(...results.map((r) => (r as { tool_use_id: string }).tool_use_id)),
  { role: "tool", content: results } as unknown as ProviderMessageLike, { role: "user", content: "And now?" },
];
type Block = Record<string, unknown>;
const turn = (messages: ProviderMessageLike[]) => (buildRequestBody({ model: "claude-opus-5-5", messages }, undefined, {})["messages"] as { role: string; content: Block[] }[])[2]!;
/** Without the cache marks, which are another matter. */
const plain = (blocks: Block[]) => blocks.map(({ cache_control: _, ...b }) => b);

describe("a failed tool result with a picture", () => {
  test("Messages: the result keeps its words and its mark, the picture follows it", () => {
    const words = [{ type: "text", text: "Saved." }, picture, { type: "text", text: "Then the window closed." }];
    const { role, content } = turn(talk(result("a", words, true)));
    expect(role).toBe("user");
    expect(plain(content)).toEqual([
      { type: "tool_result", tool_use_id: "a", content: [words[0], words[2]], is_error: true } as Block,
      { type: "text", text: "What the failed tool call a had returned:" }, picture as unknown as Block, { type: "text", text: "And now?" },
    ]);
  });

  test("Messages: beside another result, both results come first; one that worked keeps its picture", () => {
    const { content } = turn(talk(result("a", [picture], true), result("b", [picture], false)));
    expect(content.map((b) => b["type"])).toEqual(["tool_result", "tool_result", "text", "image", "text"]);
    expect(content[0]!["content"]).toBe("The tool call failed. What it had returned follows.");
    expect(content[1]).toMatchObject({ tool_use_id: "b", content: [picture] });
    expect(content[1]).not.toHaveProperty("is_error");
  });

  test("Messages: a failure in words alone goes as before", () => {
    expect(plain(turn(talk(result("a", "No such file", true))).content)[0]).toEqual({ type: "tool_result", tool_use_id: "a", content: "No such file", is_error: true });
    const words = [{ type: "text", text: "No such file" }];
    expect(plain(turn(talk(result("a", words, true))).content)[0]).toEqual({ type: "tool_result", tool_use_id: "a", content: words, is_error: true });
  });

  test("Bedrock: the same", () => {
    const body = buildConverseBody({ model: "claude", messages: talk(result("a", [{ type: "text", text: "Saved." }, picture], true)) }, undefined, undefined) as { messages: { content: Record<string, any>[] }[] };
    const [failed, ...rest] = body.messages[2]!.content;
    expect(failed!["toolResult"].status).toBe("error");
    expect((failed!["toolResult"].content as Block[]).every((b) => "text" in b)).toBe(true);
    expect(rest.some((b) => "image" in b)).toBe(true);
  });
});
