// The conversations of Azure, Google Cloud, Deepgram, AssemblyAI and Inworld against servers of the test's own, which answer in the shapes the makers' pages
// show (the catalogue's `sources`, read 2026-12-29). No real account, no sound played.
import { afterEach, describe, expect, test } from "bun:test";
import { createKeyedSocket, keyedSocketDoor } from "../adapter-interface/index.ts";
import { runWithProviderSocket } from "../socket-transport.ts";
import { openConversation, speechConversationHandlers, type ConversationAsk, type ConversationEnd, type ConversationRequest, type ConversationWords } from "./index.ts";

const KEY = "dummy-conversation-key";
type Message = Record<string, any>;
let stop: (() => void) | undefined;
afterEach(() => { stop?.(); stop = undefined; });
const until = async (what: () => boolean): Promise<void> => { for (let i = 0; i < 600; i++) { if (what()) return; await Bun.sleep(5); } throw new Error(`it never came: ${what}`); };
/** So many milliseconds of the voice. */
const pcm = (ms: number): Uint8Array<ArrayBuffer> => new Uint8Array(ms * 48).fill(1);
const b64 = (ms: number): string => Buffer.from(pcm(ms)).toString("base64");
const SOUND = ["input_audio_buffer.append", "input.audio"];

function provider(greet: Message | undefined, on: (m: Message, say: (m: Message) => void) => void) {
  const seen = { path: "", port: 0, url: "", headers: {} as Record<string, string>, got: [] as Message[], sound: [] as (Message | Uint8Array)[], say: (_: Message | Uint8Array<ArrayBuffer>): void => {}, close: (_?: number): void => {} };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req, srv) {
      seen.path = new URL(req.url).pathname + new URL(req.url).search;
      seen.headers = Object.fromEntries(req.headers);
      return srv.upgrade(req) ? undefined : new Response("?", { status: 400 });
    },
    websocket: {
      open(ws) { seen.say = (m) => void ws.send(m instanceof Uint8Array ? m : JSON.stringify(m)); seen.close = (code = 1000) => ws.close(code); if (greet !== undefined) seen.say(greet); },
      message(_ws, raw) {
        if (typeof raw !== "string") return void seen.sound.push(new Uint8Array(raw));
        const m = JSON.parse(raw) as Message;
        if (SOUND.includes(m.type) || m.realtimeInput?.audio !== undefined) return void seen.sound.push(m);
        seen.got.push(m);
        on(m, seen.say);
      },
    },
  });
  stop = () => server.stop(true);
  seen.port = server.port!;
  seen.url = `http://127.0.0.1:${server.port}`;
  return seen;
}
function host() {
  const h = { asks: [] as ConversationAsk[], words: [] as ConversationWords[], stops: 0, ending: [] as number[], trouble: [] as string[], ends: [] as ConversationEnd[], audio: 0 };
  const handlers = {
    onAudio: (b) => void (h.audio += b.length), onAsk: (a) => void h.asks.push(a), onWords: (w) => void h.words.push(w), onStopSound: () => void h.stops++, onEnding: (s) => void h.ending.push(s),
    onTrouble: (e) => void h.trouble.push(e.message), onEnd: (e) => void h.ends.push(e),
  } satisfies Partial<ConversationRequest>;
  return { h, handlers };
}
const HISTORY = [{ who: "person", text: "Hello." }, { who: "voice", text: "Hi." }] as const;

