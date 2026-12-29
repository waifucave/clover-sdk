// Speech to text for one recording, over the providers of the speech catalogue: `transcribe({ model, audio, ... })`.
//
// The key: `apiKey`. A host that keeps the key to itself runs the call inside `runWithProviderTransport(keyedTransport(fetch, placeholder, authName))` and passes
// the placeholder: its keyed fetch puts the key where the placeholder stood. A transport that adds a key whatever it is sent needs none. Every request goes through `boundedFetch`, so the endpoint rules, redirects and limits are the adapters'.
//
// Nothing of the sound or the words is kept, logged or put into an error.
import { SPEECH_MODELS, speechPriceAt, type SpeechModelDescriptor } from "@waifucave/clover-provider-catalog";
import { createEndpointPolicy } from "../endpoint-policy.ts";
import { normalizeHttpError } from "../errors.ts";
import { ProviderRequestError, boundedFetch, callerStopped, providerTransportActive } from "../http.ts";
import { createRetryPolicy, withRetry } from "../retry.ts";
import { languageHint, SPEECH_WIRES, type AudioFile } from "./wire.ts";

export type { AudioFile } from "./wire.ts";

export interface TranscribeRequest {
  /** A speech model's id (`SPEECH_MODELS`). */
  model: string;
  audio: Uint8Array;
  /** What the bytes are: a file, or raw 16-bit little-endian mono samples at `sampleRate`, which go out as a WAV file. */
  format: AudioFile | "pcm16";
  /** With `pcm16`; 16000 when absent. */
  sampleRate?: number;
  /** The language spoken, when the person said so (`de`, `en-US`). A language the provider doesn't list is left out, and it finds the language itself. */
  language?: string;
  /** The key, or the placeholder the host's transport puts it in place of (see this file's header). */
  apiKey?: string;
  /** Another address for the same API, such as a test's. The catalogue's when absent. */
  baseUrl?: string;
  signal?: AbortSignal;
  /** How long the provider may take to begin its answer; two minutes when absent. */
  timeoutMs?: number;
  /** Tries after the first, for a busy or failing provider; 2 when absent. */
  retries?: number;
}

export interface Transcription {
  /** What was said; empty when nothing was. */
  text: string;
  /** As the provider names it. */
  language?: string;
  /** The sound's length: the provider's, else the samples' own. */
  seconds?: number;
  /** What the provider says it cost, else the length at the catalogue's price of the day. Absent when the length isn't known. */
  costUsd?: number;
}

const refused = (message: string): ProviderRequestError => new ProviderRequestError({ code: "capability", message, retryable: false });

function wav(samples: Uint8Array, rate: number): Uint8Array {
  const out = new Uint8Array(44 + samples.length), v = new DataView(out.buffer);
  const word = (at: number, s: string): void => { for (let i = 0; i < s.length; i++) out[at + i] = s.charCodeAt(i); };
  word(0, "RIFF"); v.setUint32(4, 36 + samples.length, true); word(8, "WAVEfmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); word(36, "data"); v.setUint32(40, samples.length, true);
  out.set(samples, 44);
  return out;
}

export function speechModel(id: string): SpeechModelDescriptor | undefined {
  return SPEECH_MODELS.find((m) => m.id === id);
}

export async function transcribe(req: TranscribeRequest): Promise<Transcription> {
  const model = speechModel(req.model);
  const wire = model === undefined ? undefined : SPEECH_WIRES[model.provider];
  if (model === undefined || wire === undefined) throw refused(`"${String(req.model)}" isn't a speech-to-text model`);
  if (req.apiKey === undefined && !providerTransportActive()) throw new ProviderRequestError({ code: "auth", message: `no key for ${model.provider}`, retryable: false });
  if (!(req.audio instanceof Uint8Array) || req.audio.length === 0) throw refused("there is no sound to write down");
  const rate = req.sampleRate ?? 16_000;
  if (req.format === "pcm16" && (req.audio.length % 2 !== 0 || !Number.isInteger(rate) || rate < 8_000 || rate > 48_000)) throw refused("raw sound is whole 16-bit samples at 8 to 48 kHz");
  const seconds = req.format === "pcm16" ? req.audio.length / 2 / rate : undefined;
  const audio = req.format === "pcm16" ? wav(req.audio, rate) : req.audio;
  const { maxBytes, maxSeconds, price } = model.recording;
  if (audio.length > maxBytes) throw refused(`${model.displayName} takes a recording of at most ${Math.floor(maxBytes / 1024 / 1024)} MB`);
  if (maxSeconds !== undefined && seconds !== undefined && seconds > maxSeconds) throw refused(`${model.displayName} takes a recording of at most ${Math.floor(maxSeconds / 60)} minutes`);

  const at = (req.baseUrl ?? model.endpoint).replace(/\/+$/, "");
  const made = createEndpointPolicy(at, req.baseUrl === undefined ? { generated: true } : { generated: false, local: /^https?:\/\/(127\.0\.0\.1|\[::1\]|localhost)(:|\/|$)/.test(at) });
  if (!made.ok) throw refused(made.reason);
  const out = wire.request(model, at, audio, req.format === "pcm16" ? "wav" : req.format, languageHint(model, req.language));
  const headers = { accept: "application/json", ...out.headers, ...(req.apiKey !== undefined ? wire.key(req.apiKey) : {}) };

  const said = await withRetry(async () => {
    const res = await boundedFetch(out.url, {
      method: "POST", headers, body: out.body as BodyInit, policy: made.policy, timeoutMs: req.timeoutMs ?? 120_000, maxBodyBytes: 16 * 1024 * 1024, ...(req.signal !== undefined ? { signal: req.signal } : {}),
    });
    const body = await res.text();
    if (!res.ok) throw new ProviderRequestError(normalizeHttpError(res.status, res.headers, body, req.apiKey !== undefined ? [req.apiKey] : []));
    let answer;
    try {
      answer = wire.answer(JSON.parse(body) as Record<string, unknown>);
    } catch {
      answer = undefined;
    }
    // Its body could hold the words, so it isn't quoted.
    if (answer === undefined) throw new ProviderRequestError({ code: "server", message: `${model.displayName} answered something that isn't a transcription`, retryable: false });
    return answer;
  }, createRetryPolicy({ maxRetries: req.retries ?? 2 }), () => {}, req.signal).catch((err: unknown) => {
    // A stop while the answer is arriving reaches here as the body's own abort: it is the same stop as one before it.
    throw req.signal?.aborted === true ? callerStopped() : err;
  });

  const length = said.seconds ?? seconds;
  const costUsd = said.costUsd ?? (length !== undefined ? (length / 3600) * speechPriceAt(price, new Date()) : undefined);
  return { text: said.text.trim(), ...(said.language !== undefined ? { language: said.language } : {}), ...(length !== undefined ? { seconds: length } : {}), ...(costUsd !== undefined ? { costUsd } : {}) };
}
