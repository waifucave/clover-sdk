// The window Ollama holds a model at. Ollama cuts the start off a conversation that no longer fits and answers as if
// nothing happened, its OpenAI-compatible request has no field for the window, and the default is small (4k on a card
// under 24 GiB, https://docs.ollama.com/context-length). So the window is read from the server before each turn, a
// request that doesn't fit is refused as an overflow (the conversation is compacted), and the runtime is told the
// window so it compacts at that size like any other model's. A server that doesn't say is left to itself.

import { fetchDocument } from "../../http.ts";
import type { EndpointPolicy } from "../../endpoint-policy.ts";
import type { ProviderEvent, TurnRequest } from "../../types.ts";
import { estimatePromptTokens } from "./token-estimate.ts";

/** Loading a large model takes minutes; the turn would have waited for it anyway. */
const LOAD_WAIT_MS = 5 * 60_000;
/** Less room than this (or an eighth of a smaller window) leaves no answer to speak of. */
const LEAST_ANSWER = 1024;

/** Where Ollama's own paths hang from: the configured address less its `/v1`, a path in front of it kept. */
export const ollamaRoot = (baseUrl: string): string => baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");

export interface OllamaServer {
  baseUrl: string;
  policy: EndpointPolicy;
  headers: Record<string, string>;
  signal?: AbortSignal | undefined;
}

/**
 * The `context_length` the server has `model` loaded with: an empty `/api/generate` loads it first
 * (https://docs.ollama.com/faq), so a window the person has changed since is the one read
 * (https://docs.ollama.com/api/ps). `undefined` when the server says nothing of it.
 */
export async function servedWindow(model: string, server: OllamaServer): Promise<number | undefined> {
  const root = ollamaRoot(server.baseUrl);
  const ask = async (path: string, body?: unknown): Promise<unknown> => {
    const response = await fetchDocument(`${root}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? server.headers : { ...server.headers, "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      policy: server.policy,
      maxBodyBytes: 1024 * 1024,
      timeoutMs: LOAD_WAIT_MS,
      ...(server.signal !== undefined ? { signal: server.signal } : {}),
    });
    const text = await response.text();
    return response.ok ? (JSON.parse(text) as unknown) : undefined;
  };
  try {
    if ((await ask("/api/generate", { model, stream: false })) === undefined) return undefined;
    const loaded = ((await ask("/api/ps")) as { models?: Array<{ name?: unknown; model?: unknown; context_length?: unknown }> } | undefined)?.models;
    const window = loaded?.find((m) => [m.name, m.model].some((name) => name === model || name === `${model}:latest`))?.context_length;
    return typeof window === "number" && window > 0 ? window : undefined;
  } catch {
    // Not running, or a proxy without these two: the turn itself says what is wrong.
    return undefined;
  }
}

/** One turn inside the window the server holds the model at. `send` is the ordinary turn. */
export async function* turnInsideWindow(req: TurnRequest, window: number | undefined, stated: number | undefined, send: (req: TurnRequest) => AsyncIterable<ProviderEvent>): AsyncIterable<ProviderEvent> {
  if (window === undefined) {
    yield* send(req);
    return;
  }
  const prompt = estimatePromptTokens([req.system, req.messages, req.tools]);
  const room = window - prompt;
  if (room < Math.min(LEAST_ANSWER, Math.floor(window / 8))) {
    const message = `Ollama holds ${req.model} with room for ${window} tokens and this request is about ${prompt}: it would drop the start of the conversation. Raise the context length in Ollama's settings, or start it with OLLAMA_CONTEXT_LENGTH=64000.`;
    yield { type: "error", error: { code: "bad_request", message, retryable: false, contextOverflow: true, contextWindow: window } };
    return;
  }
  // The answer is held inside the window too: one that runs past it pushes the start of the conversation out.
  const limit = Math.min(req.maxOutputTokens ?? room, room, stated ?? room);
  for await (const event of send({ ...req, maxOutputTokens: limit })) yield event.type === "usage" ? { ...event, contextWindow: window } : event;
}
