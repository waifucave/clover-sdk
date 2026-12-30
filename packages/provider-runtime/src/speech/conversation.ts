// A live spoken conversation: `openConversation({ model, onAudio, onAsk, ... })`, over the models of `CONVERSATION_MODELS`.
//
// The person's sound goes in as it comes; the voice's sound comes out; what is wanted of the agent comes as an `ask`, and the agent's text goes back as its
// answer, while it is still being written. Which of two things the model is, its row says (`words`):
//
//   agent    The host's own agent is who one talks with. The model hears a turn to its end, writes it down (that is the ask) and speaks the answer as it
//            stands. It says how much of each answer was heard, so that the agent knows.
//   itself   The model talks by itself and hands work over: the ask then carries what the person said since the last one. It retells the answer in its own
//            words, and nothing says how much of it was heard.
//
// Whoever plays the sound takes the voice's echo out of the microphone's: neither provider does. Whoever answers says nothing here that allows something: an
// ask is words heard through a microphone, and no more than that.
import { conversationPriceAt, CONVERSATION_MODELS, type ConversationModelDescriptor, type ConversationSetting } from "@waifucave/clover-provider-catalog";
import { createEndpointPolicy } from "../endpoint-policy.ts";
import { ProviderRequestError } from "../http.ts";
import { providerSocketDoor } from "../socket-transport.ts";
import { CONVERSATION_RATE, Unreadable, type Driver, type DriverMaker } from "./conversation-driver.ts";
import { assemblyai } from "./conversation-assemblyai.ts";
import { bidi } from "./conversation-bidi.ts";
import { deepgram } from "./conversation-deepgram.ts";
import { fish } from "./conversation-fish.ts";
import { google } from "./conversation-google.ts";
import { openai } from "./conversation-openai.ts";
import { realtime } from "./conversation-realtime.ts";
import { openLine, resampler, type Frame, type Line, type LineEnd } from "./line.ts";

export interface ConversationWords {
  who: "person" | "voice";
  /** The turn they belong to: later words of a turn stand for all of it so far. */
  turn: string;
  text: string;
  /** The turn is over. With no text it wasn't one (a cough, words to somebody else): what was shown of it goes. */
  settled: boolean;
  /** The voice was cut off in this turn: not all of it was heard. */
  cut?: true;
}

export interface ConversationAsk {
  id: string;
  /** What the person said, or what a model that talks by itself makes of it in its own words: heard, so it may be misheard. Empty where nothing was written down yet. */
  text: string;
  language?: string;
  /** For a model that talks by itself: all that was said since its last ask, by both, in order. */
  since?: { who: "person" | "voice"; text: string }[];
}

/** An answer being given. What is said after its end, or after the person cut it off, goes nowhere. */
export interface ConversationAnswer {
  readonly id: string;
  /** More of its text, cut anywhere. */
  say(text: string): void;
  /** Nothing comes for a while (a tool runs): what was said so far is spoken now. */
  flush(): void;
  /** That was all of it. */
  end(): void;
  /** It isn't wanted any more: what wasn't spoken isn't. */
  drop(): void;
}

/** What became of an answer, told once, by a model with `receipts`. */
export interface ConversationAnswered {
  id: string;
  ask?: string;
  /** `replaced`: an answer to a newer ask took its place. */
  how: "heard" | "interrupted" | "replaced" | "failed";
  heard: string;
  unheard: string;
  /** Whether `heard` was measured against the sound, or reckoned. */
  exact: boolean;
  /** Of a failed one: the provider's word for it. */
  reason?: string;
}

export interface ConversationEnd {
  /** `finished` and `stopped` are the host's own doing. `time`: it lasted as long as one may, nothing is wrong, and another can be opened. `cut`: `error` says. */
  why: "finished" | "stopped" | "time" | "cut";
  error?: ProviderRequestError;
  seconds: number;
  /** The conversation alone, not the agent's work. Absent for a model whose row holds no price in dollars. */
  costUsd?: number;
  /** Whether the provider counted the seconds, or this side did. */
  exact: boolean;
}

