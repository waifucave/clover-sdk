// Phase 5 Task 7 (Lane K, R5-4): WHAT SURVIVES A COMPACTION.
//
// This is the whole of the lane's obligation on the retention side, because the ENGINE TAKES
// `retained` LITERALLY (compaction/seam.ts's own note, pinned by the seam contract test): with
// `retained: []` the entire conversation -- including the envelope's own just-pushed user message --
// is replaced by the summary. Nothing downstream re-adds context, so anything this file drops is
// gone from the live history for the rest of the session.
//
// The unit of retention is a TURN, not a message. R5-4 says "the last N user/assistant pairs with
// their tool results intact", and the only way to keep tool results intact is to cut at a boundary
// that never separates an assistant `tool_use` from the `tool_result` answering it: a provider
// handed an orphan tool_result rejects the request outright. Cutting at the START of a user message
// gives that for free -- everything between two user prompts (the assistant's tool rounds and the
// tool-role results answering them) lands on the same side of the cut, whole.
//
// ONE DEGRADATION, deliberately narrow (see selectRetention). A single long agentic turn is exactly
// where a context window actually fills. When a turn-start cut is impossible, use
// round starts inside that turn once it alone has more than a window of rounds.
import type { ContentBlock, ProviderMessage } from "../engine.ts";
import { isPrompt } from "../context/prompt.ts";

/** R5-4's own default: the last four user/assistant pairs. An option on the controller. */
export const DEFAULT_RETAINED_PAIRS = 4;

export interface RetentionPlan {
  /**
   * False when the window covers the whole history -- there is no cut that both keeps the requested
   * pairs and folds anything. `retained` then holds the input unchanged and `summarized` is empty;
   * the CONTROLLER turns this into a thrown error, because a `CompactionResult` whose `retained` is
   * the whole input would make the engine's history LONGER (summary + everything) on every round.
   */
  foldable: boolean;
  /** The messages that survive the boundary, in order. */
  retained: ProviderMessage[];
  /** The messages the summary replaces -- what the summarizer is asked to condense. */
  summarized: ProviderMessage[];
}

function blocksOf(message: ProviderMessage): ContentBlock[] {
  return typeof message.content === "string" ? [] : message.content;
}

function indicesWhere(messages: readonly ProviderMessage[], predicate: (m: ProviderMessage) => boolean): number[] {
  const out: number[] = [];
  for (let i = 0; i < messages.length; i++) if (predicate(messages[i]!)) out.push(i);
  return out;
}

/** The `n`-th boundary counted from the END of `boundaries`, or undefined when there are fewer than `n`. */
function nthFromEnd(boundaries: readonly number[], n: number): number | undefined {
  return boundaries[boundaries.length - n];
}

export interface RetentionOptions {
  /** How many pairs (turns) to keep. Defaults to DEFAULT_RETAINED_PAIRS. */
  pairs?: number;
}

export function selectRetention(messages: readonly ProviderMessage[], opts: RetentionOptions = {}): RetentionPlan {
  const raw = opts.pairs;
  const pairs = typeof raw === "number" && Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : DEFAULT_RETAINED_PAIRS;
  const nothingFolded: RetentionPlan = { foldable: false, retained: [...messages], summarized: [] };
  if (messages.length === 0) return nothingFolded;

  const turnStarts = indicesWhere(messages, isPrompt);

  // The normal case: cut at the `pairs`-th turn start from the end. A cut of 0 (or no such start)
  // means the requested window already covers everything -- there is nothing older to fold, and
  // shrinking the window silently would retain less than the caller asked for.
  const lastPrompt = turnStarts.at(-1) ?? 0;
  if (turnStarts.length > 1) {
    const cut = nthFromEnd(turnStarts, pairs);
    if (cut !== undefined && cut > 0) return { foldable: true, retained: messages.slice(cut), summarized: messages.slice(0, cut) };
  }

  // After the first compaction exactly N prompts can remain while the final
  // turn keeps growing. Only fall back when that turn itself fills the window.
  // Otherwise the prior prompts would count against the current turn's rounds.
  // A transcript can store the blocks of ONE reply (including parallel calls) as
  // adjacent assistant entries. Only the first one opens a round.
  const roundStarts = indicesWhere(messages, (m) => m.role === "assistant").filter((i) => i > lastPrompt && messages[i - 1]!.role !== "assistant");
  if (turnStarts.length > 1 && roundStarts.length <= pairs) return nothingFolded;
  const cut = nthFromEnd(roundStarts, pairs);
  if (cut === undefined) return nothingFolded;
  return { foldable: true, retained: messages.slice(cut), summarized: messages.slice(0, cut) };
}

/**
 * WS-09 §8.5: the tools the compacted context still carries EVIDENCE of. `registry.onCompaction`
 * resets the session's deferred loaded set to `evidenced ∩ still-registered`, so a tool whose call
 * the summary swallowed goes back to searchable-not-loaded and must be rediscovered.
 *
 * DISCLOSED READING of the brief's "deferred tools referenced in retained messages": this returns
 * EVERY referenced name, not a `descriptor.deferred`-filtered subset. The filtered set would be
 * behaviourally identical at best -- `LoadedToolSet` only ever holds names Tool Search actually
 * loaded, and `onCompaction` intersects rather than unions -- and strictly worse at worst: a
 * descriptor whose `deferred` is a `PermissionMode[]` reads as not-deferred outside those modes, so
 * filtering here would silently unload a tool the model is still visibly using. Over-reporting
 * cannot add anything to the loaded set; under-reporting drops something from it.
 */
export function evidencedToolNames(retained: readonly ProviderMessage[]): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const message of retained) {
    for (const block of blocksOf(message)) {
      // WS-23: a retained ToolSearch result that surfaced a tool by reference is evidence too -- the
      // model can see that tool in the retained history even if it never called it, so resetting it
      // to "not loaded" would refuse a call the model was just told it could make.
      if (block.type === "tool_result" && block.loadedTools !== undefined) {
        for (const name of block.loadedTools) {
          if (seen.has(name)) continue;
          seen.add(name);
          ordered.push(name);
        }
        continue;
      }
      if (block.type !== "tool_use" || seen.has(block.name)) continue;
      seen.add(block.name);
      ordered.push(block.name);
    }
  }
  return ordered;
}
