// The Responses API's WebSocket mode, with `previous_response_id` continuity (2026-12-10).
//
// For a provider whose catalog row says its Responses API takes the mode (`websocket: "responses"`) and
// may chain turns over it (`continuity: "previous-response"`) -- `openai` and `xai` -- a conversation keeps
// ONE socket to the `wss:` form of the turn URL. Each turn is a `response.create` frame carrying the
// ordinary Responses body (without `stream`); after a turn that completed on the socket, the next one
// carries `previous_response_id` and ONLY the input items that follow what the server already holds.
// `store` stays `false`: the documented connection-local cache is what resolves the id ("WebSocket mode is
// compatible with both Zero Data Retention (ZDR) and `store=false`", developers.openai.com WebSocket mode
// guide; docs.x.ai WebSocket mode: "the server keeps the prior state in memory on the open socket").
//
// THE DELTA RULE. A turn is sent as a delta only when ALL of these hold, else the full input goes:
//   - every field of the body except `input` is identical to the previous turn's (model, effort, tools,
//     instructions, tool choice, include, max tokens, cache key, ...);
//   - the new input starts with the previous turn's full input, item for item, in the mapped wire form;
//   - the items after it are exactly the previous response rendered the way the engine will replay it:
//     the turn's own events folded into an assistant message (text runs and tool calls in order, the
//     native state) and mapped by `mapResponsesInput` -- so encrypted reasoning items, calls and text must
//     all match what this adapter would send;
//   - at least one item follows.
// A miss of any kind is never an error: it is a full request (`previous_response_id` absent).
//
// FALLBACKS. A turn never fails only because the socket did:
//   - `previous_response_not_found` on a delta -> one full request on the same socket;
//   - the socket closed before the turn's first event (a drop, the 60-minute limit) -> one full request on
//     a new socket;
//   - no first event within the header timeout, on a socket that never answered -> the turn runs over HTTP and
//     the conversation stays there;
//   - any other failure before the first event (an `error` frame) -> the turn runs over HTTP,
//     exactly as it would have without the socket, with every recovery that path has; two such turns in a
//     row (a model that does not take the mode) keep the conversation on HTTP;
//   - a handshake the provider refused (it answered, and not with a socket) -> HTTP for the rest of the
//     conversation;
//   - a line that was lost (no connection, no answer within `connectTimeoutMs`, a busy server's 429 or 5xx, a
//     socket closed under the turn twice, one that had answered before and fell silent, a changed network) ->
//     HTTP for this conversation, for a minute, and twice as long each time in a row, up to a quarter of an hour;
//   - AFTER the first event, a dropped socket ends the turn the way a dropped HTTP stream does: the stream
//     ended before `response.completed`, a non-retryable error (bytes flowed, nothing is replayed). The
//     next turn is a full request on a new socket.
// Abort closes the socket (there is no documented cancel event), so the next turn is full.
//
// The handshake goes to the URL the HTTP request would use, checked by the same endpoint policy, with the
// same headers the adapter built for it (minus the body headers). A call running inside
// `runWithProviderTransport` (a model plugin's adapter on the keyed fetch) opens one only through the socket door in
// scope with it (`runWithProviderSocket`, the plugin's keyed socket); without a door it never opens one. Through the
// door, a socket is known by its headers without the call's credential placeholder (`door.identity`), so the turns of
// one conversation share it although each call has a fresh placeholder.
//
// ROWS. A row names its api base (`{ api }`: the socket is used only when the turn's endpoint IS that base, a
// generated one) or takes the user's own endpoint (`{ userEndpoint: true }`, Azure's preview surface: any `https:`
// endpoint that is not a local one, at the `wss:` form of the turn URL, query kept).
//
// TWO MORE RULES (2026-12-11): two `previous_response_not_found` in a row for one conversation stop chaining it (every
// later turn sends its whole input, on the socket); and two refused handshakes in a row for one provider and socket
// URL skip the socket for every conversation there for an hour. A lost line never does: it says nothing of the
// provider. A handshake refused 401 or 403 (a stale token, which only the HTTP path renews) is neither: that turn runs
// over HTTP, and the next tries the socket again; twice in a row and it counts as a lost line. Bun's socket names the
// status only in its error's words; where a platform's says nothing at all (Node's), it counts as a lost line.
//
// EVERY FALL BACK IS LOGGED ONCE (`provider.request.connection`, with `next: "http"`), with its reason: a turn that
// tried the socket says why it left it. A turn that skips it says so once for a conversation that said nothing yet since
// its last turn on the socket, not at every step.

