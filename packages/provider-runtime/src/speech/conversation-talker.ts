// What the drivers of models that talk by themselves share where the provider marks no more than its sound, its words and the work it hands over (Google,
// AssemblyAI, Deepgram): who said what since the last ask, where the player is, what waits to be told until nobody speaks, and the answers to the work.
import type { ConversationAnswer, ConversationRequest } from "./conversation.ts";
import { ASIDE, AT_ONCE_MS, retell, WORKING } from "./conversation-realtime.ts";
import { CONVERSATION_RATE, type Told } from "./conversation-driver.ts";
import { ProviderRequestError } from "../http.ts";

const MS = (CONVERSATION_RATE * 2) / 1000;
/** No answer this long after the person was quiet: what they said was none. */
const NO_ANSWER_MS = 2_000;
type Who = "person" | "voice";

export interface Talker {
  /** Sound of the voice, 24 kHz. */
  sound(samples: Uint8Array): void;
  /** The voice was cut off: the player empties. */
  cutOff(): void;
  /** It answers, or it is done answering; `more`: whoever was cut off may be heard again. */
  working(on: boolean): void;
  /** The person speaks, or stopped. */
  person(speaks: boolean): void;
  /** All of a turn's words so far. */
  words(who: Who, turn: string, text: string): void;
  /** More of a turn's words. */
  more(who: Who, turn: string, text: string): void;
  settle(turn: string, cut?: boolean): void;
  settleAll(who: Who, cut?: boolean): void;
  /** Work asked for. */
  handOver(id: string, request: string): void;
  known(id: string): boolean;
  /** What was only for it to know, to go along with the next thing it is given. */
  notes(): string[];
  /** Something it is to be told once nobody speaks. */
  tell(text: string): void;
  answer(ask: string | undefined): ConversationAnswer;
  note(text: string): void;
  hush(): void;
  end(): void;
}

export function talker(req: ConversationRequest, told: Told, how: { say(text: string): void; result(id: string, answer: string, working: boolean): void }): Talker {
  const lines = new Map<string, { who: Who; text: string }>();
  let since: { who: Who; text: string }[] = [];
  const settle = (turn: string, cut = false): void => {
    const l = lines.get(turn);
    lines.delete(turn);
    const text = l?.text.trim() ?? "";
    if (l === undefined || text === "") return;
    since.push({ who: l.who, text });
    told.words({ who: l.who, turn, text, settled: true, ...(cut && l.who === "voice" ? { cut: true as const } : {}) });
  };
  const settleAll = (who: Who, cut = false): void => { for (const [turn, l] of [...lines]) if (l.who === who) settle(turn, cut); };

  // The voice's sound comes faster than it is played.
  const delay = Math.max(0, req.playbackDelayMs ?? 0);
  let answers = 0, playedBy = 0, working = false, muted = false, personSpeaks = false;
  const cutOff = (): void => {
    if (Date.now() < playedBy + delay) told.stopSound();
    playedBy = 0;
    settleAll("voice", true);
  };

  /** What it is to be told, once the voice is free: a text cuts off what it says. */
  const waiting: string[] = [], notes: string[] = [];
  let later: ReturnType<typeof setTimeout> | undefined;
  const tellSoon = (): void => {
    clearTimeout(later);
    if (waiting.length === 0 || working || personSpeaks) return;
    const wait = playedBy + delay - Date.now();
    if (wait > 0) { later = setTimeout(tellSoon, wait); return; }
    how.say([...notes.splice(0), ...waiting.splice(0)].join("\n\n"));
    working = true;
  };
  const tell = (text: string): void => { waiting.push(text); tellSoon(); };

  const calls = new Map<string, { request: string; open: boolean; result(text: string): void }>();

  return {
    sound(samples) {
      if (muted) return;
      playedBy = Math.max(Date.now(), playedBy) + samples.length / MS;
      told.sound(samples);
    },
    cutOff,
    working(on) {
      working = on;
      if (on) personSpeaks = false;
      else { muted = false; tellSoon(); }
    },
    person(speaks) {
      personSpeaks = speaks;
      clearTimeout(later);
      if (speaks) return void (muted = false);
      // It answers by itself now, and what waits is told after that. A noise gets no answer: then it is told after a moment.
      if (waiting.length > 0) later = setTimeout(tellSoon, NO_ANSWER_MS);
    },
    words(who, turn, text) {
      lines.set(turn, { who, text });
      if (text.trim() !== "") told.words({ who, turn, text, settled: false });
    },
    more(who, turn, text) { this.words(who, turn, (lines.get(turn)?.text ?? "") + text); },
    settle, settleAll,
    known: (id) => calls.has(id),
    handOver(id, request) {
      const call = {
        request, open: true,
        result(answer: string, isWorking = false): void {
          if (!call.open) return;
          call.open = false;
          clearTimeout(timer);
          how.result(id, [...notes.splice(0), answer].join("\n\n"), isWorking);
        },
      };
      calls.set(id, call);
      const timer = setTimeout(() => call.result(WORKING, true), AT_ONCE_MS);
      const before = since;
      since = [];
      told.ask({ id, text: request, since: before });
    },
    notes: () => notes.splice(0),
    tell,
    answer(ask) {
      const call = ask === undefined ? undefined : calls.get(ask);
      if (ask !== undefined && call === undefined) throw new ProviderRequestError({ code: "capability", message: `no work was asked for as "${ask}"`, retryable: false });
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
        if (part !== "") tell(retell(part, call?.request));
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
    // None of them has a word for stopping what it says: the rest of it isn't played.
    hush() { if (working) muted = true; cutOff(); },
    end() {
      clearTimeout(later);
      for (const c of calls.values()) c.open = false;
      for (const turn of [...lines.keys()]) settle(turn, playedBy + delay > Date.now());
    },
  };
}
