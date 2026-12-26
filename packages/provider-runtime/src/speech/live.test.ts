// Live speech to text over a loopback stand-in for each provider. The messages are RECONSTRUCTED from the providers' own reference pages (the catalogue's
// `sources`, read 2026-12-23), not recorded from a live account; the keys are dummies.
import { afterEach, describe, expect, test } from "bun:test";
import { keyedSocketDoor } from "../adapter-interface/keyed-bridge.ts";
import { createKeyedSocket } from "../adapter-interface/keyed-socket.ts";
import { runWithProviderSocket } from "../socket-transport.ts";
import { openTranscription, type LiveRequest, type LiveWords } from "./index.ts";
import { join } from "./live-wire.ts";
import { pack, unpack } from "./msgpack.ts";

const KEY = "dummy-speech-key-0001";
/** 0.1 s at 16 kHz. */
const PIECE = new Uint8Array(3_200).map((_, i) => i % 13);
type Say = (m: object | string | Uint8Array) => void;
let stop: (() => void) | undefined;
afterEach(() => { stop?.(); stop = undefined; });

/** `on`: what the provider does when a socket opens and for each frame it gets. */
function provider(on: { open?(say: Say): void; frame(f: string | Uint8Array, say: Say, close: () => void): void }) {
  const seen = { path: "", query: {} as Record<string, string>, headers: {} as Record<string, string> };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req, srv) {
      const u = new URL(req.url);
      Object.assign(seen, { path: u.pathname, query: Object.fromEntries(u.searchParams), headers: Object.fromEntries(req.headers) });
      return srv.upgrade(req, { data: undefined }) ? undefined : new Response("no", { status: 400 });
    },
    websocket: {
      open(s) { on.open?.((m) => void s.send(typeof m === "string" || m instanceof Uint8Array ? m : JSON.stringify(m))); },
      message(s, f) { on.frame(typeof f === "string" ? f : new Uint8Array(f), (m) => void s.send(typeof m === "string" || m instanceof Uint8Array ? m : JSON.stringify(m)), () => s.close(1000)); },
    },
  });
  stop = () => server.stop(true);
  return { url: `http://127.0.0.1:${server.port}`, seen };
}
/** Speaks half a second and ends; every state of the words. */
async function speak(model: string, baseUrl: string, more: Partial<LiveRequest> = {}) {
  const words: LiveWords[] = [];
  const t = openTranscription({ model, baseUrl, apiKey: KEY, onWords: (w) => words.push(w), ...more });
  for (let i = 0; i < 5; i++) t.send(PIECE);
  return { r: await t.finish(), words };
}