import { loadCatalog, type WinterCatalog } from "@waifucave/clover-provider-catalog";
import { ProviderStallError, streamFailure } from "../../errors.ts";
import type { EndpointPolicy } from "../../endpoint-policy.ts";
import { ProviderBodyLimitError, providerTransportActive } from "../../http.ts";
import { providerSocketDoor, type ProviderSocketDoor, type ProviderWebSocketLike } from "../../socket-transport.ts";
import type { ContentBlockLike, ProviderContext, ProviderEvent, ProviderMessageLike } from "../../types.ts";
import { logTurnConnection, watchTurnNetwork } from "../turn-connection.ts";
import { lostNetwork, networkAddresses } from "../../turn-pool.ts";

/** Construction options for the mode. Absent fields take the defaults below. */
export interface ResponsesWebSocketOptions {
  /**
   * The providers whose Responses API takes the mode, each with the api base its row names. The socket is
   * used only when the turn's endpoint IS that base (a generated endpoint, never a user-entered one).
   * Default: the bundled catalog's rows with `websocket: "responses"` and `continuity: "previous-response"`.
   */
  rows?: (providerId: string) => ResponsesWebSocketRow | undefined;
  /** An idle socket is closed after this long. Default 5 minutes. */
  idleCloseMs?: number;
  /** A socket is replaced before a turn once it is this old (OpenAI closes at 60 minutes, xAI at 59). Default 50 minutes. */
  maxConnectionAgeMs?: number;
  /** How long the handshake may take before the turn goes over HTTP (and the conversation stays there). Default 5 seconds. */
  connectTimeoutMs?: number;
  /** `false` turns the mode off for this adapter. */
  enabled?: boolean;
}

/** A provider's WebSocket row: its api base (a generated endpoint only), or the user's own `https:` endpoint (Azure's preview surface). */
export type ResponsesWebSocketRow = { api: string } | { userEndpoint: true };

export const DEFAULT_IDLE_CLOSE_MS = 5 * 60_000;
export const DEFAULT_MAX_CONNECTION_AGE_MS = 50 * 60_000;
export const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
/** Turns in a row that fail on the socket before their first event before the conversation stays on HTTP. */
const MAX_PRE_EVENT_FAILURES = 2;
/** Conversations whose socket state is kept at once; the least recently used idle one is closed past it. */
const MAX_CONVERSATIONS = 32;
/** `previous_response_not_found` answers in a row after which a conversation stops chaining. */
const MAX_NOT_FOUND_IN_A_ROW = 2;
/** Refused handshakes in a row for one provider and socket URL after which the socket is skipped there... */
const MAX_REFUSED_HANDSHAKES = 2;
/** ...for this long. */
export const REFUSED_HANDSHAKE_SKIP_MS = 60 * 60_000;
/** How long a conversation whose line was lost stays on HTTP: twice as long each time in a row, up to the second. */
export const LOST_LINE_PAUSE_MS = 60_000;
export const LOST_LINE_PAUSE_MAX_MS = 15 * 60_000;

let bundledRows: Map<string, ResponsesWebSocketRow> | undefined;

/**
 * A catalog's WebSocket rows as the `rows` option: the providers with `websocket: "responses"` and `continuity:
 * "previous-response"`, each with its api base, or, for a row with no api base (its endpoint is the user's own), `{
 * userEndpoint: true }`.
 */
export function websocketRowsOf(catalog: WinterCatalog): (providerId: string) => ResponsesWebSocketRow | undefined {
  const rows = catalogRows(catalog);
  return (providerId) => rows.get(providerId);
}

/** A catalog's WebSocket rows: provider id -> row. */
function catalogRows(catalog: WinterCatalog): Map<string, ResponsesWebSocketRow> {
  const rows = new Map<string, ResponsesWebSocketRow>();
  for (const p of catalog.providers) {
    if (p.websocket !== "responses" || p.continuity !== "previous-response") continue;
    const api = p.defaultEndpoints.api;
    if (typeof api === "string" && api.length > 0) rows.set(p.id, { api: trimSlash(api) });
    else if (api === undefined) rows.set(p.id, { userEndpoint: true });
  }
  return rows;
}

/** Provider and socket URL -> refused handshakes in a row, and until when the socket is skipped there. */
const refusedHandshakes = new Map<string, { count: number; skipUntil: number }>();

function handshakeSkipped(key: string): boolean {
  const memo = refusedHandshakes.get(key);
  if (memo === undefined || memo.skipUntil === 0) return false;
  if (Date.now() < memo.skipUntil) return true;
  refusedHandshakes.delete(key);
  return false;
}

function noteHandshake(key: string, opened: boolean): void {
  if (opened) {
    refusedHandshakes.delete(key);
    return;
  }
  const memo = refusedHandshakes.get(key) ?? { count: 0, skipUntil: 0 };
  memo.count += 1;
  if (memo.count >= MAX_REFUSED_HANDSHAKES) memo.skipUntil = Date.now() + REFUSED_HANDSHAKE_SKIP_MS;
  refusedHandshakes.set(key, memo);
}

