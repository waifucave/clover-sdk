// Fish Audio Live 3 (`/v1/duplex/converse`): it hears the person's turns and speaks the agent's words. Packed messages both ways.
//
// Its early guesses at a turn's end are left off: an agent's turn, begun on a guess, can't be unmade.
import type { ConversationAnswer, ConversationAnswered } from "./conversation.ts";
import { bearer, CONVERSATION_RATE, cutWhere, isText, Unreadable, word, ws, type DriverMaker } from "./conversation-driver.ts";
import { pack, unpack, type Packed } from "./msgpack.ts";
import { ProviderRequestError } from "../http.ts";

/** How long the provider may take to say whether what cut an answer off was a turn. */
const VERDICT_MS = 5_000;

interface Answer {
  id: string;
  /** Which of all it is: an older one never takes the voice from a newer one. */
  nth: number;
  ask: string | undefined;
  /** Its text that hasn't gone out. */
  text: string;
  flush: boolean;
  ended: boolean;
  /** The provider's id of what is being spoken of it: one is used once, so an answer that goes on after a cough gets another. */
  reply: string | undefined;
  /** What went out under that id, and how many characters of it were spoken when the provider last said. */
  sent: string;
  spoken: number;
  heard: string;
  exact: boolean;
  /** Its sound was cut off, and what cut it isn't known yet (`rest`: what wasn't heard). */
  cut: { rest?: string; verdict?: "turn" | "none"; timer?: ReturnType<typeof setTimeout> } | undefined;
  /** The host doesn't want it any more, and the provider hasn't told yet how much of it was heard. */
  dropped: boolean;
  /** A newer one has the voice now. */
  lost: boolean;
  over: boolean;
}

const RULES: Record<string, string> = { colon: "colons", semicolon: "semicolons", spaced_dash: "dashes between spaces" };

/** Its rules for the text, as a line for the agent's instructions. */
function rulesOf(r: unknown): string | undefined {
  const { numbers, ack_in_t, avoid } = (r ?? {}) as { numbers?: unknown; ack_in_t?: unknown; avoid?: unknown };
  const avoided = Array.isArray(avoid) ? avoid.filter(isText).map((a) => RULES[a] ?? a.replace(/[^\w ]/g, "").replaceAll("_", " ")) : [];
  const all = [
    ...(numbers === "spoken" ? ["Write numbers and codes as spoken words."] : []),
    ...(ack_in_t === false ? ['Don\'t open an answer with "okay" or "sure": the voice does that itself.'] : []),
    ...(avoided.length > 0 ? [`Use no ${avoided.join(", no ")}.`] : []),
  ];
  return all.length > 0 ? all.join(" ") : undefined;
}

