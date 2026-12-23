// 2026-12-10: Anthropic message threads (beta `message-threads-2026-08-12`) on the Messages adapter.
//
// https://platform.claude.com/docs/en/build-with-claude/message-threads (read 2026-12-10). The first
// request of a chain is today's request plus `"thread": {"type": "create"}`; each later one sends
// `"thread": {"type": "continue", "previous_message_id": <the last response's id>}`, only the messages
// added since that response, and leaves `system` and `tools` out. The API keeps the thread in memory
// for at least 5 minutes and at most an hour after its last use.
//
// THE CONVERSATION KEY is `TurnRequest.cacheKey` (the runtime's per-session `promptCacheKeyFor`). Per
// key this module keeps the fixed fields of the last request, the conversation the API now holds
// (the last request's wire messages plus its reply, as the runtime will render them), and the reply's
// id. A request continues only when it EXTENDS that conversation exactly, in the mapped wire form and
// before cache markers, with the same fixed fields. Anything else sends the whole conversation in a
// new create request, and a create that fails is sent once more exactly as without threads: a turn
// never fails only because the thread path did.
//
// GATED BY THE CATALOG: only a provider row whose `continuity` is `"message-threads"`, and only a
// model on the page's supported list. Every other request is byte-identical to before.
import type { WinterCatalog } from "@waifucave/clover-provider-catalog";
import type { ContentBlockLike, ProviderEvent } from "../../types.ts";

/** The beta every request of a thread carries. */
export const MESSAGE_THREADS_BETA = "message-threads-2026-08-12";

/** The page's `supportedModels`, as wire ids (read 2026-12-23). A model not listed here is sent without a thread. */
export const MESSAGE_THREAD_MODELS: ReadonlySet<string> = new Set([
  "claude-fable-5-2",
  "claude-mythos-5-2",
  "claude-fable-5-1",
  "claude-mythos-5-1",
  "claude-fable-5",
  "claude-mythos-5",
  "claude-mythos-preview",
  "claude-opus-5-6",
  "claude-opus-5-5",
  "claude-opus-5",
  "claude-sonnet-5-6",
  "claude-sonnet-5-5",
  "claude-sonnet-5",
  "claude-haiku-5-5",
  "claude-haiku-4-5-20251001",
  "claude-opus-4-8",
  "claude-opus-4-7",
  "claude-opus-4-6",
  "claude-sonnet-4-6",
  "claude-opus-4-5-20251101",
]);

/** Whether the catalog's provider row asks for message threads. */
export function messageThreadsEnabled(catalog: WinterCatalog, providerId: string): boolean {
  return catalog.providers.find((p) => p.id === providerId)?.continuity === "message-threads";
}

/**
 * Only the catalog's own endpoint for the row gets a thread: generated (no user `baseUrl`, or the
 * row's reviewed endpoint the runtime copied in) and with the row's `defaultEndpoints.api` as its
 * base. A user endpoint (a proxy, a gateway, a host's own URL) is always sent the whole conversation,
 * so a server that drops a field it does not know never sees a cut-down one.
 */
export function onCatalogEndpoint(catalog: WinterCatalog, connection: { providerId: string; baseUrl?: string; endpointOrigin?: "reviewed" | "user" }, base: string): boolean {
  const api = catalog.providers.find((p) => p.id === connection.providerId)?.defaultEndpoints["api"];
  if (api === undefined || api.length === 0) return false;
  const generated = connection.baseUrl === undefined || connection.endpointOrigin === "reviewed";
  return generated && base === api.replace(/\/+$/, "");
}

/**
 * Body fields the page calls free ("can change from turn to turn"), plus this adapter's own
 * `diagnostics` (its `previous_message_id` changes every request) and `thread` itself. Every OTHER
 * field is treated as fixed: a field the page does not name costs at most a new create when it
 * changes, never a rejected request.
 */
const FREE_FIELDS: ReadonlySet<string> = new Set(["messages", "max_tokens", "stop_sequences", "stream", "metadata", "service_tier", "diagnostics", "thread", "temperature", "top_p", "top_k"]);