function trimSlash(url: string): string {
  return url.endsWith("/") ? url.slice(0, -1) : url;
}

/** What `responsesTurn` knows when it decides whether a turn may go over the socket. */
export interface SocketTurnRequest {
  providerId: string;
  log: ProviderContext["log"];
  cacheKey: string | undefined;
  /** The resolved endpoint: its base, whether it is the adapter's generated one, and its policy. */
  endpoint: { baseUrl: string; generated: boolean; policy: EndpointPolicy };
  /** The https URL the HTTP request goes to. */
  url: string;
  headers: Record<string, string>;
  headerTimeoutMs: number;
  stallTimeoutMs: number;
  maxBodyBytes: number;
  signal: AbortSignal | undefined;
  /** Telemetry: bytes received (never content). */
  onBytes: (n: number) => void;
  /** Renders one assistant message the way this request's input renders history. */
  render: (assistant: ProviderMessageLike) => unknown[];
  /** The stream events that end a response. */
  terminalEvents: ReadonlySet<string>;
}

/**
 * The socket for this turn, or `undefined` when the turn goes over HTTP: the mode is off (`enabled: false`, which
 * holds through a socket door too) or the row does not take it, the endpoint is not the row's own, there is no
 * conversation key, a transport hook is in scope without a socket door, the handshake was refused before (this
 * conversation's, or twice in the last hour for this provider and URL), the conversation's line was lost a moment ago,
 * or another turn of the conversation is in flight.
 */
export function socketTurnFor(options: ResponsesWebSocketOptions, req: SocketTurnRequest): ResponsesSocketTurn | undefined {
  if (options.enabled === false) return undefined;
  if (req.cacheKey === undefined || req.cacheKey.length === 0) return undefined;
  const door = providerSocketDoor();
  if (providerTransportActive() && door === undefined) return undefined;
  const row = options.rows !== undefined ? options.rows(req.providerId) : (bundledRows ??= catalogRows(loadCatalog())).get(req.providerId);
  if (row === undefined) return undefined;
  if ("api" in row) {
    if (!req.endpoint.generated || trimSlash(row.api) !== req.endpoint.baseUrl) return undefined;
  } else if (req.endpoint.policy.local || !req.url.startsWith("https:")) {
    // The user's own endpoint: only a remote `https:` one (its `wss:` form), never a local server.
    return undefined;
  }
  const socketUrl = socketUrlFor(req.url, req.endpoint.policy);
  if (socketUrl === undefined) return undefined;
  const handshakeKey = `${req.providerId}\u0000${socketUrl}`;
  const key = `${req.providerId}\u0000${req.url}\u0000${req.cacheKey}`;
  const chain = chainFor(key);
  if (chain.busy || chain.httpOnly || Date.now() < chain.pausedUntil || handshakeSkipped(handshakeKey)) {
    if (!chain.told) logTurnConnection(req.log, req.providerId, performance.now(), chain.busy ? "socket_busy" : "socket_skipped", "http", 1);
    chain.told = true;
    return undefined;
  }
  return new ResponsesSocketTurn(chain, socketUrl, req, {
    idleCloseMs: options.idleCloseMs ?? DEFAULT_IDLE_CLOSE_MS,
    maxConnectionAgeMs: options.maxConnectionAgeMs ?? DEFAULT_MAX_CONNECTION_AGE_MS,
    connectTimeoutMs: options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
  }, door, handshakeKey);
}

/** The `wss:` (or, for a loopback `http:` base, `ws:`) form of a turn URL the endpoint policy accepts as its own first hop. */
export function socketUrlFor(url: string, policy: EndpointPolicy): string | undefined {
  const verdict = policy.evaluateRedirect(url);
  if (!verdict.ok || !verdict.sameOrigin) return undefined;
  const parsed = new URL(url);
  if (parsed.protocol === "https:") parsed.protocol = "wss:";
  else if (parsed.protocol === "http:") parsed.protocol = "ws:";
  else return undefined;
  return parsed.toString();
}

// --- per-conversation state ---------------------------------------------------------------------------------

interface ChainLink {
  /** The body without `input`, as sent. */
  rest: string;
  /** The full input of that turn, each item serialized. */
  input: string[];
  /** The response, rendered as the next request will replay it, each item serialized. */
  replay: string[];
  responseId: string;
}

