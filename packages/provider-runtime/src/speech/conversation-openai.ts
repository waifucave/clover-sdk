// OpenAI GPT Live (`/v1/live/sessions`): it talks by itself and hands work over, which its pages call client delegation. JSON messages both ways, sound in base64.
//
// What it hands over is an id and a time, no words: the ask is made of what was written down until then. Its sound comes with no marks of its own, so nothing
// here says how much of it was heard, or that it stopped.
import type { ConversationAnswer, ConversationWords } from "./conversation.ts";
import { bearer, CONVERSATION_RATE, cutWhere, isText, Unreadable, word, ws, type DriverMaker } from "./conversation-driver.ts";
import { ProviderRequestError } from "../http.ts";

/** Words after a pause this long, on the conversation's own clock, are a new turn: it marks no turns itself. */
const PAUSE_MS = 1_500;
/** What was said last may be written down a little after the work is asked for. */
const LAST_WORDS_MS = 400;
/** What one message to it may hold, and all of the history: tokens, reckoned high. */
const APPEND_TOKENS = 500, HISTORY_TOKENS = 8_192, HISTORY_MESSAGES = 128;
const tokens = (text: string): number => { let n = 0; for (const c of text) n += c.codePointAt(0)! < 0x250 ? 0.34 : 1.5; return Math.ceil(n); };
const fits = (text: string): boolean => tokens(text) <= APPEND_TOKENS;

type Said = { who: "person" | "voice"; text: string };