/** The fields left out of a continue request: the thread keeps them from the create request. */
const CREATE_ONLY_FIELDS: ReadonlySet<string> = new Set(["system", "tools"]);

/** A key idle this long has no thread left on the server (the page's upper bound), so its state is dropped. */
export const THREAD_IDLE_MS = 60 * 60 * 1000;
/** A request still marked in flight after this long is treated as gone (its consumer stopped reading without closing it). */
const IN_FLIGHT_STALE_MS = 10 * 60 * 1000;
/** Keys kept at most; the least recently used goes first. */
const MAX_KEYS = 256;

type WireMessageLike = { role: string; content: Record<string, unknown>[]; output_config?: unknown };

/** What a key holds between requests. */
interface Chain {
  /** The reply's id: the only id the next request may continue from. */
  previousId: string;
  /** The conversation the API holds, one JSON string per wire message (unmarked). */
  expected: string[];
  /** The fixed fields and beta set of the request that created or continued the thread. */
  fingerprint: string;
  /** The reply stopped with `pause_turn`: it resumes only with `"messages": []`. */
  paused: boolean;
  /** Continue requests since the chain's create. */
  continued: number;
}

interface KeyState {
  chain?: Chain;
  inFlight?: { token: object; since: number };
  /** Continue requests that failed straight after a create. Two in a row and the key stops using threads (the API may be unable to store this conversation). */
  strikes: number;
  /** The conversation is sent without threads from now on. */
  disabled: boolean;
  lastUsed: number;
}

export type ThreadKind = "continue" | "create" | "plain";

/** What the adapter hands `begin`, all computed from the request it would send without threads. */
export interface ThreadBeginInput {
  key: string | undefined;
  /** The catalog gate, the supported model, and a known descriptor. */
  eligible: boolean;
  /** The full wire messages, BEFORE cache markers. */
  wire: readonly WireMessageLike[];
  /** The cache lifetime of the message breakpoints, part of what stays fixed for a chain. */
  markerTtl: string | undefined;
  /** Places this adapter's single rolling breakpoint on a continue request's new messages (identity when the row does not cache). */
  markNew: (messages: WireMessageLike[]) => WireMessageLike[];
  /** The conversation the API holds after this request: the request's messages plus the reply, rendered as the runtime will render them. */
  expectedAfter: (reply: ContentBlockLike[]) => readonly WireMessageLike[];
  now: number;
}

export interface ThreadLog {
  (entry: { kind: string; detail: Record<string, string | number> }): void;
}

/** Wire messages as the per-message JSON this module compares. */
function keysOf(wire: readonly WireMessageLike[]): string[] {
  return wire.map((m) => JSON.stringify(m));
}

/** The beta list an `anthropic-beta` header carries, sorted (the page compares the SET). */
function betaSet(headers: Record<string, string>): string[] {
  const raw = headers["anthropic-beta"];
  return raw === undefined ? [] : raw.split(",").map((b) => b.trim()).filter((b) => b.length > 0).sort();
}

/** The request's error code (`error.details.error_code`), if its body is the documented JSON. */
export function threadErrorCode(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text) as { error?: { details?: { error_code?: unknown } } };
    const code = parsed.error?.details?.error_code;
    return typeof code === "string" ? code : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The per-adapter book of conversations. One per adapter instance; keyed by `cacheKey`, so any
 * number of sessions or subagents share it without seeing each other's chains.
 */
export class MessageThreadBook {
  private readonly keys = new Map<string, KeyState>();
  /** `thread_unsupported_request` names an organisation setting or a request shape threads refuse: this adapter stops trying. */
  private unsupported = false;

