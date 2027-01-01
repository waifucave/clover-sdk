// Speech to text: which providers write down a recording, with which model, languages, limits and price. A list of its own, beside the language models': these
// rows never reach a session's model picker, are priced by the hour of sound and not by tokens, and have no context window.
//
// Every fact is from the provider's own pages (`sources`), read on `readOn`. What a provider doesn't state is left out here, never guessed. A row says that the
// provider documents it; no row has been run against a real account by this repository unless its `$comment` says so.
import { stampSpecialty, type SpecialtyIdentity, specialtyIdentity } from "./specialty.ts";

/** A price, per hour of sound. `from`: the first day it holds (ISO date, UTC); the first entry of a list holds from the start. */
export interface SpeechPrice {
  perHourUsd: number;
  from?: string;
}

export interface SpeechModelDescriptor extends Partial<SpecialtyIdentity> {
  /** `<provider>/<upstream id>`. */
  id: string;
  /** The provider a person connects: a `providers.json` id, except `fish-audio`, which has no language model and so no row there. */
  provider: string;
  upstreamId: string;
  displayName: string;
  /** What the request goes to; the provider's language models may be served elsewhere. */
  endpoint: string;
  /** What the provider documents this call for. A subscription sign-in is listed only where its own pages say so: today none do. */
  authKinds: readonly "api-key"[];
  recording: {
    maxBytes: number;
    maxSeconds?: number;
    /** In the order they came into force. `estimated`: the provider bills tokens and states this as its own estimate. */
    price: readonly SpeechPrice[];
    estimated?: true;
  };
  /**
   * The provider's own way to write down sound as it is spoken, with words that appear while speaking. `built`: whether this package speaks it.
   * Absent: the provider documents none for this model.
   */
  live?: Partial<SpecialtyIdentity> & {
    upstreamId: string;
    price: readonly SpeechPrice[];
    estimated?: true;
    maxSessionSeconds?: number;
    /** The provider says it may change without notice. */
    preview?: true;
    built: boolean;
  };
  /** The codes the provider lists as hints. Absent: it names no list. Without a hint every one of them finds the language itself. */
  languages?: readonly string[];
  sources: readonly string[];
  readOn: string;
  $comment?: string;
}

const READ = "2026-12-23";

