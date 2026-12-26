// Phase 5 Task 7 (Lane K, R5-4 / WS-11 §7): "the condensed summary and compact boundary are
// persisted in the transcript dialect so RESUME WORKS ACROSS COMPACTION."
//
// This fixture EXERCISES T3's boundary persistence and rebuild -- it does not re-implement them.
// `recordCompactBoundary` (store/dialect.ts) and `rebuildProviderMessages` (store/resume.ts) are
// spine and already correct; what has never been proven is that they agree with a REAL controller's
// retention. The seam contract test drives that path with a hand-written `CompactBoundaryRecord`;
// here the record comes from a live `runEngine` turn with the real controller, so the one thing this
// catches that nothing else can is a MISALIGNMENT between `retained.length` (messages) and the
// "last N conversational entries" the writer names by uuid.
import { test, expect, describe } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeConfig, WinterFrame, ProtocolSdkMessage as SdkMessage } from "@waifucave/clover-agent-sdk";
import { WinterCompatibilitySessionStore, compatibilityKeys } from "@waifucave/clover-agent-sdk";
import { createInMemoryChannel } from "../protocol/channel.ts";
import { runEngine, type Provider, type ProviderTurn } from "../engine.ts";
import { isCompactionSummaryRequest as isSummaryRequest, transcriptNote } from "./summarizer.ts";
import { stubExecutor } from "../provider/mock.ts";
import { resolveEngineSession, CLAUDE_COMPACT_SUMMARY_PREAMBLE } from "../store/dialect.ts";
import { rebuildProviderMessages, type DialectEntry } from "../store/resume.ts";
import { createCompactionController } from "./controller.ts";
import type { CompactionController, CompactionInput, CompactionResult } from "./seam.ts";



async function drain(source: AsyncIterable<WinterFrame>): Promise<WinterFrame[]> {
  const out: WinterFrame[] = [];
  for await (const f of source) out.push(f);
  return out;
}

function dataMessages(frames: WinterFrame[]): SdkMessage[] {
  return frames.filter((f) => f.type === "data").map((f) => (f as { message: SdkMessage }).message);
}

/** Wraps the REAL controller so the fixture can see exactly what it decided to retain. */
function spyOn(controller: CompactionController, results: CompactionResult[]): CompactionController {
  return {
    shouldCompact: (a) => controller.shouldCompact(a),
    async compact(input: CompactionInput): Promise<CompactionResult> {
      const result = await controller.compact(input);
      results.push(result);
      return result;
    },
  };
}

/**
 * Reports enough usage to sit over 0.92 x 1000 from the first generation onward. The SUMMARIZER
 * runs on this same object (R5-4: the session's own provider, never a second one), so it is
 * answered separately -- a fixture that let the summarizer consume a scripted conversational reply
 * would silently shift every later assertion by one.
 */
function overThresholdProvider(replies: string[], summary = "THE COMPACTED SUMMARY"): Provider {
  let i = 0;
  return {
    async generate(input): Promise<ProviderTurn> {
      if (isSummaryRequest(input)) return { kind: "text", text: summary };
      const text = replies[Math.min(i++, replies.length - 1)] ?? "reply";
      return { kind: "text", text, usage: { inputTokens: 950, outputTokens: 0 } };
    },
  };
}

