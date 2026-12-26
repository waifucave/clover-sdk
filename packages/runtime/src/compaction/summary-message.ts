import type { ProviderMessage } from "../engine.ts";

export const CLAUDE_COMPACT_SUMMARY_PREAMBLE =
  "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.";
const prefix = CLAUDE_COMPACT_SUMMARY_PREAMBLE + "\n\n";

export function summaryText(summary: string): string {
  return prefix + summary;
}

// Only the transcript's summary flag (or a successful live boundary) makes
// this a summary. Typing the preamble in a prompt must not confer that status.
// The marker never becomes a transcript, provider or host field.
const summaries = new WeakMap<ProviderMessage, string>();

export function summaryMessage(content: string): ProviderMessage {
  const message: ProviderMessage = { role: "user", content };
  summaries.set(message, content.startsWith(prefix) ? content.slice(prefix.length) : content);
  return message;
}

export function carriedSummary(message: ProviderMessage): string | undefined {
  return summaries.get(message);
}

export function copyForCompaction(message: ProviderMessage): ProviderMessage {
  const copy = { ...message };
  const summary = carriedSummary(message);
  if (summary !== undefined) summaries.set(copy, summary);
  return copy;
}
