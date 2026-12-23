// `Query.contextUsage`: what the session's request holds, part by part. It counts what the engine laid out last and what the history has now; it never renders a
// request, reads a file or asks a model.
//
// THE PARTS ARE ESTIMATES, by the one estimator the fit check and a compaction use (provider-runtime `continuity/fit.ts`). Where the provider has counted the
// whole, they are fitted to its number, so they always add up to `tokens`; that same fit is kept for the estimate after a compaction.
//
// WHAT IT COSTS: the conversation's text is read once. A message's count, a tool's and a listing's are remembered by the object they belong to, so asking again
// reads only what is new.
import type { ContextUsage, ContextUsageItem } from "@waifucave/clover-agent-sdk";
import { estimateTextTokens, estimateValueTokens } from "@waifucave/clover-provider-runtime";
import type { ProviderMessage, ProviderToolSpec } from "../engine.ts";
import type { AttachmentPayload } from "./attachments.ts";

/** One tool of the session, as the model calls it. `server`: the MCP server it belongs to. */
export interface CountedTool {
  spec: ProviderToolSpec;
  /** What its count is remembered by: the same object as long as the tool is the same. */
  key: object;
  server?: string;
  /** It is in the request, or was loaded into the conversation. */
  sent: boolean;
  /** It was loaded after the provider's last count. */
  since?: boolean;
}

export interface ContextUsageInput {
  model: string | undefined;
  window: number;
  threshold: number;
  /** The provider's own count, when one stands, and how many of `messages` it covers. */
  counted: { tokens: number; messages: number } | undefined;
  /** The fit of the last count, for an estimate. */
  fit: number;
  system: string;
  /** The instructions layer, and its files where they are known. */
  memory: string | undefined;
  memoryFiles: readonly { path: string; text: string }[];
  /** The rest of what is laid before the conversation (the date, the git status). */
  before: string | undefined;
  tools: readonly CountedTool[];
  messages: readonly ProviderMessage[];
  /** Whether a reply's opaque state goes back to this model. */
  replays(message: ProviderMessage): boolean;
}

const remembered = new WeakMap<object, { of: unknown; tokens: number }>();
/** `count`'s answer for `key`, asked again only when what it counted (`of`) is another. */
function once(key: object, of: unknown, count: () => number): number {
  const had = remembered.get(key);
  if (had !== undefined && had.of === of) return had.tokens;
  const tokens = count();
  remembered.set(key, { of, tokens });
  return tokens;
}
const contentTokens = (m: ProviderMessage): number => once(m, m.content, () => (typeof m.content === "string" ? estimateTextTokens(m.content) : estimateValueTokens(m.content)));

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** A skill listing's lines, by the names it carries: a description may have lines of its own. */
function skillsIn(a: AttachmentPayload): { name: string; text: string }[] {
  const content = typeof a["content"] === "string" ? a["content"] : "";
  const names = strings(a["names"]);
  const starts: { name: string; at: number }[] = [];
  let from = 0;
  for (const name of names) {
    const line = `- ${name}`;
    const at = content.startsWith(line, from) ? from : content.indexOf(`\n${line}`, from) + 1;
    if (at === 0 && !content.startsWith(line)) continue;
    starts.push({ name, at });
    from = at + line.length;
  }
  return starts.map(({ name, at }, i) => ({ name, text: content.slice(at, starts[i + 1]?.at ?? content.length) }));
}