describe("compaction -- resume across a compaction (R5-4 / WS-11 §7)", () => {
  test("a LIVE compaction's retention and the RESUMED session's rebuilt history are the same conversation", async () => {
    const home = mkdtempSync(join(tmpdir(), "winter-lane-k-resume-"));
    try {
      const cwd = join(home, "work");
      const sessionId = "sess-lane-k-resume";
      const config: RuntimeConfig = { sessionId, cwd, model: "sonnet", winterHome: home, contextWindowTokens: 1000 };
      const resolved = await resolveEngineSession({ config, resolveWinterHome: () => home, env: {} });

      const results: CompactionResult[] = [];
      // retainedPairs: 1 -- the whole point is that the boundary preserves EXACTLY what the
      // controller retained, whatever that number is.
      const controller = spyOn(createCompactionController({ retainedPairs: 1 }), results);

      const { host, runtime } = createInMemoryChannel();
      const done = runEngine({
        config: resolved.config,
        input: runtime.input,
        output: runtime.output,
        provider: overThresholdProvider(["reply one", "reply two", "reply three"]),
        tools: stubExecutor,
        ...(resolved.store !== undefined ? { store: resolved.store } : {}),
        compactionController: controller,
      });
      host.output.write({ type: "user", text: "turn one" });
      host.output.write({ type: "user", text: "turn two" });
      host.output.write({ type: "user", text: "turn three" });
      host.output.write({ type: "control_request", requestId: "r", subtype: "end_input", payload: undefined });
      const frames = await drain(host.input);
      await done;

      // --- the live half -------------------------------------------------------------------------
      // Turn 1's check sees a zero reading; turn 2's sees 950 (>= 0.92 x 1000) and compacts; turn 3's
      // sees the SAME 950 and is suppressed by the engine's own no-movement guard.
      expect(results).toHaveLength(1);
      const live = results[0]!;
      expect(live.preTokens).toBe(950);
      expect(live.retained.map((m) => m.content)).toEqual(["turn two"]);
      expect(dataMessages(frames).filter((m) => (m as { subtype?: string }).subtype === "compact_boundary")).toHaveLength(1);

      // --- the durable half ----------------------------------------------------------------------
      // Phase 10b Lane S, fix round 1 (LOAD-BEARING, controller ruling): the on-disk entry is
      // Claude's own native shape, and it NOW names `compactMetadata.preservedMessages` too -- the
      // alignment this fixture exists for (retained.length == the durable entry's own preserved-uuid
      // count) is restored, on the new shape.
      const store = new WinterCompatibilitySessionStore({ winterHome: home });
      const raw = (await store.load({ projectKey: compatibilityKeys(cwd).transcriptProjectKey, sessionId })) ?? [];
      const boundary = raw.find((e) => e.type === "system" && (e as { subtype?: string }).subtype === "compact_boundary") as unknown as
        | { compactMetadata: { preTokens: number; trigger: string; preservedMessages?: { anchorUuid: string; uuids: string[] } } }
        | undefined;
      expect(boundary).toBeDefined();
      expect(boundary!.compactMetadata.trigger).toBe("auto");
      expect(boundary!.compactMetadata.preTokens).toBe(950);
      expect(boundary!.compactMetadata.preservedMessages!.uuids).toHaveLength(live.retained.length);

      // --- the resume ----------------------------------------------------------------------------
      const resumed = await resolveEngineSession({
        config: { sessionId: "fresh", cwd, model: "sonnet", winterHome: home, resume: sessionId },
        resolveWinterHome: () => home,
        env: {},
      });
      const texts = resumed.initialMessages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));

      // Fix round 1: the summary, THEN the preserved message ("turn two", the trailing
      // not-yet-replied user turn at compaction time), THEN everything appended after the boundary
      // -- live == resumed, byte for byte.
      expect(texts[0]).toBe(`${CLAUDE_COMPACT_SUMMARY_PREAMBLE}\n\n${live.summary}`);
      expect(texts).toEqual([`${CLAUDE_COMPACT_SUMMARY_PREAMBLE}\n\n${live.summary}`, "turn two", "reply two", "turn three", "reply three"]);
      // The turns the summary REPLACED never come back -- the failure mode T3 found and fixed
      // (a resume that rebuilt the whole pre-compaction conversation, straight back over the
      // threshold that caused the compaction).
      expect(texts).not.toContain("turn one");
      expect(texts).not.toContain("reply one");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  // ================================================================================================
  // Landed with the T3 fix round (2ca7ef7): the frame carries preserved_messages + post_tokens.
  //
  // The T3 review found that resume correctness holds for the TRANSCRIPT (the boundary + summary
  // rebuild, proven above) but NOT for the emitted `compact_boundary` FRAME: `recordCompactBoundary`
  // returns `void`, so the engine never learns the uuids the writer minted and can put neither
  // `preserved_messages` nor `post_tokens` on the frame. The fix (on main, not in this lane's
  // ownership) makes the method return `{ boundaryUuid, preservedUuids }` and the engine put
  // `preserved_messages` on the frame when non-empty plus `post_tokens` read after the swap.
  //
  // Written now, against the INTENDED shape, and skipped rather than softened: an assertion loose
  // enough to pass both ways would still pass if the fix landed half-done. This scenario retains ONE
  // message (never `keep: 0`), which is what makes `preserved_messages` non-empty and therefore
  // present at all.
  // ================================================================================================
  test("the emitted compact_boundary frame carries preserved_messages, and OMITS post_tokens (A-8)", async () => {
    const home = mkdtempSync(join(tmpdir(), "winter-lane-k-resume-"));
    try {
      const cwd = join(home, "work");
      const sessionId = "sess-lane-k-frame";
      const config: RuntimeConfig = { sessionId, cwd, model: "sonnet", winterHome: home, contextWindowTokens: 1000 };
      const resolved = await resolveEngineSession({ config, resolveWinterHome: () => home, env: {} });
      const results: CompactionResult[] = [];
      const controller = spyOn(createCompactionController({ retainedPairs: 1 }), results);

      const { host, runtime } = createInMemoryChannel();
      const done = runEngine({
        config: resolved.config,
        input: runtime.input,
        output: runtime.output,
        provider: overThresholdProvider(["reply one", "reply two", "reply three"]),
        tools: stubExecutor,
        ...(resolved.store !== undefined ? { store: resolved.store } : {}),
        compactionController: controller,
      });
      host.output.write({ type: "user", text: "turn one" });
      host.output.write({ type: "user", text: "turn two" });
      host.output.write({ type: "user", text: "turn three" });
      host.output.write({ type: "control_request", requestId: "r", subtype: "end_input", payload: undefined });
      const frames = await drain(host.input);
      await done;

      const live = results[0]!;
      expect(live.retained).toHaveLength(1);
      const boundary = dataMessages(frames).find((m) => (m as { subtype?: string }).subtype === "compact_boundary") as {
        compact_metadata: { pre_tokens: number; post_tokens?: number; preserved_messages?: { anchor_uuid: string; uuids: string[] } };
      };
      // Phase 10b Lane S, fix round 1 (LOAD-BEARING, controller ruling): the FRAME carries
      // `preserved_messages` (Winter's own protocol concept) and the PERSISTED Claude-shape entry
      // NOW carries the same set too, as `preservedMessages` (camelCase) -- the two views must agree
      // on what a resume relinks, or the live session and a cold resume silently diverge.
      expect(boundary.compact_metadata.preserved_messages).toBeDefined();
      expect(boundary.compact_metadata.preserved_messages!.uuids).toHaveLength(live.retained.length);
      const store = new WinterCompatibilitySessionStore({ winterHome: home });
      const raw = (await store.load({ projectKey: compatibilityKeys(cwd).transcriptProjectKey, sessionId })) ?? [];
      const persisted = raw.find((e) => e.type === "system" && (e as { subtype?: string }).subtype === "compact_boundary") as unknown as { compactMetadata: { preservedMessages?: { anchorUuid: string; uuids: string[] } } };
      expect(persisted.compactMetadata.preservedMessages).toBeDefined();
      expect(persisted.compactMetadata.preservedMessages!.anchorUuid).toBe(boundary.compact_metadata.preserved_messages!.anchor_uuid);
      expect(persisted.compactMetadata.preservedMessages!.uuids).toEqual(boundary.compact_metadata.preserved_messages!.uuids);
      // A-8 (fix wave / whole-branch N2): `post_tokens` is now OMITTED. It used to carry
      // `contextTokens()`, which after the rebuild is still the PRE-compaction reading (the
      // accountant records the last GENERATION's usage, and no generation has run since the swap),
      // so the field asserted `pre == post` -- "compaction freed nothing" -- on every successful
      // compaction. Absence is the honest form of unknown, and the field is optional on the pin
      // precisely so it can be. A real count needs WS-13's token counter over the rebuilt list.
      expect("post_tokens" in boundary.compact_metadata).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("the summary the model wrote is what resume replays -- not a paraphrase and not the raw messages", async () => {
    const home = mkdtempSync(join(tmpdir(), "winter-lane-k-resume-"));
    try {
      const cwd = join(home, "work");
      const sessionId = "sess-lane-k-resume-2";
      const config: RuntimeConfig = { sessionId, cwd, model: "sonnet", winterHome: home, contextWindowTokens: 1000 };
      const resolved = await resolveEngineSession({ config, resolveWinterHome: () => home, env: {} });

      // A provider that answers the SUMMARIZER differently from the conversation, so the assertion
      // cannot pass by accident on an echoed message.
      let generations = 0;
      const provider: Provider = {
        async generate(input): Promise<ProviderTurn> {
          generations++;
          if (isSummaryRequest(input)) return { kind: "text", text: "The user's lucky number is 4242." };
          return { kind: "text", text: `reply ${generations}`, usage: { inputTokens: 950, outputTokens: 0 } };
        },
      };

      const { host, runtime } = createInMemoryChannel();
      const done = runEngine({
        config: resolved.config,
        input: runtime.input,
        output: runtime.output,
        provider,
        tools: stubExecutor,
        ...(resolved.store !== undefined ? { store: resolved.store } : {}),
        compactionController: createCompactionController({ retainedPairs: 1 }),
      });
      host.output.write({ type: "user", text: "my lucky number is 4242" });
      host.output.write({ type: "user", text: "what did I say?" });
      host.output.write({ type: "control_request", requestId: "r", subtype: "end_input", payload: undefined });
      await drain(host.input);
      await done;

      const resumed = await resolveEngineSession({
        config: { sessionId: "fresh", cwd, model: "sonnet", winterHome: home, resume: sessionId },
        resolveWinterHome: () => home,
        env: {},
      });
      // W18-12: the resumed content is claude's own preamble followed by the summary text, not the
      // bare summary string -- the whole point of writing the summary through
      // `claudeCompactSummaryEntry` rather than a raw string entry.
      // 2026-10-07: this session has a durable store and the full built-in set (so `Read`), so the summary
      // ends with the note naming its own transcript -- and the resume replays exactly that.
      expect(resolved.store?.transcriptPath).toBeDefined();
      expect(resumed.initialMessages[0]!.content).toBe(`${CLAUDE_COMPACT_SUMMARY_PREAMBLE}\n\nThe user's lucky number is 4242.\n\n${transcriptNote(resolved.store!.transcriptPath!)}`);
      // The summarizer's own generation never entered the conversation history it summarized.
      expect(resumed.initialMessages.map((m) => m.content)).not.toContain("my lucky number is 4242");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

// ================================================================================================
// T8 rider 17: the ENGINE refuses a controller that compacted nothing.
// ================================================================================================
//
// `compaction/seam.ts`'s `CompactionResult.retained` doc has always claimed "a controller that
// returns the full input here has compacted nothing and the engine will say so rather than silently
// looping" -- and `performCompaction` had NO SUCH CHECK. Lane K's own controller closes the hole
// from its side (`NothingToCompactError`), which is exactly why the gap stayed invisible: the seam
// exists so a host may supply a DIFFERENT controller, and that one would still trip it.
//
// Driven through a real `runEngine` turn, because the claim is about the engine.
describe("rider 17: a controller that returns the FULL INPUT is refused, and the history never grows", () => {
  /** The degenerate shape the seam's doc describes: everything retained, nothing folded. */
  const passthroughController: CompactionController = {
    shouldCompact: () => true,
    async compact(input: CompactionInput): Promise<CompactionResult> {
      return { summary: "a summary of nothing", retained: input.messages.map((m) => ({ ...m })), preTokens: input.accountant.contextTokens(), evidencedToolNames: [] };
    },
  };

  test("the engine emits compact_result:'failed' naming the counts, writes NO boundary, and the summary never enters the history", async () => {
    const home = mkdtempSync(join(tmpdir(), "winter-t8-rider17-"));
    try {
      const cwd = join(home, "work");
      const config: RuntimeConfig = { sessionId: "sess-rider-17", cwd, model: "sonnet", winterHome: home, contextWindowTokens: 1000 };
      const resolved = await resolveEngineSession({ config, resolveWinterHome: () => home, env: {} });

      const seenMessageCounts: number[] = [];
      const provider: Provider = {
        async generate(input): Promise<ProviderTurn> {
          if (isSummaryRequest(input)) return { kind: "text", text: "unused" };
          seenMessageCounts.push(input.messages.length);
          return { kind: "text", text: "reply", usage: { inputTokens: 950, outputTokens: 0 } };
        },
      };

      const { host, runtime } = createInMemoryChannel();
      const done = runEngine({
        config: resolved.config,
        input: runtime.input,
        output: runtime.output,
        provider,
        tools: stubExecutor,
        ...(resolved.store !== undefined ? { store: resolved.store } : {}),
        compactionController: passthroughController,
      });
      host.output.write({ type: "user", text: "turn one" });
      host.output.write({ type: "user", text: "turn two" });
      host.output.write({ type: "user", text: "turn three" });
      host.output.write({ type: "control_request", requestId: "r", subtype: "end_input", payload: undefined });
      const frames = await drain(host.input);
      await done;

      const statuses = dataMessages(frames).filter((m) => m.type === "system" && (m as { subtype?: string }).subtype === "status") as Array<{ compact_result?: string; compact_error?: string }>;
      const failed = statuses.filter((s) => s.compact_result === "failed");
      expect(failed.length).toBeGreaterThan(0);
      expect(failed[0]!.compact_error).toContain("nothing was compacted");

      // No boundary was persisted or emitted: the refusal happens BEFORE persistence.
      expect(dataMessages(frames).some((m) => m.type === "system" && (m as { subtype?: string }).subtype === "compact_boundary")).toBe(false);

      // THE ACTUAL DAMAGE THE GUARD PREVENTS, measured rather than asserted in prose: without it the
      // engine swaps its history for `[summary, ...everything]` on every round, so the message count
      // handed to the provider would climb by MORE than the two messages a plain turn adds. Turn N
      // sees exactly 2N-1 messages (N users + N-1 assistant replies) when nothing was injected.
      expect(seenMessageCounts).toEqual([1, 3, 5]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

// A tool-epoch entry is kept in the sidecar, not in the transcript. Counted among the transcript's kept entries, it moved the
// boundary one entry too early: into the middle of a tool round, whose result then stood without its call on every later request.
describe("a compaction keeps whole tool rounds", () => {
  const unpaired = (messages: readonly { content: unknown }[]): string[] => {
    const called = new Set<string>();
    return messages.flatMap((m) => (Array.isArray(m.content) ? (m.content as { type: string; id?: string; tool_use_id?: string }[]) : []).flatMap((b) => {
      if (b.type === "tool_use") called.add(b.id!);
      return b.type === "tool_result" && !called.has(b.tool_use_id!) ? [b.tool_use_id!] : [];
    }));
  };

  test("with a tool list kept in the sidecar the resumed history is the live one, no result without its call", async () => {
    const home = mkdtempSync(join(tmpdir(), "winter-whole-rounds-"));
    try {
      const cwd = join(home, "work"), sessionId = "sess-whole-rounds";
      const model = "anthropic/claude-opus-5-5";
      const results: CompactionResult[] = [];
      /** One process of the session. */
      const run = async (resume: boolean, users: string[], pairs: number, full: boolean) => {
        const resolved = await resolveEngineSession({ config: { sessionId: resume ? "fresh" : sessionId, cwd, model, winterHome: home, contextWindowTokens: 1000, allowedTools: ["test_tool"], ...(resume ? { resume: sessionId } : {}) }, resolveWinterHome: () => home, env: {} });
        const { host, runtime } = createInMemoryChannel();
        const asked: string[] = [];
        let counted = 0;
        const done = runEngine({
          config: resolved.config, input: runtime.input, output: runtime.output, tools: stubExecutor, compactionController: spyOn(createCompactionController({ retainedPairs: pairs }), results),
          providerIdentity: { providerId: "anthropic", modelKey: model, family: "anthropic" },
          describeModel: () => ({ wire: { deferredToolLoading: true, toolChanges: "reference" } }),
          provider: {
            async generate(input): Promise<ProviderTurn> {
              if (isSummaryRequest(input)) return { kind: "text", text: "THE SUMMARY" };
              expect(unpaired(input.messages)).toEqual([]);
              const last = input.messages.filter((m) => m.role === "user" && typeof m.content === "string" && users.includes(m.content)).at(-1)!.content as string;
              const usage = { inputTokens: full ? 930 + ++counted : 10, outputTokens: 0 };
              if (asked.includes(last)) return { kind: "text", text: `done ${last}`, usage };
              asked.push(last);
              return { kind: "tool_use", calls: [{ id: `toolu_${last}`, name: "test_tool", input: {} }], usage };
            },
          },
          ...(resolved.initialMessages !== undefined ? { initialMessages: resolved.initialMessages } : {}),
          ...(resolved.store !== undefined ? { store: resolved.store } : {}),
        });
        // One at a time: what is sent during a turn joins that turn.
        let ended = 0;
        const reader = (async () => { for await (const f of host.input) if (f.type === "data" && (f.message as { type?: string }).type === "result") ended++; })();
        for (const [i, text] of users.entries()) {
          host.output.write({ type: "user", text });
          for (let n = 0; n < 2000 && ended <= i; n++) await new Promise((r) => setTimeout(r, 2));
          expect(ended).toBe(i + 1);
        }
        host.output.write({ type: "control_request", requestId: "r", subtype: "end_input", payload: undefined });
        await done;
        await reader;
      };
      await run(false, ["one", "two"], 2, false);
      // The second process compacts again and again. Each time the tool list is opened anew, so from the second on such an entry is inside what is kept.
      await run(true, ["three", "four", "five"], 2, true);
      expect(results.length).toBeGreaterThan(1);

      const resumed = await resolveEngineSession({ config: { sessionId: "fresh", cwd, model, winterHome: home, resume: sessionId }, resolveWinterHome: () => home, env: {} });
      expect(unpaired(resumed.initialMessages)).toEqual([]);
      const store = new WinterCompatibilitySessionStore({ winterHome: home });
      const raw = (await store.load({ projectKey: compatibilityKeys(cwd).transcriptProjectKey, sessionId })) ?? [];
      const boundaries = raw.filter((e) => (e as { subtype?: string }).subtype === "compact_boundary") as unknown as { compactMetadata: { preservedMessages?: { uuids: string[] } } }[];
      expect(boundaries).toHaveLength(results.length);
      for (const [i, boundary] of boundaries.entries()) {
        const kept = (boundary.compactMetadata.preservedMessages?.uuids ?? []).map((uuid) => raw.find((e) => (e as { uuid?: string }).uuid === uuid) as unknown as { message: { content: unknown } });
        // The entries the boundary names are the messages that were kept, from the first one on: two whole turns.
        const live = results[i]!.retained.filter((m) => m.meta === undefined);
        expect(kept).toHaveLength(live.length);
        expect(kept[0]!.message.content).toEqual(live[0]!.content);
        expect(live.filter((m) => m.role === "user")).toHaveLength(2);
      }
      expect(results.some((r) => r.retained.some((m) => m.meta?.attachment.type === "tool_epoch"))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);

  const entry = (uuid: string, parentUuid: string | null, rest: Record<string, unknown>) => ({ uuid, parentUuid, sessionId: "s", timestamp: "2026-12-26T00:00:00.000Z", ...rest }) as unknown as DialectEntry;
  const said = (uuid: string, parentUuid: string, content: unknown) => entry(uuid, parentUuid, { type: "user", message: { role: "user", content } });
  const called = (uuid: string, parentUuid: string, ...ids: string[]) => entry(uuid, parentUuid, { type: "assistant", message: { role: "assistant", content: ids.map((id) => ({ type: "tool_use", id, name: "Read", input: {} })) } });
  const result = (uuid: string, parentUuid: string, id: string) => said(uuid, parentUuid, [{ type: "tool_result", tool_use_id: id, content: "ok" }]);
  const cut = (uuids: string[]) => [
    entry("b", null, { type: "system", subtype: "compact_boundary", logicalParentUuid: "u2", compactMetadata: { trigger: "auto", preTokens: 1, preservedMessages: { anchorUuid: "sum", uuids } } }),
    entry("sum", "b", { type: "user", isCompactSummary: true, message: { role: "user", content: "THE SUMMARY" } }),
    said("next", "sum", "go on"),
  ];

  test("a transcript that an older version cut inside a round begins at the round's call", () => {
    const before = [entry("u0", null, { type: "user", message: { role: "user", content: "old" } }), called("a1", "u0", "x"), result("r1", "a1", "x"), said("u2", "r1", "newer")];
    const messages = rebuildProviderMessages([...before, ...cut(["r1", "u2"])]);
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "user", "user"]);
    expect(unpaired(messages)).toEqual([]);
    expect(JSON.stringify(messages)).not.toContain("old");
  });

  test("calls made together come back together; a result whose call the file doesn't have is left out", () => {
    const together = [entry("u0", null, { type: "user", message: { role: "user", content: "old" } }), called("a1", "u0", "x"), called("a2", "a1", "y"), result("r1", "a2", "x"), result("r2", "r1", "y"), said("u2", "r2", "newer")];
    const both = rebuildProviderMessages([...together, ...cut(["r2", "u2"])]);
    expect(unpaired(both)).toEqual([]);
    expect(JSON.stringify(both)).toContain('"id":"x"');
    const alone = rebuildProviderMessages([entry("r2", null, { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "y", content: "ok" }] } }), said("u2", "r2", "newer"), ...cut(["r2", "u2"])]);
    expect(alone.map((m) => m.content)).toEqual([expect.stringContaining("THE SUMMARY"), "newer", "go on"]);
  });
});

