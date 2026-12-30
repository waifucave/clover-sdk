// The OpenAI Realtime protocol (`/v1/realtime`), which xAI, Fish Audio, Azure, Inworld, Alibaba, StepFun and Zhipu speak as well: a model that talks by itself. JSON messages both ways, sound in base64.
//
// It is given one tool, `ask_agent`, and nothing else: what the agent may do stays with the agent. The work asked for may take minutes, and none of them waits that
// long for a tool's result (Fish Audio 120 seconds), so the call is answered at once with "it is being worked on", unless the answer is there within a moment, and
// the agent's answer follows as a message of its own, once the voice is free.
import { randomUUID } from "node:crypto";
import { speechPriceAt, SPEECH_MODELS, type ConversationModelDescriptor } from "@waifucave/clover-provider-catalog";
import type { ConversationAnswer } from "./conversation.ts";
import { bearer, CONVERSATION_RATE, isText, Unreadable, word, ws, type Driver, type DriverMaker } from "./conversation-driver.ts";
import { resampler } from "./line.ts";
import { ProviderRequestError } from "../http.ts";

/** An answer that is there this soon is the tool's result itself. */
export const AT_ONCE_MS = 1_500;
/** No answer this long after the person was quiet: what they said was none. */
const NO_ANSWER_MS = 2_000;
const MS = (CONVERSATION_RATE * 2) / 1000;
export const ASK_AGENT = {
  type: "function", name: "ask_agent",
  description: "Hands a request to the person's own agent, which can look things up, use tools and do work on their computers. Use it for whatever needs that, and never make up what it would find. Its answer comes later as a message: say in a few words that it is being worked on, and go on talking meanwhile.",
  parameters: { type: "object", properties: { request: { type: "string", description: "What is wanted, whole in itself, in the person's own language, with every detail they gave." } }, required: ["request"] },
};
export const WORKING = "It is being worked on. The answer comes later, as a message.";
/** What isn't said by the person comes to it as a message, and says so. */
export const ASIDE = "(This is not the person speaking.) ";

/** What the agent answered, for the model to tell in its own words. */
export const retell = (part: string, request: string | undefined): string =>
  `${ASIDE}${request === undefined ? "The person's agent says of its own accord" : `The agent's answer to "${request}"`}: ${part}\nTell the person now, in your own words.`;

type Event = Record<string, any>;

interface Kind {
  /** What its settings look like. */
  session(m: ConversationModelDescriptor, req: Parameters<DriverMaker>[2]): Record<string, unknown>;
  /** Who a message that isn't the person's comes from. */
  aside: "system" | "user";
  /** It has to be told how much of its sound was played before it was cut off. Fish Audio reckons that itself. */
  truncates: boolean;
  /** After a tool's result it goes on by itself. */
  goesOn: boolean;
  /** The person's sound at 16 kHz. */
  at16?: true;
  /** It wants to speak first: its settings go out after its greeting. */
  waits?: true;
  /** What the voice said before is `text`, not `output_text`. */
  plainText?: true;
  /** Its calls have no id: a result says only that it is one. */
  namelessCalls?: true;
  /** What comes after the address; `/v1/realtime?model=` when absent. */
  path?(name: string): string;
  /** The key's header; a bearer when absent. */
  key?(k: string): Record<string, string>;
}

