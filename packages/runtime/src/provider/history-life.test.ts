// Every engine generation, including summaries, is serialized by real adapters.
// Reopen the transcript and sidecar at the generation boundary while the live
// request is still in hand. No timers drive the transcript or its interrupts.
import { expect, test } from "bun:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHistoryRenderer, createRegistry, type ProviderEvent, type TurnRequest } from "@waifucave/clover-provider-runtime";
import { fixtureCatalog } from "@waifucave/clover-provider-runtime/testing";
import { type ProviderMessage, type ProviderRequest, type ProviderTurn, ProviderTurnError, runEngine } from "../engine.ts";
import { createInMemoryChannel, Queue } from "../protocol/channel.ts";
import { resolveEngineSession } from "../store/dialect.ts";
import { attachContinuationChain } from "../store/continuation-attach.ts";
import { buildRequestMessages } from "../context/request-layout.ts";
import { createCompactionController } from "../compaction/controller.ts";
import { isCompactionSummaryRequest } from "../compaction/summarizer.ts";
import { enqueueTaskNotification, renderShellNotification } from "../subagents/notification-queue.ts";
import { foldProviderStream } from "./bridge.ts";
import { checked, providerIds, wireNames, wires, type Wire } from "./history-check.test-support.ts";
import "./mock.ts";

const renderer = createHistoryRenderer(createRegistry(fixtureCatalog([], [])));
const model = (wire: Wire) => wire === "google" || wire === "vertex" ? "gemini-3-fixture" : "fixture";
const identity = (wire: Wire) => ({ providerId: providerIds[wire], modelKey: providerIds[wire] + "/" + model(wire), family: wires[wire].family, continuationDomain: "test-" + wire });

function request(w: Wire, input: ProviderRequest, history: ProviderMessage[]): TurnRequest {
  const messages = renderer.render(history, new Map(), { ...identity(w), readableState: "none", readsImages: w !== "local" });
  const { sink: _sink, signal: _signal, effort, thinking, messageCacheTtl, promptCacheOption, toolChoice, ...fields } = input;
  return {
    ...fields, model: model(w), messages,
    ...(effort !== undefined ? { effort } : {}), ...(thinking !== undefined ? { thinking } : {}),
    ...(messageCacheTtl ? { messageCacheTtl } : {}), ...(promptCacheOption ? { promptCacheOption } : {}), ...(toolChoice ? { toolChoice } : {}),
  };
}

type Step = "plain" | "single" | "parallel" | "stop-answer" | "stop-call" | "stop-batch" | "queue" | "notification" | "pause" | "long" | "overflow" | "/compact";