describe("sound as it is spoken is written down", () => {
  test("OpenAI: 24 kHz samples, one turn ended by us, its deltas adding up", async () => {
    let bytes = 0, session: any;
    const p = provider({ frame(f, say) {
      const m = JSON.parse(f as string);
      if (m.type === "session.update") { session = m.session; say({ type: "session.updated" }); }
      if (m.type === "input_audio_buffer.append") { bytes += Buffer.from(m.audio, "base64").length; if (bytes > 4_800 && bytes <= 9_600) { say({ type: "conversation.item.input_audio_transcription.delta", item_id: "a", delta: "Hello," }); say({ type: "conversation.item.input_audio_transcription.delta", item_id: "a", delta: " world" }); } }
      if (m.type === "input_audio_buffer.commit") say({ type: "conversation.item.input_audio_transcription.completed", item_id: "a", transcript: "Hello, world." });
    } });
    const { r, words } = await speak("openai/gpt-transcribe", p.url, { language: "en" });
    expect(r).toEqual({ text: "Hello, world.", seconds: 0.5, costUsd: (0.5 / 3600) * 1.02 });
    expect(words).toEqual([{ settled: "", turn: "Hello," }, { settled: "", turn: "Hello, world" }, { settled: "Hello, world.", turn: "" }]);
    expect([p.seen.path, p.seen.query, p.seen.headers.authorization]).toEqual(["/realtime", { intent: "transcription" }, `Bearer ${KEY}`]);
    expect(session.audio.input).toEqual({ format: { type: "audio/pcm", rate: 24_000 }, transcription: { model: "gpt-live-transcribe", languages: ["en"] }, turn_detection: null });
    // Half a second at 24 kHz, to a sample.
    expect(Math.abs(bytes / 2 - 12_000)).toBeLessThanOrEqual(1);
  });

  test("Google: turns that end on the way don't end it; the last settled words do", async () => {
    let sent = 0;
    const p = provider({ frame(f, say) {
      const m = JSON.parse(f as string);
      // Its answers may come as bytes that hold the JSON.
      if (m.setup) { expect(m.setup).toMatchObject({ model: "models/gemini-transcribe-live-1", inputAudioTranscription: { languageCodes: ["de-DE"] } }); say(new TextEncoder().encode(JSON.stringify({ setupComplete: {} }))); }
      if (m.realtimeInput?.audio && ++sent === 2) { say({ serverContent: { interimInputTranscription: { text: "Guten" } } }); say({ serverContent: { inputTranscription: { text: "Guten Tag.", languageCode: "de-DE" }, turnComplete: true } }); }
      if (m.realtimeInput?.audioStreamEnd) say({ serverContent: { inputTranscription: { text: "Bis bald." } } });
    } });
    const { r, words } = await speak("google/gemini-transcribe-1", p.url, { language: "de", finishMs: 50 });
    expect(r).toMatchObject({ text: "Guten Tag. Bis bald.", language: "de-DE" });
    expect(words).toEqual([{ settled: "", turn: "Guten" }, { settled: "Guten Tag.", turn: "" }, { settled: "Guten Tag. Bis bald.", turn: "" }]);
    expect(sent).toBe(5);
    expect(Object.keys(p.seen.query)).toEqual([]);
    expect(p.seen.headers["x-goog-api-key"] === KEY).toBe(true);
  });

  test("xAI: sound as bytes once it says it is ready; an utterance's final text stands for its pieces", async () => {
    const heard: Uint8Array[] = [];
    const p = provider({ open(say) { setTimeout(() => say({ type: "transcript.created" }), 20); }, frame(f, say) {
      if (f instanceof Uint8Array) { heard.push(f); return; }
      expect(JSON.parse(f)).toEqual({ type: "audio.done" });
      for (const [text, is_final, speech_final] of [["Run", false, false], ["Run the", true, false], ["tests", false, false], ["Run the tests.", true, true], ["Now", false, false]] as const) say({ type: "transcript.partial", text, is_final, speech_final });
      say({ type: "transcript.done", text: "Run the tests. Now.", duration: 0.5 });
    } });
    const { r, words } = await speak("xai/grok-voice-transcribe-2.0", p.url);
    expect(r.text).toBe("Run the tests. Now.");
    expect(words.map((w) => `${w.settled}|${w.turn}`)).toEqual(["|Run", "|Run the", "|Run the tests", "Run the tests.|", "Run the tests.|Now", "Run the tests. Now.|"]);
    expect(p.seen.query).toEqual({ model: "grok-voice-transcribe-2.0", encoding: "pcm", sample_rate: "16000", interim_results: "true" });
    expect(Buffer.concat(heard)).toEqual(Buffer.concat(Array(5).fill(PIECE)));
  });

  test("Fish Audio: its packed messages, marks off", async () => {
    const got: any[] = [];
    const p = provider({ frame(f, say) {
      const m = unpack(f as Uint8Array) as any;
      got.push(m);
      if (m.type === "config") say(pack({ type: "session_started", seq: 0, session_id: "x" }));
      if (m.type === "audio_done") { say(pack({ type: "draft", seq: 1, turn_index: 0, text: "你好", settled_text: "" })); say(pack({ type: "committed", seq: 2, turn_index: 0, text: "你好。", language_code: "zh" })); say(pack({ type: "committed", seq: 3, turn_index: 1, text: "再见。" })); say(pack({ type: "session_done", seq: 4, stats: { audio_ms: 500, turns: 2 } })); }
    } });
    const { r } = await speak("fish-audio/transcribe-2-pro", p.url, { language: "zh" });
    expect(r).toMatchObject({ text: "你好。再见。", language: "zh" });
    expect([p.seen.path, p.seen.headers.model, p.seen.headers.authorization]).toEqual(["/v1/asr/realtime", "transcribe-stream-2", `Bearer ${KEY}`]);
    expect(got[0]).toMatchObject({ type: "config", audio: { format: "pcm_s16le", sample_rate: 16_000, channels: 1 }, language_hints: ["zh"], results: { drafts: true, diarize: false, tag_audio_events: false } });
    expect(got.filter((m) => m.type === "audio").map((m) => m.data.length)).toEqual([3_200, 3_200, 3_200, 3_200, 3_200]);
  });
});

