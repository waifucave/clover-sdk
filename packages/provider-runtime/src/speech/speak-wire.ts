// What each provider's call for speaking a text looks like, and how its sound and its timing come back: one small form each, from the provider's own reference
// (the catalogue's `sources`). Nothing here sends anything.
import type { VoiceModelDescriptor } from "@waifucave/clover-provider-catalog";
import { ProviderStallError } from "../errors.ts";
import { ProviderRequestError } from "../http.ts";
import { parseSse } from "../sse.ts";
import type { WireRequest } from "./wire.ts";

/** When a word is spoken, in seconds. */
export interface SpokenWord { text: string; start: number; end: number }

export interface SpeakAsk {
  text: string;
  voice: string | undefined;
  /** As the provider spells it. */
  language: string | undefined;
  rate: number;
  speed: number | undefined;
  timing: boolean;
  /** The text spoken just before, for the provider that carries its tone on. */
  before: string;
}
/** Samples, or the words of this text so far: all of them, counted from its own first sample. */
export type Spoken = { audio: Uint8Array } | { words: SpokenWord[] };

export interface Voice {
  /** What `voice` takes. */
  id: string;
  name: string;
  description?: string;
  /** As the provider writes them. */
  languages?: readonly string[];
  /** An address of a short sample. */
  sample?: string;
}
export interface VoiceQuery { language: string | undefined; search: string | undefined; limit: number }

export interface SpeakWire {
  /** A free request, after the endpoint, that the provider answers with 401 when the key is wrong. */
  check: string;
  /** The header the key goes in. */
  key(apiKey: string): Record<string, string>;
  /** It reads a language's region too, for how numbers and dates are said there. */
  regions?: true;
  request(m: VoiceModelDescriptor, base: string, ask: SpeakAsk): WireRequest;
  read(res: Response, ask: SpeakAsk, o: ReadOptions): AsyncGenerator<Spoken>;
  /** The provider's list of voices: where it is, and what it answers. */
  voices: { url(base: string, q: VoiceQuery): string; read(json: Record<string, unknown>): { voices: Voice[]; more: boolean } | undefined };
}
export interface ReadOptions { stallTimeoutMs: number; signal?: AbortSignal; name: string }

