// Groq answers `tool_use_failed` when the model wrote a tool call it could not read: "Groq API returns a 400 error",
// and its page advises another try with the temperature adjusted
// (https://console.groq.com/docs/tool-use/local-tool-calling).
import { afterEach, describe, expect, test } from "bun:test";
import { loadCatalog } from "@waifucave/clover-provider-catalog";
import { createShippedAdapters } from "../index.ts";
import { collect, soleError, testContext } from "./testing.ts";

const chat = createShippedAdapters(loadCatalog()).find((a) => a.id === "winter.openai-chat-completions")!;
const FAILED = { error: { message: "Failed to call a function. Please adjust your prompt. See 'failed_generation' for more details.", type: "invalid_request_error", code: "tool_use_failed", failed_generation: "<function=Read{}" } };
const SENTENCE = "The model wrote a tool call that Groq could not read, twice. Send the message again, or switch to another model.";
const SHOWN_SENTENCE = "The model wrote a tool call that Groq could not read. Send the message again, or switch to another model.";

const frame = (body: unknown) => `data: ${JSON.stringify(body)}\n\n`;
const chunk = (delta: unknown, finish: string | null = null) => frame({ choices: [{ index: 0, delta, finish_reason: finish }] });
const stream = (...frames: string[]) => () => new Response(frames.join(""), { headers: { "content-type": "text/event-stream" } });
const answered = stream(chunk({ content: "ok" }, "stop"), "data: [DONE]\n\n");
const refused = () => Response.json(FAILED, { status: 400 });

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});

async function turn(providerId: string, ...replies: Array<() => Response>) {
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return replies[Math.min(bodies.length - 1, replies.length - 1)]!();
  }) as unknown as typeof fetch;
  const events = await collect(chat.streamTurn({ model: "openai/gpt-oss-120b", messages: [{ role: "user", content: "read it" }] }, testContext({ providerId })));
  return { bodies, events };
}

describe("a tool call Groq could not read", () => {
  test("is asked for once more, more soberly", async () => {
    const { bodies, events } = await turn("groq", refused, answered);
    expect(events.filter((e) => e.type === "retry")).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: "done" });
    expect([bodies[0]!["temperature"], bodies[1]!["temperature"]]).toEqual([undefined, 0.2]);
  });

  test("the same when it comes inside the stream, before anything of the answer", async () => {
    const { bodies, events } = await turn("groq", stream(chunk({ role: "assistant", content: "" }), frame(FAILED)), answered);
    expect(bodies).toHaveLength(2);
    expect(events.filter((e) => e.type === "message_start")).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: "done" });
  });

  test("twice in a row ends the turn, saying what to do", async () => {
    const { bodies, events } = await turn("groq", refused);
    expect(bodies).toHaveLength(2);
    expect(soleError(events).error).toMatchObject({ retryable: false, providerCode: "tool_use_failed", message: SENTENCE });
  });

  test("after part of the answer was shown it is not asked again", async () => {
    const { bodies, events } = await turn("groq", stream(chunk({ content: "Reading" }), frame(FAILED)), answered);
    expect(bodies).toHaveLength(1);
    expect(soleError(events).error).toMatchObject({ message: SHOWN_SENTENCE });
  });

  test("another host's refusal stays its own", async () => {
    const { bodies, events } = await turn("together", refused, answered);
    expect(bodies).toHaveLength(1);
    expect(soleError(events).error.message).toContain("Failed to call a function");
  });
});
