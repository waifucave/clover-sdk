// A turn to a local Ollama. The turn goes first and nothing is asked before it: a request that names no window is held
// at the server's own, so a window the person set is never shrunk. With truncation and shifting off, a conversation
// that does not fit is refused, never cut; under 32k it is then asked for once more with a window of 32k (the server
// clamps that to what the model holds), and that window goes with later requests, because another one would load the
// model again. It is looked at again when the model is no longer loaded and either the server was restarted or the
// number is half an hour old. An address without Ollama's own API (a proxy, another server) gets the ordinary turn.

import { ProviderRequestError, fetchDocument } from "../../http.ts";
import { createRetryPolicy } from "../../retry.ts";
import type { ProviderContext, ProviderEvent, TurnRequest } from "../../types.ts";
import { completeToolRounds } from "../tool-rounds.ts";
import { buildChatBody, chatToolResultImagesFor } from "./chat-completions.ts";
import { ollamaRequest, readOllamaStream, type OllamaRequestOptions } from "./ollama-native.ts";
import { ollamaRoot, servedWindow, turnInsideWindow } from "./ollama-window.ts";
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

/** How long a learned fact is acted on before it is looked at again. */
const LOOK_AGAIN_MS = 30 * 60_000;
/** The statuses of a path that isn't there, and Ollama's own 404, which is about the model. */
const NO_SUCH_PATH = new Set([404, 405, 501]);
const MODEL_NOT_FOUND = /model ['"][^'"]+['"] not found/i;

/** Kept for the process, not the conversation: a title or a subagent asking with another window loads the model again. */
const servers = new Map<string, { kind: "takes-no-cut" | "older" | "no-native"; at: number }>();
const models = new Map<string, { numCtx: number; at: number; keptUntil?: number }>();
let clock: () => number = Date.now;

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
  root: string;
  endpoint: ResolvedEndpoint;
  headers: Record<string, string>;
  signal?: AbortSignal | undefined;
}

