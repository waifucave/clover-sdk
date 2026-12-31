// Speech to text over a loopback stand-in for each provider. The answers are RECONSTRUCTED from the providers' own reference pages (the catalogue's `sources`,
// read 2026-12-23), not recorded from a live account; the keys are dummies.
import { afterEach, describe, expect, test } from "bun:test";
import { SPEECH_MODELS } from "@waifucave/clover-provider-catalog";
import { runWithProviderTransport } from "../http.ts";
import { createKeyedFetch } from "../adapter-interface/keyed-fetch.ts";
import { keyedTransport } from "../adapter-interface/keyed-bridge.ts";
import { transcribe } from "./index.ts";
import { languageHint } from "./wire.ts";

const KEY = "dummy-speech-key-0001";
const SAMPLES = new Uint8Array(32_000).map((_, i) => i % 251); // one second at 16 kHz
interface Seen { path: string; headers: Record<string, string>; form?: Record<string, string>; order?: string[]; type?: string | undefined; file?: { name: string; bytes: Uint8Array }; json?: Record<string, any> }
let stop: (() => void) | undefined;
afterEach(() => { stop?.(); stop = undefined; });

/** Answers each request in turn and keeps what arrived. */
function provider(...answers: (Response | object | "never")[]): { url: string; seen: Seen[] } {
  const seen: Seen[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const s: Seen = { path: new URL(req.url).pathname, headers: Object.fromEntries(req.headers) };
      if ((req.headers.get("content-type") ?? "").startsWith("multipart/form-data")) {
        s.form = {}; s.order = [];
        const raw = new Uint8Array(await req.arrayBuffer());
        // The type as it was sent: the platform's own reading of a form names it by the file's ending.
        s.type = /filename="[^"]*"\r\ncontent-type: ([^\r]*)/.exec(new TextDecoder("latin1").decode(raw.subarray(0, 2_000)))?.[1];
        for (const [name, v] of (await new Response(raw, { headers: { "content-type": req.headers.get("content-type")! } }).formData()).entries()) {
          s.order.push(name);
          if (typeof v === "string") s.form[name] = v;
          else s.file = { name: (v as unknown as File).name, bytes: new Uint8Array(await (v as unknown as File).arrayBuffer()) };
        }
      } else s.json = (await req.json()) as Record<string, any>;
      seen.push(s);
      const a = answers.shift() ?? {};
      if (a === "never") return new Promise<Response>(() => {});
      return a instanceof Response ? a : Response.json(a);
    },
  });
  stop = () => server.stop(true);
  return { url: `http://127.0.0.1:${server.port}`, seen };
}
const samplesOf = (wav: Uint8Array): Uint8Array => wav.slice(44);
const say = (model: string, baseUrl: string, more: Partial<Parameters<typeof transcribe>[0]> = {}) => transcribe({ model, audio: SAMPLES, format: "pcm16", apiKey: KEY, baseUrl, ...more });