const bearer = (k: string): Record<string, string> => ({ authorization: `Bearer ${k}` });
const text = (v: unknown): v is string => typeof v === "string";
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const base64 = (v: unknown): Uint8Array => (text(v) ? new Uint8Array(Buffer.from(v, "base64")) : new Uint8Array(0));
const json = { "content-type": "application/json" };
const unreadable = (name: string): ProviderRequestError => new ProviderRequestError({ code: "server", message: `${name} sent something that isn't speech`, retryable: false });
/** The filled fields alone, so an answer has no empty ones. */
const voice = (id: unknown, name: unknown, description: unknown, languages: unknown, sample: unknown): Voice | undefined => {
  if (!text(id) || id === "") return undefined;
  const l = (Array.isArray(languages) ? languages : [languages]).filter((x): x is string => text(x) && x !== "");
  return { id, name: text(name) && name !== "" ? name : id, ...(text(description) && description !== "" ? { description } : {}), ...(l.length > 0 ? { languages: l } : {}), ...(text(sample) && /^https:\/\//.test(sample) ? { sample } : {}) };
};
const voicesOf = (list: unknown, read: (v: Record<string, unknown>) => Voice | undefined): Voice[] | undefined =>
  Array.isArray(list) ? list.flatMap((v) => { const r = typeof v === "object" && v !== null ? read(v as Record<string, unknown>) : undefined; return r === undefined ? [] : [r]; }) : undefined;
const query = (o: Record<string, string | undefined>): string => new URLSearchParams(Object.entries(o).filter((e): e is [string, string] => e[1] !== undefined)).toString();

/** A body's bytes as they come; silence for too long ends it. */
async function* bytes(res: Response, o: ReadOptions): AsyncGenerator<Uint8Array> {
  if (res.body === null) return;
  const reader = res.body.getReader();
  let clock: ReturnType<typeof setTimeout> | undefined;
  let stop: (() => void) | undefined;
  const ended = new Promise<never>((_, no) => {
    stop = () => no(Object.assign(new Error("stopped"), { name: "AbortError" }));
    o.signal?.addEventListener("abort", stop, { once: true });
  });
  ended.catch(() => {});
  try {
    for (;;) {
      if (o.signal?.aborted === true) throw Object.assign(new Error("stopped"), { name: "AbortError" });
      const silent = new Promise<never>((_, no) => { clock = setTimeout(() => no(new ProviderStallError(`no sound for ${o.stallTimeoutMs} ms`)), o.stallTimeoutMs); });
      const next = await Promise.race([reader.read(), silent, ended]);
      clearTimeout(clock);
      if (next.done) return;
      if (next.value.length > 0) yield next.value;
    }
  } finally {
    clearTimeout(clock);
    if (stop !== undefined) o.signal?.removeEventListener("abort", stop);
    void reader.cancel().catch(() => {});
  }
}

async function* messages(res: Response, o: ReadOptions): AsyncGenerator<Record<string, unknown>> {
  if (res.body === null) return;
  for await (const e of parseSse(res.body, { stallTimeoutMs: o.stallTimeoutMs, ...(o.signal !== undefined ? { signal: o.signal } : {}) })) {
    if (e.data === "[DONE]") return;
    yield parsed(e.data, o.name);
  }
}
/** One JSON object a line. */
async function* lines(res: Response, o: ReadOptions): AsyncGenerator<Record<string, unknown>> {
  const decode = new TextDecoder();
  let rest = "";
  for await (const b of bytes(res, o)) {
    rest += decode.decode(b, { stream: true });
    for (let at = rest.indexOf("\n"); at >= 0; at = rest.indexOf("\n")) {
      const line = rest.slice(0, at).trim();
      rest = rest.slice(at + 1);
      if (line !== "") yield parsed(line, o.name);
    }
  }
  if (rest.trim() !== "") yield parsed(rest, o.name);
}
function parsed(line: string, name: string): Record<string, unknown> {
  let v: unknown;
  try { v = JSON.parse(line); } catch { throw unreadable(name); }
  if (typeof v !== "object" || v === null) throw unreadable(name);
  return v as Record<string, unknown>;
}

/** Scripts that put no spaces between words: each character is timed as a word of its own. */
const ALONE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
/** Characters with their times, as words. */
export function wordsOf(chars: readonly string[], starts: readonly number[], ends: readonly number[]): SpokenWord[] {
  const out: SpokenWord[] = [];
  // `joined`: no space since the last one; `lone`: the last one is such a character, which only punctuation follows as part of it.
  let joined = false, lone = false;
  chars.forEach((c, i) => {
    if (c.trim() === "") { joined = false; return; }
    const alone = ALONE.test(c), last = out.at(-1);
    if (last !== undefined && joined && !alone && (!lone || !/[\p{L}\p{N}]/u.test(c))) { last.text += c; last.end = ends[i]!; return; }
    out.push({ text: c, start: starts[i]!, end: ends[i]! });
    joined = true;
    lone = alone;
  });
  return out;
}
const times = (v: unknown, n: number): v is number[] => Array.isArray(v) && v.length === n && v.every(num);

const fish: SpeakWire = {
  check: "/model?page_size=1",
  key: bearer,
  regions: true,
  // The model goes in a header: a missing or unknown one is served and billed as s3-pro, without an error.
  request: (m, at, a) => ({
    url: `${at}/v1/tts${a.timing ? "/stream/with-timestamp" : ""}`,
    headers: { ...json, model: m.upstreamId },
    body: JSON.stringify({
      text: a.text, ...(a.voice !== undefined ? { reference_id: a.voice } : {}), format: "pcm", sample_rate: a.rate, latency: "balanced",
      ...(a.speed !== undefined ? { prosody: { speed: a.speed } } : {}), ...(a.language !== undefined ? { language: a.language } : {}),
    }),
  }),
  async *read(res, ask, o) {
    if (!ask.timing) { for await (const b of bytes(res, o)) yield { audio: b }; return; }
    // A long text comes in parts, each with the words of it so far; a newer list stands in place of the older one of its part.
    const parts = new Map<number, SpokenWord[]>();
    for await (const e of messages(res, o)) {
      const audio = base64(e.audio_base64);
      const list = (e.alignment as { segments?: unknown } | null | undefined)?.segments;
      // The words before their sound: whoever stops at that sound knows them.
      if (Array.isArray(list)) {
        const from = num(e.chunk_audio_offset_sec) ? e.chunk_audio_offset_sec : 0;
        parts.set(num(e.chunk_seq) ? e.chunk_seq : 0, (list as { text?: unknown; start?: unknown; end?: unknown }[]).flatMap((s) => (text(s?.text) && num(s.start) && num(s.end) ? [{ text: s.text, start: from + s.start, end: from + s.end }] : [])));
        yield { words: [...parts].sort((a, b) => a[0] - b[0]).flatMap(([, w]) => w) };
      }
      if (audio.length > 0) yield { audio };
    }
  },
  voices: {
    url: (at, q) => `${at}/model?${query({ page_size: String(Math.min(q.limit, 100)), sort_by: "task_count", title: q.search, language: q.language })}`,
    read: (j) => {
      const voices = voicesOf(j.items, (v) => voice(v._id, v.title, v.description, v.languages, Array.isArray(v.samples) ? (v.samples[0] as { audio?: unknown } | undefined)?.audio : undefined));
      return voices === undefined ? undefined : { voices, more: j.has_more === true };
    },
  },
};

const xai: SpeakWire = {
  check: "/api-key",
  key: bearer,
  request: (_, at, a) => ({
    url: `${at}/tts`,
    headers: json,
    body: JSON.stringify({
      text: a.text, ...(a.voice !== undefined ? { voice_id: a.voice } : {}), language: a.language ?? "auto", output_format: { codec: "pcm", sample_rate: a.rate },
      ...(a.speed !== undefined ? { speed: a.speed } : {}), ...(a.timing ? { with_timestamps: true } : {}),
    }),
  }),
  async *read(res, ask, o) {
    if (!ask.timing) { for await (const b of bytes(res, o)) yield { audio: b }; return; }
    for await (const j of whole(res, o)) {
      const audio = base64(j.audio);
      if (audio.length === 0) throw unreadable(o.name);
      const t = (j.audio_timestamps ?? {}) as { graph_chars?: unknown; graph_times?: unknown };
      if (Array.isArray(t.graph_chars) && Array.isArray(t.graph_times) && t.graph_times.length === t.graph_chars.length) {
        // Its guide shows each time as a pair, its reference as { start, end }.
        const pair = (x: unknown): [unknown, unknown] => (Array.isArray(x) ? [x[0], x[1]] : [(x as { start?: unknown } | null)?.start, (x as { end?: unknown } | null)?.end]);
        const at = (t.graph_times as unknown[]).map(pair);
        const starts = at.map((x) => x[0]), ends = at.map((x) => x[1]);
        if (times(starts, at.length) && times(ends, at.length) && t.graph_chars.every(text)) yield { words: wordsOf(t.graph_chars as string[], starts, ends) };
      }
      yield { audio };
    }
  },
  voices: {
    url: (at) => `${at}/tts/voices`,
    read: (j) => { const voices = voicesOf(j.voices, (v) => voice(v.voice_id, v.name, undefined, v.language, undefined)); return voices === undefined ? undefined : { voices, more: false }; },
  },
};
async function* whole(res: Response, o: ReadOptions): AsyncGenerator<Record<string, unknown>> {
  const decode = new TextDecoder();
  let all = "";
  for await (const b of bytes(res, o)) all += decode.decode(b, { stream: true });
  yield parsed(all, o.name);
}

const google: SpeakWire = {
  check: "/v1beta/models?pageSize=1",
  key: (k) => ({ "x-goog-api-key": k }),
  // Its models read what they are given word for word; how to say it would go beside the text.
  request: (m, at, a) => ({
    url: `${at}/v1beta/interactions`,
    headers: json,
    body: JSON.stringify({
      model: m.upstreamId, input: [{ type: "user_input", content: [{ type: "text", text: a.text }] }], response_format: { type: "audio", mime_type: "audio/l16", sample_rate: a.rate },
      ...(a.voice !== undefined ? { generation_config: { speech_config: [{ voice: a.voice }] } } : {}), stream: true,
    }),
  }),
  async *read(res, _, o) {
    for await (const e of messages(res, o)) {
      if (e.event_type === "error") throw new ProviderRequestError({ code: "server", message: `${o.name} stopped in the middle`, retryable: true });
      const d = (e.delta ?? {}) as { type?: unknown; data?: unknown };
      if (e.event_type === "step.delta" && d.type === "audio") { const audio = base64(d.data); if (audio.length > 0) yield { audio }; }
      if (e.event_type === "interaction.completed") return;
    }
    throw new ProviderRequestError({ code: "network", message: `the connection to ${o.name} ended`, retryable: true });
  },
  voices: {
    url: (at, q) => `${at}/v1beta/voices?${query({ page_size: String(q.limit), language_code: q.language, search: q.search })}`,
    read: (j) => { const voices = voicesOf(j.voices, (v) => voice(v.id, v.display_name, v.description, v.language_code, undefined)); return voices === undefined ? undefined : { voices, more: text(j.next_page_token) && j.next_page_token !== "" }; },
  },
};

const eleven: SpeakWire = {
  check: "/v1/models",
  key: (k) => ({ "xi-api-key": k }),
  request: (m, at, a) => ({
    url: `${at}/v1/text-to-speech/${encodeURIComponent(a.voice ?? "")}/stream${a.timing ? "/with-timestamps" : ""}?output_format=pcm_${a.rate}`,
    headers: json,
    body: JSON.stringify({
      text: a.text, model_id: m.upstreamId, ...(a.language !== undefined && m.upstreamId !== "eleven_multilingual_v2" ? { language_code: a.language } : {}), ...(a.speed !== undefined ? { voice_settings: { speed: a.speed } } : {}),
      ...(a.before !== "" ? { previous_text: a.before } : {}),
    }),
  }),
  async *read(res, ask, o) {
    if (!ask.timing) { for await (const b of bytes(res, o)) yield { audio: b }; return; }
    const chars: string[] = [], starts: number[] = [], ends: number[] = [];
    let sound = 0;
    for await (const j of lines(res, o)) {
      const audio = base64(j.audio_base64);
      const a = (j.alignment ?? {}) as { characters?: unknown; character_start_times_seconds?: unknown; character_end_times_seconds?: unknown };
      const from = a.character_start_times_seconds, to = a.character_end_times_seconds;
      if (Array.isArray(a.characters) && a.characters.length > 0 && a.characters.every(text) && times(from, a.characters.length) && times(to, a.characters.length)) {
        // The page doesn't say whether a piece counts from the text's beginning or from its own. One that starts before the last one ended counts from its own.
        const shift = ends.length > 0 && from[0]! < ends.at(-1)! - 0.05 ? sound / 2 / ask.rate : 0;
        chars.push(...(a.characters as string[])); starts.push(...from.map((t) => t + shift)); ends.push(...to.map((t) => t + shift));
        yield { words: wordsOf(chars, starts, ends) };
      }
      sound += audio.length;
      if (audio.length > 0) yield { audio };
    }
  },
  voices: {
    url: (at, q) => `${at}/v2/voices?${query({ page_size: String(Math.min(q.limit, 100)), search: q.search, language: q.language, include_total_count: "false" })}`,
    read: (j) => {
      const voices = voicesOf(j.voices, (v) => voice(v.voice_id, v.name, v.description, (v.labels as { language?: unknown } | null | undefined)?.language, v.preview_url));
      return voices === undefined ? undefined : { voices, more: j.has_more === true };
    },
  },
};

export const SPEAK_WIRES: Readonly<Record<string, SpeakWire>> = { "fish-audio": fish, xai, google, elevenlabs: eleven };