export const openai: DriverMaker = (m, base, req, told) => {
  if (req.voice !== undefined && req.voice.trim() === "") throw new ProviderRequestError({ code: "capability", message: `${m.displayName}: the voice has no name`, retryable: false });
  let events = 0, answers = 0, turns = 0;
  const send = (type: string, more: Record<string, unknown> = {}): void => told.send(JSON.stringify({ type, event_id: `e${++events}`, ...more }));
  const append = (kind: "commentary" | "thinking" | "instructions", content: string, ask: string | undefined): void => {
    for (let rest = content; rest.trim() !== ""; ) {
      const [part, more] = cutWhere(rest, fits);
      send(`session.${kind}.append`, { delegation_id: ask ?? null, content: part.trim() });
      rest = more;
    }
  };

  // Who said what, in turns by the pauses between them.
  const open: { person?: ConversationWords & { until: number }; voice?: ConversationWords & { until: number } } = {};
  let since: Said[] = [];
  const said = new Map<string, Said>();
  const close = (who: "person" | "voice"): void => {
    const t = open[who];
    if (t === undefined) return;
    delete open[who];
    said.delete(t.turn);
    told.words({ who, turn: t.turn, text: t.text, settled: true });
  };
  const hear = (who: "person" | "voice", e: Record<string, unknown>): void => {
    if (!isText(e.delta) || e.delta === "") return;
    const from = typeof e.start_ms === "number" ? e.start_ms : 0, until = typeof e.end_ms === "number" ? e.end_ms : from;
    if (open[who] !== undefined && from - open[who]!.until > PAUSE_MS) close(who);
    const t = (open[who] ??= { who, turn: `${who}-${++turns}`, text: "", settled: false, until });
    t.text += e.delta;
    t.until = Math.max(t.until, until);
    let s = said.get(t.turn);
    if (s === undefined || !since.includes(s)) { s = { who, text: "" }; said.set(t.turn, s); since.push(s); }
    s.text += e.delta;
    told.words({ who, turn: t.turn, text: t.text.trimStart(), settled: false });
    for (const a of [...asked]) if (who === "person" && until >= a.at) a.go();
  };

  const asked = new Set<{ at: number; go(): void }>();
  const known = new Set<string>();
  const handOver = (e: Record<string, unknown>): void => {
    const id = (e.delegation as { id?: unknown } | undefined)?.id;
    if (!isText(id) || known.has(id)) return;
    known.add(id);
    const go = (): void => {
      clearTimeout(timer);
      if (!asked.delete(a)) return;
      const all = since.map((s) => ({ who: s.who, text: s.text.trim() })).filter((s) => s.text !== "");
      since = [];
      told.ask({ id, text: all.filter((s) => s.who === "person").map((s) => s.text).join(" "), since: all });
    };
    const a = { at: typeof e.offset_ms === "number" ? e.offset_ms : 0, go };
    asked.add(a);
    const timer = setTimeout(go, LAST_WORDS_MS);
    if ((open.person?.until ?? -1) >= a.at) go();
  };

  const over = (e: Record<string, unknown>): void => {
    const seconds = (e.usage as { seconds?: unknown } | undefined)?.seconds;
    if (typeof seconds === "number") told.counted(seconds);
    told.over(e.reason === "expired" ? "time" : e.reason === "close_requested" ? "finished" : "cut", word(e.reason));
  };

  const history = (): unknown[] => {
    const all: unknown[] = [];
    let left = HISTORY_TOKENS;
    for (const h of [...(req.history ?? [])].reverse()) {
      if (h.text.trim() === "") continue;
      left -= tokens(h.text) + 8;
      if (left < 0 || all.length === HISTORY_MESSAGES) break;
      all.unshift({ type: "message", role: h.who === "person" ? "user" : "assistant", content: [{ type: h.who === "person" ? "input_text" : "output_text", text: h.text }] });
    }
    return all;
  };
  const input = history();

  return {
    url: `${ws(base)}/v1/live/sessions`, headers: bearer(req.apiKey), bytes: false,
    first: JSON.stringify({
      type: "session.start", event_id: "start",
      session: {
        model: m.upstreamId, ...(req.instructions !== undefined ? { instructions: req.instructions } : {}), ...(input.length > 0 ? { input } : {}),
        audio: { format: { type: "audio/pcm", rate: CONVERSATION_RATE }, ...(req.voice ?? m.defaultVoice) !== undefined ? { output: { voice: req.voice ?? m.defaultVoice } } : {} },
        ...(req.eagerness !== undefined ? { speech_eagerness: req.eagerness } : {}), delegation: { type: "client" },
      },
    }),
    bye: JSON.stringify({ type: "session.close" }),
    sound: (s) => JSON.stringify({ type: "session.input_audio.append", audio: Buffer.from(s.buffer, s.byteOffset, s.byteLength).toString("base64") }),
    frame(f) {
      let e: Record<string, unknown>;
      try { e = JSON.parse(typeof f === "string" ? f : new TextDecoder().decode(f)) as Record<string, unknown>; } catch { throw new Unreadable(); }
      switch (e?.type) {
        case "session.started": return told.ready();
        case "session.output_audio.delta": return isText(e.delta) ? told.sound(new Uint8Array(Buffer.from(e.delta, "base64"))) : undefined;
        case "session.input_transcript.delta": return hear("person", e);
        case "session.output_transcript.delta": return hear("voice", e);
        case "session.delegation.created": return handOver(e);
        case "session.usage.updated": { const s = (e.usage as { seconds?: unknown } | undefined)?.seconds; return typeof s === "number" ? told.counted(s) : undefined; }
        case "session.closed": return over(e);
        case "error": { const x = (e.error ?? {}) as { code?: unknown; type?: unknown }; return told.trouble(word(x.code ?? x.type)); }
        default: return;
      }
    },
    answer(ask): ConversationAnswer {
      if (ask !== undefined && !known.has(ask)) throw new ProviderRequestError({ code: "capability", message: `no work was asked for as "${ask}"`, retryable: false });
      let text = "", over = false;
      const go = (all: boolean): void => {
        // A paragraph at a time: it retells what it is given, and half a thought is retold badly.
        const at = all ? text.length : text.lastIndexOf("\n\n") + 1;
        if (at <= 0) return;
        append("commentary", text.slice(0, at), ask);
        text = text.slice(at);
      };
      return {
        id: `a${++answers}`,
        say(more) { if (!over) { text += more; go(false); } },
        flush() { if (!over) go(true); },
        end() { if (!over) { go(true); over = true; } },
        drop() { over = true; },
      };
    },
    note: (text, ask) => append("thinking", text, ask !== undefined && known.has(ask) ? ask : undefined),
    hush() {
      append("instructions", "Stop speaking now, and wait until the person speaks.", undefined);
      told.stopSound();
    },
    closed: () => undefined,
    end() {
      for (const a of asked) a.go();
      close("person");
      close("voice");
    },
  };
};
