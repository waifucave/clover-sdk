import type { ContentBlockLike, ProviderContext, ProviderMessageLike, TurnRequest } from "../types.ts";
import { ProviderRequestError } from "../http.ts";

type Result = Extract<ContentBlockLike, { type: "tool_result" }>;

function blocks(message: ProviderMessageLike): ContentBlockLike[] {
  return typeof message.content === "string" ? [] : message.content;
}

function carriesResults(message: ProviderMessageLike): boolean {
  return (message.role === "user" || message.role === "tool") && blocks(message).some((b) => b.type === "tool_result");
}

/**
 * The last common representation before serialization, including before thread
 * and WebSocket prefix comparisons. Only for full inputs, never a socket delta
 * or a single reply being rendered to remember the prefix.
 *
 * A transcript can have one assistant entry per parallel call, and one user
 * entry per result. An ID is meaningful inside that batch only. Do not satisfy
 * an old call from a later turn or execute anything to recover a missing result.
 */
export function completeToolRounds(req: TurnRequest, ctx: ProviderContext): TurnRequest {
  const messages = req.messages;
  const out: ProviderMessageLike[] = [];
  let changed = false;
  const report = (kind: "unanswered-call" | "unmatched-result" | "result-order") => {
    changed = true;
    ctx.log({ kind: "provider.request." + kind, providerId: ctx.connection.providerId });
  };
  for (let i = 0; i < messages.length;) {
    const first = messages[i]!;
    if (first.role !== "assistant" && !carriesResults(first)) {
      out.push(first);
      i++;
      continue;
    }
    const ids: string[] = [];
    while (messages[i]?.role === "assistant") {
      const m = messages[i++]!;
      for (const b of blocks(m)) if (b.type === "tool_use") ids.push(b.id);
      out.push(m);
    }
    const start = i;
    const replies: Result[] = [];
    while (i < messages.length && carriesResults(messages[i]!)) {
      for (const b of blocks(messages[i++]!)) if (b.type === "tool_result") replies.push(b);
    }
    if (ids.length === replies.length && ids.every((id, n) => id === replies[n]!.tool_use_id)) {
      for (let j = start; j < i; j++) out.push(messages[j]!);
      continue;
    }

    // Only the damaged batch changes. Keep real results in call order, then
    // any text and pictures sharing their entries. A duplicate cannot answer
    // another call. No tool output becomes an instruction from the user.
    const byId = new Map<string, Result>();
    for (const reply of replies) {
      if (byId.has(reply.tool_use_id)) report("unmatched-result");
      else byId.set(reply.tool_use_id, reply);
    }
    const repaired = ids.map((id, n): Result => {
      const reply = byId.get(id);
      if (reply === undefined) {
        report("unanswered-call");
        return { type: "tool_result", tool_use_id: id, content: "[interrupted]", interrupted: true };
      }
      byId.delete(id);
      if (replies[n] !== reply) report("result-order");
      return reply;
    });
    if (byId.size) report("unmatched-result");
    if (repaired.length) out.push({ role: "tool", content: repaired });
    for (let j = start; j < i; j++) {
      const m = messages[j]!;
      const rest = blocks(m).filter((b) => b.type !== "tool_result");
      if (rest.length || m.decoration) out.push({ ...m, role: "user", content: rest });
    }
  }
  if (!changed) return req;
  // An isolated orphan with no conversation at all is still a caller error.
  // Never invent an instruction just to have something to send.
  if (!out.length) throw new ProviderRequestError({ code: "capability", retryable: false, message: "The only tool_result has no matching tool_use and there is no other input." });
  return { ...req, messages: out };
}