describe("a recording is written down", () => {
  test("OpenAI: the sound as a WAV file, the hint as languages[], the language it found", async () => {
    const p = provider({ text: " Bonjour. ", languages: [{ code: "fr" }], usage: { type: "tokens", input_tokens: 14, output_tokens: 45, total_tokens: 59 } });
    const r = await say("openai/gpt-transcribe", p.url, { language: "fr-FR" });
    expect(r).toEqual({ text: "Bonjour.", language: "fr", seconds: 1, costUsd: 0.27 / 3600 });
    const s = p.seen[0]!;
    expect([s.path, s.headers.authorization, s.form]).toEqual(["/audio/transcriptions", `Bearer ${KEY}`, { model: "gpt-transcribe", response_format: "json", "languages[]": "fr" }]);
    expect([s.file!.name, s.type]).toEqual(["audio.wav", "audio/wav"]);
    expect(samplesOf(s.file!.bytes)).toEqual(SAMPLES);
    expect(new DataView(s.file!.bytes.buffer).getUint32(24, true)).toBe(16_000);
  });

  test("OpenRouter on a key of one's own: its fee alone isn't named as what it cost", async () => {
    const p = provider({ text: "Hello there.", usage: { seconds: 1, cost: 0.0000001, is_byok: true } });
    expect((await say("openrouter/openai/gpt-transcribe", p.url)).costUsd).not.toBe(0.0000001);
  });

  test("OpenRouter: the same form with one language, and what this request cost as it says", async () => {
    const p = provider({ text: "Hello there.", usage: { seconds: 1, cost: 0.0000075 } });
    expect(await say("openrouter/openai/gpt-transcribe", p.url, { language: "en" })).toEqual({ text: "Hello there.", seconds: 1, costUsd: 0.0000075 });
    expect(p.seen[0]!.form).toEqual({ model: "openai/gpt-transcribe", response_format: "json", language: "en" });
  });

  test("Google: the sound within the request, the key in its own header, the words out of its steps", async () => {
    const p = provider({ id: "interactions/x", status: "completed", steps: [
      { type: "thought", content: [{ type: "text", text: "not this" }] },
      { type: "model_output", content: [{ type: "text", text: "Hello world", annotations: [{ type: "word_info", text: "Hello", language_code: "en" }] }] },
    ] });
    expect(await say("google/gemini-transcribe-1", p.url, { language: "de" })).toMatchObject({ text: "Hello world", language: "en", seconds: 1 });
    const s = p.seen[0]!;
    expect([s.path, s.headers["x-goog-api-key"], s.headers.authorization]).toEqual(["/v1beta/interactions", KEY, undefined]);
    expect(s.json).toMatchObject({ model: "gemini-transcribe-1", input: [{ type: "audio", mime_type: "audio/wav" }], generation_config: { transcription_config: { language_codes: ["de-DE"] } } });
    expect(samplesOf(new Uint8Array(Buffer.from(s.json!.input[0].data, "base64")))).toEqual(SAMPLES);
  });

  test("xAI: the file is the last field", async () => {
    const p = provider({ text: "The balance is due.", language: "en", duration: 3.45, words: [] });
    expect(await say("xai/grok-voice-transcribe-2.0", p.url, { language: "en-GB" })).toEqual({ text: "The balance is due.", language: "en", seconds: 3.45, costUsd: (3.45 / 3600) * 0.1 });
    expect([p.seen[0]!.path, p.seen[0]!.order]).toEqual(["/stt", ["model", "language", "file"]]);
  });

  test("Fish Audio: the model in its header, its marks for speakers and noises off", async () => {
    const p = provider({ text: "Hallo.", duration: 1, segments: [], language: "German", language_code: "de" });
    expect(await say("fish-audio/transcribe-2-pro", p.url)).toMatchObject({ text: "Hallo.", language: "de", seconds: 1 });
    const s = p.seen[0]!;
    expect([s.path, s.headers.model, s.form]).toEqual(["/v1/asr", "transcribe-2-pro", { diarize: "false", tag_audio_events: "false", ignore_timestamps: "true" }]);
  });

  test("a file goes out as it is; nothing said is an empty text", async () => {
    const p = provider({ text: "" });
    const mp3 = new Uint8Array([0xff, 0xfb, 1, 2, 3]);
    expect(await say("openai/gpt-transcribe", p.url, { audio: mp3, format: "mp3" })).toEqual({ text: "" });
    expect([p.seen[0]!.file!.name, p.seen[0]!.type, p.seen[0]!.file!.bytes]).toEqual(["audio.mp3", "audio/mpeg", mp3]);
  });
});

describe("the key can stay with the host", () => {
  test("through the SDK's own keyed fetch: the placeholder goes in, the host's key comes out, the sound whole", async () => {
    for (const [model, scheme, header] of [["fish-audio/transcribe-2-pro", "Bearer ", "authorization"], ["google/gemini-transcribe-1", "", "x-goog-api-key"]] as const) {
      const p = provider({ text: "Hello.", steps: [{ type: "model_output", content: [{ type: "text", text: "Hello." }] }] });
      const keyed = createKeyedFetch({
        hosts: [new URL(p.url).host],
        auth: { mine: { source: { current: async () => ({ value: "the-hosts-own-dummy", generation: 1 }), newer: async () => null }, ...(header === "x-goog-api-key" ? { placement: { header } } : {}) } },
      });
      const r = await runWithProviderTransport(keyedTransport(keyed, "placeholder-0001", "mine"), () => say(model, p.url, { apiKey: "placeholder-0001" }));
      expect([r.text, p.seen[0]!.headers[header]]).toEqual(["Hello.", `${scheme}the-hosts-own-dummy`]);
      expect(JSON.stringify(p.seen[0]!.headers)).not.toContain("placeholder");
      if (p.seen[0]!.file !== undefined) expect(samplesOf(p.seen[0]!.file.bytes)).toEqual(SAMPLES);
      stop!();
    }
  });
  test("inside a transport that adds a key by itself no key is asked for or sent, and the sound arrives whole", async () => {
    const p = provider({ text: "Hello.", duration: 1 });
    const hops: string[] = [];
    const r = await runWithProviderTransport(async (url, init) => {
      hops.push(new Headers(init.headers).get("authorization") ?? "no key");
      // A keyed fetch hands on plain bytes and headers, with its own key.
      const headers = new Headers(init.headers);
      headers.set("authorization", "Bearer the-hosts-own-dummy");
      return fetch(url, { method: init.method!, headers, body: new Uint8Array(await new Response(init.body).arrayBuffer()) });
    }, () => transcribe({ model: "fish-audio/transcribe-2-pro", audio: SAMPLES, format: "pcm16", baseUrl: p.url }));
    expect([r.text, hops, p.seen[0]!.headers.authorization]).toEqual(["Hello.", ["no key"], "Bearer the-hosts-own-dummy"]);
    expect(samplesOf(p.seen[0]!.file!.bytes)).toEqual(SAMPLES);
  });
  test("without a transport and without a key it is refused before anything is sent", async () => {
    await expect(transcribe({ model: "openai/gpt-transcribe", audio: SAMPLES, format: "pcm16" })).rejects.toMatchObject({ code: "auth", retryable: false });
  });
});