interface Chain {
  key: string;
  socket: ResponsesSocket | undefined;
  /** What the socket was opened with (URL and headers): a change opens a new one. */
  socketIdentity: string | undefined;
  last: ChainLink | undefined;
  busy: boolean;
  /** The handshake was refused, or the socket failed turns before their first event twice in a row: HTTP for the rest of the conversation. */
  httpOnly: boolean;
  /** Until when it stays on HTTP because its line was lost, and how often that happened in a row. */
  pausedUntil: number;
  lost: number;
  /** Handshakes in a row refused 401 or 403. */
  authRefused: number;
  /** Why it is on HTTP was logged, since its last turn on the socket. */
  told: boolean;
  /** Turns in a row the socket failed before their first event (other than not-found and a lost line). */
  preEventFailures: number;
  /** Chained turns in a row answered `previous_response_not_found`; at `MAX_NOT_FOUND_IN_A_ROW` the conversation stops chaining. */
  notFoundInARow: number;
  /** Every turn sends its whole input (the server lost the chain twice in a row). */
  noChain: boolean;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
}

const chains = new Map<string, Chain>();

function chainFor(key: string): Chain {
  let chain = chains.get(key);
  if (chain !== undefined) {
    chains.delete(key);
    chains.set(key, chain);
    return chain;
  }
  chain = { key, socket: undefined, socketIdentity: undefined, last: undefined, busy: false, httpOnly: false, pausedUntil: 0, lost: 0, authRefused: 0, told: false, preEventFailures: 0, notFoundInARow: 0, noChain: false, idleTimer: undefined };
  chains.set(key, chain);
  if (chains.size > MAX_CONVERSATIONS) {
    for (const old of chains.values()) {
      if (old === chain || old.busy) continue;
      dropChain(old);
      break;
    }
  }
  return chain;
}

function dropChain(chain: Chain): void {
  closeChainSocket(chain);
  chains.delete(chain.key);
}

/** The line was lost: this conversation goes over HTTP for a while. */
function pauseChain(chain: Chain): void {
  chain.pausedUntil = Date.now() + Math.min(LOST_LINE_PAUSE_MS * 2 ** chain.lost++, LOST_LINE_PAUSE_MAX_MS);
}

function closeChainSocket(chain: Chain): void {
  if (chain.idleTimer !== undefined) clearTimeout(chain.idleTimer);
  chain.idleTimer = undefined;
  chain.socket?.close();
  chain.socket = undefined;
  chain.socketIdentity = undefined;
  chain.last = undefined;
}

/**
 * Closes every Responses socket this process holds and forgets every conversation's chain and every refused-handshake
 * note. A host may call it before it exits.
 */
export function closeResponsesWebSockets(): void {
  for (const chain of [...chains.values()]) dropChain(chain);
  refusedHandshakes.clear();
}

/** Test-only: what the module holds for a conversation key's socket (`undefined` when none). */
export function responsesSocketStateForTest(): Array<{ key: string; open: boolean; chained: boolean; httpOnly: boolean; paused: boolean; noChain: boolean }> {
  return [...chains.values()].map((c) => ({ key: c.key, open: c.socket !== undefined && !c.socket.closed, chained: c.last !== undefined, httpOnly: c.httpOnly, paused: Date.now() < c.pausedUntil, noChain: c.noChain }));
}

// --- the socket ---------------------------------------------------------------------------------------------

function abortError(): Error {
  const err = new Error("provider stream aborted");
  err.name = "AbortError";
  return err;
}

/** Why a handshake opened no socket: the provider won't, the key isn't taken, or the line was lost on the way. */
type NotOpened = "refused" | "auth-refused" | "lost";

/** A keyed socket's own refusals: asking again changes nothing. */
const REFUSED_CODES: ReadonlySet<unknown> = new Set(["refused", "redirect_refused", "host_not_declared", "insecure_url", "unknown_auth", "ambiguous_auth", "credential_header"]);

function whyNotOpened(event: { status?: number; code?: string; message?: string } | undefined): NotOpened {
  // Bun's socket has the status in its error's words alone: "... failed: Expected 101 status code: 426".
  const answered = /Expected 101 status code(?:: (\d{3}))?/.exec(typeof event?.message === "string" ? event.message : "");
  const status = event?.status ?? (answered?.[1] !== undefined ? Number(answered[1]) : undefined);
  if (status === 401 || status === 403 || event?.code === "no_credential") return "auth-refused";
  // Busy or down for the moment: that says nothing of the mode.
  if (status !== undefined && (status === 408 || status === 429 || status >= 500)) return "lost";
  return status !== undefined || answered !== null || REFUSED_CODES.has(event?.code) ? "refused" : "lost";
}

class ResponsesSocket {
  closed = false;
  /** It has answered a turn. */
  answered = false;
  addresses: string[] | undefined;
  readonly openedAt = Date.now();
  private readonly frames: string[] = [];
  private wake: (() => void) | undefined;
  /** Bytes received since `resetTurn`, for the body cap. */
  turnBytes = 0;
  onBytes: ((n: number) => void) | undefined;

  private constructor(private readonly ws: WebSocket | ProviderWebSocketLike) {}

