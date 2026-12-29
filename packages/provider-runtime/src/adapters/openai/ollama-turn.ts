// A turn to a local Ollama. The turn goes first and nothing is asked before it: a request that names no window is held
// at the server's own, so a window the person set is never shrunk. With truncation and shifting off, a conversation
// that does not fit is refused, never cut; under 32k it is then asked for once more with a window of 32k (the server
// clamps that to what the model holds), and that window goes with every later request, because another one would load
// the model again.

import { ProviderRequestError, fetchDocument } from "../../http.ts";
import { createRetryPolicy } from "../../retry.ts";
import type { ProviderContext, ProviderEvent, TurnRequest } from "../../types.ts";
import { completeToolRounds } from "../tool-rounds.ts";
import { buildChatBody, chatToolResultImagesFor } from "./chat-completions.ts";
import { ollamaRequest, readOllamaStream, type OllamaRequestOptions } from "./ollama-native.ts";
import { servedWindow, turnInsideWindow } from "./ollama-window.ts";
import { estimatePromptTokens } from "./token-estimate.ts";
import {
  EventQueue,
  assertRepresentableTools,
  assertWithinLimits,
  buildHeaders,
  errorEvent,
  identityFor,
  pumpOpenStream,
  resolveAuth,
  resolveEndpoint,
  resolveReasoning,
  type OpenAiAdapterOptions,
  type ResolvedEndpoint,
} from "./shared.ts";

/** The window asked for where the server's own is smaller. */
export const OLLAMA_WINDOW = 32_768;
/** The first release whose chat API takes `truncate` and `shift`; an older one ignores them and cuts. */
const FIRST_WITH_NO_CUT: readonly number[] = [0, 12, 6];
/** A first load of a large model can take minutes before the first byte; the person can stop it at any time. */
const LOAD_HEADER_TIMEOUT_MS = 10 * 60_000;
const LOAD_FAILURE = /requires more system memory|unable to load|failed to load|out of memory|insufficient memory|unable to allocate|llama runner process/i;

/** Kept for the process, not the conversation: a title or a subagent asking with another window loads the model again. */
const servers = new Map<string, "takes-no-cut" | "older">();
const models = new Map<string, { numCtx?: number; window?: number | undefined }>();

/** A model that runs on the maker's machines (`name:cloud`, `name:tag-cloud`): it is left as it was. */
const isCloudModel = (model: string): boolean => /[:-]cloud$/i.test(model);

const olderThan = (version: string, than: readonly number[]): boolean => {
  const parts = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version)?.slice(1).map(Number);
  // A build from source says 0.0.0: it is taken for a new one.
  if (parts === undefined || parts.every((n) => n === 0)) return false;
  for (let i = 0; i < 3; i++) if (parts[i] !== than[i]) return parts[i]! < than[i]!;
  return false;
};

interface Server {
  origin: string;
  endpoint: ResolvedEndpoint;
  headers: Record<string, string>;
  signal?: AbortSignal | undefined;
}

async function get(server: Server, path: string): Promise<unknown> {
  try {
    const response = await fetchDocument(`${server.origin}${path}`, {
      method: "GET",
      headers: server.headers,
      policy: server.endpoint.policy,
      maxBodyBytes: 1024 * 1024,
      timeoutMs: 5000,
      ...(server.signal !== undefined ? { signal: server.signal } : {}),
    });
    return response.ok ? (JSON.parse(await response.text()) as unknown) : undefined;
  } catch {
    return undefined;
  }
}

/** The window a loaded model is held at, as `/api/ps` states it. */
async function heldWindow(server: Server, model: string): Promise<number | undefined> {
  const listed = (await get(server, "/api/ps")) as { models?: Array<{ name?: unknown; model?: unknown; context_length?: unknown }> } | undefined;
  const loaded = listed?.models?.find((m) => [m.name, m.model].some((name) => name === model || name === `${model}:latest`));
  return typeof loaded?.context_length === "number" && loaded.context_length > 0 ? loaded.context_length : undefined;
}

const refusal = (providerCode: string, message: string): ProviderEvent => ({ type: "error", error: { code: "bad_request", providerCode, message, retryable: false } });