describe("Deepgram's Voice Agent", () => {
  const live = async (more: Partial<ConversationRequest> = {}) => {
    const p = provider({ type: "Welcome", request_id: "r" }, (m, say) => { if (m.type === "Settings") say({ type: "SettingsApplied" }); });
    const { h, handlers } = host();
    const c = openConversation({ model: "deepgram/voice-agent", baseUrl: p.url, apiKey: KEY, ...handlers, ...more });
    await c.ready;
    return { p, h, c, of: (type: string) => p.got.filter((m) => m.type === type) };
  };
  const call = (id: string, request: string) => ({ type: "FunctionCallRequest", functions: [{ id, name: "ask_agent", arguments: JSON.stringify({ request }), client_side: true }] });

  test("it speaks first and is set up then: its three models, one tool, what was said before; the sound goes as bytes", async () => {
    const { p, h, of } = await live({ instructions: "Be brief.", history: HISTORY, voice: "aura-2-thalia-en" });
    expect([p.path, p.headers["authorization"]]).toEqual(["/v1/agent/converse", `Token ${KEY}`]);
    expect(of("Settings")).toMatchObject([{
      audio: { input: { encoding: "linear16", sample_rate: 24_000 }, output: { encoding: "linear16", sample_rate: 24_000, container: "none" } },
      agent: {
        context: { messages: [{ type: "History", role: "user", content: "Hello." }, { type: "History", role: "assistant", content: "Hi." }] }, listen: { provider: { type: "deepgram", model: "flux-general-en" } },
        think: { provider: { type: "open_ai", model: "gpt-5.4-mini" }, prompt: "Be brief.", functions: [{ name: "ask_agent" }] }, speak: { provider: { type: "deepgram", model: "aura-2-thalia-en", version: "v1" } },
      },
    }]);
    await until(() => p.sound.length > 0);
    expect(p.sound[0]).toBeInstanceOf(Uint8Array);
    p.say(pcm(20));
    await until(() => h.audio === 960);
  });

  test("work is handed over with what was said; a quick answer is the call's result, a late one is told once the voice is free, and isn't taken for the person's words", async () => {
    const { p, h, c, of } = await live();
    p.say({ type: "ConversationText", role: "user", content: "Run the tests." });
    p.say(call("f1", "Run the tests."));
    await until(() => h.asks.length === 1);
    expect(h.asks[0]).toEqual({ id: "f1", text: "Run the tests.", since: [{ who: "person", text: "Run the tests." }] });
    const a = c.answer("f1");
    a.say("They ");
    a.say("pass.");
    a.end();
    await until(() => of("FunctionCallResponse").length === 1);
    expect(of("FunctionCallResponse")[0]).toEqual({ type: "FunctionCallResponse", id: "f1", name: "ask_agent", content: "They pass." });

    p.say(call("f2", "Fix it."));
    await until(() => of("FunctionCallResponse").length === 2);
    expect(of("FunctionCallResponse")[1]!.content).toContain("being worked on");
    p.say({ type: "AgentStartedSpeaking" });
    p.say(pcm(200));
    p.say({ type: "ConversationText", role: "assistant", content: "I am on it." });
    await until(() => h.words.some((w) => w.who === "voice"));
    c.note("It is late.");
    const late = c.answer("f2");
    late.say("It is fixed.");
    late.end();
    await Bun.sleep(50);
    expect(of("InjectUserMessage")).toEqual([]);
    p.say({ type: "AgentAudioDone" });
    await until(() => of("InjectUserMessage").length === 1);
    const told = of("InjectUserMessage")[0]!.content as string;
    expect([told.includes("It is late."), told.includes("It is fixed."), told.includes("Fix it.")]).toEqual([true, true, true]);
    const before = h.words.length;
    p.say({ type: "ConversationText", role: "user", content: told });
    p.say({ type: "ConversationText", role: "user", content: "Thanks." });
    await until(() => h.words.length > before);
    expect(h.words.at(-1)).toMatchObject({ who: "person", text: "Thanks.", settled: true });
    expect(h.words.some((w) => w.text.includes("not the person speaking"))).toBe(false);
  });

  test("talked over the player empties; a warning is told; an error is why its connection ends; the minute has its price", async () => {
    const { p, h, c } = await live();
    p.say(pcm(500));
    await until(() => h.audio > 0);
    p.say({ type: "UserStartedSpeaking" });
    await until(() => h.stops === 1);
    p.say({ type: "Warning", code: "SLOW_THINK", description: "secret words" });
    await until(() => h.trouble.length === 1);
    expect(h.trouble[0]).toBe("Deepgram Voice Agent: SLOW_THINK");
    expect(c.spent().costUsd).toBeCloseTo((c.spent().seconds * 4.5) / 3600, 10);
    p.say({ type: "Error", code: "CLIENT_MESSAGE_TIMEOUT", description: "secret words" });
    p.close(1008);
    await until(() => h.ends.length === 1);
    expect([h.ends[0]!.why, h.ends[0]!.error!.message]).toEqual(["cut", "Deepgram Voice Agent ended the conversation (CLIENT_MESSAGE_TIMEOUT)"]);
  });

  test("the same through a host's socket: the host's key goes in, never the placeholder", async () => {
    const p = provider({ type: "Welcome" }, (m, say) => { if (m.type === "Settings") say({ type: "SettingsApplied" }); });
    const keyed = createKeyedSocket({ hosts: [`127.0.0.1:${p.port}`], auth: { mine: { source: { current: async () => ({ value: "the-hosts-dummy", generation: 1 }), newer: async () => null }, placement: { header: "authorization", scheme: "Token" } } } });
    const { handlers } = host();
    const c = runWithProviderSocket(keyedSocketDoor(keyed, "placeholder", "mine"), () => openConversation({ model: "deepgram/voice-agent", baseUrl: p.url, apiKey: "placeholder", ...handlers }));
    await c.ready;
    await until(() => p.sound.length > 0);
    expect([p.headers["authorization"], p.sound[0] instanceof Uint8Array]).toEqual(["Token the-hosts-dummy", true]);
    c.stop();
  });
});

