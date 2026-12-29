// Ollama's own chat API, which the OpenAI-shaped one can't stand in for: only here does a request name the window the
// model is held at (`options.num_ctx`), and only here can it ask to be refused instead of cut (`truncate`, `shift`).
// Shapes from the maker's source: `ChatRequest`, `ChatResponse`, `Message` and `Metrics` in
// https://github.com/ollama/ollama/blob/main/api/types.go (`truncate` and `shift` from v0.12.6).

import { ProviderStallError } from "../../errors.ts";
import { readWithStall } from "../../sse.ts";
import type { ProviderError, ProviderEvent } from "../../types.ts";

export interface OllamaRequestOptions {
  /** The window to hold the model at. Absent: the server's own, which may be the person's setting. */
  numCtx?: number;
  think?: boolean | "low" | "medium" | "high";
}

interface ChatPart {
  type?: unknown;
  text?: unknown;
  image_url?: { url?: unknown };
}
interface ChatCall {
  id?: string;
  function?: { name?: string; arguments?: unknown };
}
interface ChatMessage {
  role: string;
  content?: string | ChatPart[] | null;
  tool_calls?: ChatCall[];
  tool_call_id?: string;
  reasoning?: unknown;
  reasoning_content?: unknown;
}

const argumentsObject = (given: unknown): unknown => {
  if (typeof given !== "string") return given ?? {};
  try {
    return JSON.parse(given) as unknown;
  } catch {
    // What the model wrote is kept, so it can see its own call.
    return { arguments: given };
  }
};

/** A Chat Completions message as Ollama's own: pictures apart from the text, arguments as an object, a result under its tool's name. */
function nativeMessage(message: ChatMessage, names: ReadonlyMap<string, string>): Record<string, unknown> {
  const parts = Array.isArray(message.content) ? message.content : undefined;
  const content = parts === undefined ? (message.content ?? "") : parts.flatMap((p) => (p.type === "text" && typeof p.text === "string" ? [p.text] : [])).join("\n");
  const images = (parts ?? []).flatMap((p) => (typeof p.image_url?.url === "string" ? [p.image_url.url.replace(/^data:[^,]*,/, "")] : []));
  const thinking = message.reasoning ?? message.reasoning_content;
  const toolName = message.tool_call_id !== undefined ? names.get(message.tool_call_id) : undefined;
  return {
    role: message.role,
    content,
    ...(images.length > 0 ? { images } : {}),
    ...(typeof thinking === "string" && thinking.length > 0 ? { thinking } : {}),
    ...(message.tool_calls !== undefined
      ? { tool_calls: message.tool_calls.map((call) => ({ ...(call.id !== undefined ? { id: call.id } : {}), function: { name: call.function?.name ?? "", arguments: argumentsObject(call.function?.arguments) } })) }
      : {}),
    ...(message.tool_call_id !== undefined ? { tool_call_id: message.tool_call_id } : {}),
    ...(toolName !== undefined ? { tool_name: toolName } : {}),
  };
}

/** The native request for what would have gone as a Chat Completions body. */
export function ollamaRequest(chat: Record<string, unknown>, opts: OllamaRequestOptions): Record<string, unknown> {
  const messages = chat["messages"] as ChatMessage[];
  const names = new Map(messages.flatMap((m) => (m.tool_calls ?? []).flatMap((c): Array<[string, string]> => (c.id !== undefined && c.function?.name !== undefined ? [[c.id, c.function.name]] : []))));
  const limit = chat["max_tokens"] ?? chat["max_completion_tokens"];
  const options = {
    ...(opts.numCtx !== undefined ? { num_ctx: opts.numCtx } : {}),
    ...(typeof limit === "number" ? { num_predict: limit } : {}),
    ...(typeof chat["temperature"] === "number" ? { temperature: chat["temperature"] } : {}),
  };
  return {
    model: chat["model"],
    messages: messages.map((m) => nativeMessage(m, names)),
    ...(chat["tools"] !== undefined ? { tools: chat["tools"] } : {}),
    stream: true,
    // Refused with the reason instead of losing the start of the conversation without a word.
    truncate: false,
    shift: false,
    ...(opts.think !== undefined ? { think: opts.think } : {}),
    ...(Object.keys(options).length > 0 ? { options } : {}),
  };
}

