// A provider's conversation models as the handlers a plugin exports: `talk`, whose methods hold a live spoken conversation, and `ready` (whether the person's key
// is there). The sister of `speechSpeakerHandlers` and `speechListenerHandlers`.
//
// The key stays with the host, as there; its keyed socket has to carry bytes for Fish Audio. The conversation lives here, by the name the host gives it (`talk`),
// and only bytes and plain data cross to a plugin:
//
//   open     answers what comes out of it as one stream of frames: a byte for the kind, four for the length (little-endian), then the frame. 1 is sound (16-bit
//            mono at 24 kHz), 0 an event as JSON (`ConversationEvent`). They stand in the order they happened, but for sound that wasn't handed over yet when the
//            voice was cut off: that is left out.
//   hear     the person's sound.
//   answer   more of an answer's text, cut anywhere, by the host's own name for the answer.
//   tell     everything else: `note`, `hush`, `listen`, `finish`, `stop`.
//
// A host's streams may end before a conversation does. One that ends without an `end` event is taken up with `open({ talk, again: true })`, and nothing is lost. A
// conversation nobody reads any more is over after a few seconds, so none goes on being paid for unheard.
import type { ConversationModelDescriptor } from "@waifucave/clover-provider-catalog";
import { keyTrouble, whyNot, withHostSocket, type SpeechHandlerContext, type SpeechSocketContext } from "./plugin-words.ts";
import { conversationModel, openConversation, type Conversation, type ConversationAnswer, type ConversationAnswered, type ConversationAsk, type ConversationEnd, type ConversationRequest, type ConversationWords } from "./conversation.ts";

export interface SpeechConversationOptions {
  /** Conversation models' ids (`CONVERSATION_MODELS`), all of one provider; the first is used where none is named. */
  models: readonly [string, ...string[]];
  /** The plugin's `auth` entry whose key the host adds. */
  auth: string;
  /** The provider, as the person knows it ("Fish Audio"). */
  name: string;
  /** The account's own address, for models whose row has `ownAddress`. */
  baseUrl?: string;
  /** The names the account gave its models, by the model's id; `transcriber`: the one that writes the person's words down. */
  deployments?: Readonly<Record<string, string>>;
  transcriber?: string;
}

export type ConversationEvent =
  /** The person can speak. `words`: whose words are heard (`ConversationModelDescriptor.words`). `rules`: how the agent's text is best written for this voice. */
  | { type: "ready"; words: "agent" | "itself"; receipts: boolean; rules?: string }
  | ({ type: "words" } & ConversationWords)
  | ({ type: "ask" } & ConversationAsk)
  /** `id` is the host's own name for the answer. */
  | ({ type: "answered" } & ConversationAnswered)
  /** What waits to be played is thrown away. */
  | { type: "stop" }
  | { type: "ending"; seconds: number }
  /** Something was refused, and the conversation goes on. */
  | { type: "trouble"; why: string }
  /** The last one. `said`: what went wrong, in one plain sentence. */
  | { type: "end"; why: ConversationEnd["why"]; said?: string; seconds: number; /** Absent where the model has no price in dollars. */ costUsd?: number; exact: boolean };

export interface ConversationTalkHandlers {
  /**
   * Begins a conversation, or takes up the one there is (`again`). What the model has no place for is left out here, since the host offers what it knows; a
   * language the voice doesn't speak is refused where the agent's own words are spoken.
   */
  open(args: {
    talk?: unknown; again?: unknown; model?: unknown; voice?: unknown; language?: unknown; instructions?: unknown; history?: unknown; eagerness?: unknown; terms?: unknown;
    sampleRate?: unknown; playbackDelayMs?: unknown;
  }, ctx: SpeechSocketContext): Promise<ReadableStream<Uint8Array>>;
  hear(args: { talk?: unknown; audio?: unknown }): Promise<{ on: boolean }>;
  /** The first call with a name begins the answer (`ask`: what it answers; without one, something the agent says by itself). `flush`, `end` and `drop` as in `ConversationAnswer`. */
  answer(args: { talk?: unknown; answer?: unknown; ask?: unknown; text?: unknown; flush?: unknown; end?: unknown; drop?: unknown }): Promise<{ on: boolean }>;
  /** `note` (`ask`) is for a model that talks by itself. `finish` ends it in order, `stop` at once; the `end` event comes either way. */
  tell(args: { talk?: unknown; note?: unknown; ask?: unknown; hush?: unknown; listen?: unknown; finish?: unknown; stop?: unknown }): Promise<{ on: boolean }>;
}

const SOUND = 1, EVENT = 0;
/** How long a conversation goes on with nobody reading it. */
const UNREAD_MS = 5_000;
/** How much of its end a stream may hold that nobody has read yet. */
const AHEAD = 4;
/** A free request that asks for the key, by provider. For another the address alone is asked: that says whether there is a key, and the first conversation whether it is good. */
const CHECK: Readonly<Record<string, string>> = { "fish-audio": "/model?page_size=1", openai: "/v1/models", xai: "/api-key", google: "/v1beta/models?pageSize=1" };
const text = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const base = (l: string): string => l.toLowerCase().split(/[-_]/)[0]!;

