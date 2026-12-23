// Text to speech while the text is still being written: `openSpeech({ model, voice, onAudio, ... })`, over the models of the voice catalogue that are built.
//
// The caller hands over the text as it comes, in pieces cut anywhere. Each sentence is asked for as soon as it is whole, one ahead of the one that sounds, and
// its samples come in the text's order. `stop()` ends all of it at once, and `heard(seconds)` says which words had sounded by then, so a conversation can go on
// from what the person really heard.
//
// The key: as for `transcribe` (its file's header). Nothing of the text or the sound is kept once it is over, logged or put into an error.
import { AsyncResource } from "node:async_hooks";
import { VOICE_MODELS, voicePriceAt, type VoiceModelDescriptor } from "@waifucave/clover-provider-catalog";
import { createEndpointPolicy, type EndpointPolicy } from "../endpoint-policy.ts";
import { normalizeHttpError } from "../errors.ts";
import { ProviderRequestError, boundedFetch, providerTransportActive } from "../http.ts";
import { createRetryPolicy, withRetry } from "../retry.ts";
import { sayable, Sentences } from "./sentences.ts";
import { SPEAK_WIRES, type SpeakWire, type SpokenWord, type Voice } from "./speak-wire.ts";
import { languageHint } from "./wire.ts";

export type { SpokenWord, Voice } from "./speak-wire.ts";

interface Call {
  /** The key, or the placeholder the host's transport puts it in place of. */
  apiKey?: string;
  /** Another address for the same API, such as a test's. The catalogue's when absent. */
  baseUrl?: string;
  signal?: AbortSignal;
}

export interface SpeechRequest extends Call {
  /** A speaking model's id (`VOICE_MODELS`) whose `built` is true. */
  model: string;
  /** The voice, as the provider names it (`speechVoices`). Absent: the catalogue's `defaultVoice`, else the provider's own choice. */
  voice?: string;
  /** The text's language (`de`, `en-US`), where it is known. One the provider doesn't list is left out, and it finds the language itself. */
  language?: string;
  /** Of the samples that come back: 16-bit little-endian mono. 24000 when absent; the model's `sampleRates` say which it has. */
  sampleRate?: number;
  /** 1 is the voice's own pace; held to what the model takes, and left out where it takes none. */
  speed?: number;
  /**
   * The samples, in order, whole ones. `at`: how many seconds of sound came before them. What it returns is waited for, so a player that is full holds the
   * provider back and nothing much is made (and paid) that is never heard.
   */
  onAudio(samples: Uint8Array, at: number): void | Promise<void>;
  /**
   * When each word sounds, in seconds from the first sample: the words of the sentence that sounds, all of them so far, each time they change. `sentence`
   * counts from 0. They are asked for only with this, and it is never called for a model without `timing`.
   */
  onWords?: (words: readonly SpokenWord[], sentence: number) => void;
  /** The text holds the provider's own marks for how to speak (`[laugh]`, `<whisper>`). Without this, brackets in it are said as any other sign. */
  marks?: boolean;
  /** How long the provider may take to begin a sentence, and be silent within one: 30 seconds when absent. */
  timeoutMs?: number;
  /** Tries after the first, for a sentence whose sound hasn't begun; 2 when absent. */
  retries?: number;
}

export interface SpeechSpent {
  /** What was sent to be spoken, in characters. */
  characters: number;
  /** The sound that came. */
  seconds: number;
  /** At the catalogue's price of the day. */
  costUsd: number;
}

export interface Heard {
  heard: string;
  /** What wasn't: the rest of the text given so far, down to what was never asked for. */
  unheard: string;
  /** The provider said when each word is spoken; else the place within a sentence is reckoned from its length. */
  exact: boolean;
}

export interface Speech {
  /** More of the text, cut anywhere. */
  say(text: string): void;
  /** What was said so far is a sentence, whatever comes next: speak it now. */
  flush(): void;
  /** No more text: resolves when all its sound was handed over, rejects with why it wasn't. */
  finish(): Promise<SpeechSpent>;
  /** How it ends, as `finish` answers it, for whoever only wants to know: nobody has to wait for it. */
  readonly over: Promise<SpeechSpent>;
  /** Ends it at once: nothing more is handed over, and `finish` rejects as `aborted`. */
  stop(): void;
  /** What a person has heard after so many seconds of the sound. Also after `stop`. */
  heard(seconds: number): Heard;
  spent(): SpeechSpent;
}

