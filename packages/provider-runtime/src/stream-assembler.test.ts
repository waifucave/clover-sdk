// 0.0.56 (W8): the stream assembler as a HOST uses it -- events in, one turn and one assistant message out.
// The engine's own use of the same code is covered by the runtime's bridge tests, which still pass
// unchanged against this module.
import { describe, expect, test } from "bun:test";
import { createFakeProviderAdapter, fakeErrorTurn, fakeTextTurn, fakeToolCallTurn } from "./fake-adapter.ts";
import { ProviderStreamError, assembledToMessage, foldProviderStream, stampNativeState, type AssembledTurn, type AssemblerStreamEvent } from "./stream-assembler.ts";
import type { MessageOrigin, ProviderEvent } from "./types.ts";

async function* events(list: readonly ProviderEvent[]): AsyncGenerator<ProviderEvent> {
  for (const e of list) yield e;
}

const ANTHROPIC: MessageOrigin = { providerId: "anthropic", modelKey: "anthropic/claude-haiku-5-5", family: "anthropic", continuationDomain: "anthropic/claude-haiku-5-5" };
const OPENROUTER: MessageOrigin = { providerId: "openrouter", modelKey: "openrouter/anthropic/claude-sonnet-5.5", family: "openai" };

describe("foldProviderStream (provider-runtime)", () => {
  test("repeated message starts produce one frame and a changed response id cannot join two answers", async () => {
    const start = { type: "message_start", id: "a", model: "fixture" } as const;
    const delta = { type: "text_delta", text: "ha" } as const;
    const done = { type: "done", stopReason: "end_turn" } as const;
    const raw: AssemblerStreamEvent[] = [];
    const turn = await foldProviderStream(events([start, delta, start, delta, done]), {
      sink: { onStreamEvent: (e) => raw.push(e) },
    });
    expect(turn).toMatchObject({ text: "haha", responseId: "a" });
    expect(raw.filter((e) => e.type === "message_start")).toHaveLength(1);
    await expect(foldProviderStream(events([start, delta, { ...start, id: "b" }, delta, done])))
      .rejects.toMatchObject({ committed: true, error: { retryable: false } });
  });

  test("the provider has the request: said once, before the answer, and it is no part of the answer", async () => {
    const order: string[] = [];
    const sink = { onRequestSent: () => order.push("sent"), onStreamEvent: (e: AssemblerStreamEvent) => order.push(e.type), onRetry: () => order.push("retry") };
    const retry = { type: "retry", attempt: 1, maxRetries: 1, retryDelayMs: 0, error: "overloaded" } as const;
    const turn = await foldProviderStream(events([{ type: "request_sent" }, retry, { type: "request_sent" }, { type: "message_start" }, { type: "text_delta", text: "ha" }, { type: "done", stopReason: "end_turn" }]), { sink });
    expect(turn).toMatchObject({ text: "ha" });
    expect(order.slice(0, 3)).toEqual(["sent", "retry", "message_start"]);
    expect(order.filter((o) => o === "sent")).toHaveLength(1);
    // A failure right after it can still be retried, or go to a fallback.
    await expect(foldProviderStream(events([{ type: "request_sent" }, { type: "error", error: { code: "server", message: "busy", retryable: true } }])))
      .rejects.toMatchObject({ committed: false });
  });

  test("an adapter that doesn't say it is read by its first event; a request that got no answer is never said", async () => {
    let sent = 0;
    const sink = { onRequestSent: () => { sent++; } };
    await foldProviderStream(events([{ type: "message_start" }, { type: "text_delta", text: "ha" }, { type: "done", stopReason: "end_turn" }]), { sink });
    expect(sent).toBe(1);
    const gone = { type: "retry", attempt: 1, maxRetries: 1, retryDelayMs: 0, error: "server_error" } as const;
    await expect(foldProviderStream(events([gone, { type: "error", error: { code: "network", message: "no connection", retryable: true } }]), { sink })).rejects.toBeDefined();
    expect(sent).toBe(1);
  });

  test("a nested error cannot undo output already shown by the outer stream", async () => {
    const failure = new ProviderStreamError({ code: "server", message: "busy", retryable: true }, false);
    async function* nested(): AsyncIterable<ProviderEvent> {
      yield { type: "text_delta", text: "partial" };
      throw failure;
    }
    await expect(foldProviderStream(nested())).rejects.toMatchObject({ committed: true, error: failure.error });
    expect(failure.committed).toBe(false);
  });

  test("Stop releases a silent read and late text and calls never reach the host", async () => {
    const controller = new AbortController();
    const seen: string[] = [];
    let reading!: () => void, release!: () => void;
    const started = new Promise<void>((resolve) => { reading = resolve; });
    const resume = new Promise<void>((resolve) => { release = resolve; });
    async function* stalled(): AsyncGenerator<ProviderEvent> {
      yield { type: "text_delta", text: "first" };
      reading();
      await resume;
      yield { type: "text_delta", text: "late" };
      yield* fakeToolCallTurn([{ id: "late", name: "lookup", input: {} }]);
    }
    const result = foldProviderStream(stalled(), { signal: controller.signal, sink: { onTextDelta: (s) => seen.push(s) } })
      .catch((err: unknown) => err);
    await started;
    controller.abort();
    const atStop = await Promise.race([result, new Promise((resolve) => setTimeout(() => resolve("still waiting"), 0))]);
    release();
    await result;
    expect(seen).toEqual(["first"]);
    expect(atStop).toMatchObject({ committed: true, error: { code: "aborted", retryable: false } });
  });

  test("repeated tool boundaries keep the original arguments and one live block", async () => {
    const raw: AssemblerStreamEvent[] = [];
    const start = { type: "tool_call_start", id: "a", name: "lookup" } as const;
    const end = { type: "tool_call_end", id: "a" } as const;
    const turn = await foldProviderStream(events([
      start, { type: "tool_call_delta", id: "a", argumentsJsonDelta: '{"q":' },
      start, { type: "tool_call_delta", id: "a", argumentsJsonDelta: '"雪"}' },
      end, end, { type: "done", stopReason: "tool_use" },
    ]), { sink: { onStreamEvent: (e) => raw.push(e) } });
    expect(turn).toMatchObject({ calls: [{ id: "a", name: "lookup", input: { q: "雪" } }] });
    expect(raw.filter((e) => e.type === "content_block_start")).toHaveLength(1);
    expect(raw.filter((e) => e.type === "content_block_stop")).toHaveLength(1);
  });

  test("out-of-order arguments and conflicting names cannot produce a different runnable call", async () => {
    const start = { type: "tool_call_start", id: "a", name: "lookup" } as const;
    const end = { type: "tool_call_end", id: "a" } as const;
    const delta = { type: "tool_call_delta", id: "a", argumentsJsonDelta: "{}" } as const;
    const bad: ProviderEvent[][] = [
      [delta, start, end], [end, start, delta], [start, end, delta],
      [start, { ...start, name: "other" }, end], [start, end, start, end],
    ];
    for (const sequence of bad) {
      await expect(foldProviderStream(events([...sequence, { type: "done", stopReason: "tool_use" }])))
        .rejects.toMatchObject({ committed: true, error: { retryable: false } });
    }
  });

  test("a refusal ends the stream even if a second stop and a call follow it", async () => {
    const raw: AssemblerStreamEvent[] = [];
    const turn = await foldProviderStream(events([
      { type: "text_delta", text: "Declined" },
      { type: "done", stopReason: "refusal" },
      ...fakeToolCallTurn([{ id: "late", name: "lookup", input: {} }]),
    ]), { sink: { onStreamEvent: (e) => raw.push(e) } });
    expect(turn).toMatchObject({ kind: "text", text: "Declined", stopReason: "refusal" });
    expect(raw.filter((e) => e.type === "message_stop")).toHaveLength(1);
    expect(raw.at(-1)?.type).toBe("message_stop");
  });

  test("a stream ending without a stop never returns a partial answer or a runnable call", async () => {
    const cuts: ProviderEvent[][] = [
      [],
      [{ type: "text_delta", text: "half" }],
      [{ type: "thinking_summary_delta", text: "planning" }],
      [{ type: "tool_call_start", id: "a", name: "lookup" }, { type: "tool_call_delta", id: "a", argumentsJsonDelta: '{"q":' }],
      fakeToolCallTurn([{ id: "a", name: "lookup", input: {} }]).slice(0, -1),
    ];
    for (const cut of cuts) {
      const summaries: string[] = [];
      await expect(foldProviderStream(events(cut), { sink: { onReasoningSummary: (s) => summaries.push(s) } }))
        .rejects.toMatchObject({ committed: cut.length > 0, error: { code: "network", retryable: cut.length === 0 } });
      expect(summaries).toEqual([]);
    }
  });

  test("a text turn: the text, usage with the provider's reported cost, the stop reason and the response id", async () => {
    const turn = await foldProviderStream(events(fakeTextTurn(["Hel", "lo"], { id: "resp-1", usage: { inputTokens: 10, outputTokens: 2, reportedCostUsd: 0.0004 } })));
    expect(turn).toEqual({
      kind: "text",
      text: "Hello",
      usage: { inputTokens: 10, outputTokens: 2, reportedCostUsd: 0.0004 },
      stopReason: "end_turn",
      content: [{ type: "text", text: "Hello" }],
      responseId: "resp-1",
    });
  });

  test("the streaming sink: onTextDelta sees exactly the answer's deltas, in order; onStreamEvent sees the block stream", async () => {
    const deltas: string[] = [];
    const raw: AssemblerStreamEvent[] = [];
    await foldProviderStream(events(fakeTextTurn(["a", "b", "c"])), { sink: { onTextDelta: (t) => deltas.push(t), onStreamEvent: (e) => raw.push(e) } });
    expect(deltas).toEqual(["a", "b", "c"]);
    expect(raw.map((e) => e.type)).toEqual(["message_start", "content_block_start", "content_block_delta", "content_block_delta", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
  });

  test("a request's end says the tokens its model wrote, where the provider said so; a turn without a count says none", async () => {
    const end = async (turn: ProviderEvent[]) => {
      const raw: AssemblerStreamEvent[] = [];
      await foldProviderStream(events(turn), { sink: { onStreamEvent: (e) => raw.push(e) } });
      return raw.find((e) => e.type === "message_delta");
    };
    expect(await end(fakeTextTurn("ok", { usage: { inputTokens: 10, outputTokens: 42 } }))).toEqual({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 42 } });
    expect(await end([{ type: "message_start" }, { type: "text_delta", text: "ok" }, { type: "done", stopReason: "end_turn" }])).toEqual({ type: "message_delta", delta: { stop_reason: "end_turn" } });
  });

  test("a throwing sink ends the turn (a host stopping early); a throwing progress observer does not", async () => {
    const stopped = (await foldProviderStream(events(fakeTextTurn("ok")), { sink: { onTextDelta: () => { throw new Error("client went away"); } } }).catch((e: unknown) => e)) as ProviderStreamError;
    expect(stopped).toBeInstanceOf(ProviderStreamError);
    expect(stopped.committed).toBe(true);
    const turn = await foldProviderStream(events([{ type: "reasoning_progress", block: "b", phase: "delta", kind: "exposed", text: "t" }, ...fakeTextTurn("ok")]), { sink: { onReasoningProgress: () => { throw new Error("observer down"); } } });
    expect(turn.kind === "text" && turn.text).toBe("ok");
  });

  test("text, reasoning blocks and calls keep their STREAM ORDER; arguments are parsed once", async () => {
    const turn = await foldProviderStream(
      events([
        { type: "message_start" },
        { type: "native_thinking_block", block: { type: "thinking", thinking: "plan", signature: "sig-1" } },
        { type: "text_delta", text: "Looking." },
        { type: "native_thinking_block", block: { type: "redacted_thinking", data: "opaque" } },
        { type: "tool_call_start", id: "c1", name: "read" },
        { type: "tool_call_delta", id: "c1", argumentsJsonDelta: '{"pa' },
        { type: "tool_call_delta", id: "c1", argumentsJsonDelta: 'th":"a"}' },
        { type: "tool_call_end", id: "c1" },
        { type: "native_state", items: [{ opaque: true }] },
        { type: "done", stopReason: "tool_use" },
      ]),
    );
    expect(turn.kind).toBe("tool_use");
    expect(turn.content).toEqual([
      { type: "thinking", thinking: "plan", signature: "sig-1" },
      { type: "text", text: "Looking." },
      { type: "redacted_thinking", data: "opaque" },
      { type: "tool_use", id: "c1", name: "read", input: { path: "a" } },
    ]);
    expect(turn.nativeState).toEqual({ family: "", continuationDomain: "", items: [{ opaque: true }] });
  });

  test("an error EVENT after output is committed; an overflow before any output is not", async () => {
    const committed = foldProviderStream(events([{ type: "message_start" }, { type: "text_delta", text: "x" }, ...fakeErrorTurn({ code: "server", message: "boom", retryable: true })]));
    await expect(committed).rejects.toBeInstanceOf(ProviderStreamError);
    await committed.catch((err: ProviderStreamError) => {
      expect(err.committed).toBe(true);
      expect(err.error.code).toBe("server");
    });
    const overflow = await foldProviderStream(events([{ type: "message_start" }, ...fakeErrorTurn({ code: "bad_request", message: "prompt is too long", retryable: false, contextOverflow: true })])).catch((e: ProviderStreamError) => e);
    expect(overflow).toBeInstanceOf(ProviderStreamError);
    expect((overflow as ProviderStreamError).committed).toBe(false);
    expect((overflow as ProviderStreamError).error.contextOverflow).toBe(true);
  });

  test("a THROW is normalized, its message bounded, the original never attached", async () => {
    async function* throwing(): AsyncGenerator<ProviderEvent> {
      yield { type: "message_start" };
      throw new Error(`${"x".repeat(1000)} secret-body`);
    }
    const err = (await foldProviderStream(throwing()).catch((e: unknown) => e)) as ProviderStreamError;
    expect(err).toBeInstanceOf(ProviderStreamError);
    expect(err.committed).toBe(true);
    expect(err.error.code).toBe("network");
    expect(err.message).not.toContain("secret-body");
    expect((err as Error & { cause?: unknown }).cause).toBeUndefined();
  });

  test("a host's own error mapping replaces the default", async () => {
    const err = await foldProviderStream(events(fakeErrorTurn({ code: "rate_limit", message: "slow down", retryable: true })), { errors: { fromEvent: (e, c) => ({ mine: e.code, c }), fromThrown: (e) => e } }).catch((e: unknown) => e);
    expect(err).toEqual({ mine: "rate_limit", c: false });
  });
});

describe("assembledToMessage / stampNativeState", () => {
  test("Anthropic family: the stream order, the origin, and native state stamped with the domain", async () => {
    const turn = await foldProviderStream(
      events([
        { type: "native_thinking_block", block: { type: "thinking", thinking: "t", signature: "s" } },
        { type: "text_delta", text: "hi" },
        { type: "native_state", items: [1] },
        { type: "done", stopReason: "end_turn" },
      ]),
    );
    expect(assembledToMessage(turn, ANTHROPIC)).toEqual({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "t", signature: "s" },
        { type: "text", text: "hi" },
      ],
      origin: ANTHROPIC,
      nativeState: { family: "anthropic", continuationDomain: "anthropic/claude-haiku-5-5", items: [1] },
    });
  });

  test("any other family: per-kind assembly (text, then calls), and a row with no domain stamps its model key", async () => {
    const turn = await foldProviderStream(events([...fakeToolCallTurn([{ id: "c1", name: "lookup", input: { q: 1 } }], { text: "Checking." }).slice(0, -1), { type: "native_state", items: ["d"] }, { type: "done", stopReason: "tool_use" }]));
    const message = assembledToMessage(turn, OPENROUTER);
    expect(message.content).toEqual([
      { type: "text", text: "Checking." },
      { type: "tool_use", id: "c1", name: "lookup", input: { q: 1 } },
    ]);
    expect(message.nativeState).toEqual({ family: "openai", continuationDomain: "openrouter/anthropic/claude-sonnet-5.5", items: ["d"] });
  });

  test("a text-only turn with no reasoning blocks is a plain string, as in the engine's history", async () => {
    const turn = await foldProviderStream(events(fakeTextTurn("plain")));
    expect(assembledToMessage(turn, OPENROUTER).content).toBe("plain");
  });

  test("stamping never fabricates state", () => {
    const turn: AssembledTurn = { kind: "text", text: "x" };
    expect(stampNativeState(turn, ANTHROPIC)).toBe(turn);
  });
});