/** The whole, estimated. Shared by the answer and by the fit it is taken from. */
function estimated(input: Omit<ContextUsageInput, "model" | "window" | "threshold" | "fit">) {
  const covered = input.counted?.messages ?? 0;
  const items = { mcpTools: [] as (ContextUsageItem & { server: string })[], deferredMcpTools: [] as (ContextUsageItem & { server: string })[], memoryFiles: [] as ContextUsageItem[], agents: new Map<string, number>(), skills: new Map<string, number>() };
  const parts = { messages: 0, systemPrompt: estimateTextTokens(input.system), systemTools: 0, mcpTools: 0, memoryFiles: 0, skills: 0, mcpInstructions: 0, agents: 0 };
  const deferred = { systemTools: 0, mcpTools: 0 };
  /** Of the whole: what came after the provider's last count. */
  let since = 0;
  for (const t of input.tools) {
    const tokens = once(t.key, t.spec.inputSchema, () => estimateValueTokens({ name: t.spec.name, description: t.spec.description, input_schema: t.spec.inputSchema }));
    const into = t.sent ? parts : deferred;
    if (t.sent && t.since === true) since += tokens;
    if (t.server === undefined) { into.systemTools += tokens; continue; }
    into.mcpTools += tokens;
    (t.sent ? items.mcpTools : items.deferredMcpTools).push({ name: t.spec.name, server: t.server, tokens });
  }
  if (input.memory !== undefined) parts.memoryFiles = estimateTextTokens(input.memory);
  for (const f of input.memoryFiles) items.memoryFiles.push({ name: f.path, tokens: estimateTextTokens(f.text) });
  if (input.before !== undefined) parts.messages += estimateTextTokens(input.before);
  for (const [i, m] of input.messages.entries()) {
    const a = m.meta?.attachment;
    if (a?.type === "tool_epoch" || a?.type === "tool_changes") continue; // the engine's own bookkeeping: no provider sees it
    const tokens = contentTokens(m);
    if (i >= covered) since += tokens;
    if (a?.type === "skill_listing") {
      parts.skills += tokens;
      for (const s of skillsIn(a)) items.skills.set(s.name, estimateTextTokens(s.text));
      continue;
    }
    if (a?.type === "mcp_instructions_delta") {
      parts.mcpInstructions += tokens;
      continue;
    }
    if (a?.type === "agent_listing_delta") {
      parts.agents += tokens;
      const names = strings(a["addedTypes"]), lines = strings(a["addedLines"]);
      names.forEach((name, i) => items.agents.set(name, estimateTextTokens(lines[i] ?? "")));
      for (const name of strings(a["removedTypes"])) items.agents.delete(name);
      continue;
    }
    parts.messages += tokens;
    if (m.role === "assistant" && m.nativeState !== undefined && input.replays(m)) parts.messages += once(m.nativeState, m.nativeState.items, () => estimateValueTokens(m.nativeState!.items));
  }
  return { parts, deferred, items, since, tokens: Object.values(parts).reduce((n, x) => n + x, 0) };
}

/** What the provider's count is to the estimate of the same request. */
const fitOf = (e: { tokens: number; since: number }, counted: number): number => (e.tokens > e.since && counted > 0 ? counted / (e.tokens - e.since) : 1);
export const contextFit = (input: Omit<ContextUsageInput, "model" | "window" | "threshold" | "fit">): number => (input.counted === undefined ? 1 : fitOf(estimated(input), input.counted.tokens));

export function contextUsage(input: ContextUsageInput): ContextUsage {
  const c = estimated(input);
  const counted = input.counted?.tokens ?? 0;
  const tokens = input.counted === undefined ? Math.round(c.tokens * input.fit) : counted + Math.round(c.since * fitOf(c, counted));
  const by = c.tokens > 0 ? tokens / c.tokens : 1;
  const fit = (n: number): number => Math.floor(n * by);
  const parts = Object.fromEntries(Object.entries(c.parts).map(([k, n]) => [k, fit(n)])) as unknown as ContextUsage["parts"];
  // The rest, to the token.
  parts.messages = tokens - (parts.systemPrompt + parts.systemTools + parts.mcpTools + parts.memoryFiles + parts.skills + parts.mcpInstructions + parts.agents);
  const fitted = <T extends ContextUsageItem>(list: readonly T[]): T[] => list.map((x) => ({ ...x, tokens: fit(x.tokens) }));
  const named = (map: ReadonlyMap<string, number>): ContextUsageItem[] => [...map].map(([name, n]) => ({ name, tokens: fit(n) }));
  return {
    ...(input.model !== undefined ? { model: input.model } : {}),
    window: input.window, threshold: input.threshold, tokens, counted, measured: counted === tokens, parts,
    deferred: { systemTools: fit(c.deferred.systemTools), mcpTools: fit(c.deferred.mcpTools) },
    items: { mcpTools: fitted(c.items.mcpTools), deferredMcpTools: fitted(c.items.deferredMcpTools), memoryFiles: fitted(c.items.memoryFiles), agents: named(c.items.agents), skills: named(c.items.skills) },
  };
}