const fault = (code: "capability" | "auth" | "network" | "aborted" | "server", message: string, retryable = false): ProviderRequestError => new ProviderRequestError({ code, message, retryable });
/** Sentences asked for before the one that sounds is over. */
const AHEAD = 1;
/** Characters a second, for a sentence whose sound isn't all here. */
const PACE = 15;
const BYTES = new TextEncoder();

export function voiceModel(id: string): VoiceModelDescriptor | undefined {
  return VOICE_MODELS.find((m) => m.id === id);
}

function reach(model: VoiceModelDescriptor, call: Call): { at: string; policy: EndpointPolicy } {
  if (call.apiKey === undefined && !providerTransportActive()) throw fault("auth", `no key for ${model.provider}`);
  const at = (call.baseUrl ?? model.endpoint).replace(/\/+$/, "");
  const made = createEndpointPolicy(at, call.baseUrl === undefined ? { generated: true } : { generated: false, local: /^https?:\/\/(127\.0\.0\.1|\[::1\]|localhost)(:|\/|$)/.test(at) });
  if (!made.ok) throw fault("capability", made.reason);
  return { at, policy: made.policy };
}
/** Brackets a provider would read as directions, as signs of the same length: the words stay where they are. */
const unmarked = (text: string): string => text.replace(/\[/g, "(").replace(/\]/g, ")").replace(/<([\p{L}/|][^<>]{0,60})>/gu, " $1 ");

interface Piece {
  /** As it was given, and as it is sent. */
  text: string;
  sent: string;
  /** What the provider sent that wasn't handed over yet. */
  waiting: Uint8Array[];
  /** Bytes of sound that came, and where its sound begins, in seconds. */
  bytes: number;
  from: number;
  words: SpokenWord[];
  over: boolean;
  /** Why no more of it comes; said once what came before it was handed over. */
  broke?: Error;
}