const PCM = { type: "audio/pcm", rate: CONVERSATION_RATE };
const base = (language: string | undefined): string | undefined => language?.toLowerCase().split("-")[0];
const NESTED = { type: "function", function: { name: ASK_AGENT.name, description: ASK_AGENT.description, parameters: ASK_AGENT.parameters } };
const OLDER = { truncates: false, goesOn: false, waits: true, plainText: true } as const;
const older = (m: ConversationModelDescriptor, req: Parameters<DriverMaker>[2], format: string): Record<string, unknown> => ({
  modalities: ["text", "audio"], voice: req.voice ?? m.defaultVoice, input_audio_format: format, output_audio_format: format, ...(req.instructions !== undefined ? { instructions: req.instructions } : {}),
});
const KINDS: Record<string, Kind> = {
  openai: {
    aside: "system", truncates: true, goesOn: false,
    session: (m, req) => ({
      type: "realtime", output_modalities: ["audio"], tools: [ASK_AGENT], tool_choice: "auto", ...(req.instructions !== undefined ? { instructions: req.instructions } : {}),
      audio: {
        // `gpt-live-transcribe` would turn the finding of turns off.
        input: { format: PCM, turn_detection: { type: "semantic_vad", ...(req.eagerness !== undefined ? { eagerness: req.eagerness } : {}) }, transcription: { model: "gpt-transcribe", ...(req.language !== undefined ? { languages: [base(req.language)] } : {}) } },
        output: { format: PCM, voice: req.voice ?? m.defaultVoice },
      },
    }),
  },
  // The same models under the account's own names. Its guide shows this way of finding turns; whoever writes the person's words down is another of its models.
  "azure-openai": {
    aside: "system", truncates: true, goesOn: false, path: (name) => `/openai/v1/realtime?model=${encodeURIComponent(name)}`, key: (k) => ({ "api-key": k }),
    session: (_m, req) => ({
      type: "realtime", output_modalities: ["audio"], tools: [ASK_AGENT], tool_choice: "auto", ...(req.instructions !== undefined ? { instructions: req.instructions } : {}),
      audio: {
        input: { format: PCM, turn_detection: { type: "server_vad" }, ...(req.transcriber !== undefined ? { transcription: { model: req.transcriber } } : {}) },
        output: { format: PCM, ...(req.voice !== undefined ? { voice: req.voice } : {}) },
      },
    }),
  },
  // Three that keep the older shape. Qwen Omni takes a tool's result and no other item (`onlyAsked`), so a call waits there for the agent's whole answer.
  alibaba: {
    ...OLDER, aside: "user", at16: true, path: (name) => `/api-ws/v1/realtime?model=${encodeURIComponent(name)}`,
    session: (m, req) => ({
      ...older(m, req, "pcm"), tools: [NESTED],
      // Both by what the words mean, not by silence alone.
      ...(m.onlyAsked === true ? { turn_detection: { type: "semantic_vad" }, input_audio_transcription: { model: "qwen3-asr-flash-realtime" } } : { turn_detection: { type: "smart_turn_v2" } }),
    }),
  },
  "stepfun-intl": { ...OLDER, aside: "system", session: (m, req) => ({ ...older(m, req, "pcm16"), tools: [NESTED], turn_detection: { type: "server_vad" } }) },
  zhipu: {
    ...OLDER, aside: "system", namelessCalls: true, path: () => "/api/paas/v4/realtime",
    session: (m, req) => ({
      ...older(m, req, "pcm24"), output_audio_format: "pcm", model: m.upstreamId, tools: [ASK_AGENT], turn_detection: { type: "server_vad", create_response: true, interrupt_response: true }, beta_fields: { chat_mode: "audio", tts_source: "e2e" },
    }),
  },
  // `key` in its address names the session, and is no secret. Which language model thinks is left to it.
  inworld: {
    aside: "system", truncates: false, goesOn: true, path: () => `/api/v1/realtime/session?key=${randomUUID()}&protocol=realtime`, key: (k) => ({ authorization: `Basic ${k}` }),
    session: (m, req) => ({
      type: "realtime", output_modalities: ["audio"], tools: [ASK_AGENT], tool_choice: "auto", ...(req.instructions !== undefined ? { instructions: req.instructions } : {}),
      audio: {
        input: { format: PCM, transcription: { model: "inworld/inworld-stt-1" }, turn_detection: { type: "semantic_vad", ...(req.eagerness !== undefined ? { eagerness: req.eagerness } : {}), create_response: true, interrupt_response: true } },
        output: { format: PCM, model: m.upstreamId, ...(req.voice !== undefined ? { voice: req.voice } : {}) },
      },
    }),
  },
  xai: {
    aside: "user", truncates: true, goesOn: false,
    session: (m, req) => ({
      voice: req.voice ?? m.defaultVoice, turn_detection: { type: "server_vad" }, tools: [ASK_AGENT], ...(req.instructions !== undefined ? { instructions: req.instructions } : {}),
      audio: {
        input: { format: PCM, ...(req.language !== undefined || req.terms !== undefined ? { transcription: { ...(req.language !== undefined ? { language_hint: req.language } : {}), ...(req.terms !== undefined ? { keyterms: [...req.terms] } : {}) } } : {}) },
        output: { format: PCM },
      },
    }),
  },
  "fish-audio": {
    aside: "system", truncates: false, goesOn: true,
    session: (_m, req) => ({
      type: "realtime", output_modalities: ["audio"], tools: [ASK_AGENT], tool_choice: "auto", ...(req.instructions !== undefined ? { instructions: req.instructions } : {}),
      audio: {
        input: { format: PCM, turn_detection: { type: "semantic_vad", eagerness: req.eagerness ?? "auto" }, transcription: { ...(req.language !== undefined ? { language: base(req.language) } : {}) } },
        output: { format: PCM, ...(req.voice !== undefined ? { voice: req.voice } : {}) },
      },
      ...(req.language !== undefined ? { fish: { language: req.language } } : {}),
    }),
  },
};