async function get(server: Server, path: string): Promise<unknown> {
  try {
    const response = await fetchDocument(`${server.root}${path}`, {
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

async function versionOf(server: Server): Promise<string | undefined> {
  const version = ((await get(server, "/api/version")) as { version?: unknown } | undefined)?.version;
  return typeof version === "string" ? version : undefined;
}

interface Holding {
  /** The window the model is loaded with; absent when it isn't loaded. */
  window?: number;
  /** Until when the server says it keeps the model loaded. */
  keptUntil?: number;
  nothingLoaded: boolean;
}

/** What `/api/ps` states of `model`; `undefined` when it can't be read, which says nothing either way. */
async function holding(server: Server, model: string): Promise<Holding | undefined> {
  const listed = (await get(server, "/api/ps")) as { models?: Array<{ name?: unknown; model?: unknown; context_length?: unknown; expires_at?: unknown }> } | undefined;
  if (!Array.isArray(listed?.models)) return undefined;
  const loaded = listed.models.find((m) => [m.name, m.model].some((name) => name === model || name === `${model}:latest`));
  const window = loaded?.context_length;
  const keptUntil = typeof loaded?.expires_at === "string" ? Date.parse(loaded.expires_at) : Number.NaN;
  return {
    nothingLoaded: listed.models.length === 0,
    ...(typeof window === "number" && window > 0 ? { window } : {}),
    ...(Number.isFinite(keptUntil) ? { keptUntil } : {}),
  };
}

/**
 * The window asked for a model, brought up to date before it is asked for again. A model found loaded with a larger one is
 * asked for at that size. A model no longer loaded is left to the server's own window once more when it was put out before
 * its time (the server was restarted), or when the number is old: the person may have changed their setting since.
 */
async function windowToAsk(server: Server, model: string, key: string): Promise<number | undefined> {
  const learned = models.get(key);
  if (learned === undefined) return undefined;
  const held = await holding(server, model);
  if (held?.window !== undefined) learned.numCtx = Math.max(learned.numCtx, held.window);
  else if (held !== undefined && (clock() - learned.at >= LOOK_AGAIN_MS || (held.nothingLoaded && learned.keptUntil !== undefined && clock() < learned.keptUntil))) {
    models.delete(key);
    return undefined;
  }
  return learned.numCtx;
}

/** Sending it again changes nothing here, but another model may answer. */
const refusal = (providerCode: string, message: string): ProviderEvent => ({ type: "error", error: { code: "bad_request", providerCode, message, retryable: false, mayFallBack: true } });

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
      root: ollamaRoot(endpoint.baseUrl),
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
  // An address without Ollama's own API: the ordinary turn, which says itself what is wrong if it is gone.
  const plainWay = async function* (): AsyncIterable<ProviderEvent> {
    for await (const event of send(req)) {
      if (event.type === "error" && event.error.code === "network") servers.delete(server.root);
      yield event;
    }
  };
  const learnt = servers.get(server.root);
  if (learnt?.kind === "older") {
    // It may have updated itself since.
    if (clock() - learnt.at >= LOOK_AGAIN_MS) {
      const version = await versionOf(server);
      if (version !== undefined && !olderThan(version, FIRST_WITH_NO_CUT)) servers.delete(server.root);
      else if (version !== undefined) learnt.at = clock();
    }
    if (servers.has(server.root)) {
      yield* olderWay();
      return;
    }
  }
  if (learnt?.kind === "no-native") {
    if (clock() - learnt.at < LOOK_AGAIN_MS) {
      yield* plainWay();
      return;
    }
    servers.delete(server.root);
  }

  const key = `${server.root} ${req.model}`;
  let numCtx = await windowToAsk(server, req.model, key);
  const retry = createRetryPolicy({ ...options.retry, maxRetries: Math.min(options.retry?.maxRetries ?? 5, 5) });

  for (;;) {
    const queue = new EventQueue();
    const sentWindow = numCtx;
    let response: Response;
    try {
      response = yield* pumpOpenStream(
        queue,
        {
          url: `${server.root}/api/chat`,
          headers: server.headers,
          body: JSON.stringify(ollamaRequest(chat, { ...(sentWindow !== undefined ? { numCtx: sentWindow } : {}), ...(think !== undefined ? { think } : {}) })),
          policy: server.endpoint.policy,
          ctx,
          options: { ...options, headerTimeoutMs: options.headerTimeoutMs ?? LOAD_HEADER_TIMEOUT_MS },
          signal: req.signal,
          // No such path is no passing fault: it is not tried again.
          onRefused: (refused) => {
            if (NO_SUCH_PATH.has(refused.status)) retry.commit();
          },
        },
        retry,
        (event) => queue.push(event),
      );
    } catch (err) {
      const refused = err instanceof ProviderRequestError ? err : undefined;
      // A server that went away may come back another version, holding nothing: ask it again.
      if (refused?.code === "network") {
        servers.delete(server.root);
        models.delete(key);
      }
      if (refused !== undefined && sentWindow !== undefined && refused.status === 500 && LOAD_FAILURE.test(refused.message)) {
        yield refusal("local_model_load_failed", `This computer couldn't load ${req.model} with room for ${sentWindow.toLocaleString("en-US")} tokens. Choose a smaller model for this bot.`);
        return;
      }
      if (refused?.status !== undefined && NO_SUCH_PATH.has(refused.status) && !MODEL_NOT_FOUND.test(refused.message)) {
        servers.set(server.root, { kind: "no-native", at: clock() });
        yield* plainWay();
        return;
      }
      if (refused?.contextOverflow !== true) {
        yield errorEvent(err);
        return;
      }
      // The model is loaded now, so the server can say what it holds it at. A read that fails says nothing of its size.
      let window = (await holding(server, req.model))?.window;
      window ??= (await holding(server, req.model))?.window;
      if (sentWindow === undefined && window !== undefined && window < OLLAMA_WINDOW) {
        numCtx = OLLAMA_WINDOW;
        models.set(key, { numCtx, at: clock() });
        continue;
      }
      const holds = window ?? sentWindow;
      const instructions = estimatePromptTokens([req.system, req.tools]);
      if (holds !== undefined && holds < OLLAMA_WINDOW && instructions >= holds) {
        yield refusal("local_model_window_too_small", `${req.model} holds at most ${holds} tokens, and this bot's instructions need about ${instructions}. Choose a model with a longer context.`);
        return;
      }
      const message = holds === undefined ? `The conversation no longer fits the window Ollama holds ${req.model} with.` : `Ollama holds ${req.model} with room for ${holds} tokens, and the conversation no longer fits.`;
      yield { type: "error", error: { code: "bad_request", message, status: 400, retryable: false, contextOverflow: true, ...(window !== undefined ? { contextWindow: window } : {}) } };
      return;
    }

    if (!servers.has(server.root)) {
      // One read can fail of itself, and an old server would then keep an answer it cut. One still unread is not
      // remembered, so the next turn asks again.
      const version = (await versionOf(server)) ?? (await versionOf(server));
      if (version !== undefined) {
        const older = olderThan(version, FIRST_WITH_NO_CUT);
        servers.set(server.root, { kind: older ? "older" : "takes-no-cut", at: clock() });
        // This answer may be to a conversation cut short: it is dropped before any of it is shown.
        if (older) {
          void response.body?.cancel().catch(() => {});
          yield* olderWay();
          return;
        }
      }
    }
    if (response.body === null) {
      yield { type: "error", error: { code: "network", message: "the provider returned no response body", retryable: false } };
      return;
    }
    const format = { ollama: true };
    // A window under 32k that nobody asked for is not told: the engine would compact to it, and the refusal that has 32k
    // asked for would never come. One that cut an answer short has 32k asked for from the next request.
    let filled = false;
    for await (const event of readOllamaStream(response.body, { stallTimeoutMs: ctx.stallTimeoutMs, notOllama: () => (format.ollama = false), ...(req.signal !== undefined ? { signal: req.signal } : {}) })) {
      retry.commit();
      if (event.type === "usage") {
        const held = await holding(server, req.model);
        const learned = models.get(key);
        if (learned !== undefined && held?.keptUntil !== undefined) learned.keptUntil = held.keptUntil;
        const window = held?.window;
        const unasked = sentWindow === undefined && window !== undefined && window < OLLAMA_WINDOW;
        filled = unasked && event.inputTokens + event.outputTokens >= window - 1;
        yield window !== undefined && !unasked ? { ...event, contextWindow: window } : event;
      } else {
        if (filled && event.type === "done" && event.stopReason === "max_tokens") models.set(key, { numCtx: OLLAMA_WINDOW, at: clock() });
        yield event;
      }
    }
    if (!format.ollama) {
      servers.set(server.root, { kind: "no-native", at: clock() });
      yield* plainWay();
    }
    return;
  }
}

/** For rows: what was learned of servers and models is forgotten. */
export function forgetOllama(): void {
  servers.clear();
  models.clear();
  clock = Date.now;
}

/** For rows: the time learned facts are dated with. */
export function setOllamaClock(now: () => number): void {
  clock = now;
}