describe("what goes wrong", () => {
  test("a provider that never says it is done: the words so far are the answer", async () => {
    const p = provider({ open(say) { say({ type: "transcript.created" }); }, frame(f, say) { if (typeof f === "string") say({ type: "transcript.partial", text: "Half a sen", is_final: false }); } });
    expect((await speak("xai/grok-voice-transcribe-2.0", p.url, { finishMs: 40 })).r.text).toBe("Half a sen");
  });
  test("one that isn't ready, one that closes, one that refuses: an error, without the key", async () => {
    let p = provider({ frame() {} });
    await expect(speak("xai/grok-voice-transcribe-2.0", p.url, { readyMs: 40 })).rejects.toMatchObject({ code: "timeout" });
    stop!();
    p = provider({ frame(_f, _say, close) { close(); } });
    await expect(speak("google/gemini-transcribe-1", p.url)).rejects.toMatchObject({ code: "network", message: "the connection to Gemini Transcribe 1 ended" });
    stop!();
    p = provider({ frame(_f, say) { say({ type: "error", error: { code: "invalid_api_key", message: `bad key ${KEY}` } }); } });
    await expect(speak("openai/gpt-transcribe", p.url)).rejects.toMatchObject({ code: "server", message: "GPT Transcribe ended the transcription (invalid_api_key)" });
  });
  test("the connection ends in the middle: that is told, and the words that came are kept", async () => {
    const p = provider({ open(say) { say({ type: "transcript.created" }); say({ type: "transcript.partial", text: "Run the tests.", is_final: true, speech_final: true }); }, frame(_f, _say, close) { close(); } });
    const cut: string[] = [];
    let heard!: () => void;
    const words = new Promise<void>((r) => (heard = r));
    const t = openTranscription({ model: "xai/grok-voice-transcribe-2.0", baseUrl: p.url, apiKey: KEY, onWords: () => heard(), onCut: (e) => cut.push(`${e.code}: ${e.message}`) });
    await words;
    t.send(PIECE);
    while (cut.length === 0) await Bun.sleep(5);
    expect((await t.finish()).text).toBe("Run the tests.");
    expect(cut).toEqual(["network: the connection to Grok Transcribe 2 ended"]);
  });
  test("the person's stop ends it, and nothing goes out after it", async () => {
    let frames = 0;
    const p = provider({ open(say) { say({ type: "transcript.created" }); }, frame() { frames++; } });
    const t = openTranscription({ model: "xai/grok-voice-transcribe-2.0", baseUrl: p.url, apiKey: KEY });
    await t.ready;
    t.stop();
    t.send(PIECE);
    await expect(t.finish()).rejects.toMatchObject({ code: "aborted" });
    await Bun.sleep(20);
    expect(frames).toBe(0);
  });
  test("a model without live sound is refused, and so is a missing key", () => {
    expect(() => openTranscription({ model: "openrouter/openai/gpt-transcribe", apiKey: KEY })).toThrow("doesn't write down live sound here");
    expect(() => openTranscription({ model: "openai/gpt-transcribe" })).toThrow("no key for openai");
  });
});

test("through the SDK's own keyed socket OpenAI's live sound runs with the host's key", async () => {
  let turn = "";
  const p = provider({ frame(f, say) {
    const m = JSON.parse(f as string);
    if (m.type === "session.update") say({ type: "session.updated" });
    if (m.type === "input_audio_buffer.append") turn += ".";
    if (m.type === "input_audio_buffer.commit") say({ type: "conversation.item.input_audio_transcription.completed", transcript: "Yes." });
  } });
  const keyed = createKeyedSocket({ hosts: [new URL(p.url).host], auth: { mine: { source: { current: async () => ({ value: "the-hosts-own-dummy", generation: 1 }), newer: async () => null } } } });
  await runWithProviderSocket(keyedSocketDoor(keyed, "placeholder-0001", "mine"), async () => {
    expect((await speak("openai/gpt-transcribe", p.url, { apiKey: "placeholder-0001" })).r.text).toBe("Yes.");
  });
  expect([turn, p.seen.headers.authorization]).toEqual([".....", "Bearer the-hosts-own-dummy"]);
});

