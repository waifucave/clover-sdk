// A provider's speaking models as the handlers a speaking plugin exports: `speak` (a text, as its sound while it is made), `ready` (whether the person's key is
// there) and `voices` (what to choose from). The sister of `speechListenerHandlers`.
//
// The key stays with the host, as there. `speak` answers once the first sound is there: until then a failure rejects it with one plain sentence for the person.
//
// A text that is still being written is a `take`, as a recording still being spoken is for a listener: `speak({ take })` answers its stream at once, `say` adds
// to it, and `heard` answers what of it had sounded, also after the stream was cancelled. Only bytes and plain data cross to a plugin, so it takes the three.
//
// `spent` answers what a take has cost so far, also after it was cut off. A text spoken whole is asked for by the `name` it was given.
import { keyTrouble, whyNot, withHostKey, type SpeechHandlerContext } from "./plugin-words.ts";
import { openSpeech, speechVoices, voiceModel, type Heard, type Speech, type SpeechSpent, type Voice } from "./speak.ts";
import { SPEAK_WIRES } from "./speak-wire.ts";

export interface SpeechSpeakerOptions {
  /** Speaking models' ids (`VOICE_MODELS`), all of one provider; the first is used where none is named. */
  models: readonly [string, ...string[]];
  /** The plugin's `auth` entry whose key the host adds. */
  auth: string;
  /** The provider, as the person knows it ("Fish Audio"). */
  name: string;
}

/** The host's names for raw 16-bit samples: "pcm16-24k". */
const RATE = /^pcm16-(\d+(?:\.\d+)?)k$/;
/** How long a take that is over can still be asked what was heard of it, and what it cost. */
const KEEP_MS = 60_000;
const text = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