describe("createFakeProviderAdapter (Node-usable)", () => {
  test("plays scripted turns in order and records each request", async () => {
    const adapter = createFakeProviderAdapter({ turns: [fakeToolCallTurn([{ id: "c1", name: "t", input: {} }]), (req) => fakeTextTurn(`saw ${req.messages.length}`)] });
    const first = await foldProviderStream(adapter.streamTurn({ model: "m", messages: [{ role: "user", content: "go" }] }, {} as never));
    expect(first.kind).toBe("tool_use");
    const second = await foldProviderStream(adapter.streamTurn({ model: "m", messages: [{ role: "user", content: "go" }, assembledToMessage(first, OPENROUTER)] }, {} as never));
    expect(second.kind === "text" && second.text).toBe("saw 2");
    expect(adapter.requests).toHaveLength(2);
    expect(adapter.played).toBe(2);
  });

  test("past the script: a typed bad_request; an aborted signal: a typed aborted error", async () => {
    const adapter = createFakeProviderAdapter({ turns: [fakeTextTurn(["a", "b"])], eventDelayMs: 5 });
    const controller = new AbortController();
    const pending = foldProviderStream(adapter.streamTurn({ model: "m", messages: [], signal: controller.signal }, {} as never), { signal: controller.signal });
    controller.abort();
    const aborted = (await pending.catch((e: unknown) => e)) as ProviderStreamError;
    expect(aborted.error.code).toBe("aborted");
    const past = (await foldProviderStream(adapter.streamTurn({ model: "m", messages: [] }, {} as never)).catch((e: unknown) => e)) as ProviderStreamError;
    expect(past.error.code).toBe("bad_request");
  });
});