export interface ConversationRequest {
  /** An id of `CONVERSATION_MODELS`. */
  model: string;
  voice?: string;
  /** The language of the conversation, for a model whose row takes one (`settings`); another is told in its `instructions`, or finds it itself. */
  language?: string;
  /** For a model that talks by itself: how it speaks, and when it hands work over. */
  instructions?: string;
  /** For the same: what was said before, oldest first. What is too long is left out from the start. */
  history?: readonly { who: "person" | "voice"; text: string }[];
  /** For the same: how soon it answers in a pause. */
  eagerness?: "low" | "medium" | "high";
  /** Names and words the person may say, to hear them right, for a model whose row takes them. */
  terms?: readonly string[];
  /** Of the samples sent: 16-bit little-endian mono. 24000 when absent. */
  sampleRate?: number;
  /** How long sound waits before it is heard (the player's buffer), so that what was heard is reckoned right. */
  playbackDelayMs?: number;
  /** The voice, as 16-bit mono samples at 24 kHz: a stream as long as time itself with some models, silence included. */
  onAudio(samples: Uint8Array): void;
  onAsk(ask: ConversationAsk): void;
  /** The voice was cut off: what waits to be played is thrown away. */
  onStopSound?(): void;
  onWords?(words: ConversationWords): void;
  onAnswered?(answered: ConversationAnswered): void;
  /** Its time is almost over: so many seconds are left. */
  onEnding?(seconds: number): void;
  /** Something was refused, and the conversation goes on. */
  onTrouble?(why: ProviderRequestError): void;
  /** Told once, however it ended. */
  onEnd?(end: ConversationEnd): void;
  apiKey?: string;
  /** The account's own address, for a model whose row has `ownAddress`; or another one for the same API, such as a test's. */
  baseUrl?: string;
  /** The name the account gave the model, for a row that is `deployed`; its own name when absent. */
  deployment?: string;
  /** For the same: the name the account gave the model that writes the person's words down. Without it they aren't written down there. */
  transcriber?: string;
  signal?: AbortSignal;
  /** How long the provider may take to be ready, 15 seconds when absent, and to end after `finish`, 15 as well. */
  readyMs?: number;
  finishMs?: number;
}

export interface Conversation {
  /** Resolves when the person can speak; rejects when it isn't to be. `rules`: how the agent's text is best written for this voice, for its instructions. */
  readonly ready: Promise<{ rules?: string }>;
  /** Samples as they come, of any even length. Those that come before it is ready aren't heard. While none come, silence is sent. */
  send(samples: Uint8Array): void;
  /** An answer to an ask; without one, something the agent says of its own accord, once the voice is free. An answer to a newer ask replaces the one before.
   *  One given before it is ready (a greeting) is spoken then. */
  answer(ask?: string): ConversationAnswer;
  /** For a model that talks by itself: something for it to know and not to say. */
  note(text: string, ask?: string): void;
  /** The voice stops speaking now. */
  hush(): void;
  /** Whether the person is heard; the conversation goes on either way, and is paid for. */
  listen(on: boolean): void;
  spent(): { seconds: number; costUsd?: number };
  /** It is over. Words still being spoken are cut: wait for their `onAnswered` first. */
  finish(): Promise<ConversationEnd>;
  /** Ends it at once. */
  stop(): void;
}

const OWN: Readonly<Record<string, DriverMaker>> = { google, vertex: bidi, deepgram, assemblyai };
const makerOf = (m: ConversationModelDescriptor): DriverMaker => (m.words === "agent" ? fish : m.upstreamId.startsWith("gpt-live") ? openai : (OWN[m.provider] ?? realtime));
const SETTINGS: readonly ConversationSetting[] = ["instructions", "history", "eagerness", "language", "terms"];
const fault = (code: "capability" | "auth" | "billing" | "rate_limit" | "network" | "timeout" | "aborted" | "server", message: string, status?: number): ProviderRequestError =>
  new ProviderRequestError({ code, message, ...(status !== undefined ? { status } : {}), retryable: code === "network" || code === "timeout" || code === "rate_limit" });
/** Bytes of a millisecond of sound. */
const MS = (CONVERSATION_RATE * 2) / 1000;
const LEAST = 20 * MS, MOST = 100 * MS;
/** Silence is sent once the sound sent lies this far behind the time. */
const BEHIND_MS = 200;

export const conversationModel = (id: string): ConversationModelDescriptor | undefined => CONVERSATION_MODELS.find((m) => m.id === id);