export const realtime: DriverMaker = (m, address, req, told): Driver => {
  const kind = KINDS[m.provider]!;
  let events = 0, answers = 0;
  const send = (type: string, more: Event = {}): void => told.send(JSON.stringify({ type, event_id: `e${++events}`, ...more }));
  const message = (role: string, text: string): void => {
    send("conversation.item.create", { item: { type: "message", role, content: [{ type: role !== "assistant" ? "input_text" : kind.plainText === true ? "text" : "output_text", text }] } });
    if (m.perTextUsd !== undefined) told.paid(m.perTextUsd);
  };

  // What was said, for the next ask.
  type Said = { who: "person" | "voice"; text: string };
  let since: Said[] = [];
  const voice = { turn: "", text: "" };
  /** Its words are whole before its sound is played: they are settled when that is. */
  let played: ReturnType<typeof setTimeout> | undefined;
  const person = new Map<string, string>();
  const settleVoice = (text: string, cut: boolean): void => {
    const { turn } = voice;
    clearTimeout(played);
    if (turn === "") return;
    Object.assign(voice, { turn: "", text: "" });
    if (text.trim() !== "") since.push({ who: "voice", text: text.trim() });
    told.words({ who: "voice", turn, text, settled: true, ...(cut ? { cut: true as const } : {}) });
  };

  // The voice's sound comes faster than it is played: where the player is, is reckoned.
  let playing: { item: string; from: number; ms: number } | undefined, playedBy = 0;
  const cutItems = new Set<string>();
  const delay = Math.max(0, req.playbackDelayMs ?? 0);
  let answering = false, asked = false, wanted = false, personSpeaks = false;
  let later: ReturnType<typeof setTimeout> | undefined;

  /** Has it speak about what it was given, once nobody speaks. */
  const speakSoon = (): void => {
    clearTimeout(later);
    if (!wanted || answering || asked || personSpeaks) return;
    const wait = playedBy + delay - Date.now();
    if (wait > 0) { later = setTimeout(speakSoon, wait); return; }
    wanted = false;
    asked = true;
    send("response.create");
  };
  const want = (): void => { wanted = true; speakSoon(); };

  /** The voice is cut off: the player empties, and a model that doesn't know is told how much of it was played. */
  const cutOff = (): void => {
    const now = Date.now(), p = playing;
    if (p === undefined || now >= playedBy + delay) return;
    told.stopSound();
    cutItems.add(p.item);
    if (kind.truncates) send("conversation.item.truncate", { item_id: p.item, content_index: 0, audio_end_ms: Math.floor(Math.min(p.ms, Math.max(0, now - delay - p.from))) });
    playing = undefined;
    playedBy = now - delay;
    settleVoice(voice.text, true);
  };

  const sound = (e: Event): void => {
    if (!isText(e.delta) || cutItems.has(String(e.item_id))) return;
    const samples = new Uint8Array(Buffer.from(e.delta, "base64")), now = Date.now(), item = String(e.item_id);
    if (playing?.item !== item) playing = { item, from: Math.max(now, playedBy), ms: 0 };
    playing.ms += samples.length / MS;
    playedBy = Math.max(now, playedBy) + samples.length / MS;
    told.sound(samples);
  };

  /** Work asked for, until its call has a result. */
  const calls = new Map<string, { request: string; result(text: string): void; open: boolean }>();
  const handOver = (e: Event): void => {
    const id: unknown = kind.namelessCalls === true ? e.call_id ?? e.event_id : e.call_id;
    if (!isText(id) || calls.has(id)) return;
    let request: unknown;
    // A call that was cut off has half a text.
    try { request = (JSON.parse(String(e.arguments)) as { request?: unknown }).request; } catch { return; }
    if (!isText(request) || request.trim() === "") return;
    const call = {
      request, open: true,
      result(output: string): void {
        if (!call.open) return;
        call.open = false;
        clearTimeout(timer);
        send("conversation.item.create", { item: { type: "function_call_output", ...(kind.namelessCalls === true ? { object: "realtime.item" } : { call_id: id }), output } });
        // It speaks once each of its calls has a result.
        if (!kind.goesOn && ![...calls.values()].some((c) => c.open)) want();
      },
    };
    calls.set(id, call);
    const timer = m.onlyAsked === true ? undefined : setTimeout(() => call.result(WORKING), AT_ONCE_MS);
    const before = since;
    since = [];
    told.ask({ id, text: request, since: before });
  };

  const bill = (r: Event): void => {
    const t = m.tokens, u = r.usage as Event | undefined;
    if (t === undefined || u === undefined) return;
    const n = (v: unknown): number => (typeof v === "number" ? v : 0);
    // Alibaba writes both with one more s.
    const i = (u.input_token_details ?? u.input_tokens_details ?? {}) as Event, o = (u.output_token_details ?? u.output_tokens_details ?? {}) as Event, c = (i.cached_tokens_details ?? {}) as Event;
    const [audioCached, textCached] = [n(c.audio_tokens), n(c.text_tokens)];
    told.paid(((n(i.audio_tokens) - audioCached) * t.audioIn + audioCached * (t.audioCached ?? t.audioIn) + n(o.audio_tokens) * t.audioOut
      + (n(i.text_tokens) - textCached) * t.textIn + textCached * (t.textCached ?? t.textIn) + n(o.text_tokens) * t.textOut) / 1e6);
  };
  /** Writing the person's words down is billed beside it. */
  const billWords = (u: Event | undefined): void => {
    if (m.provider !== "openai" || m.tokens === undefined || u === undefined) return;
    const by = SPEECH_MODELS.find((s) => s.id === "openai/gpt-transcribe")!.recording!.price;
    const seconds = typeof u.seconds === "number" ? u.seconds : Number(u.input_token_details?.audio_tokens ?? 0) / 10;
    told.paid((seconds / 3600) * speechPriceAt(by, new Date()));
  };

  let expires: number | undefined;
  const warnings: ReturnType<typeof setTimeout>[] = [];
  const started = (e: Event): void => {
    const at = e.session?.expires_at;
    if (typeof at !== "number" || expires !== undefined) return;
    expires = at * 1000;
    for (const s of [120, 30]) { const wait = expires - s * 1000 - Date.now(); if (wait > 0 && wait < 2 ** 31) warnings.push(setTimeout(() => told.ending(s), wait)); }
  };

  const read = (e: Event): void => {
    switch (e.type) {
      case "session.created": if (kind.waits === true) told.now(first); return started(e);
      case "session.updated": started(e); return told.ready();
      case "input_audio_buffer.speech_started":
        personSpeaks = true;
        return cutOff();
      case "input_audio_buffer.speech_stopped":
        personSpeaks = false;
        // It answers by itself now, and what waits to be said goes with that. A noise gets no answer: then it is said after a moment.
        clearTimeout(later);
        if (wanted) later = setTimeout(speakSoon, NO_ANSWER_MS);
        return;
      case "conversation.item.input_audio_transcription.delta": case "conversation.item.input_audio_transcription.updated": {
        const id = String(e.item_id), text = isText(e.transcript) ? e.transcript : (person.get(id) ?? "") + (isText(e.delta) ? e.delta : "");
        if (text === "" || text === person.get(id)) return;
        person.set(id, text);
        return told.words({ who: "person", turn: id, text, settled: false });
      }
      case "conversation.item.input_audio_transcription.completed": {
        const text = isText(e.transcript) ? e.transcript.trim() : "";
        const shown = person.delete(String(e.item_id));
        billWords(e.usage as Event | undefined);
        if (text !== "") since.push({ who: "person", text });
        if (text !== "" || shown) told.words({ who: "person", turn: String(e.item_id), text, settled: true });
        return;
      }
      case "response.created":
        answering = true;
        asked = personSpeaks = false;
        // Whatever it was given before is before its eyes in this one.
        wanted = false;
        return;
      case "response.output_audio.delta": case "response.audio.delta": return sound(e);
      case "response.output_audio_transcript.delta": case "response.audio_transcript.delta": {
        const id = String(e.item_id);
        if (!isText(e.delta) || cutItems.has(id)) return;
        if (voice.turn !== id) { settleVoice(voice.text, false); voice.turn = id; }
        voice.text += e.delta;
        return told.words({ who: "voice", turn: id, text: voice.text, settled: false });
      }
      case "response.output_audio_transcript.done": case "response.audio_transcript.done":
        if (voice.turn !== String(e.item_id)) return;
        if (isText(e.transcript)) voice.text = e.transcript;
        clearTimeout(played);
        played = setTimeout(() => settleVoice(voice.text, false), Math.max(0, playedBy + delay - Date.now()));
        return;
      case "response.function_call_arguments.done": return handOver(e);
      case "response.done": {
        const r = (e.response ?? {}) as Event;
        answering = asked = false;
        bill(r);
        if (r.status === "failed") told.trouble(word(r.status_details?.error?.code ?? "response_failed"));
        return speakSoon();
      }
      case "error": {
        const code = word(e.error?.code ?? e.error?.type);
        if (code === "conversation_already_has_active_response") { asked = false; answering = wanted = true; return; }
        // There was nothing left to stop.
        if (code === "response_cancel_not_active") return;
        asked = false;
        return told.trouble(code);
      }
      default: return;
    }
  };

  for (const h of req.history ?? []) if (h.text.trim() !== "") message(h.who === "person" ? "user" : "assistant", h.text);

  const first = JSON.stringify({ type: "session.update", event_id: "start", session: kind.session(m, req) });
  const to16 = resampler(CONVERSATION_RATE, 16_000);
  return {
    url: `${ws(address)}${kind.path?.(req.deployment ?? m.upstreamId) ?? `/v1/realtime?model=${encodeURIComponent(m.upstreamId)}`}`, headers: req.apiKey !== undefined && kind.key !== undefined ? kind.key(req.apiKey) : bearer(req.apiKey), bytes: false,
    ...(kind.waits === true ? {} : { first }),
    sound(given) {
      const s = kind.at16 === true ? to16(given) : given;
      return JSON.stringify({ type: "input_audio_buffer.append", audio: Buffer.from(s.buffer, s.byteOffset, s.byteLength).toString("base64") });
    },
    frame(f) {
      let e: Event;
      try { e = JSON.parse(typeof f === "string" ? f : new TextDecoder().decode(f)) as Event; } catch { throw new Unreadable(); }
      if (typeof e === "object" && e !== null) read(e);
    },
    answer(ask): ConversationAnswer {
      const call = ask === undefined ? undefined : calls.get(ask);
      if (ask !== undefined && call === undefined) throw new ProviderRequestError({ code: "capability", message: `no work was asked for as "${ask}"`, retryable: false });
      if (call === undefined && m.onlyAsked === true) throw new ProviderRequestError({ code: "capability", message: `${m.displayName} can only be given an answer to what it asked for`, retryable: false });
      let text = "", over = false;
      const go = (all: boolean): void => {
        // While the call still waits for its result, only a whole answer will do for it.
        if (call?.open === true) {
          if (all && over && text.trim() !== "") { call.result(text.trim()); text = ""; }
          if (!over) return;
        }
        const at = all ? text.length : text.lastIndexOf("\n\n") + 1;
        const part = text.slice(0, at).trim();
        text = text.slice(at);
        if (part === "") return;
        if (m.onlyAsked === true) return told.trouble("it takes one answer to each ask");
        message(kind.aside, retell(part, call?.request));
        want();
      };
      return {
        id: `a${++answers}`,
        say(more) { if (!over) { text += more; go(false); } },
        flush() { if (!over) go(true); },
        end() { if (!over) { over = true; go(true); } },
        drop() { over = true; call?.result("It was called off."); },
      };
    },
    ...(m.onlyAsked === true ? {} : { note: (text: string) => message(kind.aside, `${ASIDE}For you to know, and not to say unless it matters: ${text}`) }),
    hush() {
      wanted = false;
      if (answering) send("response.cancel");
      cutOff();
    },
    closed: ({ code }) => (expires !== undefined && Date.now() > expires - 5_000 ? { why: "time" } : code === 4002 ? { why: "cut", code: "the key's spending limit is reached" } : code === 1012 ? { why: "cut", code: "its service restarts" } : undefined),
    end() {
      clearTimeout(later);
      clearTimeout(played);
      for (const t of warnings) clearTimeout(t);
      for (const c of calls.values()) c.open = false;
      settleVoice(voice.text, playedBy + delay > Date.now());
      for (const [turn, text] of person) told.words({ who: "person", turn, text, settled: true });
    },
  };
};