export function speechSpeakerHandlers(o: SpeechSpeakerOptions): {
  speak(args: { take?: unknown; name?: unknown; text?: unknown; voice?: unknown; model?: unknown; format?: unknown; language?: unknown; speed?: unknown }, ctx: SpeechHandlerContext): Promise<ReadableStream<Uint8Array>>;
  /** More of a take's text, cut anywhere; `flush`: what was given is a sentence, whatever comes next; `end`: nothing more comes. `on`: it is still being spoken. */
  say(args: { take?: unknown; text?: unknown; flush?: unknown; end?: unknown }): Promise<{ on: boolean }>;
  /** What a person has heard of a take after so many seconds of its sound; nothing for a take that is long over. */
  heard(args: { take?: unknown; seconds?: unknown }): Promise<Heard | undefined>;
  /** What a take, or the whole text of a `name`, has cost so far. `costUsd` is absent while the provider has taken none of it; nothing for one that is long over. */
  spent(args: { take?: unknown; name?: unknown }): Promise<(Omit<SpeechSpent, "costUsd"> & { costUsd?: number }) | undefined>;
  ready(args: unknown, ctx: SpeechHandlerContext): Promise<{ ready: boolean; why?: string }>;
  voices(args: { model?: unknown; language?: unknown; search?: unknown } | null | undefined, ctx: SpeechHandlerContext): Promise<{ voices: Voice[]; more: boolean } | { note: string }>;
} {
  const models = o.models.map((id) => {
    const m = voiceModel(id);
    if (m === undefined || !m.built) throw new TypeError(`"${id}" isn't a text-to-speech model that speaks here`);
    return m;
  });
  if (new Set(models.map((m) => m.provider)).size !== 1) throw new TypeError("a speaking plugin's models are one provider's");
  /** By the provider's own name of it, as a person's setting has it, or by its id here. */
  const modelOf = (named: unknown) => {
    const m = text(named) === undefined ? models[0]! : models.find((x) => x.upstreamId === named || x.id === named);
    if (m === undefined) throw new Error(`${o.name} has no voice model "${String(named).slice(0, 60)}" here.`);
    return m;
  };
  const takes = new Map<string, { speech: Speech; on: boolean }>();
  /** Texts spoken whole, by the names they were given. */
  const wholes = new Map<string, Speech>();
  const doing = { name: o.name, aim: "To speak", what: "speak with this voice", it: "speak it" };

  return {
    async speak(args, ctx) {
      const take = text(args.take), name = text(args.name), said = text(args.text), language = text(args.language), voice = text(args.voice);
      const format = args.format ?? "pcm16-24k", rate = Number(RATE.exec(String(format))?.[1]) * 1_000;
      if (said === undefined && take === undefined) throw new TypeError("a speaker is given a text");
      if (take !== undefined && takes.has(take)) throw new TypeError("this take is being spoken already");
      if (!Number.isInteger(rate)) throw new Error(`"${String(format).slice(0, 40)}" isn't a format ${o.name} speaks in.`);
      const model = modelOf(args.model);
      const ended = new AbortController();
      let ready!: () => void, started = false;
      const begun = new Promise<void>((ok) => { ready = ok; });
      let out!: ReadableStreamDefaultController<Uint8Array>;
      let room: (() => void) | undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(c) { out = c; },
        pull() { room?.(); room = undefined; },
        cancel() { ended.abort(); room?.(); },
      }, { highWaterMark: 4 });
      const why = (err: unknown): unknown => (ctx.signal.aborted ? err : new Error(whyNot(err, doing)));
      const speech = withHostKey(ctx, o.auth, (apiKey) => {
        const s = openSpeech({
          model: model.id, sampleRate: rate, apiKey, signal: AbortSignal.any([ctx.signal, ended.signal]),
          // Asked for where it costs no waiting: `heard` is then right to the word.
          ...(take !== undefined && model.timing !== undefined && model.timing.whole !== true ? { onWords: () => {} } : {}),
          ...(voice !== undefined ? { voice } : {}), ...(language !== undefined ? { language } : {}), ...(typeof args.speed === "number" ? { speed: args.speed } : {}),
          async onAudio(samples) {
            out.enqueue(samples);
            if (!started) { started = true; ready(); }
            if ((out.desiredSize ?? 1) <= 0) await new Promise<void>((ok) => { room = ok; });
          },
        });
        if (said !== undefined) s.say(said);
        return s;
      });
      if (take !== undefined) {
        const t = { speech, on: true };
        takes.set(take, t);
        speech.over.then(() => { try { out.close(); } catch { /* it was cancelled */ } }, (err: unknown) => { try { out.error(why(err)); } catch { /* it was cancelled */ } }).finally(() => {
          t.on = false;
          (setTimeout(() => takes.delete(take), KEEP_MS) as { unref?(): void }).unref?.();
        });
        return stream;
      }
      const all = speech.finish();
      if (name !== undefined) {
        wholes.set(name, speech);
        // A name that was given again since is the newer text's.
        speech.over.catch(() => undefined).finally(() => void (setTimeout(() => { if (wholes.get(name) === speech) wholes.delete(name); }, KEEP_MS) as { unref?(): void }).unref?.());
      }
      all.then(() => { try { out.close(); } catch { /* it was cancelled */ } ready(); }, (err: unknown) => { if (started) try { out.error(why(err)); } catch { /* it was cancelled */ } });
      await Promise.race([begun, all.catch((err: unknown) => { throw why(err); })]);
      return stream;
    },

    async say(args) {
      const t = takes.get(text(args.take) ?? "");
      if (t === undefined || !t.on) return { on: false };
      const more = text(args.text);
      if (more !== undefined) t.speech.say(more);
      if (args.end === true) void t.speech.finish();
      else if (args.flush === true) t.speech.flush();
      return { on: true };
    },

    async heard(args) {
      const seconds = typeof args.seconds === "number" && args.seconds > 0 ? args.seconds : 0;
      return takes.get(text(args.take) ?? "")?.speech.heard(seconds);
    },

    async spent(args) {
      const take = text(args.take);
      const s = (take !== undefined ? takes.get(take)?.speech : wholes.get(text(args.name) ?? ""))?.spent();
      if (s === undefined) return undefined;
      const { costUsd, ...rest } = s;
      // Nothing was taken yet, or nothing at all: what the provider makes of that isn't known.
      return s.characters === 0 ? rest : { ...rest, costUsd };
    },

    async ready(_, ctx) {
      const m = models[0]!;
      const why = await keyTrouble(ctx, `${m.endpoint}${SPEAK_WIRES[m.provider]!.check}`, o.auth, o.name);
      return why === undefined ? { ready: true } : { ready: false, why };
    },

    async voices(args, ctx) {
      const language = text(args?.language), search = text(args?.search);
      try {
        return await withHostKey(ctx, o.auth, (apiKey) => speechVoices({ model: modelOf(args?.model).id, apiKey, signal: ctx.signal, ...(language !== undefined ? { language } : {}), ...(search !== undefined ? { search } : {}) }));
      } catch (err) {
        if (ctx.signal.aborted) throw err;
        return { note: whyNot(err, { ...doing, what: "list its voices", it: "list its voices" }) };
      }
    },
  };
}