export function openSpeech(req: SpeechRequest): Speech {
  const model = voiceModel(req.model);
  if (model === undefined) throw fault("capability", `"${String(req.model)}" isn't a text-to-speech model`);
  const wire: SpeakWire | undefined = SPEAK_WIRES[model.provider];
  if (wire === undefined || !model.built) throw fault("capability", `${model.displayName} doesn't speak here`);
  const rate = req.sampleRate ?? 24_000;
  if (!model.sampleRates.includes(rate)) throw fault("capability", `${model.displayName} speaks at ${model.sampleRates.join(", ")} Hz`);
  const { at, policy } = reach(model, req);
  const speed = req.speed === undefined || !Number.isFinite(req.speed) || model.speed === undefined ? undefined : Math.min(model.speed[1], Math.max(model.speed[0], req.speed));
  const listed = languageHint(model, req.language);
  const language = listed !== undefined && wire.regions === true ? req.language!.replace(/_/g, "-") : listed;
  const chosen = req.voice !== undefined && req.voice !== "" ? req.voice : model.defaultVoice;
  const timing = req.onWords !== undefined && model.timing !== undefined;
  const price = voicePriceAt(model.price, new Date());

  const cutter = new Sentences();
  const pieces: Piece[] = [];
  const stopped = new AbortController();
  let asked = 0, sounding = 0, last = false, over = false, handing = false;
  let characters = 0, billed = 0, sound = 0;
  let toEnd!: { ok(s: SpeechSpent): void; no(e: Error): void };
  const ended = new Promise<SpeechSpent>((ok, no) => { toEnd = { ok, no }; });
  // Whoever doesn't ask for the end isn't told of a failure as an unhandled one.
  ended.catch(() => {});

  const spent = (): SpeechSpent => ({ characters, seconds: sound / 2 / rate, costUsd: price.per === "hour" ? (sound / 2 / rate / 3600) * price.usd : (billed / 1e6) * price.usd });
  const fail = (e: Error): void => {
    if (over) return;
    over = true;
    for (const p of pieces) p.waiting = [];
    req.signal?.removeEventListener("abort", stop);
    toEnd.no(e);
    stopped.abort();
  };
  const stop = (): void => fail(fault("aborted", "the speech was stopped"));

  /**
   * Asks for one piece and collects its sound. Bound to where the speech was opened: a later `say` or `finish` may come from outside the host's transport, and
   * must still go through it.
   */
  const ask = AsyncResource.bind(async (p: Piece, before: string): Promise<void> => {
    const out = wire.request(model, at, { text: p.sent, voice: chosen, language, rate, speed, timing, before });
    const headers = { ...out.headers, ...(req.apiKey !== undefined ? wire.key(req.apiKey) : {}) };
    const timeoutMs = req.timeoutMs ?? 30_000;
    const retry = createRetryPolicy({ maxRetries: req.retries ?? 2 });
    await withRetry(async () => {
      const res = await boundedFetch(out.url, { method: "POST", headers, body: out.body as BodyInit, policy, timeoutMs, maxBodyBytes: 256 * 1024 * 1024, signal: stopped.signal });
      if (!res.ok) throw new ProviderRequestError(normalizeHttpError(res.status, res.headers, await res.text(), req.apiKey !== undefined ? [req.apiKey] : []));
      if (p.bytes === 0) { characters += p.sent.length; billed += price.per === "million-bytes" ? BYTES.encode(p.sent).length : p.sent.length; }
      let odd: Uint8Array | undefined;
      for await (const s of wire.read(res, { text: p.sent, voice: chosen, language, rate, speed, timing, before }, { stallTimeoutMs: timeoutMs, signal: stopped.signal, name: model.displayName })) {
        if (over) return;
        if ("words" in s) { p.words = s.words; tell(p); continue; }
        // From here on a second try would say its beginning twice.
        retry.commit();
        let audio = s.audio;
        if (odd !== undefined) { const joined = new Uint8Array(odd.length + audio.length); joined.set(odd); joined.set(audio, odd.length); audio = joined; odd = undefined; }
        if (audio.length % 2 !== 0) { odd = audio.slice(-1); audio = audio.subarray(0, -1); }
        if (audio.length === 0) continue;
        p.waiting.push(audio);
        p.bytes += audio.length;
        sound += audio.length;
        void hand();
      }
      if (p.bytes === 0) throw fault("server", `${model.displayName} sent no sound`);
    }, retry, () => {}, stopped.signal);
  });

  /** The words of the piece that sounds: only its place in the whole is known. */
  const tell = (p: Piece): void => {
    if (over || p !== pieces[sounding] || p.words.length === 0) return;
    try {
      req.onWords?.(p.words.map((w) => ({ text: w.text, start: p.from + w.start, end: p.from + w.end })), sounding);
    } catch (e) {
      // The caller's own mistake, not the provider's: nothing to try again.
      fail(e instanceof Error ? e : new Error(String(e)));
    }
  };

  /** Hands over what has come, in order, one at a time. */
  const hand = async (): Promise<void> => {
    if (handing) return;
    handing = true;
    try {
      while (!over) {
        const p = pieces[sounding];
        if (p === undefined) {
          if (last) { over = true; req.signal?.removeEventListener("abort", stop); toEnd.ok(spent()); }
          return;
        }
        const next = p.waiting.shift();
        if (next !== undefined) {
          await req.onAudio(next, p.from + handed / 2 / rate);
          handed += next.length;
          continue;
        }
        if (p.broke !== undefined) return fail(p.broke);
        if (!p.over) return;
        const begins = p.from + p.bytes / 2 / rate;
        sounding++;
        handed = 0;
        const after = pieces[sounding];
        if (after !== undefined) { after.from = begins; tell(after); }
        else end = begins;
        fetchMore();
      }
    } catch (e) {
      // The caller's own mistake: his player's.
      fail(e instanceof Error ? e : new Error(String(e)));
    } finally {
      handing = false;
    }
  };
  let handed = 0, end = 0;

  const fetchMore = (): void => {
    while (!over && asked < pieces.length && asked <= sounding + AHEAD) {
      const p = pieces[asked]!, before = asked > 0 ? pieces[asked - 1]!.sent : "";
      asked++;
      ask(p, before).then(() => { p.over = true; void hand(); }, (e: unknown) => { p.broke = e instanceof Error ? named(e) : new Error(String(e)); void hand(); });
    }
  };
  /** A stream that broke says so as the requests do. */
  const named = (e: Error): Error => (e instanceof ProviderRequestError ? e : e.name === "ProviderStallError" ? fault("network", `${model.displayName} stopped answering`, true) : fault("network", `the connection to ${model.displayName} ended`, true));

  const add = (texts: readonly string[]): void => {
    for (const text of texts) {
      // What can't be said stays with its neighbour, so `heard` still has every character.
      const before = pieces.at(-1);
      if (!sayable(text) && before !== undefined) { before.text += text; continue; }
      if (!sayable(text)) continue;
      pieces.push({ text, sent: req.marks === true ? text.trim() : unmarked(text).trim(), waiting: [], bytes: 0, from: pieces.length === sounding ? end : 0, words: [], over: false });
    }
    fetchMore();
  };

  if (req.signal?.aborted === true) stop();
  else req.signal?.addEventListener("abort", stop, { once: true });

  return {
    say(text) { if (!over && !last) add(cutter.push(text)); },
    flush() { if (!over && !last) add(cutter.end()); },
    finish() {
      if (!over && !last) { add(cutter.end()); last = true; void hand(); }
      return ended;
    },
    over: ended,
    stop,
    spent,
    heard(seconds) {
      let heard = "", unheard = "", exact = true, before = 0;
      for (const p of pieces) {
        const length = p.bytes / 2 / rate, whole = p.over ? length : Math.max(length, p.sent.length / PACE);
        const into = seconds - before;
        before += whole;
        if (unheard === "" && p.over && into >= length - 1e-6) { heard += p.text; continue; }
        if (unheard !== "" || into <= 0) { unheard += p.text; continue; }
        const place = p.words.length > 0 ? spokenUpTo(p, into) : undefined;
        if (place === undefined) exact = false;
        const cut = place ?? wordEnd(p.text, Math.floor((into / whole) * p.text.length));
        heard += p.text.slice(0, cut);
        unheard += p.text.slice(cut);
      }
      return { heard: heard.trimEnd(), unheard: (unheard + cutter.rest).trim(), exact };
    },
  };
}

