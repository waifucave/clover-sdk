// Speech to text as it is spoken: `openTranscription({ model, sampleRate, onWords, ... })`, over the models whose `live` is built.
//
// The caller sends samples as they come, hears the words so far each time they change, and `finish()` answers with all of them. Sound sent before the provider is
// ready waits here. Words that came are never lost: a provider that doesn't say it is done is given a few seconds, and one whose connection ends is told
// (`onCut`); either way `finish()` answers with the words so far.
//
// The connection: the host's socket door when the call runs inside `runWithProviderSocket` (`keyedSocketDoor`: `apiKey` is then the placeholder it puts the key in
// place of; it carries text and places keys in headers, so today OpenAI alone goes through it), else the platform's WebSocket with `apiKey` in its headers, which only Bun's can.
import { speechPriceAt, type SpeechModelDescriptor } from "@waifucave/clover-provider-catalog";
import { requireBunRuntime } from "../bun-required.ts";
import { createEndpointPolicy } from "../endpoint-policy.ts";
import { ProviderRequestError } from "../http.ts";
import { providerSocketDoor } from "../socket-transport.ts";
import { join, LIVE_WIRES, type Frame, type LiveNews, type LiveWire } from "./live-wire.ts";
import { speechModel, type Transcription } from "./transcribe.ts";
import { languageHint } from "./wire.ts";

export interface LiveWords {
  /** What stands: the turns that ended. */
  settled: string;
  /** What is being said, all of it so far; it may still change. */
  turn: string;
}

export interface LiveRequest {
  /** A speech model's id whose `live.built` is true. */
  model: string;
  /** Of the samples sent: 16-bit little-endian mono. 16000 when absent. */
  sampleRate?: number;
  language?: string;
  /** Called with all the words so far, each time they change. */
  onWords?: (words: LiveWords) => void;
  /** The provider ended it in the middle; `finish()` still answers with the words so far. Not called when there are none: `finish()` rejects then. */
  onCut?: (why: ProviderRequestError) => void;
  apiKey?: string;
  baseUrl?: string;
  signal?: AbortSignal;
  /** How long the provider may take to be ready, 15 seconds when absent, and to end after `finish`, 10 when absent. */
  readyMs?: number;
  finishMs?: number;
}

export interface LiveTranscription {
  /** Resolves when the provider is ready; rejects when it isn't to be. Nobody has to wait for it. */
  readonly ready: Promise<void>;
  /** Samples as they come, of any even length. */
  send(samples: Uint8Array): void;
  /** Nothing more is said: all the words. */
  finish(): Promise<Transcription>;
  /** Ends it at once; `finish` then rejects as `aborted`. */
  stop(): void;
}

/** What waits for a provider that isn't ready: a minute at 48 kHz. */
const WAITING_MAX = 48_000 * 2 * 60;
const fault = (code: "capability" | "auth" | "network" | "timeout" | "aborted" | "server", message: string): ProviderRequestError =>
  new ProviderRequestError({ code, message, retryable: code === "network" || code === "timeout" });

/** 16-bit samples at another rate, continued across pieces. */
function resampler(from: number, to: number): (b: Uint8Array) => Uint8Array {
  if (from === to) return (b) => b;
  const step = from / to;
  let last = 0, at = 1; // `at`: where the next sample lies, counted from `last` (0) on
  return (b) => {
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength), n = b.byteLength >> 1;
    const sample = (i: number): number => (i <= 0 ? last : v.getInt16((i - 1) * 2, true));
    const out: number[] = [];
    for (; at <= n; at += step) { const i = Math.floor(at), x = sample(i); out.push(i >= n ? x : x + (sample(i + 1) - x) * (at - i)); }
    at -= n;
    if (n > 0) last = sample(n);
    const o = new Uint8Array(out.length * 2), w = new DataView(o.buffer);
    out.forEach((s, i) => w.setInt16(i * 2, Math.round(s), true));
    return o;
  };
}

interface Socket { send(f: Frame): void; close(): void; on: { open(): void; frame(f: Frame): void; end(status?: number): void } }