  /**
   * Opens a socket (through `door` when there is one), or says why it did not open; one not open within `timeoutMs`,
   * or aborted, is `lost`.
   */
  static open(url: string, headers: Record<string, string>, timeoutMs: number, signal: AbortSignal | undefined, door?: ProviderSocketDoor): Promise<ResponsesSocket | NotOpened> {
    return new Promise((resolve) => {
      if (signal?.aborted === true) return resolve("lost");
      let ws: WebSocket | ProviderWebSocketLike;
      try {
        if (door !== undefined) ws = door.open(url, headers);
        else {
          // `globalThis.WebSocket` looked up per call, so a wrapper installed after this module loaded applies.
          const Ctor = globalThis.WebSocket as unknown as new (url: string, init: { headers: Record<string, string> }) => WebSocket;
          ws = new Ctor(url, { headers });
        }
      } catch {
        return resolve("lost");
      }
      const socket = new ResponsesSocket(ws);
      let settled = false;
      const settle = (value: ResponsesSocket | NotOpened): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (value !== socket) socket.close();
        resolve(value);
      };
      const timer = setTimeout(() => settle("lost"), timeoutMs);
      const onAbort = (): void => settle("lost");
      signal?.addEventListener("abort", onAbort, { once: true });
      ws.binaryType = "arraybuffer";
      ws.onopen = () => {
        // Where the platform can, the socket does not keep the process alive on its own.
        (ws as unknown as { unref?: () => void }).unref?.();
        settle(socket);
      };
      ws.onerror = (event?: { status?: number; code?: string; message?: string }) => settle(whyNotOpened(event));
      ws.onclose = () => {
        socket.markClosed();
        settle("lost");
      };
      ws.onmessage = (event: { data: unknown }) => socket.receive(event.data);
    });
  }

  private receive(data: unknown): void {
    const text = typeof data === "string" ? data : data instanceof ArrayBuffer ? new TextDecoder().decode(data) : ArrayBuffer.isView(data) ? new TextDecoder().decode(data) : undefined;
    if (text === undefined) return;
    const n = Buffer.byteLength(text);
    this.turnBytes += n;
    this.onBytes?.(n);
    this.frames.push(text);
    this.wakeReader();
  }

  private markClosed(): void {
    this.closed = true;
    this.wakeReader();
  }

  private wakeReader(): void {
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }

  /** Forgets frames that arrived between turns (a late notice) and resets the turn's byte count. */
  resetTurn(): void {
    this.frames.length = 0;
    this.turnBytes = 0;
  }

  send(frame: string): boolean {
    if (this.closed) return false;
    try {
      this.ws.send(frame);
      return true;
    } catch {
      return false;
    }
  }

  /** The next frame; `undefined` once the socket closed with nothing left. Throws a stall or an abort. */
  async next(silenceMs: number, signal: AbortSignal | undefined, silence: () => Error): Promise<string | undefined> {
    for (;;) {
      const frame = this.frames.shift();
      if (frame !== undefined) return frame;
      if (this.closed) return undefined;
      if (signal?.aborted === true) throw abortError();
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          cleanup();
          reject(silence());
        }, silenceMs);
        const onAbort = (): void => {
          cleanup();
          reject(abortError());
        };
        const cleanup = (): void => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          this.wake = undefined;
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        this.wake = () => {
          cleanup();
          resolve();
        };
      });
    }
  }

  close(): void {
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      // already closing
    }
    this.wakeReader();
  }
}

// --- one turn -----------------------------------------------------------------------------------------------

function errorCodeOf(frame: Record<string, unknown>): string | undefined {
  const error = frame["error"];
  const code = error !== null && typeof error === "object" ? (error as { code?: unknown }).code : frame["code"];
  return typeof code === "string" ? code : undefined;
}

