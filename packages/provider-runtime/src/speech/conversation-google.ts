// Google's Live Interactions (`/v1beta/interactions/live`): a model that talks by itself. JSON messages both ways, sound in base64: 16 kHz to it, 24 kHz back.
//
// It has one tool, `ask_agent`, as the others have. A text it is given in the conversation is a turn it answers, so nothing can be told to it silently: what is
// only for it to know waits and goes along with the next thing it is given.
import { ASK_AGENT } from "./conversation-realtime.ts";
import { CONVERSATION_RATE, isText, Unreadable, word, ws, type Driver, type DriverMaker } from "./conversation-driver.ts";
import { talker } from "./conversation-talker.ts";
import { resampler } from "./line.ts";

const RATE = 16_000;
type Event = Record<string, any>;

export const google: DriverMaker = (m, address, req, told): Driver => {
  const send = (event_type: string, more: Event = {}): void => told.send(JSON.stringify({ event_type, ...more }));
  const to16 = resampler(CONVERSATION_RATE, RATE);
  let leaving = false;
  const reply = (call_id: string, is_error: boolean, answer: string): void => send("function_result", { call_id, name: names.get(call_id) ?? ASK_AGENT.name, is_error, result: { answer } });
  const names = new Map<string, string>(), who = new Map<string, "person" | "voice">();
  const t = talker(req, told, { say: (text) => send("input", { content: [{ type: "text", text }] }), result: (id, answer) => reply(id, false, answer) });

  const handOver = (e: Event): void => {
    if (!isText(e.call_id) || t.known(e.call_id)) return;
    const request: unknown = e.arguments?.request;
    names.set(e.call_id, String(e.name));
    if (e.name !== ASK_AGENT.name || !isText(request) || request.trim() === "") return reply(e.call_id, true, "There is nothing to do in that.");
    t.handOver(e.call_id, request);
  };

  /** What it says it used since the last time ("incremental per-turn token usage deltas", its guide), at the catalogue's price. */
  const bill = (u: Event | undefined): void => {
    const price = m.tokens;
    if (price === undefined || u === undefined) return;
    const of = (list: unknown): { audio: number; text: number } => {
      const sum = { audio: 0, text: 0 };
      for (const x of Array.isArray(list) ? list as Event[] : []) if (typeof x.tokens === "number") sum[x.modality === "audio" ? "audio" : "text"] += x.tokens;
      return sum;
    };
    const i = of(u.input_tokens_by_modality), c = of(u.cached_tokens_by_modality), o = of(u.output_tokens_by_modality);
    const thought = typeof u.total_thought_tokens === "number" ? u.total_thought_tokens : 0;
    // A report that counts nothing says nothing of the cost.
    if (i.audio + i.text + o.audio + o.text + thought === 0) return;
    told.paid((Math.max(0, i.audio - c.audio) * price.audioIn + c.audio * (price.audioCached ?? price.audioIn) + o.audio * price.audioOut + Math.max(0, i.text - c.text) * price.textIn + c.text * (price.textCached ?? price.textIn) + (o.text + thought) * price.textOut) / 1e6);
  };

  const read = (e: Event): void => {
    switch (e.event_type) {
      case "interaction.created": return told.ready();
      case "interaction.status_update":
        if (e.status === "in_progress") t.working(true);
        if (e.status === "idle") t.working(false);
        if (e.status === "failed") told.trouble("failed");
        return;
      case "output.audio.append": return isText(e.data) ? t.sound(new Uint8Array(Buffer.from(e.data, "base64"))) : undefined;
      case "output.interrupted": return t.cutOff();
      case "output.transcript.start": return void who.set(String(e.transcript_id), e.source === "user" ? "person" : "voice");
      case "output.transcript.delta": {
        const turn = String(e.transcript_id), w = who.get(turn);
        // One marked `interim` is a guess that a later one replaces.
        if (w === undefined || !isText(e.text) || e.transcription_type === "interim") return;
        return t.more(w, turn, e.text);
      }
      case "output.transcript.stop": who.delete(String(e.transcript_id)); return t.settle(String(e.transcript_id));
      case "function_call": return handOver(e);
      case "usage_update": return bill((e.usage ?? e) as Event);
      // Its server is about to restart, or the connection is an hour old: it closes cleanly next.
      case "interaction.requires_reconnection": leaving = true; return;
      case "interaction.completed": case "interaction.cancelled": return told.over("finished");
      case "error": return told.trouble(word(e.error?.code));
      default: return;
    }
  };

  const history = (req.history ?? []).filter((h) => h.text.trim() !== "").map((h) => ({ type: h.who === "person" ? "user_input" : "model_output", content: [{ type: "text", text: h.text }] }));
  return {
    url: `${ws(address)}/v1beta/interactions/live`, headers: req.apiKey === undefined ? {} : { "x-goog-api-key": req.apiKey }, bytes: false,
    first: JSON.stringify({
      event_type: "interaction.create", model: m.upstreamId, store: false, ...(req.instructions !== undefined ? { system_instruction: req.instructions } : {}), tools: [ASK_AGENT],
      generation_config: { speech_config: [{ voice: req.voice ?? m.defaultVoice, ...(req.language !== undefined ? { language: req.language } : {}) }], audio_config: { input_stream: `audio/pcm;rate=${RATE}`, vad_mode: "auto" } },
      ...(history.length > 0 ? { input: history, input_mode: "silent" } : {}),
    }),
    sound: (s) => JSON.stringify({ event_type: "input.audio.append", data: Buffer.from(to16(s)).toString("base64") }),
    frame(f) {
      let e: Event;
      try { e = JSON.parse(typeof f === "string" ? f : new TextDecoder().decode(f)) as Event; } catch { throw new Unreadable(); }
      if (typeof e === "object" && e !== null) read(e);
    },
    answer: (ask) => t.answer(ask),
    note: (text) => t.note(text),
    hush: () => t.hush(),
    bye: JSON.stringify({ event_type: "interaction.complete" }),
    closed: () => (leaving ? { why: "time" } : undefined),
    end: () => t.end(),
  };
};
