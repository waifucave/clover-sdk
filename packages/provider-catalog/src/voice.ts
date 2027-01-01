// Text to speech: which providers speak a text, with which model, languages, limits and price. The sister of `speech.ts`: a list of its own beside the language
// models', whose rows never reach a session's model picker.
//
// Every fact is from the provider's own pages (`sources`), read on `readOn`. What a provider doesn't state is left out here, never guessed. A row says that the
// provider documents it; no row has been run against a real account by this repository unless its `$comment` says so.
import { stampSpecialty, type SpecialtyIdentity } from "./specialty.ts";

/** What speaking costs. `from`: the first day it holds (ISO date, UTC); the first entry of a list holds from the start, and all of a list's have one `per`. */
export interface VoicePrice {
  usd: number;
  /** What it is counted by: the text's UTF-8 bytes, its characters, or the sound that comes back. */
  per: "million-bytes" | "million-characters" | "hour";
  from?: string;
}

export interface VoiceModelDescriptor extends Partial<SpecialtyIdentity> {
  /** `<provider>/<upstream id>`. */
  id: string;
  /** The provider a person connects: a `providers.json` id, except `fish-audio` and `elevenlabs`, which have no language model and so no row there. */
  provider: string;
  upstreamId: string;
  displayName: string;
  endpoint: string;
  /** What the provider documents this call for. A subscription sign-in is listed only where its own pages say so: today none do. */
  authKinds: readonly "api-key"[];
  /** In the order they came into force. `estimated`: the provider bills tokens, and this is what they come to by the length of the sound (`$comment` says how). */
  price: readonly VoicePrice[];
  estimated?: true;
  /** The longest text of one request, where the provider states one. */
  maxChars?: number;
  /** The rates raw 16-bit samples come at. */
  sampleRates: readonly number[];
  /** How much slower or faster it speaks when asked, 1 being its own pace. Absent: it isn't documented for this call. */
  speed?: readonly [slowest: number, fastest: number];
  /** The voice of its own examples, for a call that names none. Absent: the provider picks one itself. */
  defaultVoice?: string;
  /** When each word (or character) is spoken, if asked for. `whole`: a text's sound then comes in one piece, once all of it is made. Absent: it doesn't say. */
  timing?: { of: "words" | "characters"; whole?: true };
  /** The languages it lists. Absent: it names no closed list. Each of them finds a text's language itself. */
  languages?: readonly string[];
  /** Whether this package speaks with it. */
  built: boolean;
  /** The first day it is no longer served, as the provider announced it (ISO date, UTC). */
  endsOn?: string;
  /** The upstream id its provider names in its place. */
  successor?: string;
  sources: readonly string[];
  readOn: string;
  $comment?: string;
}

const READ = "2026-12-23";
// Read that day from the maker's published SDK and from its pages as a web search quoted them, not from the pages opened themselves.
const SEARCHED = "2026-12-29";
// The fields added to older rows on 2026-12-29 (ElevenLabs' speed, OpenAI's speed and longest text) were read as `SEARCHED` says.
const FISH = {
  provider: "fish-audio", endpoint: "https://api.fish.audio", authKinds: ["api-key"], sampleRates: [8_000, 16_000, 24_000, 32_000, 44_100], speed: [0.5, 2], timing: { of: "words" }, built: true, readOn: READ,
  sources: ["https://docs.fish.audio/api-reference/endpoint/openapi-v1/text-to-speech", "https://docs.fish.audio/api-reference/endpoint/openapi-v1/text-to-speech-stream-with-timestamps", "https://docs.fish.audio/developer-guide/models-pricing/pricing-and-rate-limits", "https://docs.fish.audio/developer-guide/models-pricing/deprecations"],
} as const;
// Its page names them in English, in four tiers from "native" to "short phrases"; the codes are theirs in ISO 639. Serbo-Croatian stands as its three.
const FISH_S3 = [
  "en", "ja", "de", "ko", "es", "ru", "ar", "fr", "pt", "hi", "zh", "bn", "tr", "id", "vi", "th", "el", "pl", "nl", "it", "cs", "az", "sr", "hr", "bs", "sq", "he", "fa", "ur", "da", "ta", "sv",
  "te", "uk", "ml", "ca", "ne", "mr", "pa", "cy", "am", "kn", "or", "tl", "gu", "ro", "fi", "yue", "no", "sk", "ms", "hu", "lt", "lv", "gl", "jv", "uz", "hy", "bg", "mk", "eu", "sl", "ug", "et",
  "km", "si", "mi", "as", "my", "la",
] as const;
const FISH_PAID = [{ usd: 15, per: "million-bytes" }] as const;

