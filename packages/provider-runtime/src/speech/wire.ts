// What each provider's call for a recording looks like, and what it answers: one small form each, from the provider's own reference (the catalogue's `sources`).
// Nothing here sends anything.
import type { SpeechModelDescriptor } from "@waifucave/clover-provider-catalog";
import { multipart, type FormPart } from "./multipart.ts";

/** The kinds of file every one of the five takes. */
export const AUDIO_TYPES = { wav: "audio/wav", mp3: "audio/mpeg", flac: "audio/flac", ogg: "audio/ogg", m4a: "audio/mp4", webm: "audio/webm" } as const;
export type AudioFile = keyof typeof AUDIO_TYPES;

export interface WireRequest {
  url: string;
  headers: Record<string, string>;
  body: Uint8Array | string;
}
export interface WireAnswer {
  text: string;
  language?: string;
  seconds?: number;
  /** Only where the provider says what this very request cost. */
  costUsd?: number;
}
export interface SpeechWire {
  /** A free request, after the endpoint, that the provider answers with 401 when the key is wrong. */
  check: string;
  /** The header the key goes in. */
  key(apiKey: string): Record<string, string>;
  request(m: SpeechModelDescriptor, base: string, audio: Uint8Array, file: AudioFile, language: string | undefined): WireRequest;
  /** `undefined`: that isn't an answer of this provider's. */
  answer(json: Record<string, unknown>): WireAnswer | undefined;
}

const bearer = (k: string): Record<string, string> => ({ authorization: `Bearer ${k}` });
const base = (l: string): string => l.toLowerCase().split(/[-_]/)[0]!;
const text = (v: unknown): v is string => typeof v === "string";
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

function form(url: string, parts: readonly FormPart[], headers: Record<string, string> = {}): WireRequest {
  const { body, contentType } = multipart(parts);
  return { url, headers: { ...headers, "content-type": contentType }, body };
}

/** The provider's own spelling of a language, or `undefined` when it doesn't list it (it then finds the language itself). */
export function languageHint(m: Pick<SpeechModelDescriptor, "provider" | "languages">, language: string | undefined): string | undefined {
  if (language === undefined) return undefined;
  const wanted = language.replace(/_/g, "-").toLowerCase();
  if (m.languages === undefined) return base(wanted) === "zh" && /^zh-(cn|tw|hk)$/.test(wanted) && m.provider === "openai" ? wanted : base(wanted);
  const exact = m.languages.find((l) => l.toLowerCase() === wanted);
  if (exact !== undefined) return exact;
  // The language itself where the provider lists it, else the one region it lists of it; of several regions none is picked for the person, but for the two
  // whose first listed one is what most of the world means by it.
  const plain = m.languages.find((l) => l.toLowerCase() === base(wanted));
  if (plain !== undefined) return plain;
  const regions = m.languages.filter((l) => base(l) === base(wanted));
  if (regions.length === 1 || (regions.length > 1 && ["en", "pt"].includes(base(wanted)))) return regions[0];
  return base(wanted) === "zh" ? m.languages.find((l) => l.startsWith("cmn-")) : undefined;
}

/** OpenAI's form, which OpenRouter takes too; they differ in how a language is named. */
const openai = (languageField: "languages[]" | "language", check: string): SpeechWire => ({
  check,
  key: bearer,
  request: (m, at, audio, file, language) => form(`${at}/audio/transcriptions`, [
    ["model", m.upstreamId], ["response_format", "json"], ...(language !== undefined ? [[languageField, language] as const] : []), ["file", audio, `audio.${file}`, AUDIO_TYPES[file]],
  ]),
  answer: (j) => {
    if (!text(j.text)) return undefined;
    // On a key of one's own OpenRouter's `cost` is its fee alone (`../reported-cost.ts`).
    const usage = (j.usage ?? {}) as { seconds?: unknown; cost?: unknown; is_byok?: unknown };
    const code = (Array.isArray(j.languages) ? (j.languages[0] as { code?: unknown } | undefined)?.code : undefined) ?? j.language;
    return { text: j.text, ...(text(code) ? { language: code } : {}), ...(num(usage.seconds) ? { seconds: usage.seconds } : {}), ...(usage.is_byok !== true && num(usage.cost) ? { costUsd: usage.cost } : {}) };
  },
});

const google: SpeechWire = {
  check: "/v1beta/models?pageSize=1",
  key: (k) => ({ "x-goog-api-key": k }),
  request: (m, at, audio, file, language) => ({
    url: `${at}/v1beta/interactions`,
    headers: { "content-type": "application/json", "api-revision": "2026-05-20" },
    body: JSON.stringify({
      model: m.upstreamId,
      input: [{ type: "audio", data: Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength).toString("base64"), mime_type: AUDIO_TYPES[file] }],
      ...(language !== undefined ? { generation_config: { transcription_config: { language_codes: [language] } } } : {}),
    }),
  }),
  answer: (j) => {
    if (!Array.isArray(j.steps)) return undefined;
    // The words are the text of what the model put out; an answer without any is a silent recording.
    const parts = (j.steps as { type?: unknown; content?: unknown }[]).filter((s) => s?.type === "model_output" && Array.isArray(s.content)).flatMap((s) => s.content as { type?: unknown; text?: unknown; annotations?: unknown }[]);
    const said = parts.filter((p) => p?.type === "text" && text(p.text));
    const word = said.flatMap((p) => (Array.isArray(p.annotations) ? (p.annotations as { language_code?: unknown }[]) : [])).find((a) => text(a?.language_code));
    return { text: said.map((p) => p.text as string).join(""), ...(word !== undefined ? { language: word.language_code as string } : {}) };
  },
};

const xai: SpeechWire = {
  check: "/api-key",
  key: bearer,
  // The file must be the last field.
  request: (m, at, audio, file, language) => form(`${at}/stt`, [["model", m.upstreamId], ...(language !== undefined ? [["language", language] as const] : []), ["file", audio, `audio.${file}`, AUDIO_TYPES[file]]]),
  answer: (j) => (text(j.text) ? { text: j.text, ...(text(j.language) && j.language !== "" ? { language: j.language } : {}), ...(num(j.duration) ? { seconds: j.duration } : {}) } : undefined),
};

const fish: SpeechWire = {
  check: "/model?page_size=1",
  key: bearer,
  // The model goes in a header: a missing or unknown one is served and billed as another model, without an error. Its marks for speakers and noises are turned
  // off; left on, they stand among the words.
  request: (m, at, audio, file, language) => form(`${at}/v1/asr`, [
    ...(language !== undefined ? [["language", language] as const] : []), ["diarize", "false"], ["tag_audio_events", "false"], ["ignore_timestamps", "true"], ["audio", audio, `audio.${file}`, AUDIO_TYPES[file]],
  ], { model: m.upstreamId }),
  answer: (j) => (text(j.text) ? { text: j.text, ...(text(j.language_code) ? { language: j.language_code } : {}), ...(num(j.duration) ? { seconds: j.duration } : {}) } : undefined),
};

export const SPEECH_WIRES: Readonly<Record<string, SpeechWire>> = { openai: openai("languages[]", "/models"), openrouter: openai("language", "/key"), google, xai, "fish-audio": fish };