describe("AssemblyAI's Voice Agent", () => {
  const live = async (more: Partial<ConversationRequest> = {}) => {
    const p = provider(undefined, (m, say) => { if (m.type === "session.update") say({ type: "session.ready", session_id: "s" }); if (m.type === "session.end") p.close(1000); });
    const { h, handlers } = host();
    const c = openConversation({ model: "assemblyai/voice-agent", baseUrl: p.url, apiKey: KEY, ...handlers, ...more });
    await c.ready;
    return { p, h, c, of: (type: string) => p.got.filter((m) => m.type === type) };
  };

  test("it is set up with how to be, one tool and the names to hear, and ended in order", async () => {
    const { p, h, c } = await live({ instructions: "Be brief.", terms: ["Yuzu"], voice: "lola" });
    expect([p.path, p.headers["authorization"]]).toEqual(["/v1/ws", `Bearer ${KEY}`]);
    expect(p.got[0]).toMatchObject({ type: "session.update", session: { system_prompt: "Be brief.", tools: [{ type: "function", name: "ask_agent" }], input: { format: { encoding: "audio/pcm" }, keyterms: ["Yuzu"] }, output: { voice: "lola" } } });
    await until(() => p.sound.length > 0);
    expect(typeof (p.sound[0] as Message).audio).toBe("string");
    expect((await c.finish()).why).toBe("finished");
    expect([p.got.at(-1), h.ends.length]).toEqual([{ type: "session.end" }, 1]);
  });

  test("a result waits for the end of what it says; a late answer is the instructions of an answer of its own", async () => {
    const { p, h, c, of } = await live();
    p.say({ type: "transcript.user", text: "Run the tests." });
    p.say({ type: "reply.started", reply_id: "r1" });
    p.say({ type: "tool.call", call_id: "c1", name: "ask_agent", arguments: { request: "Run the tests." } });
    await until(() => h.asks.length === 1);
    expect(h.asks[0]!.since).toEqual([{ who: "person", text: "Run the tests." }]);
    const a = c.answer("c1");
    a.say("They pass.");
    a.end();
    await Bun.sleep(50);
    expect(of("tool.result")).toEqual([]);
    p.say({ type: "reply.done", reply_id: "r1", status: "completed" });
    await until(() => of("tool.result").length === 1);
    expect(of("tool.result")[0]).toEqual({ type: "tool.result", call_id: "c1", result: "{\"answer\":\"They pass.\"}" });
    const own = c.answer();
    own.say("The build is done.");
    own.end();
    await until(() => of("reply.create").length === 1);
    expect(of("reply.create")[0]!.instructions).toContain("The build is done.");
  });

  test("cut off, a result it would throw away is told by itself, and the player empties", async () => {
    const { p, h, c, of } = await live();
    p.say({ type: "reply.started" });
    p.say({ type: "reply.audio", data: b64(400) });
    p.say({ type: "tool.call", call_id: "c1", name: "ask_agent", arguments: { request: "Look it up." } });
    await until(() => h.asks.length === 1);
    const a = c.answer("c1");
    a.say("It is blue.");
    a.end();
    p.say({ type: "input.speech.started" });
    p.say({ type: "reply.done", status: "interrupted" });
    await until(() => h.stops === 1);
    p.say({ type: "transcript.user", text: "Hm." });
    p.say({ type: "input.speech.stopped" });
    p.say({ type: "reply.started" });
    p.say({ type: "reply.done", status: "completed" });
    await until(() => of("reply.create").length === 1);
    expect([of("tool.result"), of("reply.create")[0]!.instructions.includes("It is blue.")]).toEqual([[], true]);
  });
});