describe("what goes wrong is said, and neither the key nor the words are in it", () => {
  test("a refused key, no credit, and a busy provider that then answers", async () => {
    let p = provider(Response.json({ error: { message: `bad key ${KEY}`, code: "invalid_api_key" } }, { status: 401 }));
    const err = await say("openai/gpt-transcribe", p.url).catch((e: Error) => e);
    expect(err).toMatchObject({ code: "auth", status: 401 });
    expect(String((err as Error).message)).not.toContain(KEY);
    stop!();
    p = provider(Response.json({ status: 402, message: "Insufficient balance" }, { status: 402 }));
    await expect(say("fish-audio/transcribe-2-pro", p.url)).rejects.toMatchObject({ code: "billing", status: 402 });
    expect(p.seen).toHaveLength(1);
    stop!();
    p = provider(new Response("busy", { status: 429, headers: { "retry-after": "0" } }), { text: "Now." });
    expect((await say("xai/grok-voice-transcribe-2.0", p.url)).text).toBe("Now.");
    expect(p.seen).toHaveLength(2);
  });
  test("an answer that isn't one is an error without its content", async () => {
    const p = provider(new Response("secret words that were said", { status: 200 }));
    const err = (await say("google/gemini-transcribe-1", p.url).catch((e: Error) => e)) as Error;
    expect(err).toMatchObject({ code: "server" });
    expect(err.message).toBe("Gemini Transcribe 1 answered something that isn't a transcription");
  });
  test("an unknown model, no sound, half a sample, and a recording over the provider's limit never leave", async () => {
    const p = provider();
    for (const more of [{ model: "openai/gpt-6" }, { audio: new Uint8Array(0) }, { audio: new Uint8Array(3) }, { audio: new Uint8Array(26 * 1024 * 1024) }]) {
      await expect(say("openai/gpt-transcribe", p.url, more)).rejects.toMatchObject({ code: "capability", retryable: false });
    }
    expect(p.seen).toEqual([]);
  });
  test("a stop in the middle of the answer is `aborted`, as before it", async () => {
    const half = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new TextEncoder().encode('{"text":"ha')) });
    const p = provider(new Response(half, { headers: { "content-type": "application/json" } }));
    const stopped = new AbortController();
    setTimeout(() => stopped.abort(), 150);
    await expect(say("openai/gpt-transcribe", p.url, { signal: stopped.signal })).rejects.toMatchObject({ code: "aborted", retryable: false });
  }, 4_000);

  test("a recording stopped before the first attempt never leaves", async () => {
    const p = provider();
    await expect(say("openai/gpt-transcribe", p.url, { signal: AbortSignal.abort() }))
      .rejects.toMatchObject({ code: "aborted", retryable: false });
    expect(p.seen).toHaveLength(0);
  });

  test("the person's stop ends it", async () => {
    const p = provider("never");
    const c = new AbortController();
    const going = say("openai/gpt-transcribe", p.url, { signal: c.signal });
    setTimeout(() => c.abort(), 20);
    await expect(going).rejects.toMatchObject({ code: "aborted" });
  });
});

test("a language is spelled as the provider lists it, and left out where it doesn't", () => {
  const hint = (id: string, l: string) => languageHint(SPEECH_MODELS.find((m) => m.id === id)!, l);
  expect(["de", "de-CH", "en", "pt", "es", "zh", "zz"].map((l) => hint("google/gemini-transcribe-1", l))).toEqual(["de-DE", "de-DE", "en-US", "pt-BR", undefined, "cmn-Hans-CN", undefined]);
  expect(["de-CH", "pt-BR", "en_US", "zz"].map((l) => hint("xai/grok-voice-transcribe-2.0", l))).toEqual(["de", "pt-BR", "en", undefined]);
  expect(["de-CH", "zh-TW"].map((l) => hint("openai/gpt-transcribe", l))).toEqual(["de", "zh-tw"]);
});