function parseFrame(text: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(text) as unknown;
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The same reading of fragmented tool arguments the stream assembler makes. */
function parseToolArguments(argumentsJson: string): unknown {
  if (argumentsJson.trim().length === 0) return {};
  try {
    return JSON.parse(argumentsJson);
  } catch {
    return { __winter_unparsed_arguments: argumentsJson };
  }
}

type FirstFrame = { ok: true; frame: string } | { ok: false; reason: "not-found" | "closed" | "silent" | "lost" | "other" };

/** What the last turn sent: the body's own size, and whether it chained (`previous_response_id`). For tests and the measurement. */
export interface SocketTurnSent {
  bytes: number;
  chained: boolean;
  items: number;
}

/**
 * One turn's use of a conversation's socket. `start` sends the request and waits for its first event;
 * `frames` yields the rest; `observe` sees every mapped event; `finish` always runs.
 */
export class ResponsesSocketTurn {
  /** What this turn sent last (after any resend). */
  sent: SocketTurnSent | undefined;
  private rest = "";
  private input: unknown[] = [];
  private inputKeys: string[] = [];
  private first: string | undefined;
  private inFlight = false;
  private sawCompleted = false;
  private failed = false;
  private responseId: string | undefined;
  // The engine's fold of this turn (stream-assembler.ts): text runs and calls in order, native state.
  private readonly ordered: Array<{ kind: "text"; text: string } | { kind: "call"; id: string }> = [];
  private textOpen = false;
  private readonly calls = new Map<string, { name: string; args: string }>();
  private nativeItems: unknown[] | undefined;

  constructor(
    private readonly chain: Chain,
    private readonly socketUrl: string,
    private readonly req: SocketTurnRequest,
    private readonly limits: { idleCloseMs: number; maxConnectionAgeMs: number; connectTimeoutMs: number },
    /** The socket door in scope (a model plugin's keyed socket), or `undefined` for the platform's `WebSocket`. */
    private readonly door?: ProviderSocketDoor,
    /** Provider and socket URL, for the refused-handshake note. */
    private readonly handshakeKey?: string,
  ) {
    chain.busy = true;
    if (chain.idleTimer !== undefined) clearTimeout(chain.idleTimer);
    chain.idleTimer = undefined;
  }

  /**
   * Sends `body` (the request exactly as HTTP would send it) and waits for the first event. `true`: the
   * turn runs on the socket (`frames`). `false`: run it over HTTP; nothing of it reached the caller.
   */
  async start(body: string): Promise<boolean> {
    const parsed = parseFrame(body);
    if (parsed === undefined || !Array.isArray(parsed["input"])) return false;
    const { input, stream: _stream, background: _background, previous_response_id: _previous, ...rest } = parsed;
    this.input = input as unknown[];
    this.rest = JSON.stringify(rest);
    this.inputKeys = this.input.map((item) => JSON.stringify(item));

    if (!(await this.ensureSocket())) return false;
    const delta = this.delta();
    let first = await this.sendAndWait(delta);
    if (!first.ok && first.reason === "not-found" && delta !== undefined) {
      this.chain.last = undefined;
      // The server lost the chain twice in a row: this conversation stops chaining (whole input, on the socket).
      if (++this.chain.notFoundInARow >= MAX_NOT_FOUND_IN_A_ROW) this.chain.noChain = true;
      first = await this.sendAndWait(undefined);
    } else if (!first.ok && first.reason === "closed") {
      this.chain.last = undefined;
      if (await this.ensureSocket()) first = await this.sendAndWait(undefined);
    }
    // A chained turn the server took: the not-found count starts over.
    if (first.ok && this.sent?.chained === true) this.chain.notFoundInARow = 0;
    if (!first.ok) {
      this.chain.last = undefined;
      // A socket that opened but sent no first event in time: one strike, the conversation stays on HTTP.
      if (first.reason === "silent") this.chain.httpOnly = true;
      const lost = first.reason === "closed" || first.reason === "lost";
      if (lost && this.req.signal?.aborted !== true && !(Date.now() < this.chain.pausedUntil)) pauseChain(this.chain);
      // A provider or model that does not take the mode answers every turn with an error before any event;
      // twice in a row and the conversation stays on HTTP rather than paying a failed frame each turn.
      if (!lost && this.req.signal?.aborted !== true && ++this.chain.preEventFailures >= MAX_PRE_EVENT_FAILURES) {
        this.chain.httpOnly = true;
        closeChainSocket(this.chain);
      }
      // A response may still be running on it: closing is the only documented way to stop it.
      if (this.inFlight) closeChainSocket(this.chain);
      return false;
    }
    if (this.chain.socket !== undefined) this.chain.socket.answered = true;
    this.chain.preEventFailures = this.chain.lost = 0;
    this.chain.told = false;
    this.first = first.frame;
    return true;
  }

  private began = performance.now();
  private told = false;
  /** This turn goes over HTTP after all: said once, whoever finds it first. An interrupted turn goes nowhere. */
  fellBack(reason: Parameters<typeof logTurnConnection>[3] = "socket_error", start = this.began): void {
    if (this.told || this.req.signal?.aborted === true) return;
    this.told = this.chain.told = true;
    logTurnConnection(this.req.log, this.req.providerId, start, reason, "http", Math.max(1, this.sends));
  }

  private async ensureSocket(): Promise<boolean> {
    // Through a door, the headers without the call's credential placeholder (a fresh value per call) name the socket.
    const named = this.door !== undefined ? this.door.identity(this.req.headers) : this.req.headers;
    // The conversation delta belongs to this socket. After a network
    // change discard both before sending anything on the old connection.
    const addresses = this.req.endpoint.policy.local ? undefined : networkAddresses();
    const identity = JSON.stringify([this.socketUrl, Object.entries(named).sort()]);
    const current = this.chain.socket;
    if (current !== undefined && (current.closed || this.chain.socketIdentity !== identity || lostNetwork(current.addresses, addresses) || Date.now() - current.openedAt >= this.limits.maxConnectionAgeMs)) closeChainSocket(this.chain);
    if (this.chain.socket !== undefined) return true;
    const start = performance.now();
    const opened = await ResponsesSocket.open(this.socketUrl, handshakeHeaders(this.req.headers), this.limits.connectTimeoutMs, this.req.signal, this.door);
    if (typeof opened === "string") {
      // An abort says nothing of the line, nor of the provider.
      if (this.req.signal?.aborted === true) return false;
      if (opened === "refused") {
        // HTTP for the rest of this conversation, and it counts for the provider.
        this.chain.httpOnly = true;
        if (this.handshakeKey !== undefined) noteHandshake(this.handshakeKey, false);
      } else if (opened === "lost" || ++this.chain.authRefused >= MAX_REFUSED_HANDSHAKES) pauseChain(this.chain);
      // (A stale token, which only the HTTP path renews: the next turn tries the socket with the token then current.)
      this.fellBack(opened === "refused" ? "socket_refused" : opened === "lost" ? "socket_open_failed" : "socket_auth_refused", start);
      return false;
    }
    const socket = opened;
    this.chain.authRefused = 0;
    if (this.handshakeKey !== undefined) noteHandshake(this.handshakeKey, true);
    socket.addresses = addresses;
    socket.onBytes = this.req.onBytes;
    this.chain.socket = socket;
    this.chain.socketIdentity = identity;
    this.chain.last = undefined;
    return true;
  }

  /** The new items to send after the previous response, or `undefined` for a full request (see the file header). */
  private delta(): unknown[] | undefined {
    const last = this.chain.last;
    if (this.chain.noChain || last === undefined || last.rest !== this.rest) return undefined;
    const base = last.input.length + last.replay.length;
    if (this.inputKeys.length <= base) return undefined;
    for (let i = 0; i < last.input.length; i++) if (this.inputKeys[i] !== last.input[i]) return undefined;
    for (let i = 0; i < last.replay.length; i++) if (this.inputKeys[last.input.length + i] !== last.replay[i]) return undefined;
    return this.input.slice(base);
  }

  private sends = 0;
  private async sendAndWait(delta: unknown[] | undefined): Promise<FirstFrame> {
    const start = performance.now();
    const attempt = ++this.sends;
    const closed = (): FirstFrame => {
      closeChainSocket(this.chain);
      if (attempt > 1) this.fellBack("socket_closed", start);
      else if (!this.req.signal?.aborted) logTurnConnection(this.req.log, this.req.providerId, start, "socket_closed", "reconnect", attempt);
      return { ok: false, reason: "closed" };
    };
    const socket = this.chain.socket;
    if (socket === undefined || socket.closed) return closed();
    socket.resetTurn();
    const parsedRest = JSON.parse(this.rest) as Record<string, unknown>;
    const previous = delta !== undefined ? this.chain.last?.responseId : undefined;
    const frame = JSON.stringify({ type: "response.create", ...parsedRest, ...(previous !== undefined ? { previous_response_id: previous } : {}), input: delta ?? this.input });
    this.sent = { bytes: Buffer.byteLength(frame), chained: previous !== undefined, items: (delta ?? this.input).length };
    if (!socket.send(frame)) {
      // A refused send (e.g. a frame over the door's limit) did not
      // reach the wire. Opening a second socket cannot make it fit.
      closeChainSocket(this.chain);
      this.fellBack("socket_send_failed", start);
      return { ok: false, reason: "other" };
    }
    this.inFlight = true;
    let text: string | undefined;
    const watch = watchTurnNetwork(this.req.endpoint.policy.local);
    try {
      const signal = watch && this.req.signal ? AbortSignal.any([this.req.signal, watch.signal]) : watch?.signal ?? this.req.signal;
      text = await socket.next(this.req.headerTimeoutMs, signal, () => new Error("no first event in time"));
    } catch {
      // A timeout or an abort before anything streamed: the response may still be running.
      closeChainSocket(this.chain);
      if (this.req.signal?.aborted) return { ok: false, reason: "other" };
      const changed = watch?.signal.aborted;
      this.fellBack(changed ? "network_changed" : "no_first_event", start);
      return { ok: false, reason: changed || socket.answered ? "lost" : "silent" };
    } finally {
      watch?.stop();
    }
    if (text === undefined) {
      this.inFlight = false;
      return closed();
    }
    const parsed = parseFrame(text);
    if (parsed !== undefined && parsed["type"] === "error") {
      // A same-lane failure evicts the id; the response is over.
      this.inFlight = false;
      const code = errorCodeOf(parsed);
      if (code === "previous_response_not_found") return { ok: false, reason: "not-found" };
      if (code === "websocket_connection_limit_reached") {
        closeChainSocket(this.chain);
        return { ok: false, reason: "closed" };
      }
      // Changing transports cannot repair the request or the account: the frame is handed on. The turn driver sends
      // again the ones a wait mends (`openResponsesAnswer`); the rest are told once.
      if (["bad_request", "billing", "rate_limit"].includes(streamFailure(parsed).code)) return { ok: true, frame: text };
      return { ok: false, reason: "other" };
    }
    return { ok: true, frame: text };
  }

  /** The turn's frames, the first included, up to its terminal event or the socket's close. */
  async *frames(): AsyncGenerator<string> {
    const socket = this.chain.socket;
    let text = this.first;
    this.first = undefined;
    while (text !== undefined) {
      if (socket !== undefined && socket.turnBytes > this.req.maxBodyBytes) {
        closeChainSocket(this.chain);
        throw new ProviderBodyLimitError(this.req.maxBodyBytes);
      }
      const parsed = parseFrame(text);
      const type = typeof parsed?.["type"] === "string" ? (parsed["type"] as string) : "";
      if (type === "response.created" || type === "response.completed") {
        const response = parsed?.["response"];
        const id = response !== null && typeof response === "object" ? (response as { id?: unknown }).id : undefined;
        if (typeof id === "string" && id.length > 0) this.responseId = id;
      }
      if (type === "response.completed") this.sawCompleted = true;
      if (type === "error" || type === "response.failed") this.failed = true;
      const over = this.failed || this.req.terminalEvents.has(type);
      // Before it is handed on: whoever reads the answer stops at its end, and nothing after this line runs then.
      if (over) this.inFlight = false;
      yield text;
      if (over) return;
      if (socket === undefined) return;
      try {
        text = await socket.next(this.req.stallTimeoutMs, this.req.signal, () => new ProviderStallError(`provider stream produced no bytes for ${this.req.stallTimeoutMs}ms`));
      } catch (err) {
        closeChainSocket(this.chain);
        throw err;
      }
    }
    // Closed mid-turn: the mapper reports the truncation, exactly as for an HTTP stream that ended early.
    this.inFlight = false;
    closeChainSocket(this.chain);
  }

  /** Every mapped event of the turn, folded the way the engine folds it. */
  observe(event: ProviderEvent): void {
    switch (event.type) {
      case "text_delta": {
        const open = this.ordered[this.ordered.length - 1];
        if (this.textOpen && open !== undefined && open.kind === "text") open.text += event.text;
        else {
          this.ordered.push({ kind: "text", text: event.text });
          this.textOpen = true;
        }
        break;
      }
      case "tool_call_start":
        if (!this.calls.has(event.id)) this.ordered.push({ kind: "call", id: event.id });
        this.calls.set(event.id, { name: event.name, args: "" });
        this.textOpen = false;
        break;
      case "tool_call_delta": {
        const call = this.calls.get(event.id);
        if (call !== undefined) call.args += event.argumentsJsonDelta;
        break;
      }
      case "native_state":
        this.nativeItems = event.items;
        break;
      case "error":
        this.failed = true;
        break;
      default:
        break;
    }
  }

  /** Always called once. Records the chain after a turn that completed cleanly; anything else clears it. */
  finish(): void {
    const chain = this.chain;
    chain.busy = false;
    if (this.inFlight) closeChainSocket(chain);
    if (this.sawCompleted && !this.failed && this.responseId !== undefined && chain.socket !== undefined) {
      try {
        chain.last = { rest: this.rest, input: this.inputKeys, replay: this.req.render(this.assistant()).map((item) => JSON.stringify(item)), responseId: this.responseId };
      } catch {
        chain.last = undefined;
      }
    } else {
      chain.last = undefined;
    }
    if (chain.socket !== undefined) {
      const timer = setTimeout(() => closeChainSocket(chain), this.limits.idleCloseMs);
      (timer as unknown as { unref?: () => void }).unref?.();
      chain.idleTimer = timer;
    }
  }

  /** The assistant message the engine stores for this turn (stream-assembler.ts's fold). */
  private assistant(): ProviderMessageLike {
    const content: ContentBlockLike[] = [];
    for (const entry of this.ordered) {
      if (entry.kind === "text") {
        if (entry.text.length > 0) content.push({ type: "text", text: entry.text });
      } else {
        const call = this.calls.get(entry.id);
        if (call !== undefined) content.push({ type: "tool_use", id: entry.id, name: call.name, input: parseToolArguments(call.args) });
      }
    }
    return { role: "assistant", content, ...(this.nativeItems !== undefined ? { nativeState: { family: "", continuationDomain: "", items: this.nativeItems } } : {}) };
  }
}

/** The handshake carries the request's headers except the ones that describe a request body or an SSE reply. */
function handshakeHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (lower === "content-type" || lower === "content-length" || lower === "accept") continue;
    out[name] = value;
  }
  return out;
}
