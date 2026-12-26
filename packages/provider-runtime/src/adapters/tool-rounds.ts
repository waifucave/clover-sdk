import type { ContentBlockLike, ProviderContext, ProviderMessageLike, TurnRequest } from "../types.ts";
import { ProviderRequestError } from "../http.ts";
import { createHash } from "node:crypto";

type Result = Extract<ContentBlockLike, { type: "tool_result" }>;

function blocks(message: ProviderMessageLike): ContentBlockLike[] {
  return typeof message.content === "string" ? [] : message.content;
}

function carriesResults(message: ProviderMessageLike): boolean {
  return (message.role === "user" || message.role === "tool") && blocks(message).some((b) => b.type === "tool_result");
}

type Target = "messages" | "converse" | "chat";

/** Some other wire's ID can contain dots, slashes, or an entire namespace.
 * Name both halves alike, keeping the real ID everywhere except this request.
 * Reserve legal IDs before assigning aliases so a valid call never moves. */
function portableIds(req: TurnRequest, ctx: ProviderContext, target?: Target): TurnRequest {
  const providerId = ctx.connection.providerId;
  const mistral = target === "chat" && (providerId === "mistral" || providerId === "codestral");
  const pattern = target === "messages" ? /^[\w-]+$/ : target === "converse" ? /^[\w.:-]{1,64}$/ : mistral ? /^[A-Za-z0-9]{9}$/ : undefined;
  if (!pattern) return req;
  const reserved = new Set<string>();
  const replace = new Set<string>();
  const nativeMistral = (m: ProviderMessageLike) => mistral && (!m.origin || m.origin.providerId === providerId);
  for (const m of req.messages) {
    if (m.role !== "assistant") continue;
    for (const b of blocks(m)) {
      if (b.type !== "tool_use") continue;
      // Older Mistral tokenizers accept only nine alphanumerics. Newer ones
      // admit other IDs too, so leave a model's own IDs untouched.
      if (pattern.test(b.id) || nativeMistral(m)) reserved.add(b.id);
      else replace.add(b.id);
    }
  }
  if (!replace.size) return req;
  const aliases = new Map<string, string>();
  for (const id of replace) {
    let alias: string, n = 0;
    do {
      const digest = createHash("sha256").update(JSON.stringify([id, n++])).digest("hex");
      alias = mistral ? digest.slice(0, 9) : "call_" + digest.slice(0, 24);
    } while (reserved.has(alias));
    aliases.set(id, alias);
    reserved.add(alias);
  }
  ctx.log({ kind: "provider.request.tool-id-adapted", providerId });
  const pending = new Map<string, string>();
  const messages = req.messages.map((m) => {
    if (typeof m.content === "string") return m;
    const content = m.content.map((b) => {
      if (b.type === "tool_use" && aliases.has(b.id) && !nativeMistral(m)) {
        const id = aliases.get(b.id)!;
        pending.set(b.id, id);
        return { ...b, id };
      }
      if (b.type === "tool_result" && pending.has(b.tool_use_id)) {
        const id = pending.get(b.tool_use_id)!;
        pending.delete(b.tool_use_id);
        return { ...b, tool_use_id: id };
      }
      return b;
    });
    return { ...m, content };
  });
  return { ...req, messages };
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
export function completeToolRounds(req: TurnRequest, ctx: ProviderContext, target?: Target): TurnRequest {
  // Empty assistant entries contribute no wire turn. In particular one
  // between the replies of a split batch cannot end it early. A signed
  // continuation with no visible text still belongs to its serializer.
  const messages = req.messages.filter((m) =>
    m.role !== "assistant" || m.nativeState !== undefined || m.decoration !== undefined ||
    (typeof m.content === "string" ? m.content.length > 0 : m.content.some((b) => b.type !== "text" || b.text.length > 0)));
  const out: ProviderMessageLike[] = [];
  let changed = messages.length !== req.messages.length;
  if (changed) ctx.log({ kind: "provider.request.empty-assistant", providerId: ctx.connection.providerId });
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
  if (!changed) return portableIds(req, ctx, target);
  // An isolated orphan with no conversation at all is still a caller error.
  // Never invent an instruction just to have something to send.
  if (!out.length) throw new ProviderRequestError({ code: "capability", retryable: false, message: messages.length ? "A tool_result has no matching tool_use and there is no other input." : "The conversation has no input." });
  return portableIds({ ...req, messages: out }, ctx, target);
}