export const SPEECH_MODELS: readonly (SpeechModelDescriptor & SpecialtyIdentity)[] = stampSpecialty<SpeechModelDescriptor>("speech", [
  {
    id: "openai/gpt-transcribe", provider: "openai", upstreamId: "gpt-transcribe", displayName: "GPT Transcribe",
    endpoint: "https://api.openai.com/v1", authKinds: ["api-key"],
    recording: { maxBytes: 25 * 1024 * 1024, price: [{ perHourUsd: 0.27 }] },
    live: { upstreamId: "gpt-live-transcribe", price: [{ perHourUsd: 1.02 }], built: true },
    sources: ["https://developers.openai.com/api/docs/guides/speech-to-text", "https://developers.openai.com/api/docs/guides/realtime-transcription", "https://developers.openai.com/api/docs/pricing"],
    readOn: READ,
    $comment: "Hints are ISO 639-1 codes (also zh-cn, zh-tw, zh-hk); the page gives no closed list. whisper-1 and the gpt-4o transcribers shut down on 2027-02-26 and have no row.",
  },
  {
    id: "google/gemini-transcribe-1", provider: "google", upstreamId: "gemini-transcribe-1", displayName: "Gemini Transcribe 1",
    endpoint: "https://generativelanguage.googleapis.com", authKinds: ["api-key"],
    // 100 MB is a request's limit, and the sound in it is base64.
    recording: { maxBytes: 74 * 1024 * 1024, maxSeconds: 8 * 3600, price: [{ perHourUsd: 0.19 }], estimated: true },
    live: { upstreamId: "gemini-transcribe-live-1", price: [{ perHourUsd: 0.384 }], estimated: true, maxSessionSeconds: 600, built: true },
    languages: [
      "af-ZA", "am-ET", "ar-EG", "as-IN", "az-AZ", "be-BY", "bg-BG", "bn-BD", "bn-IN", "bs-BA", "ca-ES", "ceb", "cmn-Hans-CN", "cs-CZ", "da-DK", "de-DE", "el-GR", "en-US", "en-GB", "en-IN",
      "es-419", "es-US", "et-EE", "fa-IR", "fi-FI", "fil-PH", "fr-FR", "gl-ES", "gu-IN", "ha-NG", "he-IL", "hi-IN", "hr-HR", "hu-HU", "hy-AM", "id-ID", "is-IS", "it-IT", "ja-JP", "jv-ID",
      "ka-GE", "kea-CV", "kk-KZ", "km-KH", "kn-IN", "ko-KR", "ky-KG", "ln-CD", "lt-LT", "lv-LV", "mk-MK", "ml-IN", "mn-MN", "mr-IN", "ms-MY", "mt-MT", "my-MM", "nb-NO", "ne-NP", "nl-NL",
      "or-IN", "pa-IN", "pl-PL", "pt-BR", "pt-PT", "ro-RO", "ru-RU", "rup-BG", "sk-SK", "sl-SI", "sr-RS", "sv-SE", "sw-KE", "te-IN", "tg-TJ", "th-TH", "tr-TR", "uk-UA", "uz-UZ", "vi-VN", "yue-Hant-HK",
    ],
    sources: ["https://aistudio.google.com/docs/transcribe", "https://aistudio.google.com/docs/file-input-methods", "https://aistudio.google.com/docs/live-api/live-transcribe", "https://aistudio.google.com/docs/pricing"],
    readOn: READ,
    $comment: "Billed by tokens; the hourly price is Google's own estimate for a recording and sixty times its per-minute one for live sound. Its transcribe page shows only an uploaded file's address; the sound within the request is the documented form of the same call for other files.",
  },
  {
    id: "xai/grok-voice-transcribe-2.0", provider: "xai", upstreamId: "grok-voice-transcribe-2.0", displayName: "Grok Transcribe 2",
    endpoint: "https://api.grok.com/v1", authKinds: ["api-key"],
    recording: { maxBytes: 500 * 1024 * 1024, price: [{ perHourUsd: 0.1 }] },
    live: { upstreamId: "grok-voice-transcribe-2.0", price: [{ perHourUsd: 0.2 }], built: true },
    languages: [
      "ar", "bs", "bg", "yue", "ca", "zh", "hr", "cs", "da", "nl", "en", "fil", "fi", "fr", "de", "el", "hi", "hu", "id", "it", "ja", "ko", "mk", "ms", "nb", "fa", "pl", "pt", "ro", "ru", "sk",
      "es", "sv", "th", "tr", "uk", "ur", "vi", "es-MX", "es-ES", "pt-BR", "pt-PT", "ar-EG", "ar-AE", "ar-SA",
    ],
    sources: ["https://docs.x.ai/developers/model-capabilities/audio/speech-to-text", "https://docs.x.ai/developers/pricing", "https://docs.x.ai/llms.txt"],
    readOn: READ,
    $comment: "Its documentation serves the API at api.grok.com now and shows an API key only; nothing in it allows the Grok account's sign-in here.",
  },
  {
    id: "fish-audio/transcribe-2-pro", provider: "fish-audio", upstreamId: "transcribe-2-pro", displayName: "Fish Audio Transcribe 2",
    endpoint: "https://api.fish.audio", authKinds: ["api-key"],
    // Fish states a length and no size for this model; the size is this package's own bound (an hour of 128 kbps MP3 is about 55 MiB).
    recording: { maxBytes: 100 * 1024 * 1024, maxSeconds: 3600, price: [{ perHourUsd: 0.06 }, { perHourUsd: 0.16, from: "2027-01-01" }] },
    live: { upstreamId: "transcribe-stream-2", price: [{ perHourUsd: 0.12 }, { perHourUsd: 0.26, from: "2027-01-01" }], maxSessionSeconds: 3 * 3600, built: true },
    languages: [
      "sq", "ar", "hy", "as", "az", "bn", "bs", "hr", "sr", "zh", "cs", "da", "nl", "en", "fr", "de", "el", "gu", "he", "hi", "id", "it", "ja", "kn", "ko", "ml", "mr", "or", "fa", "pl", "pt",
      "pa", "ru", "si", "es", "tl", "ta", "te", "th", "tr", "ur", "uz", "vi",
    ],
    sources: ["https://docs.fish.audio/api-reference/endpoint/openapi-v1/speech-to-text", "https://docs.fish.audio/features/speech-to-text", "https://docs.fish.audio/developer-guide/models-pricing/pricing-and-rate-limits"],
    readOn: READ,
    $comment: "The page names its languages in English; the codes are theirs in ISO 639-1. It retires transcribe-1 on 2026-12-31.",
  },
  {
    id: "openrouter/openai/gpt-transcribe", provider: "openrouter", upstreamId: "openai/gpt-transcribe", displayName: "GPT Transcribe",
    endpoint: "https://openrouter.ai/api/v1", authKinds: ["api-key"],
    recording: { maxBytes: 25 * 1024 * 1024, price: [{ perHourUsd: 0.27 }] },
    sources: ["https://openrouter.ai/docs/guides/overview/multimodal/stt", "https://openrouter.ai/docs/guides/overview/multimodal/realtime", "https://openrouter.ai/api/v1/models?output_modalities=transcription"],
    readOn: READ,
    $comment: "One of about forty its public list names; the others answer the same call. A request upstream ends after 60 seconds. Its live sound is an alpha for other models, each with that maker's own protocol, so this model has none.",
  },
]).map((row) => row.live === undefined ? row : {
  ...row, live: { ...row.live, ...specialtyIdentity("speech", row.provider, row.live.upstreamId) },
});

/** The speech models of one connected provider. */
export function speechModelsOf(provider: string): readonly (SpeechModelDescriptor & SpecialtyIdentity)[] {
  return SPEECH_MODELS.filter((m) => m.provider === provider);
}

/** The price per hour that holds at `at`. */
export function speechPriceAt(prices: readonly SpeechPrice[], at: Date): number {
  const day = at.toISOString().slice(0, 10);
  let now = prices[0]!.perHourUsd;
  for (const p of prices) if (p.from !== undefined && p.from <= day) now = p.perHourUsd;
  return now;
}

/**
 * Sign-ins of a provider that has speech models, but not for that sign-in: the provider's pages document the call for a key alone. A host says so instead of
 * offering it and failing.
 */
export const SPEECH_KEY_ONLY: Readonly<Record<string, string>> = { "xai-oauth": "xai" };
