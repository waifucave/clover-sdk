// Google's Live API on Google Cloud (`BidiGenerateContent`): a model that talks by itself. JSON messages both ways, sound in base64: 16 kHz to it, 24 kHz back.
//
// The address a host gives names its project and location (`https://aiplatform.googleapis.com/v1/projects/<project>/locations/global`): the socket is at the
// host's root, and the model is named with them. What is sent as the key is a sign-in's token.
import { ASK_AGENT } from "./conversation-realtime.ts";
import { bearer, CONVERSATION_RATE, isText, Unreadable, word, ws, type Driver, type DriverMaker } from "./conversation-driver.ts";
import { talker } from "./conversation-talker.ts";
import { resampler } from "./line.ts";
import { ProviderRequestError } from "../http.ts";

const RATE = 16_000;
type Event = Record<string, any>;

export const bidi: DriverMaker = (m, address, req, told): Driver => {
  const place = /^(https?:\/\/[^/]+)\/v1\/(projects\/[^/]+\/locations\/[^/]+)$/.exec(address);
  if (place === null) throw new ProviderRequestError({ code: "capability", message: `${m.displayName} has an address of the account's own: ${m.ownAddress}`, retryable: false });
  const send = (more: Event): void => told.send(JSON.stringify(more));
  const to16 = resampler(CONVERSATION_RATE, RATE);
  const reply = (id: string, name: string, response: Event): void => send({ toolResponse: { functionResponses: [{ id, name, response }] } });
  const t = talker(req, told, { say: (text) => send({ realtimeInput: { text } }), result: (id, answer) => reply(id, ASK_AGENT.name, { result: answer }) });
  let turns = 0, leaving = false;
  /** The turn each of them is in. */
  const turn: { person?: string; voice?: string } = {};
  const more = (who: "person" | "voice", text: unknown): void => { if (isText(text) && text !== "") t.more(who, (turn[who] ??= `${who}-${++turns}`), text); };
  const close = (who: "person" | "voice", cut = false): void => { const id = turn[who]; delete turn[who]; if (id !== undefined) t.settle(id, cut); };

  const handOver = (f: Event): void => {
    if (!isText(f.id) || t.known(f.id)) return;
    const request: unknown = f.args?.request;
    if (f.name !== ASK_AGENT.name || !isText(request) || request.trim() === "") return reply(f.id, String(f.name), { error: "There is nothing to do in that." });
    close("person");
    t.handOver(f.id, request);
  };

  const content = (c: Event): void => {
    more("person", c.inputTranscription?.text);
    for (const p of Array.isArray(c.modelTurn?.parts) ? c.modelTurn.parts as Event[] : []) {
      if (!isText(p?.inlineData?.data)) continue;
      close("person");
      t.working(true);
      t.sound(new Uint8Array(Buffer.from(p.inlineData.data, "base64")));
    }
    more("voice", c.outputTranscription?.text);
    if (c.interrupted === true) { close("voice", true); t.cutOff(); t.working(false); }
    if (c.turnComplete === true) { close("person"); close("voice"); t.working(false); }
  };

  const history = (req.history ?? []).filter((h) => h.text.trim() !== "").map((h) => ({ role: h.who === "person" ? "user" : "model", parts: [{ text: h.text }] }));
  const voice = req.voice ?? m.defaultVoice;
  return {
    url: `${ws(place[1]!)}/ws/google.cloud.aiplatform.v1.LlmBidiService/BidiGenerateContent`, headers: bearer(req.apiKey), bytes: false,
    first: JSON.stringify({
      setup: {
        model: `${place[2]}/publishers/google/models/${m.upstreamId}`,
        generationConfig: { responseModalities: ["AUDIO"], ...(voice !== undefined ? { speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } } : {}) },
        ...(req.instructions !== undefined ? { systemInstruction: { parts: [{ text: req.instructions }] } } : {}),
        tools: [{ functionDeclarations: [{ name: ASK_AGENT.name, description: ASK_AGENT.description, parameters: ASK_AGENT.parameters }] }],
        inputAudioTranscription: {}, outputAudioTranscription: {}, ...(history.length > 0 ? { historyConfig: { initialHistoryInClientContent: true } } : {}),
      },
    }),
    sound: (s) => JSON.stringify({ realtimeInput: { audio: { data: Buffer.from(to16(s)).toString("base64"), mimeType: `audio/pcm;rate=${RATE}` } } }),
    frame(f) {
      let e: Event;
      try { e = JSON.parse(typeof f === "string" ? f : new TextDecoder().decode(f)) as Event; } catch { throw new Unreadable(); }
      if (typeof e !== "object" || e === null) return;
      if (e.setupComplete !== undefined) {
        if (history.length > 0) told.now(JSON.stringify({ clientContent: { turns: history, turnComplete: true } }));
        told.ready();
      }
      if (e.serverContent !== undefined) content(e.serverContent as Event);
      for (const c of Array.isArray(e.toolCall?.functionCalls) ? e.toolCall.functionCalls as Event[] : []) handOver(c);
      if (e.goAway !== undefined) { leaving = true; const s = parseFloat(String(e.goAway?.timeLeft)); if (s > 0) told.ending(Math.floor(s)); }
      if (e.error !== undefined) told.trouble(word(e.error?.status ?? e.error?.code));
    },
    answer: (ask) => t.answer(ask),
    note: (text) => t.note(text),
    hush: () => t.hush(),
    closed: () => (leaving ? { why: "time" } : undefined),
    end: () => t.end(),
  };
};