function connect(url: string, headers: Record<string, string>, wire: LiveWire, m: SpeechModelDescriptor): Socket {
  const on = { open: () => {}, frame: (_: Frame) => {}, end: (_?: number) => {} };
  const door = providerSocketDoor();
  if (door !== undefined) {
    if (wire.bytes) throw fault("capability", `${m.displayName} sends live sound as bytes, and this host's connection carries text only`);
    if (wire.keyInAddress === true) throw fault("capability", `${m.displayName} takes its key in the address, and this host's connection puts keys in headers only`);
    const s = door.open(url, headers);
    s.onopen = () => on.open();
    s.onmessage = (e) => on.frame(e.data);
    s.onerror = (e) => on.end(e?.status);
    s.onclose = () => on.end();
    return { on, send: (f) => s.send(f as string), close: () => s.close(1000) };
  }
  requireBunRuntime("openTranscription", "WebSocket with headers", "the key goes in the handshake, which another runtime's WebSocket can't set; run it inside runWithProviderSocket with a door of your own");
  const s = new (WebSocket as unknown as new (url: string, o: { headers: Record<string, string> }) => WebSocket)(url, { headers });
  s.binaryType = "arraybuffer";
  s.onopen = () => on.open();
  s.onmessage = (e) => on.frame(typeof e.data === "string" ? e.data : new Uint8Array(e.data as ArrayBuffer));
  s.onerror = () => on.end();
  s.onclose = () => on.end();
  return { on, send: (f) => s.send(f as string), close: () => s.close(1000) };
}

