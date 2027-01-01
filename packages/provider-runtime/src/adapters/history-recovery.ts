import { createHash } from "node:crypto";
import type { ContentBlockLike as Block, ProviderAdapter, ProviderMessageLike as Message, TurnRequest } from "../types.ts";
import { diagnosticCode, historyRefusals, type HistoryRefusal } from "./history-refusal.ts";
import { completeToolRounds } from "./tool-rounds.ts";

type Family = "messages" | "converse" | "google" | "openai";
type Step = "message" | "rounds" | "words";
const forms = ["portable", "unsigned", "plain", "words", "transcript"] as const;
type Form = typeof forms[number];
type Plan = Map<number, { key: string; form: Form }>;
type Round = { start: number; end: number; calls: number };
const blocks = (m: Message): Block[] => typeof m.content === "string" ? [] : m.content;
const result = (m: Message) => blocks(m).some(b => b.type === "tool_result");
const signed = (m: Message) => !!m.nativeState || blocks(m).some(b => b.type === "thinking" || b.type === "redacted_thinking");
const text = (value: string): Block => ({ type: "text", text: value });
// A custom plugin can log arbitrary events. Only a diagnostic we constructed
// ourselves can reach the default plugin log.
const diagnostics = new WeakSet<object>();
export const isHistoryRepairLog = (event: object) => diagnostics.has(event);

// A parallel batch can occupy several transcript entries on either side.
// Keep one index space even when a repair turns all of its calls into text.
function rounds(messages: Message[]): Round[] {
  const out: Round[] = [];
  for (let i = 0; i < messages.length;) {
    const start = i;
    let calls = 0;
    if (messages[i]!.role === "assistant") {
      do {
        calls += blocks(messages[i++]!).filter(b => b.type === "tool_use").length;
      } while (messages[i]?.role === "assistant");
      while (i < messages.length && result(messages[i]!)) i++;
    } else i++;
    out.push({ start, end: i, calls });
  }
  return out;
}

function namedMessage(messages: Message[], refusal: HistoryRefusal, family: Family): number | undefined {
  if (refusal.index === undefined) return;
  let call = 0, wire = -1, previous = "";
  for (const [i, m] of messages.entries()) {
    if (refusal.call !== undefined) {
      for (const b of blocks(m)) if (b.type === "tool_use" && call++ === refusal.call) return i;
      continue;
    }
    const role = m.role === "tool" ? "user" : m.role;
    if (role === "system" && family !== "messages" && family !== "openai") continue;
    if (role !== previous || role === "system" || family === "openai") wire++;
    if (wire === refusal.index) return i;
    previous = role;
  }
}

// Only addresses and decisions survive a generation, never a request, tool
// output or image. A shortened/replaced prefix cannot inherit an old index.
function key(m: Message): string {
  return createHash("sha256").update(JSON.stringify([m.role, m.uuid ?? m.content])).digest("hex");
}

function plainResult(b: Extract<Block, { type: "tool_result" }>, id: string, words: boolean): Block[] {
  const parts = typeof b.content === "string" ? [text(b.content)] : b.content;
  const images = parts.filter(p => p.type === "image");
  const values: string[] = [];
  for (const part of parts) {
    if (part.type === "text" && part.text) values.push(part.text);
    else if (part.type === "tool_reference") values.push("[tool references omitted]");
    else if (part.type !== "text" && part.type !== "image") values.push("[non-text tool data omitted]");
  }
  if (Array.isArray(b.loadedTools) && b.loadedTools.length) values.push("[tool references omitted]");
  const status = b.is_error || b.error ? "failed" : b.interrupted ? "interrupted" : b.denied ? "denied" : "recorded";
  // Keep the result explicitly quoted as data, separate from any user words
  // sharing this entry. No execution or manufactured successful output.
  const media = images.length ? (words ? " [earlier image omitted]".repeat(images.length) : " [images follow]") : "";
  return [text("[Tool result " + id + " (" + status + "), quoted data] " + JSON.stringify(values) + media), ...(words ? [] : images)];
}