function checked(req: ConversationRequest): { model: ConversationModelDescriptor; make: DriverMaker; base: string } {
  const model = conversationModel(req.model);
  if (model === undefined) throw fault("capability", `"${String(req.model)}" isn't a conversation model`);
  if (!model.built) throw fault("capability", `${model.displayName} isn't spoken with here`);
  const foreign = SETTINGS.find((k) => req[k] !== undefined && !model.settings.includes(k));
  if (foreign !== undefined) throw fault("capability", `${model.displayName} ${model.words === "agent" ? "speaks the agent's words" : "talks by itself"}: it takes no ${foreign}`);
  if (req.apiKey === undefined && providerSocketDoor() === undefined) throw fault("auth", `no key for ${model.provider}`);
  const address = req.baseUrl ?? model.endpoint;
  if (address === undefined) throw fault("capability", `${model.displayName} has an address of the account's own: ${model.ownAddress}`);
  const base = address.replace(/\/+$/, "");
  const made = createEndpointPolicy(base, req.baseUrl === undefined ? { generated: true } : { generated: false, local: /^https?:\/\/(127\.0\.0\.1|\[::1\]|localhost)(:|\/|$)/.test(base) });
  if (!made.ok) throw fault("capability", made.reason);
  return { model, make: makerOf(model), base };
}

