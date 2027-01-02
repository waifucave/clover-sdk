// Where a `system` message that carries content stands in the Messages format, asserted on the request body: it "must
// immediately follow a `user` turn" and "must then end `messages` or be immediately followed by an `assistant` turn"
// (https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages). Judged over what is sent:
// a reply with nothing in it has no message of its own.
import { describe, expect, test } from "bun:test";
import { loadCatalog } from "@waifucave/clover-provider-catalog";
import type { ProviderMessageLike } from "../../types.ts";
import { buildRequestBody, toWireMessages, type WireMessage } from "./messages.ts";

const user = (content: string): ProviderMessageLike => ({ role: "user", content });
const reply = (content: string): ProviderMessageLike => ({ role: "assistant", content });
const note = (content: string): ProviderMessageLike => ({ role: "system", content });
const change = (name: string): ProviderMessageLike => ({ role: "system", content: [], toolChanges: { add: [{ type: "reference", name }], remove: [] } });
const effort = (level: string): ProviderMessageLike => ({ role: "system", content: [], outputConfig: { effort: level } });

/** `role: what it says`, one line a message. */
const shape = (messages: WireMessage[]): string[] =>
  messages.map((m) => `${m.role}: ${[...m.content.map((b) => (b["type"] === "text" ? String(b["text"]) : `+${String((b["tool"] as { name?: unknown }).name)}`)), ...(m.output_config !== undefined ? [`effort ${m.output_config.effort}`] : [])].join(" | ")}`);

const legal = (messages: WireMessage[]): boolean => messages.every((m, i) => {
  if (m.role !== "system" || m.content.length === 0) return true;
  let before = i - 1;
  while (messages[before]?.role === "system") before--;
  let after = i + 1;
  while (messages[after]?.role === "system") after++;
  return messages[before]?.role === "user" && messages[after]?.role !== "user";
});

describe("a system message with content on the Messages wire", () => {
  test("in a place it may take, it is sent there, next to others too", () => {
    const messages = [user("one"), note("N1"), change("A"), reply("r1"), user("two"), change("B"), note("N2")];
    expect(shape(toWireMessages(messages))).toEqual(["user: one", "system: N1", "system: +A", "assistant: r1", "user: two", "system: +B", "system: N2"]);
  });

  test("a note before an empty reply is user text in its place", () => {
    expect(shape(toWireMessages([user("one"), note("N"), reply(""), user("two")]))).toEqual(["user: one | N | two"]);
    expect(shape(toWireMessages([user("one"), note("N"), reply(""), user("two"), reply("r2"), user("three")]))).toEqual(["user: one | N | two", "assistant: r2", "user: three"]);
  });

  test("a tool change before an empty reply waits for the next reply, or the end, and keeps its order", () => {
    expect(shape(toWireMessages([user("one"), change("A"), reply(""), user("two")]))).toEqual(["user: one | two", "system: +A"]);
    expect(shape(toWireMessages([user("one"), change("A"), reply(""), user("two"), change("B"), reply("r2"), user("three")]))).toEqual(["user: one | two", "system: +A", "system: +B", "assistant: r2", "user: three"]);
  });

  test("an effort change keeps its place, and the message beside it follows the rule", () => {
    expect(shape(toWireMessages([effort("high"), user("one"), note("N"), reply(""), effort("low"), user("two")]))).toEqual(["system: effort high", "user: one | N", "system: effort low", "user: two"]);
  });

  test("a note after an empty user message, and one before anything else, is user text", () => {
    expect(shape(toWireMessages([user("one"), reply("r1"), user(""), note("N")]))).toEqual(["user: one", "assistant: r1", "user: N"]);
    expect(shape(toWireMessages([note("N"), user("one")]))).toEqual(["user: N | one"]);
  });

  test("whichever replies are empty: every place is a good one, nothing is lost, and what a reply has closed never moves", () => {
    let seed = 20270102;
    const draw = (n: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return Math.floor((seed / 2 ** 32) * n);
    };
    for (let round = 0; round < 300; round++) {
      const history: ProviderMessageLike[] = [user("start")];
      let closed: WireMessage[] = [];
      let words = 0;
      for (let turn = 0; turn < 8; turn++) {
        if (turn > 0) history.push(user(`w${++words}`));
        for (let n = draw(3); n > 0; n--) history.push(draw(2) === 0 ? note(`w${++words}`) : change(`w${++words}`));
        const spoken = draw(3) !== 0;
        // The turn's request ends on what the user's side said; then the reply joins the history.
        expect(JSON.stringify(toWireMessages(history).slice(0, closed.length))).toBe(JSON.stringify(closed));
        history.push(reply(spoken ? `w${++words}` : ""));
        const wire = toWireMessages([...history, user("next")]);
        expect(legal(wire)).toBe(true);
        for (let w = 1; w <= words; w++) expect(shape(wire).join("\n").match(new RegExp(`\\bw${w}\\b`, "g"))).toHaveLength(1);
        if (spoken) closed = wire.slice(0, -1);
      }
    }
  });

  test("the same on every provider whose Claude or other model takes one in this format", () => {
    const providers = new Map(loadCatalog().providers.map((p) => [p.id, p]));
    const rows = loadCatalog().models.filter((m) => m.midConversationSystem?.value === true && (m.upstreamId.includes("claude") || providers.get(m.providerId)?.protocols.includes("anthropic-messages")));
    expect([...new Set(rows.map((r) => r.providerId))].sort()).toEqual(["anthropic", "azure-anthropic", "bedrock", "console", "deepseek-anthropic", "openrouter", "vertex-anthropic"]);
    for (const row of rows) {
      const body = buildRequestBody({ model: row.upstreamId, messages: [user("one"), note("N"), reply(""), user("two")] }, row, {});
      expect(shape(body["messages"] as WireMessage[])).toEqual(["user: one | N | two"]);
    }
  });
});