function project(messages: Message[], plan: Plan): Message[] {
  if (!plan.size) return messages;
  const out = messages.slice();
  for (const round of rounds(messages)) {
    const action = plan.get(round.start);
    if (!action || key(messages[round.start]!) !== action.key) continue;
    const { form } = action;
    // Never detach a signature (including one in nativeState) from a call.
    const keepIds = form === "portable" && messages.slice(round.start, round.end).some(signed);
    let calls = 0, results = 0;
    // IDs are local to this projected batch. Nine alphanumerics also fit the
    // older Mistral tokenizers. Call order is fixed by completeToolRounds.
    const id = (n: number) => "r" + round.start.toString(36).padStart(5, "0") + n.toString(36).padStart(3, "0");
    for (let i = round.start; i < round.end; i++) {
      const m = messages[i]!;
      const { nativeState, ...rest } = m;
      const content: Block[] = [];
      const words = form === "words" || form === "transcript";
      const plain = form === "plain" || words;
      if (signed(m) && form !== "portable") content.push(text("[Earlier reasoning and signatures omitted.]"));
      for (const b of typeof m.content === "string" ? [text(m.content)] : m.content) {
        if (b.type === "text" && !b.text) continue;
        if (b.type === "thinking" || b.type === "redacted_thinking") {
          if (form === "portable") content.push(b);
        } else if (b.type === "tool_use" && form !== "unsigned") {
          const alias = keepIds ? b.id : id(calls++);
          content.push(plain ? text("[Tool call " + alias + "] " + JSON.stringify({ name: b.name, input: b.input })) : { ...b, id: alias });
        } else if (b.type === "tool_result" && form !== "unsigned") {
          const alias = keepIds ? b.tool_use_id : id(results++);
          if (plain) content.push(...plainResult(b, alias, words));
          else {
            const images = Array.isArray(b.content) ? b.content.filter(p => p.type === "image") : [];
            if (images.length && Array.isArray(b.content)) {
              const rest = b.content.filter(p => p.type !== "image");
              content.push({ ...b, tool_use_id: alias, content: rest.length ? rest : "[Images follow the results.]" },
                text("[Images from tool call " + alias + "]"), ...images);
            } else content.push({ ...b, tool_use_id: alias });
          }
        } else if (plain && b.type === "tool_reference") content.push(text("[Tool references omitted.]"));
        else if (words && b.type === "image") content.push(text("[Earlier image omitted.]"));
        else content.push(b);
      }
      if (form === "transcript" && m.role === "assistant") {
        // The small overflow summary may already be all text, yet have a
        // rejected role sequence. Quote replies as transcript data, keeping
        // every user block verbatim. Never fold system instructions into it.
        const reply = content.map(b => b.type === "text" ? b.text : "[non-text data omitted]");
        out[i] = { role: "user", content: [text("[Earlier assistant reply, quoted data] " + JSON.stringify(reply))] };
      } else out[i] = { ...(form === "portable" ? m : rest), role: plain && m.role === "tool" ? "user" : m.role, content };
    }
  }
  return out;
}

