// What a session's context holds (`Query.contextUsage`): the tokens of the request as it is laid out, part by part. Names, paths and counts, never content.

/** The parts of a request; they add up to `ContextUsage.tokens`. */
export interface ContextUsageParts {
  /** Everything that is none of the others: what was said, tool calls and their results, reminders. */
  messages: number;
  systemPrompt: number;
  systemTools: number;
  mcpTools: number;
  memoryFiles: number;
  /** The list of skills the model is given. A skill it has loaded is a message. */
  skills: number;
  /** What the connected MCP servers say about using them, as the model was told. */
  mcpInstructions: number;
  /** The list of agents the model is given. */
  agents: number;
}

export interface ContextUsageItem {
  name: string;
  tokens: number;
}

export interface ContextUsage {
  /** The live model, as the session names it. */
  model?: string;
  /** Its window, in tokens. */
  window: number;
  /** The share of the window at which the conversation is made short (`compactionThreshold`, or its default). */
  threshold: number;
  /** What the next request would hold: what the provider counted last, and what came after that (a tool's result, a new message). */
  tokens: number;
  /** How many of them the provider counted itself, in the last request and its answer. The rest is estimated; all of it after a compaction, until the next request (0). */
  counted: number;
  /** All of `tokens` is the provider's own count. The parts are always estimated, and fitted to it. */
  measured: boolean;
  parts: ContextUsageParts;
  /** Tools that are loaded only when they are needed: what they would take, and not in `tokens`. */
  deferred: { systemTools: number; mcpTools: number };
  items: {
    mcpTools: (ContextUsageItem & { server: string })[];
    deferredMcpTools: (ContextUsageItem & { server: string })[];
    /** `name`: the file's path. None where a host gives its instructions as one text. */
    memoryFiles: ContextUsageItem[];
    agents: ContextUsageItem[];
    skills: ContextUsageItem[];
  };
}

/**
 * The room a conversation needs above the point where it is made short, for a window or a chosen size of `tokens`: for the summary itself, and for what a last
 * round of tools adds before the next count. A host that lets a person choose a size N sets `compactionThreshold` to `(N - compactionRoom(N)) / window`.
 */
export function compactionRoom(tokens: number): number {
  return Math.min(33_000, Math.ceil(tokens / 6));
}