const GOOGLE = {
  provider: "google", endpoint: "https://generativelanguage.googleapis.com", authKinds: ["api-key"], estimated: true, sampleRates: [8_000, 16_000, 24_000], defaultVoice: "Kore", built: true, readOn: READ,
} as const;
const GOOGLE_PRICED = "Billed by tokens: this is the sound's own price at the 25 tokens a second its price per ten seconds comes to. The text costs about a hundredth of that and isn't counted. Its table of languages names them in English; the codes are theirs in ISO 639. It lists neither Ukrainian nor Urdu, and gives no limit for a text and no timing.";
// What the smaller model's column of the same table leaves out.
const GOOGLE_NOT_LITE = ["ba", "bem", "my", "crh", "dyu", "dz", "fi", "gn", "ig", "kab", "ltg", "lt", "lb", "oc", "pag", "sd", "sl", "so", "st", "sw", "ss", "sv", "tg", "th", "ti", "sq", "ug"];
const GOOGLE_LANGUAGES = [
  "ace", "af", "ak", "am", "hy", "as", "awa", "ban", "bn", "bjn", "ba", "eu", "be", "bem", "bho", "bs", "bug", "bg", "my", "yue", "ca", "ceb", "ckb", "hne", "zh", "crh", "hr", "cs", "da", "nl", "dyu",
  "dz", "arz", "en", "et", "fil", "fi", "fr", "gl", "lg", "ka", "de", "el", "gn", "gu", "ht", "mn", "ha", "he", "hi", "hu", "is", "ig", "ilo", "id", "fa", "it", "ja", "jv", "kab", "kam", "kn", "ks",
  "kk", "km", "ki", "rw", "kg", "ko", "ky", "lo", "ltg", "ln", "lt", "lb", "mk", "mag", "mai", "ml", "mt", "mni", "mr", "min", "lus", "ne", "fuv", "az", "nso", "uz", "nb", "nn", "ny", "oc", "or",
  "pag", "pl", "pt", "pa", "ro", "ru", "sat", "sr", "sd", "si", "sk", "sl", "so", "azb", "ps", "st", "es", "ar", "lv", "ms", "sw", "ss", "sv", "tg", "ta", "te", "th", "ti", "sq", "tr", "ug", "vi",
];

const ELEVEN = {
  provider: "elevenlabs", endpoint: "https://api.elevenlabs.io", authKinds: ["api-key"], sampleRates: [8_000, 16_000, 22_050, 24_000, 32_000, 44_100, 48_000], defaultVoice: "JBFqnCBsd6RMkjVDRZzb",
  timing: { of: "characters" }, readOn: READ,
  sources: ["https://elevenlabs.io/docs/overview/models", "https://elevenlabs.io/docs/api-reference/text-to-speech/stream", "https://elevenlabs.io/docs/api-reference/text-to-speech/stream-with-timestamps", "https://elevenlabs.io/pricing/api"],
} as const;
const ELEVEN_SPEED = [0.7, 1.2] as const;
const ELEVEN_V2 = ["en", "ja", "zh", "de", "hi", "fr", "ko", "pt", "it", "es", "id", "nl", "tr", "fil", "pl", "sv", "bg", "ro", "ar", "cs", "el", "fi", "hr", "ms", "sk", "da", "ta", "uk", "ru"] as const;
const ELEVEN_V4 = [
  "ace", "af", "am", "gcf", "ar", "hy", "as", "ast", "az", "ban", "bci", "ba", "eu", "be", "bn", "bew", "bhb", "bik", "bs", "bg", "my", "yue", "ca", "ceb", "hr", "cs", "da", "doi", "nl", "en", "et",
  "ee", "fan", "fil", "fi", "fr", "ff", "gl", "ka", "de", "el", "gu", "ha", "he", "hi", "hu", "is", "ilo", "id", "ga", "it", "jam", "ja", "jv", "kab", "kam", "kn", "ks", "kk", "km", "rw", "kok",
  "ko", "ky", "lo", "lv", "lt", "lg", "luy", "lb", "mk", "mak", "mg", "ms", "ml", "mt", "zh", "mi", "mr", "mn", "mfe", "ne", "no", "oc", "or", "ryu", "pap", "ps", "fa", "pl", "pt", "pa", "ro",
  "ru", "sas", "sr", "sn", "sd", "si", "sk", "sl", "so", "ckb", "es", "suk", "su", "sw", "sv", "tg", "ta", "tt", "te", "th", "bo", "ti", "tn", "tr", "uk", "ur", "ug", "uz", "vi", "cy", "wo", "yo",
  "zza", "zu",
] as const;