function nextPlan(req: TurnRequest, current: Message[], plan: Plan, step: Step, refusal: HistoryRefusal, family: Family): Plan | undefined {
  const { messages } = req;
  const target = step === "message" ? namedMessage(current, refusal, family) : undefined;
  if (step === "message" && target === undefined) return;
  // A result with a trailing note/prompt still belongs to the call before
  // it. Keep every step since the last ordinary user turn in its dialect.
  let active = messages.length;
  while (active && (messages[active - 1]!.role !== "user" || result(messages[active - 1]!))) active--;
  active = Math.max(0, active - 1);
  const next = new Map(plan);
  let first = Infinity;
  const groups = rounds(messages);
  const set = (r: Round, form: Form) => {
    const existing = next.get(r.start);
    const identity = key(messages[r.start]!);
    if (existing?.key === identity && forms.indexOf(existing.form) >= forms.indexOf(form)) return;
    next.set(r.start, { key: identity, form });
    first = Math.min(first, r.start);
  };
  const transcript = step === "words" && refusal.rule === "structure" &&
    !messages.slice(0, active).some(m => m.role === "system") && !groups.some(r => r.calls);
  for (const r of groups) {
    const batch = current.slice(r.start, r.end);
    const named = target !== undefined && r.start <= target && target < r.end;
    if (step === "message" && !named) continue;
    const older = r.end <= active;
    const hasMedia = batch.some(m => blocks(m).some(b => b.type === "image" ||
      (b.type === "tool_result" && Array.isArray(b.content) && b.content.some(p => p.type === "image"))));
    if (step === "words") {
      if (older && transcript && messages[r.start]!.role === "assistant") set(r, "transcript");
      else if (older && hasMedia) set(r, "words");
    } else if (r.calls && (older || named)) set(r, "plain");
    else if (named && hasMedia) set(r, "words");
    else if (batch.some(signed) && (named || older)) set(r, "unsigned");
    else if (r.calls && ((!batch.some(signed) && family !== "google") ||
        (hasMedia && (family === "google" || family === "openai")))) set(r, "portable");
  }
  if (!Number.isFinite(first)) return;
  // A changed prefix invalidates subsequent bound thinking, including
  // redactions. With system/merged entries Anthropic's reported index can
  // be lower than ours. Drop the whole existing run in that case. Newly
  // generated blocks belong to the accepted prefix and are never swept up.
  if (family === "messages" || family === "converse") {
    const ambiguous = messages.some((m, i) => m.role === "system" || m.role === messages[i - 1]?.role);
    for (const r of groups) if ((ambiguous || r.start >= first) && messages.slice(r.start, r.end).some(signed)) set(r, "unsigned");
  }
  return next;
}

/** Wrap the whole family adapter so prefix checks, request signing and
 * streaming still run exactly where they normally do. The engine's summary
 * and ordinary requests, including host-served adapters, use this same door. */
export function withHistoryRecovery(family: Family, send: ProviderAdapter["streamTurn"]): ProviderAdapter["streamTurn"] {
  const accepted = new Map<string, Plan>();
  return async function* (input, ctx) {
    const providerId = ctx.connection.providerId;
    // cacheGroup/cacheSession can be shared by unrelated forks or children.
    // The next model may accept the original calls, images and signatures.
    // Keep the accepted repair for a return to the model that required it.
    const session = input.cacheKey ? JSON.stringify([providerId, input.model, input.cacheKey]) : undefined;
    let plan = session ? accepted.get(session) : undefined;
    let source = plan ? completeToolRounds(input, ctx) : input;
    let request = plan ? { ...source, messages: project(source.messages, plan) } : source;
    const steps: Step[] = ["message", "rounds", "words"];
    let tried = 0;
    for (;;) {
      let retry = false, started = false;
      for await (const event of send(request, ctx)) {
        if (event.type === "error" && !started && !input.signal?.aborted) {
          const refusal = historyRefusals.get(event.error);
          if (refusal) {
            if (!plan) {
              plan = new Map();
              source = completeToolRounds(input, ctx);
              request = source;
            }
            while (tried < steps.length) {
              const step = steps[tried++]!;
              const next = nextPlan(source, request.messages, plan, step, refusal, family);
              if (!next) continue;
              plan = next;
              request = { ...source, messages: project(source.messages, plan) };
              const eventLog = { kind: "provider.request.history-repair", providerId, detail: {
                status: event.error.status!, code: diagnosticCode(event.error), place: refusal.place, rule: refusal.rule, step,
              } };
              diagnostics.add(eventLog);
              ctx.log(eventLog);
              retry = true;
              break;
            }
            if (retry) break; // closes the rejected stream before opening another
          }
        }
        if (event.type !== "request_sent" && event.type !== "retry" && event.type !== "rate_limit" && event.type !== "auth_status") started = true;
        if (event.type === "done" && event.stopReason !== "aborted" && session && plan && tried) {
          accepted.delete(session);
          accepted.set(session, plan);
          if (accepted.size > 128) accepted.delete(accepted.keys().next().value!);
        }
        yield event;
      }
      if (!retry) return;
      if (input.signal?.aborted) {
        yield { type: "done", stopReason: "aborted" };
        return;
      }
    }
  };
}
