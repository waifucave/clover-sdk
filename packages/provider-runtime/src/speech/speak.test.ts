// Text to speech over a loopback stand-in for each provider. The answers are RECONSTRUCTED from the providers' own reference pages (the catalogue's `sources`,
// read 2026-12-23), not recorded from a live account; the keys are dummies, and the "sound" is numbers. Nothing here plays anything.
import { afterEach, describe, expect, test } from "bun:test";
import { VOICE_MODELS, voicePriceAt } from "@waifucave/clover-provider-catalog";
import { createKeyedFetch } from "../adapter-interface/keyed-fetch.ts";
import { keyedTransport } from "../adapter-interface/keyed-bridge.ts";
import { runWithProviderTransport } from "../http.ts";
import { openSpeech, speechSpeakerHandlers, speechVoices, type SpeechRequest, type SpokenWord } from "./index.ts";
import { Sentences } from "./sentences.ts";
import { SPEAK_WIRES, wordsOf } from "./speak-wire.ts";

const KEY = "dummy-voice-key-0001";
const RATE = 24_000;
/** Sound of so many seconds, every byte `mark`, so a test sees whose it is. */
const sound = (seconds: number, mark = 1): Uint8Array<ArrayBuffer> => new Uint8Array(seconds * RATE * 2).fill(mark);
const b64 = (b: Uint8Array): string => Buffer.from(b).toString("base64");
const sse = (...events: object[]): Response => new Response(events.map((e) => `event: message\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
interface Seen { path: string; query: Record<string, string>; headers: Record<string, string>; json: Record<string, any> }
let stop: (() => void) | undefined;
afterEach(() => { stop?.(); stop = undefined; });

function provider(answer: (s: Seen, n: number) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const u = new URL(req.url), raw = await req.text();
    const s: Seen = { path: u.pathname, query: Object.fromEntries(u.searchParams), headers: Object.fromEntries(req.headers), json: raw === "" ? {} : (JSON.parse(raw) as Record<string, any>) };
    seen.push(s);
    return answer(s, seen.length);
  } });
  stop = () => server.stop(true);
  return { url: `http://127.0.0.1:${server.port}`, seen };
}
/** Says `text` whole; what came of it. */
async function speak(model: string, baseUrl: string, text: string, more: Partial<SpeechRequest> = {}) {
  const got: { at: number; bytes: number; mark: number }[] = [];
  const words: { sentence: number; words: readonly SpokenWord[] }[] = [];
  const s = openSpeech({ model, baseUrl, apiKey: KEY, onAudio: (b, at) => void got.push({ at, bytes: b.length, mark: b[0]! }), ...more, ...(more.onWords !== undefined ? { onWords: (w, sentence) => void words.push({ sentence, words: w }) } : {}) });
  s.say(text);
  const spent = await s.finish();
  return { s, spent, got, words, seconds: got.reduce((n, g) => n + g.bytes, 0) / 2 / RATE };
}
const listen = { onWords: () => {} };

describe("a text is spoken", () => {
  test("speech stopped before the first sentence keeps its own cancellation and emits no audio", async () => {
    const p = provider(() => new Response(sound(1)));
    let chunks = 0;
    const speech = openSpeech({ model: "fish-audio/s3-pro", baseUrl: p.url, apiKey: KEY,
      signal: AbortSignal.abort(), onAudio: () => { chunks++; } });
    speech.say("Hello.");
    await expect(speech.finish()).rejects.toMatchObject({ code: "aborted", message: "the speech was stopped", retryable: false });
    expect(chunks).toBe(0);
    expect(p.seen).toHaveLength(0);
  });

  test("Fish Audio: the model in its header, raw samples back, priced by the text's bytes", async () => {
    const p = provider(() => new Response(sound(1)));
    const r = await speak("fish-audio/s3-pro", p.url, "Schöne Grüße.", { voice: "clara", language: "de-DE", speed: 3 });
    expect([p.seen[0]!.path, p.seen[0]!.headers.model, p.seen[0]!.headers.authorization]).toEqual(["/v1/tts", "s3-pro", `Bearer ${KEY}`]);
    expect(p.seen[0]!.json).toEqual({ text: "Schöne Grüße.", reference_id: "clara", format: "pcm", sample_rate: RATE, latency: "balanced", prosody: { speed: 2 }, language: "de-DE" });
    expect([r.seconds, r.spent]).toEqual([1, { characters: 13, seconds: 1, costUsd: (16 / 1e6) * 15 }]);
  });

  test("Fish Audio, with timing: a newer list of a part stands in place of the older one", async () => {
    const at = (chunk: number, offset: number, segments: object[] | null, n: number) => ({ audio_base64: b64(sound(n)), content: "x", chunk_seq: chunk, chunk_audio_offset_sec: offset, alignment: segments === null ? null : { audio_duration: 1, segments } });
    const p = provider(() => sse(at(0, 0, null, 0.1), at(0, 0, [{ text: "Hello", start: 0, end: 0.5 }], 0.4), at(0, 0, [{ text: "Hello", start: 0, end: 0.4 }], 0.5), at(1, 1, [{ text: "world", start: 0, end: 0.5 }], 0.5)));
    const r = await speak("fish-audio/s3-pro", p.url, "Hello world", listen);
    expect(p.seen[0]!.path).toBe("/v1/tts/stream/with-timestamp");
    expect(r.words.at(-1)).toEqual({ sentence: 0, words: [{ text: "Hello", start: 0, end: 0.4 }, { text: "world", start: 1, end: 1.5 }] });
    expect(r.seconds).toBeCloseTo(1.5);
  });

  test("xAI: its own call and voice, the language it lists or none, and with timing a text's sound in one piece", async () => {
    const p = provider((s) => (s.json.with_timestamps ? Response.json({ audio: b64(sound(0.5)), content_type: "audio/pcm", duration: 0.5, audio_timestamps: { graph_chars: ["H", "i", " ", "y", "o", "u"], graph_times: [[0, 0.1], [0.1, 0.2], [0.2, 0.25], [0.25, 0.3], [0.3, 0.4], [0.4, 0.5]] } }) : new Response(sound(0.5))));
    const r = await speak("xai/tts", p.url, "Hi you", { language: "es" });
    expect([p.seen[0]!.path, p.seen[0]!.json]).toEqual(["/tts", { text: "Hi you", voice_id: "eve", language: "auto", output_format: { codec: "pcm", sample_rate: RATE } }]);
    expect(r.spent.costUsd).toBeCloseTo((6 / 1e6) * 15, 12);
    const t = await speak("xai/tts", p.url, "Hi you", { language: "de", ...listen });
    expect(p.seen[1]!.json).toMatchObject({ language: "de", with_timestamps: true });
    expect(t.words).toEqual([{ sentence: 0, words: [{ text: "Hi", start: 0, end: 0.2 }, { text: "you", start: 0.25, end: 0.5 }] }]);
  });

  test("Google: the sound out of its events, the key in its own header, priced by the sound's length on that day", async () => {
    const p = provider(() => sse({ event_type: "interaction.created" }, { event_type: "step.start", index: 0, step: { type: "model_output" } }, { event_type: "step.delta", index: 0, delta: { type: "audio", data: b64(sound(1)) } },
      { event_type: "step.delta", index: 0, delta: { type: "audio", data: b64(sound(1)) } }, { event_type: "interaction.completed", interaction: { status: "completed" } }));
    const r = await speak("google/gemini-3.8-flash-lite-tts", p.url, "Good morning.", listen);
    expect([p.seen[0]!.path, p.seen[0]!.headers["x-goog-api-key"], p.seen[0]!.headers.authorization]).toEqual(["/v1beta/interactions", KEY, undefined]);
    expect(p.seen[0]!.json).toEqual({
      model: "gemini-3.8-flash-lite-tts", input: [{ type: "user_input", content: [{ type: "text", text: "Good morning." }] }], response_format: { type: "audio", mime_type: "audio/l16", sample_rate: RATE },
      generation_config: { speech_config: [{ voice: "Kore" }] }, stream: true,
    });
    const price = voicePriceAt(VOICE_MODELS.find((m) => m.id === "google/gemini-3.8-flash-lite-tts")!.price, new Date()).usd;
    expect([r.seconds, r.words, r.spent.costUsd]).toEqual([2, [], (2 / 3600) * price]);
  });

  test("ElevenLabs: the voice in the address, the text before it carried on, its key in its own header", async () => {
    const p = provider(() => new Response(sound(0.5)));
    await speak("elevenlabs/eleven_flash_v2_5", p.url, "One thing. Another thing.", { voice: "a/b", language: "en-US" });
    expect([p.seen[0]!.path, p.seen[0]!.query, p.seen[0]!.headers["xi-api-key"]]).toEqual(["/v1/text-to-speech/a%2Fb/stream", { output_format: "pcm_24000" }, KEY]);
    expect(p.seen.map((s) => s.json)).toEqual([{ text: "One thing.", model_id: "eleven_flash_v2_5", language_code: "en" }, { text: "Another thing.", model_id: "eleven_flash_v2_5", language_code: "en", previous_text: "One thing." }]);
  });

  test("ElevenLabs: a pace within what the model takes, none for one that takes none, and no language for the one that isn't told it", async () => {
    const p = provider(() => new Response(sound(0.5)));
    for (const m of ["eleven_flash_v2_5", "eleven_multilingual_v2", "eleven_v4"]) await speak(`elevenlabs/${m}`, p.url, "One.", { language: "de", speed: 2 });
    expect(p.seen.map((s) => s.json)).toEqual([
      { text: "One.", model_id: "eleven_flash_v2_5", language_code: "de", voice_settings: { speed: 1.2 } }, { text: "One.", model_id: "eleven_multilingual_v2", voice_settings: { speed: 1.2 } }, { text: "One.", model_id: "eleven_v4", language_code: "de" },
    ]);
  });

  test("ElevenLabs, with timing: pieces that count from their own beginning, or from the text's, come out the same", async () => {
    const piece = (chars: string, from: number) => ({ audio_base64: b64(sound(1)), alignment: { characters: [...chars], character_start_times_seconds: [...chars].map((_, i) => from + i / chars.length), character_end_times_seconds: [...chars].map((_, i) => from + (i + 1) / chars.length) } });
    for (const second of [0, 1]) {
      const p = provider(() => new Response([piece("ab ", 0), piece("cd", second)].map((x) => JSON.stringify(x)).join("\n")));
      const r = await speak("elevenlabs/eleven_v4", p.url, "ab cd", listen);
      expect(p.seen[0]!.path).toEndWith("/stream/with-timestamps");
      expect(r.words.at(-1)!.words.map((w) => [w.text, Number(w.start.toFixed(2)), Number(w.end.toFixed(2))])).toEqual([["ab", 0, 0.67], ["cd", 1, 2]]);
      stop!();
    }
  });
});

describe("while the text is still being written", () => {
  test("a sentence is asked for once the next begins, one ahead of the one that sounds, and the sound keeps the text's order", async () => {
    // The first sentence takes longer than the second.
    const p = provider(async (s, n) => { if (n === 1) await Bun.sleep(40); return new Response(sound(1, n)); });
    const got: [number, number][] = [];
    let let2: () => void = () => {};
    const s = openSpeech({ model: "fish-audio/s3-pro", baseUrl: p.url, apiKey: KEY, onAudio: (b, at) => { got.push([b[0]!, at]); if (b[0] === 1 && got.length === 1) return new Promise<void>((ok) => { let2 = ok; }); } });
    s.say("It is 3");
    s.say(".5 degrees");
    expect(p.seen).toHaveLength(0);
    s.say(" now. And tomorrow? Then");
    s.say(" it snows. Dr. Frost says so.");
    await Bun.sleep(100);
    // The first is held back by the player, the second waits behind it, the others aren't asked for.
    expect(p.seen.map((x) => x.json.text)).toEqual(["It is 3.5 degrees now.", "And tomorrow?"]);
    expect(got[0]).toEqual([1, 0]);
    let2();
    await s.finish();
    expect(p.seen.map((x) => x.json.text).slice(2)).toEqual(["Then it snows.", "Dr. Frost says so."]);
    const firsts = [1, 2, 3, 4].map((n) => got.find(([m]) => m === n)![1]);
    expect(firsts).toEqual([0, 1, 2, 3]);
  });

  test("talked over: it ends at once, and what was heard is known to the word", async () => {
    const p = provider(() => sse({ audio_base64: b64(sound(2)), chunk_seq: 0, chunk_audio_offset_sec: 0, alignment: { audio_duration: 2, segments: ["The", "door", "is", "open"].map((text, i) => ({ text, start: i / 2, end: (i + 1) / 2 })) } }));
    let bytes = 0;
    // The person talks into the second sentence, as its sound comes.
    const s = openSpeech({ model: "fish-audio/s3-pro", baseUrl: p.url, apiKey: KEY, onAudio: (b) => { bytes += b.length; if (bytes >= sound(4).length) s.stop(); }, onWords: () => {} });
    s.say("The door is open. The door is open. And then");
    await expect(s.finish()).rejects.toMatchObject({ code: "aborted" });
    const before = bytes;
    s.say(" more. And more.");
    await Bun.sleep(20);
    expect(bytes).toBe(before);
    expect(s.heard(3.1)).toEqual({ heard: "The door is open. The door", unheard: "is open. And then", exact: true });
    expect(s.heard(0)).toEqual({ heard: "", unheard: "The door is open. The door is open. And then", exact: true });
    expect(s.spent().seconds).toBeGreaterThanOrEqual(4);
  });

  test("without timing the place is reckoned, and said to be", async () => {
    const p = provider(() => new Response(sound(2)));
    const { s } = await speak("fish-audio/s3-pro", p.url, "one two three four.");
    expect(s.heard(1)).toEqual({ heard: "one two", unheard: "three four.", exact: false });
    expect(s.heard(9)).toEqual({ heard: "one two three four.", unheard: "", exact: true });
  });

  test("brackets are signs of the text, not directions, unless the caller says so; what can't be said isn't sent", async () => {
    const p = provider(() => new Response(sound(0.1)));
    await speak("fish-audio/s3-pro", p.url, "See [1] in <b> now.\n\n---\n");
    await speak("fish-audio/s3-pro", p.url, "[laugh] Well.", { marks: true });
    expect(p.seen.map((s) => s.json.text)).toEqual(["See (1) in  b  now.", "[laugh] Well."]);
    expect((await speak("fish-audio/s3-pro", p.url, " … ")).spent).toEqual({ characters: 0, seconds: 0, costUsd: 0 });
  });

  test("sentences: any cut of the text gives the same pieces, whose sum is the text", () => {
    const text = "Hi! It costs $3.50, i.e. little. Mr. K. left: \"Bye.\" 今天很好。明天呢？\nA line\nz. B. so. " + "word ".repeat(120) + "end.";
    const cut = (step: number): string[] => { const s = new Sentences(), out: string[] = []; for (let i = 0; i < text.length; i += step) out.push(...s.push(text.slice(i, i + step))); return [...out, ...s.end()]; };
    for (const step of [1, 3, 7, text.length]) expect(cut(step).join("")).toBe(text);
    const all = cut(3).map((x) => x.trim());
    expect(all.slice(0, 2)).toEqual(["Hi!", "It costs $3.50, i.e. little."]);
    expect(all).toContain("今天很好。");
    expect(all).toContain("明天呢？");
    expect(Math.max(...all.map((x) => x.length))).toBeLessThanOrEqual(400);
  });

  test("characters become words; scripts without spaces keep each character, with its punctuation", () => {
    const of = (t: string) => wordsOf([...t], [...t].map((_, i) => i), [...t].map((_, i) => i + 1)).map((w) => w.text);
    expect(of("Hi, you. ")).toEqual(["Hi,", "you."]);
    expect(of("很好。OK吧")).toEqual(["很", "好。", "OK", "吧"]);
  });
});

describe("what goes wrong is said", () => {
  test("a refused key, no credit, and a busy provider that then speaks; a broken sentence comes after what was fine", async () => {
    let p = provider(() => Response.json({ status: 401, message: `bad ${KEY}` }, { status: 401 }));
    const err = (await speak("fish-audio/s3-pro", p.url, "Hello.").catch((e: Error) => e)) as Error;
    expect(err).toMatchObject({ code: "auth", status: 401 });
    expect(err.message).not.toContain(KEY);
    stop!();
    p = provider((_, n) => (n === 1 ? new Response("busy", { status: 429, headers: { "retry-after": "0" } }) : new Response(sound(1))));
    expect((await speak("xai/tts", p.url, "Hello.")).seconds).toBe(1);
    stop!();
    p = provider((s) => (s.json.text === "One." ? new Response(sound(1)) : Response.json({ message: "Insufficient balance" }, { status: 402 })));
    let bytes = 0;
    const s = openSpeech({ model: "fish-audio/s3-pro", baseUrl: p.url, apiKey: KEY, onAudio: async (b) => { await Bun.sleep(5); bytes += b.length; } });
    s.say("One. Two.");
    await expect(s.finish()).rejects.toMatchObject({ code: "billing" });
    expect(bytes).toBe(sound(1).length);
  });

  test("sound that stops coming, or whose stream ends before the provider said so, is an error, and nothing is said twice", async () => {
    let p = provider(() => new Response(new ReadableStream({ start(c) { c.enqueue(sound(0.1)); } })));
    await expect(speak("fish-audio/s3-pro", p.url, "Hello.", { timeoutMs: 50 })).rejects.toMatchObject({ code: "network" });
    expect(p.seen).toHaveLength(1);
    stop!();
    p = provider(() => sse({ event_type: "step.delta", delta: { type: "audio", data: b64(sound(0.1)) } }));
    await expect(speak("google/gemini-3.8-flash-tts", p.url, "Hello.")).rejects.toMatchObject({ code: "network" });
    expect(p.seen).toHaveLength(1);
  });

  test("an unknown or unbuilt model, a rate it hasn't and no key are refused before anything is sent", () => {
    const open = (more: Partial<SpeechRequest>) => () => openSpeech({ model: "fish-audio/s3-pro", apiKey: KEY, onAudio: () => {}, ...more });
    expect(open({ model: "openai/gpt-6" })).toThrow("isn't a text-to-speech model");
    expect(open({ model: "openai/tts-1" })).toThrow("doesn't speak here");
    expect(open({ sampleRate: 11_025 })).toThrow("speaks at");
    expect(() => openSpeech({ model: "xai/tts", onAudio: () => {} })).toThrow("no key");
  });

  test("a mistake of the caller's own ends it as his, and nothing is asked for again", async () => {
    const p = provider(() => sse({ audio_base64: b64(sound(1)), chunk_seq: 0, chunk_audio_offset_sec: 0, alignment: { segments: [{ text: "One", start: 0, end: 1 }] } }));
    await expect(speak("fish-audio/s3-pro", p.url, "One.", { onAudio: () => { throw new Error("no player"); } })).rejects.toThrow("no player");
    const s = openSpeech({ model: "fish-audio/s3-pro", baseUrl: p.url, apiKey: KEY, onAudio: () => {}, onWords: () => { throw new Error("no screen"); } });
    s.say("One.");
    await expect(s.finish()).rejects.toThrow("no screen");
    expect(p.seen).toHaveLength(2);
  });
});

describe("the voices to choose from", () => {
  const answers: Record<string, object> = {
    "/model": { total: 1, has_more: true, items: [{ _id: "v1", title: "Clara", description: "", languages: ["en"], samples: [{ audio: "https://example.test/a.mp3" }] }, { title: "no id" }] },
    "/tts/voices": { voices: [{ voice_id: "eve", name: "Eve", language: null }] },
    "/v1beta/voices": { voices: [{ id: "Kore", display_name: "Kore", language_code: "en-US", description: "Firm" }], next_page_token: "x" },
    "/v2/voices": { voices: [{ voice_id: "j", name: "George", labels: { language: "en" }, preview_url: "https://example.test/j.mp3" }], has_more: false },
  };
  test("each provider's list in one shape", async () => {
    const p = provider((s) => Response.json(answers[s.path] ?? {}, { status: answers[s.path] ? 200 : 404 }));
    const list = (model: string) => speechVoices({ model, baseUrl: p.url, apiKey: KEY, language: "en", search: " warm " });
    expect(await list("fish-audio/s3-pro")).toEqual({ voices: [{ id: "v1", name: "Clara", languages: ["en"], sample: "https://example.test/a.mp3" }], more: true });
    expect(await list("xai/tts")).toEqual({ voices: [{ id: "eve", name: "Eve" }], more: false });
    expect(await list("google/gemini-3.8-flash-tts")).toEqual({ voices: [{ id: "Kore", name: "Kore", description: "Firm", languages: ["en-US"] }], more: true });
    expect(await list("elevenlabs/eleven_v4")).toEqual({ voices: [{ id: "j", name: "George", languages: ["en"], sample: "https://example.test/j.mp3" }], more: false });
    expect(p.seen[0]!.query).toMatchObject({ title: "warm", language: "en" });
  });
});

describe("a plugin's speaker", () => {
  const FISH = speechSpeakerHandlers({ models: ["fish-audio/s3-pro-free", "fish-audio/s3-pro"], auth: "mine", name: "Fish Audio" });
  /** A host: its keyed fetch, with the provider's real address served by a stand-in. */
  function host(answer: (s: Seen) => Response, key: string | null = "the-persons-dummy", header?: "xi-api-key") {
    const p = provider(answer);
    const keyed = createKeyedFetch({
      hosts: ["api.fish.audio", "api.elevenlabs.io"],
      auth: { mine: { source: { current: async () => (key === null ? null : { value: key, generation: 1 }), newer: async () => null }, ...(header !== undefined ? { placement: { header } } : {}) } },
      fetch: async (url, init) => { const u = new URL(url); return fetch(`${p.url}${u.pathname}${u.search}`, init); },
    });
    return { ctx: { signal: new AbortController().signal, api: { net: { fetch: keyed as never } } }, seen: p.seen };
  }

  test("answers the sound as a stream, with the host's key, which it never sees, for every sentence", async () => {
    const h = host(() => new Response(sound(1)));
    const out = await FISH.speak({ text: "One. Two. Three.", voice: "clara", model: "s3-pro", format: "pcm16-24k" }, h.ctx);
    expect((await new Response(out).arrayBuffer()).byteLength).toBe(sound(3).length);
    expect(h.seen.map((s) => [s.json.text, s.headers.authorization, s.headers.model])).toEqual([["One.", "Bearer the-persons-dummy", "s3-pro"], ["Two.", "Bearer the-persons-dummy", "s3-pro"], ["Three.", "Bearer the-persons-dummy", "s3-pro"]]);
    expect(JSON.stringify(h.seen)).not.toContain("speech-key-");
  });

  test("ElevenLabs' key goes in its own header", async () => {
    const h = host(() => new Response(sound(1)), undefined, "xi-api-key");
    const eleven = speechSpeakerHandlers({ models: ["elevenlabs/eleven_flash_v2_5"], auth: "mine", name: "ElevenLabs" });
    await new Response(await eleven.speak({ text: "One." }, h.ctx)).arrayBuffer();
    expect(h.seen[0]!.headers["xi-api-key"]).toBe("the-persons-dummy");
  });

  test("a stream nobody reads on ends the speech, and a slow reader holds it back", async () => {
    const h = host(() => new Response(sound(1)));
    const reader = (await FISH.speak({ text: "One. Two. Three. Four. Five. Six. Seven. Eight." }, h.ctx)).getReader();
    await reader.read();
    await Bun.sleep(50);
    const asked = h.seen.length;
    expect(asked).toBeLessThan(8);
    await reader.cancel();
    await Bun.sleep(30);
    expect(h.seen).toHaveLength(asked);
  });

  test("a take: spoken while it is written, ended when he talks over it, and what was heard known to the word", async () => {
    const h = host((s) => { const words = String(s.json.text).split(" "); return sse({ audio_base64: b64(sound(words.length)), chunk_seq: 0, chunk_audio_offset_sec: 0, alignment: { segments: words.map((text, i) => ({ text, start: i, end: i + 1 })) } }); });
    const reader = (await FISH.speak({ take: "t1", voice: "clara" }, h.ctx)).getReader();
    expect(h.seen).toHaveLength(0);
    expect(await FISH.say({ take: "t1", text: "The door is op" })).toEqual({ on: true });
    await FISH.say({ take: "t1", text: "en. It is cold outs" });
    // The first sentence sounds while the second is still being written.
    expect((await reader.read()).value!.length).toBe(sound(4).length);
    expect(h.seen.map((s) => [s.json.text, s.headers.authorization])).toEqual([["The door is open.", "Bearer the-persons-dummy"]]);
    await expect(FISH.speak({ take: "t1" }, h.ctx)).rejects.toThrow("already");
    await reader.cancel();
    expect(await FISH.heard({ take: "t1", seconds: 2.5 })).toEqual({ heard: "The door", unheard: "is open. It is cold outs", exact: true });
    await Bun.sleep(5);
    expect(await FISH.say({ take: "t1", text: "ide." })).toEqual({ on: false });
    expect(await FISH.heard({ take: "never", seconds: 1 })).toBeUndefined();
    expect(h.seen).toHaveLength(1);
  });

  test("a take that is written to its end closes its stream; one that fails says why on it", async () => {
    const eleven = speechSpeakerHandlers({ models: ["elevenlabs/eleven_flash_v2_5"], auth: "mine", name: "ElevenLabs" });
    const out = await eleven.speak({ take: "a" }, host(() => new Response(JSON.stringify({ audio_base64: b64(sound(1)) })), undefined, "xi-api-key").ctx);
    await eleven.say({ take: "a", text: "One. Two.", end: true });
    expect((await new Response(out).arrayBuffer()).byteLength).toBe(sound(2).length);
    const bad = await FISH.speak({ take: "b" }, host(() => Response.json({}, { status: 402 })).ctx);
    await FISH.say({ take: "b", text: "One.", end: true });
    await expect(new Response(bad).arrayBuffer()).rejects.toThrow("Your Fish Audio account has no credit left.");
  });

  test("what a take has cost so far, also after it was cut off; nothing for one that was never asked for", async () => {
    const h = host((x) => sse({ audio_base64: b64(sound(1)), chunk_seq: 0, chunk_audio_offset_sec: 0, alignment: { segments: [{ text: x.json.text, start: 0, end: 1 }] } }));
    const reader = (await FISH.speak({ take: "c1", model: "s3-pro" }, h.ctx)).getReader();
    expect(await FISH.spent({ take: "c1" })).toEqual({ characters: 0, seconds: 0 });
    await FISH.say({ take: "c1", text: "One. " });
    await FISH.say({ take: "c1", flush: true });
    await reader.read();
    await reader.cancel();
    const spent = (await FISH.spent({ take: "c1" }))!;
    expect(spent).toEqual({ characters: 4, seconds: 1, costUsd: expect.any(Number) });
    expect(spent.costUsd).toBeCloseTo((4 / 1e6) * voicePriceAt(VOICE_MODELS.find((m) => m.id === "fish-audio/s3-pro")!.price, new Date()).usd, 12);
    expect(await FISH.spent({ take: "never" })).toBeUndefined();
  });

  test("a text spoken whole can be asked too, by the name it was given", async () => {
    const h = host(() => new Response(sound(1)));
    await new Response(await FISH.speak({ text: "One. Two.", name: "n1", model: "s3-pro" }, h.ctx)).arrayBuffer();
    expect(await FISH.spent({ name: "n1" })).toMatchObject({ characters: 8, seconds: 2, costUsd: expect.any(Number) });
  });

  test("what the provider refused has no cost, rather than 0; a free model's is 0", async () => {
    await FISH.speak({ text: "One.", name: "n2", model: "s3-pro" }, host(() => Response.json({}, { status: 402 })).ctx).catch(() => undefined);
    expect(await FISH.spent({ name: "n2" })).toEqual({ characters: 0, seconds: 0 });
    stop!();
    await new Response(await FISH.speak({ text: "One.", name: "n3" }, host(() => new Response(sound(1))).ctx)).arrayBuffer();
    expect(await FISH.spent({ name: "n3" })).toMatchObject({ costUsd: 0 });
  });

  test("what went wrong before the first sound is one plain sentence", async () => {
    const said = async (status: number, key?: null) => { const e = (await FISH.speak({ text: "One." }, host(() => Response.json({ message: "the-persons-dummy and more" }, { status }), key === null ? null : undefined).ctx).catch((x: Error) => x)) as Error; stop!(); return e.message; };
    expect(await said(401)).toBe("Fish Audio didn't take your key.");
    expect(await said(402)).toBe("Your Fish Audio account has no credit left.");
    expect(await said(400)).toBe("Fish Audio couldn't speak it.");
    expect(await said(200, null)).toBe("To speak, add your Fish Audio key in Settings first.");
    await expect(FISH.speak({ text: "One.", model: "s9" }, host(() => new Response()).ctx)).rejects.toThrow('Fish Audio has no voice model "s9" here.');
  });

  test("a cancelled voice list stays a typed stop in the plugin and sends nothing", async () => {
    const h = host(() => Response.json({ items: [], total: 0 }));
    const signal = AbortSignal.abort();
    await expect(FISH.voices({}, { ...h.ctx, signal })).rejects.toMatchObject({ code: "aborted", retryable: false });
    expect(h.seen).toHaveLength(0);
  });

  test("ready and voices", async () => {
    expect(await FISH.ready({}, host(() => Response.json({})).ctx)).toEqual({ ready: true });
    stop!();
    expect(await FISH.ready({}, host(() => Response.json({}), null).ctx)).toEqual({ ready: false, why: "add your Fish Audio key in Settings first" });
    stop!();
    expect(await FISH.voices({ search: "x" }, host(() => Response.json({ items: [{ _id: "a", title: "A" }], total: 1 })).ctx)).toEqual({ voices: [{ id: "a", name: "A" }], more: false });
    stop!();
    expect(await FISH.voices({}, host(() => Response.json({}, { status: 401 })).ctx)).toEqual({ note: "Fish Audio didn't take your key." });
  });

  test("every built model has a wire, and its key check is a path at its own endpoint", () => {
    for (const m of VOICE_MODELS.filter((x) => x.built)) expect(new URL(`${m.endpoint}${SPEAK_WIRES[m.provider]!.check}`).origin).toBe(new URL(m.endpoint).origin);
  });
});