  /** Starts one request's thread decision. */
  begin(input: ThreadBeginInput): ThreadTurn {
    if (!input.eligible || input.key === undefined || input.key.length === 0 || this.unsupported) return new ThreadTurn(this, undefined, input, "plain", undefined);
    this.evict(input.now);
    let state = this.keys.get(input.key);
    if (state === undefined) {
      state = { strikes: 0, disabled: false, lastUsed: input.now };
      this.keys.set(input.key, state);
    }
    state.lastUsed = input.now;
    // Most recently used last, so eviction drops the oldest first.
    this.keys.delete(input.key);
    this.keys.set(input.key, state);
    if (state.disabled) return new ThreadTurn(this, undefined, input, "plain", undefined);
    // A second request for the same conversation while one is still streaming goes without a thread
    // and leaves the chain alone.
    if (state.inFlight !== undefined && input.now - state.inFlight.since < IN_FLIGHT_STALE_MS) return new ThreadTurn(this, undefined, input, "plain", undefined);
    const token = {};
    state.inFlight = { token, since: input.now };
    // The chain is taken now: whatever happens to this request, the old id is never continued twice.
    const chain = state.chain;
    delete state.chain;
    return new ThreadTurn(this, { state, token }, input, chain !== undefined ? "continue" : "create", chain);
  }

  /** @internal */
  markUnsupported(): void {
    this.unsupported = true;
  }

  /** How many keys are held (for tests). */
  get size(): number {
    return this.keys.size;
  }

  private evict(now: number): void {
    for (const [key, state] of this.keys) {
      if (now - state.lastUsed > THREAD_IDLE_MS) this.keys.delete(key);
    }
    while (this.keys.size >= MAX_KEYS) {
      const oldest = this.keys.keys().next().value;
      if (oldest === undefined) break;
      this.keys.delete(oldest);
    }
  }
}

/** The result a finished stream reports. */
export interface ThreadOutcome {
  /** `message_stop` arrived and the turn completed without an error. */
  complete: boolean;
  responseId: string | undefined;
  /** The wire's own stop reason. */
  stopReason: string | undefined;
  /** The reply as the runtime's fold assembles it, or `undefined` when it carried something this module cannot render the same way. */
  reply: ContentBlockLike[] | undefined;
  /** A fallback model wrote the reply (`usage.iterations`): the API stored nothing. */
  fallbackModel: boolean;
}

/** The documented thread errors a full create answers (the page's "Errors" table and "Streaming"). */
const RECOVERABLE_CODES: ReadonlySet<string> = new Set(["thread_not_found", "thread_fingerprint_mismatch", "thread_already_continued", "thread_continue_in_flight"]);
/** 4xx statuses that are never the thread's doing: auth, a timeout, a body too large, a rate limit. */
const NOT_THREAD_STATUSES: ReadonlySet<number> = new Set([401, 403, 408, 413, 429]);

/** Stops after which the page says the API stored the reply and the thread may continue. */
const STORED_STOPS: ReadonlySet<string> = new Set(["end_turn", "tool_use", "pause_turn", "stop_sequence"]);

/** One request's decision, its fallback ladder, and what it records at the end. */
export class ThreadTurn {
  kind: ThreadKind;
  /** The new messages a continue sends (unmarked). */
  private readonly newMessages: WireMessageLike[] | undefined;
  private sentFingerprint: string | undefined;
  private finished = false;

  constructor(
    private readonly book: MessageThreadBook,
    private readonly owner: { state: KeyState; token: object } | undefined,
    private readonly input: ThreadBeginInput,
    initial: ThreadKind,
    private readonly chain: Chain | undefined,
  ) {
    this.kind = initial;
    this.newMessages = undefined;
    if (initial === "continue" && chain !== undefined) {
      const extension = extend(chain, input.wire);
      if (extension === undefined) this.kind = "create";
      else this.newMessages = extension;
    }
  }

