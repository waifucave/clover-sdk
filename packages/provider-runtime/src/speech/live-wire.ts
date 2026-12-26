// Each provider's live protocol, as its own reference shows it: how the connection is opened, how sound goes out, and what its messages mean. Nothing here
// opens anything.
import type { SpeechModelDescriptor } from "@waifucave/clover-provider-catalog";
import type { Frame } from "./line.ts";
import { pack, unpack, type Packed } from "./msgpack.ts";

/** What a message means. `ready`: sound may go out. `turn`: the words of the turn being spoken, all of them so far. `settled`: a turn's final words.
 *  `whole`: the final words of everything. `done`: nothing more comes. `pause`: a turn ended, and nothing says whether it was the last. */
export type LiveNews = { ready?: true; turn?: string; settled?: string; whole?: string; done?: true; pause?: true; language?: string; failed?: string };

export interface LiveWire {
  /** Sends or gets bytes: a host's connection must carry them. */
  bytes: boolean;
  /** The sample rate it is sent. */
  rate(given: number): number;
  open(m: SpeechModelDescriptor, base: string, rate: number, language: string | undefined, apiKey: string | undefined): { url: string; headers: Record<string, string>; first: Frame[] };
  sound(samples: Uint8Array): Frame;
  end(): Frame;
  /** A reader for one connection. */
  reader(): (message: Record<string, unknown>) => LiveNews;
  /** Reads a frame into a message. */
  message(frame: Frame): Record<string, unknown>;
}

const bearer = (k: string | undefined): Record<string, string> => (k === undefined ? {} : { authorization: `Bearer ${k}` });
const b64 = (b: Uint8Array): string => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("base64");
const json = (f: Frame): Record<string, unknown> => JSON.parse(typeof f === "string" ? f : new TextDecoder().decode(f)) as Record<string, unknown>;
const ws = (base: string): string => base.replace(/^http/, "ws");
const text = (v: unknown): v is string => typeof v === "string";
/** An error's kind, short and printable: never its message, which could hold anything. */
const kind = (v: unknown): string => (text(v) || typeof v === "number" ? String(v).replace(/[^\w .-]/g, "").slice(0, 60) : "") || "error";

const openai: LiveWire = {
  bytes: false,
  rate: () => 24_000,
  open: (m, base, rate, language, key) => ({
    url: `${ws(base)}/realtime?intent=transcription`, headers: bearer(key),
    first: [JSON.stringify({ type: "session.update", session: { type: "transcription", audio: { input: { format: { type: "audio/pcm", rate }, transcription: { model: m.live!.upstreamId, ...(language !== undefined ? { languages: [language] } : {}) }, turn_detection: null } } } })],
  }),
  sound: (s) => JSON.stringify({ type: "input_audio_buffer.append", audio: b64(s) }),
  end: () => JSON.stringify({ type: "input_audio_buffer.commit" }),
  message: json,
  reader: () => {
    let turn = "";
    return (e) => {
      switch (e.type) {
        case "session.updated": return { ready: true };
        case "conversation.item.input_audio_transcription.delta": return text(e.delta) ? { turn: (turn += e.delta) } : {};
        case "conversation.item.input_audio_transcription.completed": return { whole: text(e.transcript) ? e.transcript : turn, done: true };
        case "conversation.item.input_audio_transcription.failed": case "error": { const x = (e.error ?? {}) as { code?: unknown; type?: unknown }; return { failed: kind(x.code ?? x.type) }; }
        default: return {};
      }
    };
  },
};

const google: LiveWire = {
  // The service can return its JSON in binary frames.
  bytes: true,
  rate: () => 16_000,
  open: (m, base, _rate, language, key) => ({
    // As in Google's python-genai (google/genai/live.py and _api_client.py): the key goes on the handshake.
    url: `${ws(base)}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent`,
    headers: key === undefined ? {} : { "x-goog-api-key": key },
    first: [JSON.stringify({ setup: { model: `models/${m.live!.upstreamId}`, generationConfig: { responseModalities: ["TEXT"] }, inputAudioTranscription: { languageCodes: language !== undefined ? [language] : [] }, realtimeInputConfig: { automaticActivityDetection: { disabled: false } } } })],
  }),
  sound: (s) => JSON.stringify({ realtimeInput: { audio: { data: b64(s), mimeType: "audio/pcm;rate=16000" } } }),
  end: () => JSON.stringify({ realtimeInput: { audioStreamEnd: true } }),
  message: json,
  reader: () => (e) => {
    if (e.setupComplete !== undefined) return { ready: true };
    // Only the numeric HTTP code is useful here. A provider's own text can include request details.
    if (e.error !== undefined) {
      const code = (e.error as { code?: unknown } | null)?.code;
      return { failed: typeof code === "number" && Number.isInteger(code) && code >= 400 && code <= 599 ? String(code) : "error" };
    }
    const c = (e.serverContent ?? {}) as { interimInputTranscription?: { text?: unknown }; inputTranscription?: { text?: unknown; languageCode?: unknown }; turnComplete?: unknown; generationComplete?: unknown };
    const settled = c.inputTranscription?.text, turn = c.interimInputTranscription?.text, language = c.inputTranscription?.languageCode;
    return { ...(text(settled) ? { settled } : text(turn) ? { turn } : {}), ...(text(language) ? { language } : {}), ...(c.turnComplete === true || c.generationComplete === true ? { pause: true as const } : {}) };
  },
};