interface NativeChunk {
  model?: string;
  message?: { content?: string; thinking?: string; tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: unknown } }> };
  done?: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
  error?: string;
}

const failure = (message: string): ProviderEvent => ({ type: "error", error: { code: "server", message, retryable: false } satisfies ProviderError });

/** One JSON object a line, as `/api/chat` streams. A line cut between two reads is joined. */
async function* jsonLines(body: ReadableStream<Uint8Array>, opts: { stallTimeoutMs: number; signal?: AbortSignal }): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      if (opts.signal?.aborted === true) throw Object.assign(new Error("provider stream aborted"), { name: "AbortError" });
      const chunk = await readWithStall(reader.read(), opts.stallTimeoutMs, opts.signal);
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        if (line.length > 0) yield line;
      }
    }
    const last = (buffer + decoder.decode()).trim();
    if (last.length > 0) yield last;
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** The stream of one answer as Winter's events. A stream that ends without its `done` line is an answer that broke off. */
export async function* readOllamaStream(body: ReadableStream<Uint8Array>, opts: { stallTimeoutMs: number; signal?: AbortSignal; notOllama?: () => void }): AsyncIterable<ProviderEvent> {
  let started = false;
  let calls = 0;
  try {
    for await (const line of jsonLines(body, opts)) {
      let chunk: NativeChunk;
      try {
        chunk = JSON.parse(line) as NativeChunk;
        // A first line that is not one of Ollama's: something else answers at this address. Nothing has been shown.
        if (!started && opts.notOllama !== undefined && typeof chunk?.message !== "object" && typeof chunk?.done !== "boolean" && typeof chunk?.error !== "string") {
          opts.notOllama();
          return;
        }
      } catch {
        if (!started && opts.notOllama !== undefined) {
          opts.notOllama();
          return;
        }
        yield failure("Ollama sent a line that is not JSON");
        return;
      }
      if (typeof chunk.error === "string") {
        yield failure(chunk.error);
        return;
      }
      if (!started) {
        started = true;
        yield { type: "message_start", ...(chunk.model !== undefined ? { model: chunk.model } : {}) };
      }
      const message = chunk.message;
      if (message?.thinking) yield { type: "thinking_exposed_delta", text: message.thinking };
      if (message?.content) yield { type: "text_delta", text: message.content };
      for (const call of message?.tool_calls ?? []) {
        calls++;
        // Older releases name no id; one is made, different for every call of the conversation.
        const id = call.id !== undefined && call.id.length > 0 ? call.id : `call_${crypto.randomUUID()}`;
        yield { type: "tool_call_start", id, name: call.function?.name ?? "" };
        yield { type: "tool_call_delta", id, argumentsJsonDelta: JSON.stringify(call.function?.arguments ?? {}) };
        yield { type: "tool_call_end", id };
      }
      if (chunk.done === true) {
        yield { type: "usage", inputTokens: chunk.prompt_eval_count ?? 0, outputTokens: chunk.eval_count ?? 0 };
        yield { type: "done", stopReason: chunk.done_reason === "length" ? "max_tokens" : calls > 0 ? "tool_use" : "end_turn" };
        return;
      }
    }
    yield failure("Ollama's answer broke off before its end");
  } catch (err) {
    if (err instanceof ProviderStallError) yield { type: "error", error: { code: "stall", message: err.message, retryable: false } };
    else if (err instanceof Error && err.name === "AbortError") yield { type: "error", error: { code: "aborted", message: err.message, retryable: false } };
    else yield { type: "error", error: { code: "network", message: err instanceof Error ? err.message : String(err), retryable: false } };
  }
}