  /**
   * The body and headers to send for the current kind, from the request as it would go without
   * threads. Called again after every fallback step and after the faster mode's fallback changes the
   * body, so what is recorded is always what was sent.
   */
  request(body: Record<string, unknown>, headers: Record<string, string>): { body: Record<string, unknown>; headers: Record<string, string> } {
    if (this.kind === "plain") return { body, headers };
    const betas = [...new Set([...betaSet(headers), MESSAGE_THREADS_BETA])].sort();
    const fingerprint = fingerprintOf(body, betas, this.input.markerTtl);
    if (this.kind === "continue" && fingerprint !== this.chain!.fingerprint) this.kind = "create";
    this.sentFingerprint = fingerprint;
    const threaded = { ...headers, "anthropic-beta": headers["anthropic-beta"] !== undefined && headers["anthropic-beta"].length > 0 ? `${headers["anthropic-beta"]},${MESSAGE_THREADS_BETA}` : MESSAGE_THREADS_BETA };
    if (this.kind === "create") return { body: { ...body, thread: { type: "create" } }, headers: threaded };
    const out: Record<string, unknown> = {};
    for (const [field, value] of Object.entries(body)) {
      if (CREATE_ONLY_FIELDS.has(field)) continue;
      out[field] = field === "messages" ? this.input.markNew(this.newMessages!.slice()) : value;
    }
    out["thread"] = { type: "continue", previous_message_id: this.chain!.previousId };
    return { body: out, headers: threaded };
  }

  /** The faster mode's fallback takes its beta out, so a continue would no longer match the thread. */
  leaveContinue(): void {
    if (this.kind === "continue") this.kind = "create";
  }

  /**
   * After a refused threaded request: whether to send it again, and how.
   *   - A continue refused with one of the documented thread errors (`thread_not_found`,
   *     `thread_fingerprint_mismatch`, `thread_already_continued`, `thread_continue_in_flight`) is sent
   *     again as ONE full create, and the chain goes on from its reply.
   *   - Any other refusal of a threaded request that could be the thread's own doing -- a 4xx that is
   *     not auth, a timeout, a size limit, a rate limit or prompt-too-long, including a create the API
   *     refuses and an unknown field or beta -- is sent again ONCE exactly as without threads, and the
   *     conversation stays without threads from then on (one strike). `thread_unsupported_request`
   *     turns threads off for the whole adapter.
   * Retryable statuses (429, 5xx) are not handled here: the retry policy sends the same request again,
   * and a continue it repeats that the API already took comes back as one of the documented errors.
   * Every resend is an ordinary request with the same timeouts; nothing here waits.
   */
  fallBack(status: number, text: string, promptTooLong: boolean, log: ThreadLog): boolean {
    if (this.kind === "plain" || promptTooLong || status < 400 || status >= 500 || NOT_THREAD_STATUSES.has(status)) return false;
    const code = threadErrorCode(text);
    if (this.kind === "continue" && code !== undefined && RECOVERABLE_CODES.has(code)) {
      if (this.owner !== undefined && this.chain !== undefined && this.chain.continued === 0) {
        this.owner.state.strikes++;
        if (this.owner.state.strikes >= 2) this.owner.state.disabled = true;
      }
      log({ kind: "provider.thread_fallback", detail: { from: "continue", to: "create", status, code } });
      this.kind = "create";
      return true;
    }
    if (code === "thread_unsupported_request") this.book.markUnsupported();
    if (this.owner !== undefined) this.owner.state.disabled = true;
    log({ kind: "provider.thread_fallback", detail: { from: this.kind, to: "plain", status, ...(code !== undefined ? { code } : {}) } });
    this.kind = "plain";
    return true;
  }

  /** Records the chain after a stored reply, or leaves the key with none. Called once, from the stream's `finally`. */
  finish(outcome: ThreadOutcome): void {
    if (this.finished) return;
    this.finished = true;
    const owner = this.owner;
    if (owner === undefined) return;
    if (owner.state.inFlight?.token === owner.token) delete owner.state.inFlight;
    if (this.kind === "plain") return;
    if (!outcome.complete || outcome.responseId === undefined || outcome.reply === undefined || outcome.fallbackModel) return;
    if (outcome.stopReason === undefined || !STORED_STOPS.has(outcome.stopReason)) return;
    if (this.sentFingerprint === undefined) return;
    if (this.kind === "continue") owner.state.strikes = 0;
    owner.state.chain = {
      previousId: outcome.responseId,
      expected: keysOf(this.input.expectedAfter(outcome.reply)),
      fingerprint: this.sentFingerprint,
      paused: outcome.stopReason === "pause_turn",
      continued: this.kind === "continue" ? (this.chain?.continued ?? 0) + 1 : 0,
    };
  }
}