export function openConversation(req: ConversationRequest): Conversation {
  const { model, make, base } = checked(req);
  const given = req.sampleRate ?? CONVERSATION_RATE;
  if (!Number.isInteger(given) || given < 8_000 || given > 48_000) throw fault("capability", "raw sound is 16-bit samples at 8 to 48 kHz");
  const resample = resampler(given, CONVERSATION_RATE);

  let isReady = false, over = false, listening = true, finishing = false;
  /** When it was ready; the sound's clock, moved on when time was lost (the computer slept); and how much sound went out on it. */
  let started = 0, clock = 0, sentMs = 0, counted: number | undefined, last: string | undefined, paid: number | undefined;
  let held = new Uint8Array(0);
  /** What the agent said before the voice was there: its greeting. */
  let early: Frame[] = [];
  let toReady!: { ok(v: { rules?: string }): void; no(e: Error): void }, toEnd!: (e: ConversationEnd) => void;
  const ready = new Promise<{ rules?: string }>((ok, no) => { toReady = { ok, no }; });
  const ended = new Promise<ConversationEnd>((ok) => { toEnd = ok; });
  // Whoever doesn't ask isn't told of a failure as an unhandled one: `onEnd` says it.
  ready.catch(() => {});

  // Where a talk has no price by the time, nothing is known of its cost until the provider's count of something has come.
  const timed = model.price.length > 0;
  const spent = (): { seconds: number; costUsd?: number } => {
    const seconds = counted ?? (started === 0 ? 0 : Math.ceil((Date.now() - started) / 1000));
    return { seconds, ...(timed || paid !== undefined ? { costUsd: (seconds / 3600) * (conversationPriceAt(model, new Date()) ?? 0) + (paid ?? 0) } : {}) };
  };
  const end = (why: ConversationEnd["why"], error?: ProviderRequestError, exact = false): void => {
    if (over) return;
    over = true;
    clearTimeout(limit);
    clearInterval(beat);
    req.signal?.removeEventListener("abort", stop);
    const e: ConversationEnd = { why, ...(error !== undefined ? { error } : {}), ...spent(), exact };
    driver.end();
    try { line?.close(); } catch { /* it is closed */ }
    toReady.no(error ?? fault("aborted", "the conversation was stopped"));
    toEnd(e);
    req.onEnd?.(e);
  };
  const stop = (): void => end("stopped");

  const out = (piece: Uint8Array): void => {
    sentMs += piece.length / MS;
    line!.send(driver.sound(piece));
  };
  /** Sound in pieces both providers take; less than the least waits for more. */
  const push = (samples: Uint8Array): void => {
    const all = new Uint8Array(held.length + samples.length);
    all.set(held);
    all.set(samples, held.length);
    let at = 0;
    for (; all.length - at >= LEAST; at += Math.min(MOST, all.length - at)) out(all.slice(at, at + MOST));
    held = all.slice(at);
  };
  /** Their clock is the sound's: while the microphone gives none, silence keeps it going. */
  const keepTime = (): void => {
    const behind = Date.now() - clock - sentMs - held.length / MS;
    if (behind < BEHIND_MS) return;
    // Time that was lost isn't made up for.
    if (behind > 3_000) clock += behind - BEHIND_MS;
    push(new Uint8Array(Math.floor(Math.min(behind, BEHIND_MS + 100) - 50) * MS));
  };

  let line: Line | undefined;
  let beat: ReturnType<typeof setInterval> | undefined;
  let limit: ReturnType<typeof setTimeout> | undefined;
  const driver: Driver = make(model, base, req, {
    send(f) {
      if (over) return;
      if (isReady) line!.send(f);
      else early.push(f);
    },
    now: (f) => { if (!over) line!.send(f); },
    ready(info = {}) {
      if (isReady || over) return;
      isReady = true;
      clearTimeout(limit);
      started = clock = Date.now();
      beat = setInterval(keepTime, 50);
      for (const f of early) line!.send(f);
      early = [];
      toReady.ok(info);
    },
    sound: (b) => { if (!over && b.length > 0) req.onAudio(b); },
    stopSound: () => { if (!over) req.onStopSound?.(); },
    ask: (a) => { if (!over && !finishing) req.onAsk(a); },
    // Words and answers the end cut off are still told.
    words: (w) => req.onWords?.(w),
    answered: (a) => req.onAnswered?.(a),
    ending: (s) => { if (!over) req.onEnding?.(s); },
    paid: (usd) => { paid = (paid ?? 0) + usd; },
    counted: (s) => { counted = Math.max(counted ?? 0, s); },
    trouble(code, fatal) {
      if (fatal === true || !isReady) last = code;
      else if (!over) req.onTrouble?.(fault("server", `${model.displayName}: ${code}`));
    },
    over: (why, code) => (why === "cut" ? end("cut", fault("server", `${model.displayName} ended the conversation (${code ?? "error"})`), counted !== undefined) : end(why, undefined, counted !== undefined)),
  });

  const lost = (e: LineEnd): void => {
    if (over) return;
    if (finishing && isReady) return end("finished");
    const known = driver.closed(e);
    if (e.time === true || known?.why === "time") return end("time");
    if (e.status === 401 || e.status === 403) return end("cut", fault("auth", `${model.displayName} refused the key`, e.status));
    if (e.status === 402) return end("cut", fault("billing", `the account of ${model.displayName} has no credit left, or its limit is reached`, e.status));
    if (e.status === 429) return end("cut", fault("rate_limit", `${model.displayName} has too many conversations open, or is busy`));
    const why = known?.code ?? last;
    if (why !== undefined) return end("cut", fault(known?.why === "cut" && known.billing === true ? "billing" : "server", `${model.displayName} ended the conversation (${why})`));
    end("cut", fault("network", started !== 0 ? `the connection to ${model.displayName} ended` : `the connection to ${model.displayName} didn't open; is the key right?`));
  };

  if (req.signal?.aborted === true) stop();
  else {
    req.signal?.addEventListener("abort", stop, { once: true });
    limit = setTimeout(() => end("cut", fault("timeout", `${model.displayName} wasn't ready in time`)), req.readyMs ?? 15_000);
    try {
      line = openLine("openConversation", driver.url, driver.headers, driver.bytes);
    } catch (e) {
      over = true;
      clearTimeout(limit);
      req.signal?.removeEventListener("abort", stop);
      throw e;
    }
    line.on.open = () => { if (!over && driver.first !== undefined) line!.send(driver.first); };
    line.on.frame = (f) => {
      if (over) return;
      try { driver.frame(f); } catch (e) {
        // A message that can't be read is the provider's fault; one of the host's own handlers failing is the host's.
        if (!(e instanceof Unreadable)) throw e;
        end("cut", fault("server", `${model.displayName} sent something that can't be read`));
      }
    };
    line.on.end = lost;
  }

  return {
    ready,
    send(samples) {
      if (samples.length % 2 !== 0) throw fault("capability", "raw sound is whole 16-bit samples");
      if (isReady && !over && !finishing && listening) push(resample(samples));
    },
    answer: (ask) => driver.answer(ask),
    note(text, ask) {
      if (driver.note === undefined) throw fault("capability", `${model.displayName} says what it is given: there is nothing it could be told without saying it`);
      if (isReady && !over && text.trim() !== "") driver.note(text, ask);
    },
    hush: () => { if (isReady && !over) driver.hush(); },
    listen: (on) => { listening = on; },
    spent,
    finish() {
      if (!over && !finishing) {
        finishing = true;
        if (!isReady || driver.bye === undefined) end("finished");
        else {
          line!.send(driver.bye);
          limit = setTimeout(() => end("finished"), req.finishMs ?? 15_000);
        }
      }
      return ended;
    },
    stop,
  };
}