const OPENAI_ENDS = {
  provider: "openai", endpoint: "https://api.openai.com/v1", authKinds: ["api-key"], sampleRates: [24_000], maxChars: 4_096, speed: [0.25, 4], built: false, endsOn: "2027-01-06", successor: "gpt-realtime-2.1-mini", readOn: READ,
  sources: ["https://developers.openai.com/api/docs/deprecations", "https://developers.openai.com/api/docs/guides/text-to-speech", "https://developers.openai.com/api/docs/pricing", "https://www.npmjs.com/package/openai/v/7.82.1"],
} as const;
const OPENAI_WHY = "Listed for its end, never built. Its successor is a conversation model on another call; the page says its speech may not match a text word for word.";

export const VOICE_MODELS = stampSpecialty<VoiceModelDescriptor>("voice", [
  { ...FISH, id: "fish-audio/s3-pro", upstreamId: "s3-pro", displayName: "Fish Audio S3 Pro", price: FISH_PAID, languages: FISH_S3 },
  {
    ...FISH, id: "fish-audio/s3-pro-free", upstreamId: "s3-pro-free", displayName: "Fish Audio S3 Pro Free", price: [{ usd: 0, per: "million-bytes" }], languages: FISH_S3,
    $comment: "The same model, \"for testing, prototyping, and development\", under fair-use limits its pages don't put a number to.",
  },
  { ...FISH, id: "fish-audio/drama-3", upstreamId: "drama-3", displayName: "Fish Audio Drama 3", price: [{ usd: 50, per: "million-bytes" }] },
  { ...FISH, id: "fish-audio/s2.1-pro", upstreamId: "s2.1-pro", displayName: "Fish Audio S2.1 Pro", price: FISH_PAID, $comment: "83 languages by its page, which doesn't name them all." },
  {
    ...FISH, id: "fish-audio/s2.1-pro-free", upstreamId: "s2.1-pro-free", displayName: "Fish Audio S2.1 Pro Free", price: [{ usd: 0, per: "million-bytes" }], successor: "s3-pro-free",
    $comment: "Replaced by s3-pro-free, and still served as before; no day is named for its end.",
  },
  { ...FISH, id: "fish-audio/s2-pro", upstreamId: "s2-pro", displayName: "Fish Audio S2 Pro", price: FISH_PAID },
  {
    ...FISH, id: "fish-audio/s1", upstreamId: "s1", displayName: "Fish Audio S1", price: FISH_PAID, endsOn: "2027-01-01", successor: "s3-pro",
    $comment: "Retired on 2026-12-31: after that day Fish serves a request for it with s3-pro, at the same price.",
  },
  {
    id: "xai/tts", provider: "xai", upstreamId: "tts", displayName: "Grok Text to Speech", endpoint: "https://api.grok.com/v1", authKinds: ["api-key"], price: [{ usd: 15, per: "million-characters" }],
    maxChars: 60_000, sampleRates: [8_000, 16_000, 22_050, 24_000, 44_100, 48_000], speed: [0.7, 1.5], defaultVoice: "eve", timing: { of: "characters", whole: true }, built: true,
    languages: ["en", "ar-EG", "ar-SA", "ar-AE", "bn", "zh", "fr", "de", "hi", "id", "it", "ja", "ko", "pt-BR", "pt-PT", "ru", "es-MX", "es-ES", "tr", "vi"],
    sources: ["https://docs.x.ai/developers/model-capabilities/audio/text-to-speech", "https://docs.x.ai/developers/rest-api-reference/inference/voice", "https://docs.x.ai/developers/pricing"],
    readOn: READ,
    $comment: "The call names no model, so its id is the call's. Its connection for live text says when each character is spoken piece by piece; the call used here only for a whole text.",
  },
  {
    ...GOOGLE, id: "google/gemini-3.8-flash-lite-tts", upstreamId: "gemini-3.8-flash-lite-tts", displayName: "Gemini 3.8 Flash-Lite TTS",
    price: [{ usd: 0.54, per: "hour" }, { usd: 1.08, per: "hour", from: "2027-01-01" }], languages: GOOGLE_LANGUAGES.filter((l) => !GOOGLE_NOT_LITE.includes(l)),
    sources: ["https://aistudio.google.com/docs/speech-generation", "https://aistudio.google.com/docs/models/gemini-3.8-flash-lite-tts"], $comment: GOOGLE_PRICED,
  },
  {
    ...GOOGLE, id: "google/gemini-3.8-flash-tts", upstreamId: "gemini-3.8-flash-tts", displayName: "Gemini 3.8 Flash TTS",
    price: [{ usd: 0.81, per: "hour" }, { usd: 1.62, per: "hour", from: "2027-01-01" }], languages: GOOGLE_LANGUAGES,
    sources: ["https://aistudio.google.com/docs/speech-generation", "https://aistudio.google.com/docs/models/gemini-3.8-flash-tts"], $comment: GOOGLE_PRICED,
  },
  {
    ...ELEVEN, id: "elevenlabs/eleven_flash_v2_5", upstreamId: "eleven_flash_v2_5", displayName: "Eleven Flash v2.5", price: [{ usd: 40, per: "million-characters" }], maxChars: 40_000, speed: ELEVEN_SPEED, built: true,
    languages: [...ELEVEN_V2, "hu", "no", "vi"], $comment: "Its range of speed was read on 2026-12-29.",
  },
  {
    ...ELEVEN, id: "elevenlabs/eleven_multilingual_v2", upstreamId: "eleven_multilingual_v2", displayName: "Eleven Multilingual v2", price: [{ usd: 80, per: "million-characters" }], maxChars: 10_000, speed: ELEVEN_SPEED, built: true, languages: ELEVEN_V2,
    readOn: SEARCHED, $comment: "It isn't told the language: the call's field for it isn't supported for this model.",
  },
  {
    ...ELEVEN, id: "elevenlabs/eleven_v3", upstreamId: "eleven_v3", displayName: "Eleven v3", price: [{ usd: 80, per: "million-characters" }], maxChars: 5_000, built: false, readOn: SEARCHED,
    $comment: "The generation before v4: over 70 languages. Not built, as its guide says that requests can't be joined to the text before them with this model.",
  },
  { ...ELEVEN, id: "elevenlabs/eleven_v4", upstreamId: "eleven_v4", displayName: "Eleven v4", price: [{ usd: 80, per: "million-characters" }], maxChars: 100_000, built: true, languages: ELEVEN_V4 },
  {
    ...ELEVEN, id: "elevenlabs/eleven_v4_turbo", upstreamId: "eleven_v4_turbo", displayName: "Eleven v4 Turbo", price: [{ usd: 40, per: "million-characters" }], built: false, languages: ELEVEN_V4,
    sources: [...ELEVEN.sources, "https://elevenlabs.io/docs/eleven-api/guides/how-to/websockets/realtime-tdd"],
    $comment: "Documented on a connection for live text alone, which this package doesn't open yet.",
  },
  { ...OPENAI_ENDS, id: "openai/gpt-4o-mini-tts", upstreamId: "gpt-4o-mini-tts", displayName: "GPT-4o mini TTS", price: [{ usd: 0.864, per: "hour" }], estimated: true, $comment: `${OPENAI_WHY} Its page prices sound tokens and doesn't say how many a second has; this takes the 20 a second of OpenAI's conversation models.` },
  { ...OPENAI_ENDS, id: "openai/tts-1", upstreamId: "tts-1", displayName: "TTS-1", price: [{ usd: 15, per: "million-characters" }], $comment: OPENAI_WHY },
  { ...OPENAI_ENDS, id: "openai/tts-1-hd", upstreamId: "tts-1-hd", displayName: "TTS-1 HD", price: [{ usd: 30, per: "million-characters" }], $comment: OPENAI_WHY },
]);

/** The speaking models of one connected provider. */
export function voiceModelsOf(provider: string): readonly (VoiceModelDescriptor & SpecialtyIdentity)[] {
  return VOICE_MODELS.filter((m) => m.provider === provider);
}

/** The price that holds at `at`. */
export function voicePriceAt(prices: readonly VoicePrice[], at: Date): VoicePrice {
  const day = at.toISOString().slice(0, 10);
  let now = prices[0]!;
  for (const p of prices) if (p.from !== undefined && p.from <= day) now = p;
  return now;
}

/** Whether the provider no longer serves it at `at`. */
export function voiceModelEnded(m: Pick<VoiceModelDescriptor, "endsOn">, at: Date = new Date()): boolean {
  return m.endsOn !== undefined && at.toISOString().slice(0, 10) >= m.endsOn;
}