/**
 * The new messages when `wire` extends the conversation the API holds, else `undefined`.
 *   - Every message the API holds must come back unchanged, in order (a rewrite of any of them, even
 *     the reply itself, is a new create).
 *   - After `pause_turn` the request must add nothing (`"messages": []`); otherwise it must add
 *     something, and not start with an assistant message (a prefill, or the reply sent again).
 */
function extend(chain: Chain, wire: readonly WireMessageLike[]): WireMessageLike[] | undefined {
  if (wire.length < chain.expected.length) return undefined;
  const keys = keysOf(wire.slice(0, chain.expected.length));
  for (let i = 0; i < keys.length; i++) if (keys[i] !== chain.expected[i]) return undefined;
  const added = wire.slice(chain.expected.length);
  if (chain.paused) return added.length === 0 ? [] : undefined;
  if (added.length === 0 || added[0]!.role === "assistant") return undefined;
  return added.map((m) => m);
}

/** The fixed fields, the create-only fields, the beta set and the marker lifetime, as one string. */
function fingerprintOf(body: Record<string, unknown>, betas: readonly string[], markerTtl: string | undefined): string {
  const fixed: Record<string, unknown> = {};
  for (const field of Object.keys(body).sort()) if (!FREE_FIELDS.has(field)) fixed[field] = body[field];
  return JSON.stringify({ fixed, betas, markerTtl: markerTtl ?? null });
}

/**
 * The reply as `foldProviderStream` (stream-assembler.ts) assembles it from this adapter's events:
 * consecutive text merges into one block until a thinking block or a tool call, empty text is
 * dropped, a thinking block's missing signature is `""`, tool calls keep their first start's place
 * and their arguments are parsed once. A reply this cannot reproduce (an unknown block type, tool
 * arguments that do not parse) is `undefined`, and the next request is a create.
 */
export class ReplyFold {
  private readonly ordered: Array<{ kind: "text"; text: string } | { kind: "block"; block: ContentBlockLike } | { kind: "call"; id: string }> = [];
  private textOpen = false;
  private readonly calls = new Map<string, { name: string; json: string }>();
  private opaque = false;

  /** A content block this adapter does not surface: the runtime's copy of the reply will not hold it. */
  markOpaque(): void {
    this.opaque = true;
  }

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
      case "native_thinking_block": {
        const v = event.block as Record<string, unknown> | null;
        if (v !== null && typeof v === "object" && v["type"] === "thinking" && typeof v["thinking"] === "string") {
          this.ordered.push({ kind: "block", block: { type: "thinking", thinking: v["thinking"], signature: typeof v["signature"] === "string" ? v["signature"] : "" } as ContentBlockLike });
        } else if (v !== null && typeof v === "object" && v["type"] === "redacted_thinking" && typeof v["data"] === "string") {
          this.ordered.push({ kind: "block", block: { type: "redacted_thinking", data: v["data"] } as ContentBlockLike });
        } else {
          this.opaque = true;
        }
        this.textOpen = false;
        break;
      }
      case "tool_call_start":
        if (!this.calls.has(event.id)) this.ordered.push({ kind: "call", id: event.id });
        this.calls.set(event.id, { name: event.name, json: "" });
        this.textOpen = false;
        break;
      case "tool_call_delta": {
        const call = this.calls.get(event.id);
        if (call !== undefined) call.json += event.argumentsJsonDelta;
        break;
      }
      default:
        break;
    }
  }

  reply(): ContentBlockLike[] | undefined {
    if (this.opaque) return undefined;
    const content: ContentBlockLike[] = [];
    for (const entry of this.ordered) {
      if (entry.kind === "text") {
        if (entry.text.length > 0) content.push({ type: "text", text: entry.text } as ContentBlockLike);
      } else if (entry.kind === "block") {
        content.push(entry.block);
      } else {
        const call = this.calls.get(entry.id)!;
        let input: unknown = {};
        if (call.json.trim().length > 0) {
          try {
            input = JSON.parse(call.json);
          } catch {
            return undefined;
          }
        }
        content.push({ type: "tool_use", id: entry.id, name: call.name, input } as ContentBlockLike);
      }
    }
    return content;
  }
}