/** Where in a piece's text its words ended after `seconds` of it; `undefined` when they can't be found in it. */
function spokenUpTo(p: Piece, seconds: number): number | undefined {
  let at = 0;
  for (const w of p.words) {
    if (w.end > seconds) return at;
    // The text as sent has the length of the text as given; a provider may write a word another way ("$5"), and then the next one is looked for.
    const found = unmarked(p.text).indexOf(w.text, at);
    if (found < 0 || found - at > 80) continue;
    at = found + w.text.length;
  }
  return at > 0 ? at : undefined;
}
/** A place in a text moved back to the end of the word before it. */
function wordEnd(text: string, at: number): number {
  if (at >= text.length) return text.length;
  const space = text.lastIndexOf(" ", at);
  return space > 0 ? space : /\s/.test(text) ? 0 : at;
}

/** A provider's voices to choose from, its most used first where it sorts them. `more`: it has others, which `search` finds. */
export async function speechVoices(req: Call & { model: string; language?: string; search?: string; limit?: number }): Promise<{ voices: Voice[]; more: boolean }> {
  const model = voiceModel(req.model);
  const wire = model === undefined ? undefined : SPEAK_WIRES[model.provider];
  if (model === undefined || wire === undefined) throw fault("capability", `"${String(req.model)}" isn't a text-to-speech model`);
  const { at, policy } = reach(model, req);
  const search = req.search?.trim();
  const url = wire.voices.url(at, { language: req.language, search: search === "" ? undefined : search, limit: Math.min(200, Math.max(1, Math.floor(req.limit ?? 50))) });
  return withRetry(async () => {
    const res = await boundedFetch(url, { headers: { accept: "application/json", ...(req.apiKey !== undefined ? wire.key(req.apiKey) : {}) }, policy, timeoutMs: 30_000, maxBodyBytes: 16 * 1024 * 1024, ...(req.signal !== undefined ? { signal: req.signal } : {}) });
    const body = await res.text();
    if (!res.ok) throw new ProviderRequestError(normalizeHttpError(res.status, res.headers, body, req.apiKey !== undefined ? [req.apiKey] : []));
    let answer: ReturnType<SpeakWire["voices"]["read"]>;
    try { answer = wire.voices.read(JSON.parse(body) as Record<string, unknown>); } catch { answer = undefined; }
    if (answer === undefined) throw fault("server", `${model.displayName} answered something that isn't a list of voices`);
    return answer;
  }, createRetryPolicy({ maxRetries: 2 }), () => {}, req.signal);
}