export const fish: DriverMaker = (m, base, req, told) => {
  if (req.language !== undefined && !m.languages!.includes(req.language.toLowerCase().split("-")[0]!)) {
    throw new ProviderRequestError({ code: "capability", message: `${m.displayName} speaks ${m.languages!.join(", ")}, not "${req.language}"`, retryable: false });
  }
  const send = (x: { readonly [key: string]: Packed }): void => told.send(pack(x));
  let most = 4_096, answers = 0, replies = 0;
  /** Who speaks, and who waits for the voice to be free. */
  let now: Answer | undefined;
  const waiting: Answer[] = [];
  const byReply = new Map<string, Answer>();
  /** Turns shown while they were spoken. */
  const shown = new Set<string>();

  const settle = (a: Answer, how: ConversationAnswered["how"], unheard: string, reason?: string): void => {
    if (a.over) return;
    a.over = true;
    clearTimeout(a.cut?.timer);
    if (a.reply !== undefined) byReply.delete(a.reply);
    const at = waiting.indexOf(a);
    if (at >= 0) waiting.splice(at, 1);
    told.answered({ id: a.id, ...(a.ask !== undefined ? { ask: a.ask } : {}), how, heard: a.heard, unheard, exact: a.exact, ...(reason !== undefined ? { reason } : {}) });
    if (now !== a) return;
    now = undefined;
    const next = waiting.shift();
    if (next !== undefined) go(next);
  };

  /** Sends what there is of an answer, if the voice is its to use. */
  const go = (a: Answer): void => {
    if (a.over || a.lost || a.cut !== undefined) return;
    if (now !== a) {
      if (now !== undefined && a.ask === undefined) { if (!waiting.includes(a)) waiting.push(a); return; }
      // Nothing to say yet: the one before may go on until there is.
      if (a.text === "" && !a.ended) return;
      if (now !== undefined && now.nth > a.nth) return settle(a, "replaced", a.text);
      const before = now;
      now = a;
      // Its sound ends when this one's first words are sent. One that said nothing yet is told here; the provider tells of the other.
      if (before !== undefined) before.lost = true;
      if (before !== undefined && before.reply === undefined) settle(before, "replaced", (before.cut?.rest ?? "") + before.text);
    }
    if (a.text === "" && !(a.ended || a.flush)) return;
    if (a.text === "" && a.reply === undefined) {
      if (a.ended) settle(a, "heard", "");
      return;
    }
    if (a.reply === undefined) {
      byReply.set((a.reply = `r${++replies}`), a);
      a.sent = "";
      a.spoken = 0;
    }
    do {
      const [part, rest] = cutWhere(a.text, (t) => Buffer.byteLength(t) <= most);
      a.text = rest;
      a.sent += part;
      send({ type: "reply.text", reply_id: a.reply, text: part, ...(rest === "" && a.flush ? { flush: true } : {}), ...(rest === "" && a.ended ? { last: true } : {}) });
    } while (a.text !== "");
    a.flush = false;
  };

  /** What cut an answer off is known: a turn ends it; anything else (a cough, a word to somebody else) lets it go on with what wasn't heard. */
  const judge = (a: Answer): void => {
    const { rest, verdict, timer } = a.cut ?? {};
    if (rest === undefined || verdict === undefined) return;
    clearTimeout(timer);
    if (verdict === "turn") return settle(a, "interrupted", rest + a.text);
    a.cut = undefined;
    a.text = rest + a.text;
    go(a);
  };
  const heardThem = (verdict: "turn" | "none"): void => {
    if (now?.cut === undefined) return;
    now.cut.verdict = verdict;
    judge(now);
  };
  const drop = (a: Answer): void => {
    if (a.over) return;
    const unheard = (a.cut?.rest ?? "") + a.text;
    if (a.reply === undefined || a.cut !== undefined) return settle(a, "interrupted", unheard);
    a.ended = a.dropped = true;
    // The provider tells how much was heard; no more is sent.
    send({ type: "reply.cancel", reply_id: a.reply });
  };

  const done = (e: Record<string, unknown>): void => {
    const a = isText(e.reply_id) ? byReply.get(e.reply_id) : undefined;
    if (a === undefined) return;
    byReply.delete(a.reply!);
    a.reply = undefined;
    a.heard += isText(e.heard_text) ? e.heard_text : "";
    if (e.basis !== "aligned") a.exact = false;
    const rest = isText(e.unheard_text) ? e.unheard_text : "";
    if (a.dropped) {
      // Its pages don't say which word follows a cancel ("interrupted" by "client", or one with a reason such as "never_spoke"): the host's own wish is no failure.
      const unheard = rest + a.text;
      settle(a, e.status === "completed" && unheard === "" ? "heard" : "interrupted", unheard);
    } else if (e.status === "completed") {
      // It ended what it had, so nothing cut it off after all; more may have come since.
      clearTimeout(a.cut?.timer);
      a.cut = undefined;
      if (a.ended && a.text === "") settle(a, "heard", "");
      else go(a);
    } else if (e.status === "interrupted" && e.by === "caller") {
      a.cut = { ...a.cut, rest };
      a.cut.timer = setTimeout(() => settle(a, "interrupted", rest + a.text), VERDICT_MS);
      judge(a);
    } else if (e.status === "interrupted") settle(a, "interrupted", rest + a.text);
    else if (e.status === "replaced") settle(a, "replaced", rest + a.text);
    else settle(a, "failed", rest + a.text, word(e.reason ?? e.status));
  };

  const read = (e: Record<string, unknown>): void => {
    switch (e.type) {
      case "session.started": {
        const max = (e.limits as { max_text_bytes?: unknown } | undefined)?.max_text_bytes;
        if (typeof max === "number" && max >= 16) most = max;
        const rules = rulesOf(e.text_rules);
        return told.ready(rules !== undefined ? { rules } : {});
      }
      case "audio": return e.data instanceof Uint8Array ? told.sound(e.data) : undefined;
      case "turn.interim":
        if (!isText(e.turn_id) || !isText(e.text) || e.text === "") return;
        shown.add(e.turn_id);
        return told.words({ who: "person", turn: e.turn_id, text: e.text, settled: false });
      case "turn.committed": {
        const id = String(e.turn_id), text = isText(e.text) ? e.text : "";
        if (e.kind === "aside") {
          if (shown.delete(id)) told.words({ who: "person", turn: id, text: "", settled: true });
          return heardThem("none");
        }
        shown.delete(id);
        heardThem("turn");
        told.words({ who: "person", turn: id, text, settled: true });
        return told.ask({ id, text, ...(isText(e.language) ? { language: e.language } : {}) });
      }
      case "turn.dropped":
        if (isText(e.turn_id) && shown.delete(e.turn_id)) told.words({ who: "person", turn: e.turn_id, text: "", settled: true });
        return heardThem("none");
      case "reply.interrupted": {
        const a = isText(e.reply_id) ? byReply.get(e.reply_id) : undefined;
        if (a === undefined || a.cut !== undefined) return;
        if (e.by === "caller") a.cut = {};
        if (e.by !== "replaced") told.stopSound();
        return;
      }
      case "reply.progress": {
        const a = isText(e.reply_id) ? byReply.get(e.reply_id) : undefined;
        if (a !== undefined && typeof e.spoken_chars === "number") a.spoken = e.spoken_chars;
        return;
      }
      case "reply.done": return done(e);
      case "session.ending": return typeof e.in_s === "number" ? told.ending(e.in_s) : undefined;
      case "error": return told.trouble(word(e.code), e.recoverable !== true);
      default: return;
    }
  };

  return {
    url: `${ws(base)}/v1/duplex/converse`, headers: bearer(req.apiKey), bytes: true,
    first: pack({
      type: "session.start", ...(req.voice !== undefined ? { voice: { reference_id: req.voice } } : {}), ...(req.language !== undefined ? { language: req.language.toLowerCase().split("-")[0]! } : {}),
      audio: { encoding: "pcm_s16le", sample_rate: CONVERSATION_RATE, output_sample_rate: CONVERSATION_RATE },
      turns: { interim: req.onWords !== undefined }, ...(req.terms !== undefined ? { keyterms: [...req.terms] } : {}),
      ...(req.playbackDelayMs !== undefined ? { playback: { delay_ms: Math.min(2_000, Math.max(0, Math.round(req.playbackDelayMs))) } } : {}), session_ending: true,
    }),
    sound: (s) => pack({ type: "audio", data: s }),
    frame(f) {
      let e: Packed;
      try { e = unpack(typeof f === "string" ? new TextEncoder().encode(f) : f); } catch { throw new Unreadable(); }
      if (typeof e === "object" && e !== null && !Array.isArray(e) && !(e instanceof Uint8Array)) read(e as Record<string, unknown>);
    },
    answer(ask): ConversationAnswer {
      const a: Answer = { id: `a${++answers}`, nth: answers, ask, text: "", flush: false, ended: false, reply: undefined, sent: "", spoken: 0, heard: "", exact: true, cut: undefined, dropped: false, lost: false, over: false };
      return {
        id: a.id,
        say(text) {
          if (a.over || a.ended || text === "") return;
          a.text += text;
          go(a);
        },
        flush() {
          if (a.over || a.ended) return;
          a.flush = true;
          go(a);
        },
        end() {
          if (a.over || a.ended) return;
          a.ended = true;
          go(a);
        },
        drop: () => drop(a),
      };
    },
    hush() {
      told.stopSound();
      for (const a of [...waiting]) settle(a, "interrupted", a.text);
      if (now !== undefined) drop(now);
    },
    closed: ({ code }) => (code === 4413 ? { why: "time" } : code === 4002 ? { why: "cut", code: "the key's spending limit is reached", billing: true } : undefined),
    end() {
      // Those that wait first: the one that speaks would hand the voice on to the next of them.
      for (const a of new Set([...waiting, ...byReply.values(), ...(now !== undefined ? [now] : [])])) {
        let unheard = (a.cut?.rest ?? "") + a.text;
        if (a.reply !== undefined) {
          // No receipt comes any more: reckoned by how far the provider said it was.
          const chars = [...a.sent];
          a.heard += chars.slice(0, a.spoken).join("");
          a.exact = false;
          unheard = chars.slice(a.spoken).join("") + a.text;
        }
        settle(a, "failed", unheard, "ended");
      }
    },
  };
};