export async function* ollamaTurn(
  req: TurnRequest,
  ctx: ProviderContext,
  options: OpenAiAdapterOptions,
  send: (req: TurnRequest) => AsyncIterable<ProviderEvent>,
): AsyncIterable<ProviderEvent> {
  if (isCloudModel(req.model)) {
    yield* send(req);
    return;
  }
  const descriptor = options.descriptors?.(req.model, ctx.connection.providerId);
  let server: Server;
  let chat: Record<string, unknown>;
  let think: OllamaRequestOptions["think"];
  try {
    assertRepresentableTools(req.tools);
    const reasoning = resolveReasoning(req, descriptor);
    assertWithinLimits(req, descriptor, [...((req.tools?.length ?? 0) > 0 ? ["tools"] : [])]);
    chat = buildChatBody(completeToolRounds(req, ctx, "chat"), reasoning, descriptor, false, { providerId: ctx.connection.providerId, toolResultImages: chatToolResultImagesFor(ctx.connection.providerId) });
    think = req.thinking?.type === "disabled" ? false : reasoning.effort === undefined ? undefined : reasoning.effort === "low" || reasoning.effort === "medium" ? reasoning.effort : "high";
    const endpoint = resolveEndpoint(ctx, options);
    const auth = await resolveAuth(ctx, options.authStyle ?? "bearer");
    server = {
      origin: new URL(endpoint.baseUrl).origin,
      endpoint,
      headers: buildHeaders({ policy: endpoint.policy, protocol: { "content-type": "application/json", accept: "application/x-ndjson", ...auth.headers }, identity: identityFor(options, ctx), userSupplied: ctx.connection.headers }),
      signal: req.signal,
    };
  } catch (err) {
    yield errorEvent(err);
    return;
  }

  const stated = descriptor?.maxOutputTokens?.value;
  const olderWay = async function* (): AsyncIterable<ProviderEvent> {
    const window = await servedWindow(req.model, { baseUrl: server.endpoint.baseUrl, policy: server.endpoint.policy, headers: server.headers, signal: req.signal });
    yield* turnInsideWindow(req, window, stated, send);
  };
  if (servers.get(server.origin) === "older") {
    yield* olderWay();
    return;
  }

  const key = `${server.origin} ${req.model}`;
  const known = models.get(key) ?? {};
  models.set(key, known);
  const retry = createRetryPolicy({ ...options.retry, maxRetries: Math.min(options.retry?.maxRetries ?? 5, 5) });

  for (;;) {
    const queue = new EventQueue();
    const sentWindow = known.numCtx;
    let response: Response;
    try {
      response = yield* pumpOpenStream(
        queue,
        {
          url: `${server.origin}/api/chat`,
          headers: server.headers,
          body: JSON.stringify(ollamaRequest(chat, { ...(sentWindow !== undefined ? { numCtx: sentWindow } : {}), ...(think !== undefined ? { think } : {}) })),
          policy: server.endpoint.policy,
          ctx,
          options: { ...options, headerTimeoutMs: options.headerTimeoutMs ?? LOAD_HEADER_TIMEOUT_MS },
          signal: req.signal,
        },
        retry,
        (event) => queue.push(event),
      );
    } catch (err) {
      const refused = err instanceof ProviderRequestError ? err : undefined;
      // A server that went away may come back another version, holding nothing: ask it again.
      if (refused?.code === "network") {
        servers.delete(server.origin);
        models.delete(key);
      }
      if (refused !== undefined && sentWindow !== undefined && refused.status === 500 && LOAD_FAILURE.test(refused.message)) {
        yield refusal("local_model_load_failed", `This computer couldn't load ${req.model} with room for ${sentWindow.toLocaleString("en-US")} tokens. Choose a smaller model for this bot.`);
        return;
      }
      if (refused?.contextOverflow !== true) {
        yield errorEvent(err);
        return;
      }
      // The model is loaded now, so the server can say what it holds it at.
      const window = await heldWindow(server, req.model);
      if (sentWindow === undefined && (window === undefined || window < OLLAMA_WINDOW)) {
        known.numCtx = OLLAMA_WINDOW;
        continue;
      }
      const holds = window ?? sentWindow ?? OLLAMA_WINDOW;
      known.window = holds;
      const instructions = estimatePromptTokens([req.system, req.tools]);
      if (holds < OLLAMA_WINDOW && instructions >= holds) {
        yield refusal("local_model_window_too_small", `${req.model} holds at most ${holds} tokens, and this bot's instructions need about ${instructions}. Choose a model with a longer context.`);
        return;
      }
      yield { type: "error", error: { code: "bad_request", message: `Ollama holds ${req.model} with room for ${holds} tokens, and the conversation no longer fits.`, status: 400, retryable: false, contextOverflow: true, contextWindow: holds } };
      return;
    }

    if (!servers.has(server.origin)) {
      const version = ((await get(server, "/api/version")) as { version?: unknown } | undefined)?.version;
      const older = typeof version === "string" && olderThan(version, FIRST_WITH_NO_CUT);
      servers.set(server.origin, older ? "older" : "takes-no-cut");
      // This answer may be to a conversation cut short: it is dropped before any of it is shown.
      if (older) {
        void response.body?.cancel().catch(() => {});
        yield* olderWay();
        return;
      }
    }
    if (response.body === null) {
      yield { type: "error", error: { code: "network", message: "the provider returned no response body", retryable: false } };
      return;
    }
    for await (const event of readOllamaStream(response.body, { stallTimeoutMs: ctx.stallTimeoutMs, ...(req.signal !== undefined ? { signal: req.signal } : {}) })) {
      retry.commit();
      if (event.type === "usage") {
        known.window ??= await heldWindow(server, req.model);
        yield known.window !== undefined ? { ...event, contextWindow: known.window } : event;
      } else yield event;
    }
    return;
  }
}

/** For rows: what was learned of servers and models is forgotten. */
export function forgetOllama(): void {
  servers.clear();
  models.clear();
}