describe("Google's Live API on Google Cloud", () => {
  const live = async (more: Partial<ConversationRequest> = {}) => {
    const p = provider(undefined, (m, say) => { if (m.setup !== undefined) say({ setupComplete: {} }); });
    const { h, handlers } = host();
    const c = openConversation({ model: "vertex/gemini-3.8-live", baseUrl: `${p.url}/v1/projects/mine/locations/global`, apiKey: KEY, ...handlers, ...more });
    await c.ready;
    return { p, h, c, results: () => p.got.filter((m) => m.toolResponse !== undefined).map((m) => m.toolResponse.functionResponses[0]) };
  };

  test("the socket is at the host's root and the model is named with the project; what was said before comes after the set-up", async () => {
    const { p } = await live({ instructions: "Be brief.", voice: "Puck", history: HISTORY });
    expect([p.path, p.headers["authorization"]]).toEqual(["/ws/google.cloud.aiplatform.v1.LlmBidiService/BidiGenerateContent", `Bearer ${KEY}`]);
    expect(p.got[0]!.setup).toMatchObject({
      model: "projects/mine/locations/global/publishers/google/models/gemini-3.8-live", generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Puck" } } } },
      systemInstruction: { parts: [{ text: "Be brief." }] }, tools: [{ functionDeclarations: [{ name: "ask_agent" }] }], inputAudioTranscription: {}, outputAudioTranscription: {}, historyConfig: { initialHistoryInClientContent: true },
    });
    await until(() => p.got.length === 2 && p.sound.length > 0);
    expect(p.got[1]).toEqual({ clientContent: { turns: [{ role: "user", parts: [{ text: "Hello." }] }, { role: "model", parts: [{ text: "Hi." }] }], turnComplete: true } });
    expect((p.sound[0] as Message).realtimeInput.audio.mimeType).toBe("audio/pcm;rate=16000");
  });

  test("an address without the project is refused before anything is opened", () => {
    const { handlers } = host();
    expect(() => openConversation({ model: "vertex/gemini-3.8-live", apiKey: KEY, ...handlers })).toThrow("<project>");
    expect(() => openConversation({ model: "vertex/gemini-3.8-live", apiKey: KEY, baseUrl: "https://aiplatform.googleapis.com", ...handlers })).toThrow("<project>");
  });

  test("words in pieces, work, a promise and the late answer; talked over; and its ten minutes", async () => {
    const { p, h, c, results } = await live();
    p.say({ serverContent: { inputTranscription: { text: "Fix " } } });
    p.say({ serverContent: { inputTranscription: { text: "it." } } });
    p.say({ toolCall: { functionCalls: [{ id: "f1", name: "ask_agent", args: { request: "Fix it." } }] } });
    await until(() => h.asks.length === 1);
    expect(h.asks[0]).toEqual({ id: "f1", text: "Fix it.", since: [{ who: "person", text: "Fix it." }] });
    await until(() => results().length === 1);
    expect(results()[0]).toMatchObject({ id: "f1", name: "ask_agent", response: { result: expect.stringContaining("being worked on") } });
    p.say({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm", data: b64(500) } }] }, outputTranscription: { text: "On it" } } });
    await until(() => h.audio > 0);
    p.say({ serverContent: { interrupted: true } });
    await until(() => h.stops === 1);
    expect(h.words.at(-1)).toMatchObject({ who: "voice", text: "On it", settled: true, cut: true });
    p.say({ serverContent: { turnComplete: true } });
    const a = c.answer("f1");
    a.say("Fixed.");
    a.end();
    await until(() => p.got.some((m) => m.realtimeInput?.text?.includes("Fixed.")));
    // What it counts gives no cost while it isn't known whether the counts add up.
    p.say({ usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, candidatesTokensDetails: [{ modality: "AUDIO", tokenCount: 50 }] } });
    p.say({ goAway: { timeLeft: "60s" } });
    await until(() => h.ending.length === 1);
    p.close(1011);
    await until(() => h.ends.length === 1);
    expect([h.ending, h.ends[0]!.why, "costUsd" in h.ends[0]!, "costUsd" in c.spent()]).toEqual([[60], "time", false, false]);
  });
});

describe("Alibaba's Qwen Omni, in the Realtime protocol's older shape", () => {
  const live = async (model: string, more: Partial<ConversationRequest> = {}) => {
    const p = provider({ type: "session.created", session: {} }, (m, say) => { if (m.type === "session.update") say({ type: "session.updated", session: {} }); });
    const { h, handlers } = host();
    const c = openConversation({ model: `alibaba/${model}`, baseUrl: p.url, apiKey: KEY, ...handlers, ...more });
    await c.ready;
    return { p, h, c, of: (type: string) => p.got.filter((m) => m.type === type) };
  };

  test("it is set up after its greeting, with its tool in its own shape and the sound at 16 kHz", async () => {
    const { p } = await live("qwen3.8-omni-flash-realtime", { instructions: "Be brief." });
    expect([p.path, p.headers["authorization"]]).toEqual(["/api-ws/v1/realtime?model=qwen3.8-omni-flash-realtime", `Bearer ${KEY}`]);
    expect(p.got).toHaveLength(1);
    expect(p.got[0]!.session).toMatchObject({ voice: "Tina", input_audio_format: "pcm", output_audio_format: "pcm", instructions: "Be brief.", turn_detection: { type: "semantic_vad" }, input_audio_transcription: { model: "qwen3-asr-flash-realtime" }, tools: [{ type: "function", function: { name: "ask_agent" } }] });
    const from = Date.now();
    await until(() => p.sound.length >= 8);
    const sent = p.sound.reduce((n, m) => n + Buffer.from((m as Message).audio, "base64").length, 0);
    // 32 bytes a millisecond, not the 48 the host gives.
    expect(sent / 32).toBeLessThan(Date.now() - from + 600);
  });

  test("its call waits for the agent's whole answer, however long, and then it is asked to speak", async () => {
    const { p, h, c, of } = await live("qwen3.5-omni-plus-realtime");
    p.say({ type: "conversation.item.input_audio_transcription.completed", item_id: "i1", transcript: "Look it up." });
    p.say({ type: "response.created", response: {} });
    p.say({ type: "response.function_call_arguments.done", call_id: "c1", name: "ask_agent", arguments: "{\"request\":\"Look it up.\"}" });
    p.say({ type: "response.done", response: { status: "completed" } });
    await until(() => h.asks.length === 1);
    expect(h.asks[0]!.since).toEqual([{ who: "person", text: "Look it up." }]);
    const a = c.answer("c1");
    a.say("It is\n\n");
    a.flush();
    await Bun.sleep(1_700);
    expect(of("conversation.item.create")).toEqual([]);
    a.say("blue.");
    a.end();
    await until(() => of("response.create").length === 1);
    expect(of("conversation.item.create").map((m) => m.item)).toEqual([{ type: "function_call_output", call_id: "c1", output: "It is\n\nblue." }]);
  });

  test("nothing else can be given to it: what the agent says by itself, a note and a history are refused, not lost", async () => {
    const { c } = await live("qwen3.8-omni-flash-realtime");
    expect(() => c.answer()).toThrow("only be given an answer to what it asked for");
    expect(() => c.note("x")).toThrow();
    const { handlers } = host();
    expect(() => openConversation({ model: "alibaba/qwen3.8-omni-flash-realtime", apiKey: KEY, history: HISTORY, ...handlers })).toThrow("it takes no history");
  });

  test("its sound and words by their older names; hushed, it is told to stop and the rest isn't played; its tokens are counted", async () => {
    const { p, h, c, of } = await live("qwen3.8-omni-flash-realtime");
    p.say({ type: "response.created", response: {} });
    p.say({ type: "response.audio_transcript.delta", item_id: "v1", delta: "It is " });
    p.say({ type: "response.audio.delta", item_id: "v1", delta: b64(400) });
    await until(() => h.audio === 400 * 48);
    c.hush();
    expect([h.stops, h.words.at(-1)]).toEqual([1, { who: "voice", turn: "v1", text: "It is ", settled: true, cut: true }]);
    p.say({ type: "response.audio.delta", item_id: "v1", delta: b64(100) });
    p.say({ type: "response.done", response: { status: "completed", usage: { input_tokens_details: { text_tokens: 1_000_000, audio_tokens: 1_000_000 }, output_tokens_details: { text_tokens: 1_000_000, audio_tokens: 1_000_000 } } } });
    await until(() => c.spent().costUsd! > 0);
    expect(c.spent().costUsd).toBeCloseTo(3.73, 6);
    expect([h.audio, of("response.cancel").length, of("conversation.item.truncate")]).toEqual([400 * 48, 1, []]);
  });
});

describe("others in the older shape: Qwen Audio, StepFun and Zhipu", () => {
  const live = async (model: string, more: Partial<ConversationRequest> = {}) => {
    const p = provider({ type: "session.created", session: {} }, (m, say) => { if (m.type === "session.update") say({ type: "session.updated", session: {} }); });
    const { h, handlers } = host();
    const c = openConversation({ model, baseUrl: p.url, apiKey: KEY, ...handlers, ...more });
    await c.ready;
    return { p, h, c, of: (type: string) => p.got.filter((m) => m.type === type) };
  };
  const items = (p: { got: Message[] }) => p.got.filter((m) => m.type === "conversation.item.create").map((m) => m.item as Message);

  test("Qwen Audio has the workspace's own address, and can be told what the agent says by itself, as a message", async () => {
    const { handlers } = host();
    expect(() => openConversation({ model: "alibaba/qwen-audio-3.1-realtime-plus", apiKey: KEY, ...handlers })).toThrow("<workspace>");
    const { p, c, of } = await live("alibaba/qwen-audio-3.1-realtime-plus");
    expect([p.path, p.got[0]!.session.turn_detection, p.got[0]!.session.voice]).toEqual(["/api-ws/v1/realtime?model=qwen-audio-3.1-realtime-plus", { type: "smart_turn_v2" }, "longanqian_v3.1"]);
    const a = c.answer();
    a.say("The build is done.");
    a.end();
    await until(() => of("response.create").length === 1);
    expect(items(p)[0]).toMatchObject({ type: "message", role: "user", content: [{ type: "input_text", text: expect.stringContaining("not the person speaking") }] });
  });

  test("StepFun: what was said before, its tool in its own shape, a quick answer as the call's result, and the hour's price", async () => {
    const { p, h, c, of } = await live("stepfun-intl/stepaudio-3-realtime", { instructions: "Be brief.", history: HISTORY });
    expect([p.path, p.headers["authorization"]]).toEqual(["/v1/realtime?model=stepaudio-3-realtime", `Bearer ${KEY}`]);
    expect(p.got[0]!.session).toMatchObject({ modalities: ["text", "audio"], voice: "jingdiannvsheng", input_audio_format: "pcm16", output_audio_format: "pcm16", turn_detection: { type: "server_vad" }, tools: [{ type: "function", function: { name: "ask_agent" } }] });
    await until(() => items(p).length === 2);
    expect(items(p).map((i) => [i.role, i.content[0].type])).toEqual([["user", "input_text"], ["assistant", "text"]]);
    p.say({ type: "response.function_call_arguments.done", call_id: "c1", name: "ask_agent", arguments: "{\"request\":\"Look.\"}" });
    await until(() => h.asks.length === 1);
    const a = c.answer("c1");
    a.say("Seen.");
    a.end();
    await until(() => of("response.create").length === 1);
    expect(items(p).at(-1)).toEqual({ type: "function_call_output", call_id: "c1", output: "Seen." });
    expect(c.spent().costUsd).toBeCloseTo((c.spent().seconds * 7.5) / 3600, 10);
  });

  test("Zhipu: the model in its settings, calls that have no id, a promise and then the answer as a message; its price isn't in dollars", async () => {
    const { p, h, c, of } = await live("zhipu/glm-realtime-air");
    expect([p.path, p.headers["authorization"]]).toEqual(["/api/paas/v4/realtime", `Bearer ${KEY}`]);
    expect(p.got[0]!.session).toMatchObject({ model: "glm-realtime-air", voice: "tongtong", input_audio_format: "pcm24", output_audio_format: "pcm", tools: [{ type: "function", name: "ask_agent" }], beta_fields: { chat_mode: "audio" } });
    p.say({ type: "response.function_call_arguments.done", event_id: "ev1", response_id: "r1", name: "ask_agent", arguments: "{\"request\":\"Look.\"}" });
    await until(() => h.asks.length === 1);
    expect(h.asks[0]!.id).toBe("ev1");
    await until(() => items(p).length === 1);
    expect(items(p)[0]).toEqual({ type: "function_call_output", object: "realtime.item", output: expect.stringContaining("being worked on") });
    p.say({ type: "response.created" });
    p.say({ type: "response.done", response: { status: "completed", usage: { total_tokens: 0 } } });
    const a = c.answer("ev1");
    a.say("Seen.");
    a.end();
    await until(() => of("response.create").length === 2 || items(p).length === 2);
    expect(items(p)[1]).toMatchObject({ role: "system", content: [{ type: "input_text", text: expect.stringContaining("Seen.") }] });
    expect("costUsd" in c.spent()).toBe(false);
  });
});

describe("the Realtime protocol at Azure and Inworld", () => {
  const live = async (model: string, more: Partial<ConversationRequest> = {}) => {
    const p = provider({ type: "session.created", session: {} }, (m, say) => { if (m.type === "session.update") say({ type: "session.updated", session: {} }); });
    const { h, handlers } = host();
    const c = openConversation({ model, baseUrl: p.url, apiKey: KEY, ...handlers, ...more });
    await c.ready;
    return { p, h, c, of: (type: string) => p.got.filter((m) => m.type === type) };
  };

  test("Azure: the account's name for the model, its key's own header, and the person's words only by a model the account has", async () => {
    const { p, c } = await live("azure-openai/gpt-realtime-2.1", { deployment: "my voice", transcriber: "my-words", history: HISTORY });
    expect([p.path, p.headers["api-key"], p.headers["authorization"]]).toEqual(["/openai/v1/realtime?model=my%20voice", KEY, undefined]);
    expect(p.got[0]!.session).toMatchObject({ type: "realtime", tools: [{ name: "ask_agent" }], audio: { input: { turn_detection: { type: "server_vad" }, transcription: { model: "my-words" } } } });
    p.say({ type: "response.done", response: { status: "completed", usage: { input_token_details: { audio_tokens: 1_000_000, text_tokens: 1_000_000, cached_tokens_details: { audio_tokens: 0, text_tokens: 500_000 } }, output_token_details: { audio_tokens: 0, text_tokens: 0 } } } });
    await until(() => c.spent().costUsd! > 0);
    // Cached words have no price of their own there: they count in full.
    expect(c.spent().costUsd).toBeCloseTo(36, 6);
    stop?.();
    const without = await live("azure-openai/gpt-realtime-2.1");
    expect([without.p.path, "transcription" in without.p.got[0]!.session.audio.input]).toEqual(["/openai/v1/realtime?model=gpt-realtime-2.1", false]);
  });

  test("Azure has no address of its own to go to: without the account's it is refused, for a plugin as well", () => {
    const { handlers } = host();
    expect(() => openConversation({ model: "azure-openai/gpt-realtime-2.1", apiKey: KEY, ...handlers })).toThrow("https://<resource>.openai.azure.com");
    expect(() => speechConversationHandlers({ models: ["azure-openai/gpt-realtime-2.1"], auth: "mine", name: "Azure" })).toThrow("address of the account's own");
    expect(typeof speechConversationHandlers({ models: ["azure-openai/gpt-realtime-2.1"], auth: "mine", name: "Azure", baseUrl: "https://mine.openai.azure.com" }).talk.open).toBe("function");
  });

  test("Inworld: a name for the session in the address and the key in its header; it goes on by itself after a result; what it costs isn't known", async () => {
    const { p, h, c, of } = await live("inworld/inworld-tts-2", { eagerness: "low" });
    expect(p.path).toMatch(/^\/api\/v1\/realtime\/session\?key=[0-9a-f-]{36}&protocol=realtime$/);
    expect(p.headers["authorization"]).toBe(`Basic ${KEY}`);
    expect(p.got[0]!.session).toMatchObject({ audio: { input: { turn_detection: { type: "semantic_vad", eagerness: "low" } }, output: { model: "inworld-tts-2" } } });
    p.say({ type: "response.function_call_arguments.done", call_id: "c1", name: "ask_agent", arguments: "{\"request\":\"Look.\"}" });
    await until(() => h.asks.length === 1);
    const a = c.answer("c1");
    a.say("Seen.");
    a.end();
    await until(() => of("conversation.item.create").length === 1);
    expect(of("conversation.item.create")[0]!.item).toEqual({ type: "function_call_output", call_id: "c1", output: "Seen." });
    await Bun.sleep(50);
    expect(of("response.create")).toEqual([]);
    c.stop();
    await until(() => h.ends.length === 1);
    expect("costUsd" in h.ends[0]!).toBe(false);
  });
});

test("listed and not spoken with: the makers whose way in doesn't fit a host's keyed socket, and a model another has replaced", () => {
  const { handlers } = host();
  for (const model of ["qianfan/qianfan-realtime-flex-v1", "volcengine/doubao-seed-realtime-1.0", "bedrock/amazon.nova-2-5-sonic", "meta/muse-realtime-voice-1.0", "google/gemini-4-live"]) expect(() => openConversation({ model, apiKey: KEY, ...handlers })).toThrow("isn't spoken with here");
});