const xai: LiveWire = {
  bytes: true,
  rate: (given) => ([8_000, 16_000, 22_050, 24_000, 44_100, 48_000].includes(given) ? given : 16_000),
  open: (m, base, rate, language, key) => ({
    url: `${ws(base)}/stt?${new URLSearchParams({ model: m.live!.upstreamId, encoding: "pcm", sample_rate: String(rate), interim_results: "true", ...(language !== undefined ? { language } : {}) })}`, headers: bearer(key), first: [],
  }),
  sound: (s) => s,
  end: () => JSON.stringify({ type: "audio.done" }),
  message: json,
  reader: () => {
    // Within an utterance its text is locked piece by piece; the utterance's own final text then stands for all of them.
    let locked = "";
    return (e) => {
      switch (e.type) {
        case "transcript.created": return { ready: true };
        case "transcript.partial": {
          const t = text(e.text) ? e.text : "";
          if (e.speech_final === true) { const all = t.length >= locked.length ? t : join(locked, t); locked = ""; return { settled: all }; }
          if (e.is_final === true) return { turn: (locked = join(locked, t)) };
          return { turn: join(locked, t) };
        }
        case "transcript.done": return { ...(text(e.text) && e.text.trim() !== "" ? { whole: e.text } : {}), done: true };
        case "error": return { failed: "error" };
        default: return {};
      }
    };
  },
};

const fish: LiveWire = {
  bytes: true,
  rate: (given) => ([8_000, 12_000, 16_000, 22_050, 24_000, 32_000, 44_100, 48_000].includes(given) ? given : 16_000),
  open: (m, base, rate, language, key) => ({
    url: `${ws(base)}/v1/asr/realtime`, headers: { ...bearer(key), model: m.live!.upstreamId },
    first: [pack({ type: "config", audio: { format: "pcm_s16le", sample_rate: rate, channels: 1 }, ...(language !== undefined ? { language_hints: [language] } : {}), turn_detection: { mode: "vad" }, results: { drafts: true, diarize: false, tag_audio_events: false } })],
  }),
  sound: (s) => pack({ type: "audio", data: s }),
  end: () => pack({ type: "audio_done" }),
  message: (f) => { const m: Packed = unpack(typeof f === "string" ? new TextEncoder().encode(f) : f); return (typeof m === "object" && m !== null && !Array.isArray(m) && !(m instanceof Uint8Array) ? m : {}) as Record<string, unknown>; },
  reader: () => (e) => {
    const language = text(e.language_code) ? { language: e.language_code } : {};
    switch (e.type) {
      case "session_started": return { ready: true };
      case "draft": return text(e.text) ? { turn: e.text, ...language } : {};
      case "committed": return { settled: text(e.text) ? e.text : "", ...language };
      case "session_done": return { done: true };
      case "error": return e.recoverable === true ? {} : { failed: kind(e.error_type) };
      default: return {};
    }
  },
};

export const LIVE_WIRES: Readonly<Record<string, LiveWire>> = { openai, google, xai, "fish-audio": fish };

const NO_SPACES = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}。，、！？：；「」『』（）]/u;
/** Two pieces of what was said, with a space between where the language has them. */
export function join(a: string, b: string): string {
  const x = a.trimEnd(), y = b.trimStart();
  if (x === "" || y === "") return x + y;
  return x + (/^[.,;:!?…)\]}%。，、！？]/u.test(y) || (NO_SPACES.test(x.slice(-1)) && NO_SPACES.test(y.slice(0, 1))) ? "" : " ") + y;
}
