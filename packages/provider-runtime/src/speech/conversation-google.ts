// Google's Live Interactions (`/v1beta/interactions/live`): a model that talks by itself. JSON messages both ways, sound in base64: 16 kHz to it, 24 kHz back.
//
// It has one tool, `ask_agent`, as the others have. A text it is given in the conversation is a turn it answers, so nothing can be told to it silently: what is
// only for it to know waits and goes along with the next thing it is given.
import type { ConversationAnswer } from "./conversation.ts";
import { ASIDE, ASK_AGENT, AT_ONCE_MS, retell, WORKING } from "./conversation-realtime.ts";
import { CONVERSATION_RATE, isText, Unreadable, word, ws, type Driver, type DriverMaker } from "./conversation-driver.ts";
import { resampler } from "./line.ts";
import { ProviderRequestError } from "../http.ts";

const RATE = 16_000;
const MS = (CONVERSATION_RATE * 2) / 1000;
type Event = Record<string, any>;

export const google: DriverMaker = (m, address, req, told): Driver => {
  const send = (event_type: string, more: Event = {}): void => told.send(JSON.stringify({ event_type, ...more }));
  const to16 = resampler(CONVERSATION_RATE, RATE);
  let answers = 0, leaving = false;

  // What was said, by its transcript.
  const lines = new Map<string, { who: "person" | "voice"; text: string }>();
  let since: { who: "person" | "voice"; text: string }[] = [];
  const settle = (turn: string, cut = false): void => {
    const l = lines.get(turn);
    lines.delete(turn);
    const text = l?.text.trim() ?? "";
    if (l === undefined || text === "") return;
    since.push({ who: l.who, text });
    told.words({ who: l.who, turn, text, settled: true, ...(cut && l.who === "voice" ? { cut: true as const } : {}) });
  };

  // The voice's sound comes faster than it is played.
  const delay = Math.max(0, req.playbackDelayMs ?? 0);
  let playedBy = 0, working = false, muted = false;
  const cutOff = (): void => {
    if (Date.now() < playedBy + delay) told.stopSound();
    playedBy = 0;
    for (const [turn, l] of [...lines]) if (l.who === "voice") settle(turn, true);
  };

  /** What it is to be told, once the voice is free: a text cuts off what it says. */
  const waiting: string[] = [], notes: string[] = [];
  let later: ReturnType<typeof setTimeout> | undefined;
  const tellSoon = (): void => {
    clearTimeout(later);
    if (waiting.length === 0 || working) return;
    const wait = playedBy + delay - Date.now();
    if (wait > 0) { later = setTimeout(tellSoon, wait); return; }
    send("input", { content: [{ type: "text", text: [...notes.splice(0), ...waiting.splice(0)].join("\n\n") }] });
    working = true;
  };

  const calls = new Map<string, { request: string; open: boolean; result(text: string): void }>();
  const handOver = (e: Event): void => {
    if (!isText(e.call_id) || calls.has(e.call_id)) return;
    const id = e.call_id, request: unknown = e.arguments?.request;
    const reply = (is_error: boolean, answer: string): void => send("function_result", { call_id: id, name: String(e.name), is_error, result: { answer } });
    if (e.name !== ASK_AGENT.name || !isText(request) || request.trim() === "") return reply(true, "There is nothing to do in that.");
    const call = {
      request, open: true,
      result(answer: string): void {
        if (!call.open) return;
        call.open = false;
        clearTimeout(timer);
        reply(false, [...notes.splice(0), answer].join("\n\n"));
      },
    };
    calls.set(id, call);
    const timer = setTimeout(() => call.result(WORKING), AT_ONCE_MS);
    const before = since;
    since = [];
    told.ask({ id, text: request, since: before });
  };

  /** What it says it used since the last time, at the catalogue's price. */
  const bill = (u: Event | undefined): void => {
    const t = m.tokens;
    if (t === undefined || u === undefined) return;
    const of = (list: unknown): { audio: number; text: number } => {
      const sum = { audio: 0, text: 0 };
      for (const x of Array.isArray(list) ? list as Event[] : []) if (typeof x.tokens === "number") sum[x.modality === "audio" ? "audio" : "text"] += x.tokens;
      return sum;
    };
    const i = of(u.input_tokens_by_modality), c = of(u.cached_tokens_by_modality), o = of(u.output_tokens_by_modality);
    const thought = typeof u.total_thought_tokens === "number" ? u.total_thought_tokens : 0;
    told.paid((Math.max(0, i.audio - c.audio) * t.audioIn + c.audio * t.audioCached + o.audio * t.audioOut + Math.max(0, i.text - c.text) * t.textIn + c.text * t.textCached + (o.text + thought) * t.textOut) / 1e6);
  };

  const read = (e: Event): void => {
    switch (e.event_type) {
      case "interaction.created": return told.ready();
      case "interaction.status_update":
        if (e.status === "in_progress") working = true;
        if (e.status === "idle") { working = muted = false; tellSoon(); }
        if (e.status === "failed") told.trouble("failed");
        return;
      case "output.audio.append": {
        if (muted || !isText(e.data)) return;
        const samples = new Uint8Array(Buffer.from(e.data, "base64"));
        playedBy = Math.max(Date.now(), playedBy) + samples.length / MS;
        return told.sound(samples);
      }
      case "output.interrupted": return cutOff();
      case "output.transcript.start":
        lines.set(String(e.transcript_id), { who: e.source === "user" ? "person" : "voice", text: "" });
        return;
      case "output.transcript.delta": {
        const turn = String(e.transcript_id), l = lines.get(turn);
        // One marked `interim` is a guess that a later one replaces.
        if (l === undefined || !isText(e.text) || e.transcription_type === "interim") return;
        l.text += e.text;
        if (l.text.trim() !== "") told.words({ who: l.who, turn, text: l.text, settled: false });
        return;
      }
      case "output.transcript.stop": return settle(String(e.transcript_id));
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
    answer(ask): ConversationAnswer {
      const call = ask === undefined ? undefined : calls.get(ask);
      if (ask !== undefined && call === undefined) throw new ProviderRequestError({ code: "capability", message: `no work was asked for as "${ask}"`, retryable: false });
      let text = "", over = false;
      const go = (all: boolean): void => {
        if (call?.open === true) {
          if (all && over && text.trim() !== "") { call.result(text.trim()); text = ""; }
          if (!over) return;
        }
        const at = all ? text.length : text.lastIndexOf("\n\n") + 1;
        const part = text.slice(0, at).trim();
        text = text.slice(at);
        if (part === "") return;
        waiting.push(retell(part, call?.request));
        tellSoon();
      };
      return {
        id: `a${++answers}`,
        say(more) { if (!over) { text += more; go(false); } },
        flush() { if (!over) go(true); },
        end() { if (!over) { over = true; go(true); } },
        drop() { over = true; call?.result("It was called off."); },
      };
    },
    note: (text) => void notes.push(`${ASIDE}For you to know, and not to say unless it matters: ${text}`),
    // It has no word for stopping what it says: the rest of it isn't played.
    hush() { if (working) muted = true; cutOff(); },
    bye: JSON.stringify({ event_type: "interaction.complete" }),
    closed: () => (leaving ? { why: "time" } : undefined),
    end() {
      clearTimeout(later);
      for (const c of calls.values()) c.open = false;
      for (const turn of [...lines.keys()]) settle(turn, playedBy + delay > Date.now());
    },
  };
};