export function openTranscription(req: LiveRequest): LiveTranscription {
  const model = speechModel(req.model);
  const wire = model === undefined ? undefined : LIVE_WIRES[model.provider];
  if (model === undefined) throw fault("capability", `"${String(req.model)}" isn't a speech-to-text model`);
  if (wire === undefined || model.live?.built !== true) throw fault("capability", `${model.displayName} doesn't write down live sound here`);
  if (req.apiKey === undefined && providerSocketDoor() === undefined) throw fault("auth", `no key for ${model.provider}`);
  const given = req.sampleRate ?? 16_000;
  if (!Number.isInteger(given) || given < 8_000 || given > 48_000) throw fault("capability", "raw sound is 16-bit samples at 8 to 48 kHz");
  const base = (req.baseUrl ?? model.endpoint).replace(/\/+$/, "");
  const made = createEndpointPolicy(base, req.baseUrl === undefined ? { generated: true } : { generated: false, local: /^https?:\/\/(127\.0\.0\.1|\[::1\]|localhost)(:|\/|$)/.test(base) });
  if (!made.ok) throw fault("capability", made.reason);

  const live = model.live, rate = wire.rate(given), resample = resampler(given, rate);
  const { url, headers, first } = wire.open(model, base, rate, languageHint(model, req.language), req.apiKey);
  const read = wire.reader();
  let settled = "", turn = "", whole: string | undefined, language: string | undefined;
  let opened = false, isReady = false, ending = false, over = false, sent = 0, waiting: Uint8Array[] = [], held = 0;
  let toReady!: { ok(): void; no(e: Error): void }, toEnd!: { ok(t: Transcription): void; no(e: Error): void };
  const ready = new Promise<void>((ok, no) => { toReady = { ok, no }; });
  const ended = new Promise<Transcription>((ok, no) => { toEnd = { ok, no }; });
  // Whoever asks for neither isn't told of a failure as an unhandled one.
  ready.catch(() => {});
  ended.catch(() => {});

  const close = (): void => {
    over = true;
    waiting = [];
    clearTimeout(clock);
    req.signal?.removeEventListener("abort", stop);
    try { socket?.close(); } catch { /* it is closed */ }
  };
  const fail = (e: Error): void => {
    if (over) return;
    close();
    toReady.no(e);
    toEnd.no(e);
  };
  const done = (): void => {
    if (over) return;
    close();
    const seconds = sent / 2 / given;
    const all = (whole ?? join(settled, turn)).trim();
    toEnd.ok({ text: all, ...(language !== undefined ? { language } : {}), seconds, costUsd: (seconds / 3600) * speechPriceAt(live.price, new Date()) });
  };
  /** The provider's doing: words that came stay the answer. */
  const cut = (e: ProviderRequestError): void => {
    if (over) return;
    if (join(settled, turn) === "") return fail(e);
    done();
    req.onCut?.(e);
  };
  const stop = (): void => fail(fault("aborted", "the transcription was stopped"));
  /** A provider that doesn't say it is done: a few seconds after its last message, sooner when that one settled the last turn. */
  const lastWords = (soon = false): void => { clearTimeout(clock); clock = setTimeout(done, soon ? Math.min(1_500, req.finishMs ?? 10_000) : req.finishMs ?? 10_000); };

  const hear = (n: LiveNews): void => {
    if (n.failed !== undefined) return cut(fault("server", `${model.displayName} ended the transcription (${n.failed})`));
    if (n.language !== undefined) language = n.language;
    if (n.ready === true && !isReady) {
      isReady = true;
      clearTimeout(clock);
      toReady.ok();
      for (const w of waiting) socket!.send(wire.sound(w));
      waiting = [];
      if (ending) { socket!.send(wire.end()); lastWords(); }
    }
    const before = `${settled}\n${turn}`;
    if (n.whole !== undefined) { whole = n.whole; settled = n.whole; turn = ""; }
    if (n.settled !== undefined) { settled = join(settled, n.settled); turn = ""; }
    if (n.turn !== undefined) turn = n.turn;
    if (`${settled}\n${turn}` !== before) req.onWords?.({ settled, turn });
    // Once we said it is over. A turn's end may still be on its way then, so only the provider's own end of the whole, or its silence, ends it.
    if (ending && isReady) { if (n.done === true) done(); else if (!over) lastWords(n.settled !== undefined || n.pause === true); }
  };

  let socket: Socket | undefined;
  let clock: ReturnType<typeof setTimeout> | undefined = setTimeout(() => fail(fault("timeout", `${model.displayName} wasn't ready in time`)), req.readyMs ?? 15_000);
  if (req.signal?.aborted === true) stop();
  else {
    req.signal?.addEventListener("abort", stop, { once: true });
    try {
      socket = connect(url, headers, wire, model);
    } catch (e) {
      close();
      throw e;
    }
    // xAI needs no first message and says itself when it is ready; the others are told what to do first.
    socket.on.open = () => { opened = true; for (const f of first) socket!.send(f); };
    socket.on.frame = (f) => {
      if (over) return;
      let message: Record<string, unknown>;
      try { message = wire.message(f); } catch { return cut(fault("server", `${model.displayName} sent something that can't be read`)); }
      hear(read(message));
    };
    socket.on.end = (status) => {
      if (over) return;
      // Closed after we ended it: the words so far are the words.
      if (ending && isReady) return done();
      // The platform's socket doesn't say why a handshake was refused; the key is the likeliest reason.
      cut(status === 401 || status === 403 ? fault("auth", `${model.displayName} refused the key`) : fault("network", opened ? `the connection to ${model.displayName} ended` : `the connection to ${model.displayName} didn't open; is the key right?`));
    };
  }

  return {
    ready,
    send(samples) {
      if (over || ending) return;
      if (samples.length % 2 !== 0) throw fault("capability", "raw sound is whole 16-bit samples");
      sent += samples.length;
      const piece = resample(samples);
      if (piece.length === 0) return;
      if (isReady) return socket!.send(wire.sound(piece));
      held += piece.length;
      if (held > WAITING_MAX) return fail(fault("timeout", `${model.displayName} wasn't ready in time`));
      waiting.push(piece.slice());
    },
    finish() {
      if (!over && !ending) {
        ending = true;
        if (isReady) { socket!.send(wire.end()); lastWords(); }
      }
      return ended;
    },
    stop,
  };
}