test("Google live transcription uses the host's header and receives binary replies on the same connection", async () => {
  let audio = 0;
  const p = provider({ frame(f, say) {
    const m = JSON.parse(f as string);
    if (m.setup) say(new TextEncoder().encode(JSON.stringify({ setupComplete: {} })));
    if (m.realtimeInput?.audio) audio++;
    if (m.realtimeInput?.audioStreamEnd) say({ serverContent: { inputTranscription: { text: "Hello." }, turnComplete: true } });
  } });
  const keyed = createKeyedSocket({
    hosts: [new URL(p.url).host],
    auth: { mine: { placement: { header: "x-goog-api-key" }, source: { current: async () => ({ value: KEY, generation: 1 }), newer: async () => null } } },
  });
  const reply = await runWithProviderSocket(keyedSocketDoor(keyed, "placeholder-0001", "mine"), () =>
    speak("google/gemini-transcribe-1", p.url, { apiKey: "placeholder-0001", finishMs: 50 }));
  expect([reply.r.text, audio]).toEqual(["Hello.", 5]);
  expect(p.seen.path).toBe("/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent");
  expect(Object.keys(p.seen.query)).toEqual([]);
  expect(p.seen.headers["x-goog-api-key"] === KEY).toBe(true);
  expect(p.seen.headers.authorization).toBeUndefined();
});

test("Google's errors leave out the request and its headers", async () => {
  const p = provider({ frame(_f, say) { say({ error: { code: 403, status: KEY, message: KEY } }); } });
  await expect(speak("google/gemini-transcribe-1", p.url)).rejects.toMatchObject({ code: "server", message: "Gemini Transcribe 1 ended the transcription (403)" });
  const door = { open() { throw new Error(KEY); }, identity: () => ({}) };
  await expect(runWithProviderSocket(door, () => speak("google/gemini-transcribe-1", p.url))).rejects.toMatchObject({ code: "network", message: "the connection to Gemini Transcribe 1 didn't open" });
});

test("one that sends bytes goes through the host's socket too, and a host whose socket has none says it didn't open", async () => {
  let sound = 0;
  const p = provider({ frame(f, say) {
    const m = unpack(f as Uint8Array) as any;
    if (m.type === "config") say(pack({ type: "session_started" }));
    if (m.type === "audio") sound += m.data.length;
    if (m.type === "audio_done") { say(pack({ type: "committed", text: "Yes." })); say(pack({ type: "session_done" })); }
  } });
  const keyed = createKeyedSocket({ hosts: [new URL(p.url).host], auth: { mine: { source: { current: async () => ({ value: "the-hosts-own-dummy", generation: 1 }), newer: async () => null } } } });
  const said = await runWithProviderSocket(keyedSocketDoor(keyed, "placeholder-0001", "mine"), () => speak("fish-audio/transcribe-2-pro", p.url, { apiKey: "placeholder-0001" }));
  expect([said.r.text, sound, p.seen.headers.authorization]).toEqual(["Yes.", 16_000, "Bearer the-hosts-own-dummy"]);
  const textOnly = async () => ({ protocol: "", send: () => true, close: () => {} });
  await expect(runWithProviderSocket(keyedSocketDoor(textOnly, "placeholder-0001", "mine"), () => speak("fish-audio/transcribe-2-pro", p.url, { apiKey: "placeholder-0001" }))).rejects.toMatchObject({ code: "network" });
});

test("packed messages come back as they went", () => {
  const m = { a: null, b: true, c: false, d: 5, e: 300, f: 70_000, g: -3, h: 1.5, i: "x".repeat(40), j: "ü".repeat(300), k: [1, [2], { l: "y" }], m: new Uint8Array(70_000).fill(7), n: Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, i])) };
  expect(JSON.parse(JSON.stringify(unpack(pack(m))))).toEqual(JSON.parse(JSON.stringify(m)));
  expect(() => unpack(pack("cut short").slice(0, 4))).toThrow();
});

test("pieces are joined as they are written", () => {
  expect([join("Hello", "world"), join("Hello", ", world"), join("你好。", "再见"), join("", "a"), join("a ", " b")]).toEqual(["Hello world", "Hello, world", "你好。再见", "a", "a b"]);
});