function frame(kind: number, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + body.length);
  out[0] = kind;
  new DataView(out.buffer).setUint32(1, body.length, true);
  out.set(body, 5);
  return out;
}

interface Talk {
  talk: Conversation;
  /** By the host's names, those that are over too: a name is an answer's once. */
  answers: Map<string, ConversationAnswer>;
  /** The host's names by the conversation's own. */
  names: Map<string, string>;
  waiting: Uint8Array[];
  /** Who reads it now. */
  out: { give(): void; close(): void } | undefined;
  over: boolean;
  unread: ReturnType<typeof setTimeout> | undefined;
}

export function speechConversationHandlers(o: SpeechConversationOptions, more: { unreadMs?: number } = {}): {
  talk: ConversationTalkHandlers;
  ready(args: unknown, ctx: SpeechHandlerContext): Promise<{ ready: boolean; why?: string }>;
} {
  const models = o.models.map((id) => {
    const m = conversationModel(id);
    if (m === undefined || !m.built) throw new TypeError(`"${id}" isn't a conversation model that is spoken with here`);
    if (m.endpoint === undefined && o.baseUrl === undefined) throw new TypeError(`${m.displayName} has an address of the account's own: ${m.ownAddress}`);
    return m;
  });
  if (new Set(models.map((m) => m.provider)).size !== 1) throw new TypeError("a plugin's conversation models are one provider's");
  /** By the provider's own name of it, as a person's setting has it, or by its id here. */
  const modelOf = (named: unknown): ConversationModelDescriptor => {
    const m = text(named) === undefined ? models[0]! : models.find((x) => x.upstreamId === named || x.id === named);
    if (m === undefined) throw new Error(`${o.name} has no conversation model "${String(named).slice(0, 60)}" here.`);
    return m;
  };
  const doing = { name: o.name, aim: "To talk", what: "hold a conversation", it: "hold the conversation" };
  const talks = new Map<string, Talk>();
  const trouble = (ctx: SpeechHandlerContext): Promise<string | undefined> => keyTrouble(ctx, `${(o.baseUrl ?? models[0]!.endpoint!).replace(/\/+$/, "")}${CHECK[models[0]!.provider] ?? "/"}`, o.auth, o.name);
  const find = (id: unknown): Talk | undefined => {
    const t = talks.get(text(id) ?? "");
    return t === undefined || t.over ? undefined : t;
  };

  /** Hands what waits to whoever reads. */
  function read(name: string, t: Talk): ReadableStream<Uint8Array> {
    // The newest reader has it: a host that lost its stream may not know yet that the old one is gone.
    t.out?.close();
    clearTimeout(t.unread);
    let me: NonNullable<Talk["out"]>;
    const left = (): void => {
      if (t.out !== me) return;
      t.out = undefined;
      t.unread = setTimeout(() => { talks.delete(name); t.talk.stop(); }, more.unreadMs ?? UNREAD_MS);
    };
    return new ReadableStream<Uint8Array>({
      start(c) {
        me = {
          give() {
            while (t.waiting.length > 0 && (c.desiredSize ?? 0) > 0) c.enqueue(t.waiting.shift()!);
            // Handing one over may ask for the next at once, and that one may have been the last.
            if (!t.over || t.waiting.length > 0 || t.out !== me) return;
            talks.delete(name);
            t.out = undefined;
            c.close();
          },
          close() { t.out = undefined; try { c.close(); } catch { /* it was cancelled */ } },
        };
        t.out = me;
        me.give();
      },
      pull() { if (t.out === me) me.give(); },
      cancel: left,
    }, { highWaterMark: AHEAD });
  }

  const talk: ConversationTalkHandlers = {
    async open(args, ctx) {
      const name = text(args.talk);
      if (name === undefined) throw new TypeError("a conversation is given a name");
      const there = talks.get(name);
      if (args.again === true) {
        if (there === undefined) throw new Error("The conversation is over.");
        return read(name, there);
      }
      if (there !== undefined) throw new TypeError("a conversation of this name is open");
      const model = modelOf(args.model);
      const takes = (k: ConversationModelDescriptor["settings"][number]): boolean => model.settings.includes(k);
      let language = takes("language") ? text(args.language) : undefined;
      if (language !== undefined && model.languages !== undefined && !model.languages.includes(base(language))) {
        if (model.words === "agent") throw new Error(`${model.displayName} doesn't speak the language you speak.`);
        language = undefined;
      }
      const req: Partial<ConversationRequest> = {
        ...(text(args.voice) !== undefined ? { voice: text(args.voice)! } : {}), ...(language !== undefined ? { language } : {}),
        ...(takes("instructions") && text(args.instructions) !== undefined ? { instructions: text(args.instructions)! } : {}),
        ...(takes("history") && Array.isArray(args.history) ? { history: args.history as NonNullable<ConversationRequest["history"]> } : {}),
        ...(takes("eagerness") && (args.eagerness === "low" || args.eagerness === "medium" || args.eagerness === "high") ? { eagerness: args.eagerness } : {}),
        ...(takes("terms") && Array.isArray(args.terms) && args.terms.length > 0 ? { terms: args.terms.filter((x): x is string => typeof x === "string") } : {}),
        ...(typeof args.sampleRate === "number" ? { sampleRate: args.sampleRate } : {}), ...(typeof args.playbackDelayMs === "number" ? { playbackDelayMs: args.playbackDelayMs } : {}),
      };
      const t: Talk = { talk: undefined!, answers: new Map(), names: new Map(), waiting: [], out: undefined, over: false, unread: undefined };
      const put = (f: Uint8Array): void => { t.waiting.push(f); t.out?.give(); };
      const event = (e: ConversationEvent): void => put(frame(EVENT, new TextEncoder().encode(JSON.stringify(e))));
      let begun = false;
      try {
        t.talk = withHostSocket(ctx, o.auth, (apiKey) => openConversation({
          model: model.id, apiKey, ...req, ...(o.baseUrl !== undefined ? { baseUrl: o.baseUrl } : {}), ...(o.deployments?.[model.id] !== undefined ? { deployment: o.deployments[model.id]! } : {}),
          ...(o.transcriber !== undefined ? { transcriber: o.transcriber } : {}),
          onAudio: (b) => put(frame(SOUND, b)),
          onAsk: (a) => event({ type: "ask", ...a }),
          onStopSound: () => { t.waiting = t.waiting.filter((f) => f[0] !== SOUND); event({ type: "stop" }); },
          onWords: (w) => event({ type: "words", ...w }),
          onAnswered: (a) => event({ type: "answered", ...a, id: t.names.get(a.id) ?? a.id }),
          onEnding: (seconds) => event({ type: "ending", seconds }),
          onTrouble: (e) => event({ type: "trouble", why: whyNot(e, doing) }),
          onEnd: (e) => void (async () => {
            // A handshake that failed says nothing of a key that isn't there or isn't taken.
            const key = e.error?.code === "network" && !begun ? await trouble(ctx).catch(() => undefined) : undefined;
            const said = key !== undefined ? (key.startsWith("add ") ? `${doing.aim}, ${key}.` : `${key}.`) : e.error !== undefined ? whyNot(e.error, doing) : undefined;
            t.over = true;
            clearTimeout(t.unread);
            event({ type: "end", why: e.why, ...(said !== undefined ? { said } : {}), seconds: e.seconds, ...(e.costUsd !== undefined ? { costUsd: e.costUsd } : {}), exact: e.exact });
            // Its last word waits a while for a reader who is on his way back.
            if (t.out === undefined) t.unread = setTimeout(() => talks.delete(name), more.unreadMs ?? UNREAD_MS);
          })(),
        }));
      } catch (err) {
        throw new Error(whyNot(err, doing));
      }
      t.talk.ready.then(({ rules }) => { begun = true; event({ type: "ready", words: model.words, receipts: model.receipts, ...(rules !== undefined ? { rules } : {}) }); }, () => undefined);
      talks.set(name, t);
      return read(name, t);
    },

    async hear(args) {
      const t = find(args.talk);
      if (!(args.audio instanceof Uint8Array)) throw new TypeError("sound is bytes");
      if (t === undefined) return { on: false };
      t.talk.send(args.audio);
      return { on: true };
    },

    async answer(args) {
      const t = find(args.talk), name = text(args.answer);
      if (name === undefined) throw new TypeError("an answer is given a name");
      if (t === undefined) return { on: false };
      let a = t.answers.get(name);
      if (a === undefined) {
        a = t.talk.answer(text(args.ask));
        t.answers.set(name, a);
        t.names.set(a.id, name);
      }
      const said = text(args.text);
      if (said !== undefined) a.say(said);
      if (args.drop === true) a.drop();
      else if (args.end === true) a.end();
      else if (args.flush === true) a.flush();
      return { on: true };
    },

    async tell(args) {
      const t = find(args.talk);
      if (t === undefined) return { on: false };
      const note = text(args.note);
      if (note !== undefined) t.talk.note(note, text(args.ask));
      if (args.hush === true) t.talk.hush();
      if (typeof args.listen === "boolean") t.talk.listen(args.listen);
      if (args.stop === true) t.talk.stop();
      else if (args.finish === true) void t.talk.finish();
      return { on: true };
    },
  };

  return {
    talk,
    async ready(_, ctx) {
      const why = await trouble(ctx);
      return why === undefined ? { ready: true } : { ready: false, why };
    },
  };
}