async function life(seed: number) {
  let state = seed;
  const choose = (n: number) => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) % n);
  const home = mkdtempSync(join(tmpdir(), "winter-history-"));
  const cwd = join(home, "work");
  let sessionId = "life-" + seed;
  let turn = 0, summaries = 0, checks = 0;
  let failure: unknown;
  const open = (w: Wire, resume: boolean, fork = false) => resolveEngineSession({
    config: { cwd, winterHome: home, sessionId: resume ? "fresh" : sessionId, model: identity(w).modelKey, contextWindowTokens: 10000,
      permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true, allowedTools: ["Glob"],
      ...(resume ? { resume: sessionId, forkSession: fork } : {}) },
    resolveWinterHome: () => home, env: {},
  });

  async function run(w: Wire, steps: Step[], fork = false) {
    const session = await open(w, turn > 0, fork);
    sessionId = session.config.sessionId;
    const { host, runtime } = createInMemoryChannel();
    const results = new Queue<string>();
    const next = results[Symbol.asyncIterator]();
    let step: Step = "plain", round = 0, interrupted = false;
    const interrupt = () => {
      interrupted = true;
      host.output.write({ type: "control_request", requestId: "i" + turn, subtype: "interrupt", payload: undefined });
    };
    const seen: string[] = [];
    async function inspect(input: ProviderRequest) {
      const summary = isCompactionSummaryRequest(input);
      const live = await checked(w, request(w, input, input.messages));
      seen.push(JSON.stringify(live));
      if (summary) return;
      const reopened = await open(w, true);
      await attachContinuationChain({ messages: reopened.initialMessages, store: reopened.store!, sessionId, warn: () => {}, newUuid: () => "warning" });
      const disk = buildRequestMessages(reopened.initialMessages);
      const fromDisk = await checked(w, request(w, input, disk));
      assert.equal(JSON.stringify(fromDisk), JSON.stringify(live));
      checks++;
      // Every ordered pair and back. Render the same snapshot independently
      // for each target: a switch cannot alter the next native replay.
      if (step === "parallel" && round === 1) {
        if (w !== "chat" && w !== "local") assert(JSON.stringify(live).includes("signature-" + w), "native replay on " + w);
        for (const other of wireNames) {
          const away = await checked(other, request(other, input, input.messages));
          assert.deepEqual(await checked(other, request(other, input, disk)), away);
          if (other !== w) assert(!JSON.stringify(away).includes("signature-" + w));
          assert.deepEqual(await checked(w, request(w, input, input.messages)), live);
        }
      }
    }
    const done = runEngine({
      config: session.config, input: runtime.input, output: runtime.output, store: session.store!, initialMessages: session.initialMessages,
      providerIdentity: identity(w),
      compactionController: createCompactionController({ retainedPairs: 2 }),
      tools: { async execute({ id }, opts) {
        if (step === "stop-batch" && id.endsWith("_1")) {
          const stop = new Promise<void>((ok) => opts!.signal!.addEventListener("abort", () => ok(), { once: true }));
          interrupt();
          await stop;
        }
        if (step === "queue") host.output.write({ type: "user", text: "also-check-" + turn });
        if (step === "notification") enqueueTaskNotification({ sessionId, value: renderShellNotification({ taskId: "background", status: "completed", summary: "job-finished" }) });
        if (id.endsWith("_0")) return { output: "", blocks: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } }] };
        return { output: "" };
      } },
      provider: { async generate(input): Promise<ProviderTurn> {
        // Engine failures become result frames. Preserve checker failures for
        // the test itself, including failed prefix attempts with a fallback.
        try { await inspect(input); } catch (error) { failure ??= error; throw error; }
        if (isCompactionSummaryRequest(input)) return { kind: "text", text: "summary-" + ++summaries };
        round++;
        if (step === "overflow" && round === 1) throw new ProviderTurnError("fixture overflow", { contextOverflow: true, status: 400 });
        if (step === "pause" && round === 1) return { kind: "text", text: "paused", stopReason: "pause_turn" };
        if (step === "stop-answer" || step === "stop-call") {
          async function* cut(): AsyncGenerator<ProviderEvent> {
            if (step === "stop-answer") yield { type: "text_delta", text: "partial" };
            else {
              yield { type: "tool_call_start", id: "partial", name: "Glob" };
              yield { type: "tool_call_delta", id: "partial", argumentsJsonDelta: '{"pattern":' };
            }
            const stop = new Promise<void>((ok) => input.signal!.addEventListener("abort", () => ok(), { once: true }));
            interrupt();
            await stop;
            throw new Error("aborted");
          }
          return foldProviderStream(cut(), input.sink, input.signal);
        }
        const count = step === "parallel" || step === "stop-batch" ? 3 + choose(3) : 1;
        if ((step === "long" && round <= 5) || (round === 1 && ["single", "parallel", "queue", "notification", "stop-batch"].includes(step))) {
          const calls = Array.from({ length: count }, (_, n) => ({ id: "t" + turn + "_" + round + "_" + n, name: "Glob", input: { pattern: "sample-" + choose(20) } }));
          const signature = "signature-" + w;
          const items = w === "google" || w === "vertex" ? [{ partIndex: 0, kind: "function-call", callId: calls[0]!.id, signature }]
            : w === "bedrock" ? [{ reasoningContent: { reasoningText: { text: "plan", signature } } }]
            : wires[w].protocol === "openai-responses" || w === "azure" ? [{ type: "reasoning", summary: [], encrypted_content: signature }] : [];
          return { kind: "tool_use", calls, usage: { inputTokens: step === "long" ? 9300 + round : 10, outputTokens: 1 },
            ...(w === "messages" ? { thinking: { blocks: [{ type: "thinking", thinking: "plan", signature }] } } : {}),
            ...(items.length ? { nativeState: { family: wires[w].family, continuationDomain: identity(w).continuationDomain, items } } : {}) };
        }
        return { kind: "text", text: "done-" + turn, usage: { inputTokens: 10, outputTokens: 1 } };
      } },
    });
    const reader = (async () => {
      for await (const f of host.input) {
        if (f.type !== "data") continue;
        const m = f.message as { type: string; subtype?: string };
        if (m.type === "result") results.write(m.subtype ?? "");
      }
      results.end();
    })();
    try {
      for (const s of steps) {
        step = s;
        turn++;
        round = 0;
        interrupted = false;
        const prior = summaries;
        host.output.write({ type: "user", text: s === "/compact" ? s : s + "-" + turn });
        const result = await next.next();
        if (failure) throw failure;
        assert(!result.done);
        if (s.startsWith("stop-")) assert(interrupted);
        else assert.equal(result.value, "success", s);
        if (s === "queue") assert(seen.at(-1)?.includes("also-check-" + turn));
        if (s === "notification") assert(seen.at(-1)?.includes("job-finished"));
        if (s === "long") assert(summaries >= prior + 2, "compact more than once in one turn");
        if (s === "/compact" || s === "overflow") assert(summaries > prior, s + " must compact");
        if (s === "pause") assert.equal(round, 2);
      }
    } finally {
      host.output.write({ type: "control_request", requestId: "end", subtype: "end_input", payload: undefined });
      await done;
      await reader;
    }
  }
  try {
    await run("messages", ["plain", "single", "parallel", "stop-answer", "stop-call", "stop-batch", "queue", "notification", "pause", "/compact", "plain"]);
    await run("responses", ["single", "parallel", "plain", "overflow", "long", "plain"], true);
    for (const w of wireNames.filter((w) => w !== "messages" && w !== "responses")) await run(w, ["parallel", "plain", choose(2) ? "single" : "plain", "/compact", "plain"]);
    await run("messages", ["plain", "parallel", "plain"]);
    expect(checks).toBeGreaterThan(70);
    expect(summaries).toBeGreaterThan(10);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

for (const seed of [0x125abd, 0x941fd4]) test("conversation, stops, compactions, fork and every wire pair, seed " + seed, () => life(seed), 30_000);
