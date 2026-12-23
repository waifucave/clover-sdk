// A provider's speaking models as the handlers a speaking plugin exports: `speak` (a text, as its sound while it is made), `ready` (whether the person's key is
// there) and `voices` (what to choose from). The sister of `speechListenerHandlers`.
//
// The key stays with the host, as there. `speak` answers once the first sound is there: until then a failure rejects it with one plain sentence for the person.
import { keyTrouble, whyNot, withHostKey, type SpeechHandlerContext } from "./plugin-words.ts";
import { openSpeech, speechVoices, voiceModel, type Voice } from "./speak.ts";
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
const text = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

export function speechSpeakerHandlers(o: SpeechSpeakerOptions): {
  speak(args: { text?: unknown; voice?: unknown; model?: unknown; format?: unknown; language?: unknown; speed?: unknown }, ctx: SpeechHandlerContext): Promise<ReadableStream<Uint8Array>>;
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
  const doing = { name: o.name, aim: "To speak", what: "speak with this voice", it: "speak it" };

  return {
    async speak(args, ctx) {
      const said = text(args.text), language = text(args.language), voice = text(args.voice);
      const format = args.format ?? "pcm16-24k", rate = Number(RATE.exec(String(format))?.[1]) * 1_000;
      if (said === undefined) throw new TypeError("a speaker is given a text");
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
          ...(voice !== undefined ? { voice } : {}), ...(language !== undefined ? { language } : {}), ...(typeof args.speed === "number" ? { speed: args.speed } : {}),
          async onAudio(samples) {
            out.enqueue(samples);
            if (!started) { started = true; ready(); }
            if ((out.desiredSize ?? 1) <= 0) await new Promise<void>((ok) => { room = ok; });
          },
        });
        s.say(said);
        return s;
      });
      const all = speech.finish();
      all.then(() => { try { out.close(); } catch { /* it was cancelled */ } ready(); }, (err: unknown) => { if (started) try { out.error(why(err)); } catch { /* it was cancelled */ } });
      await Promise.race([begun, all.catch((err: unknown) => { throw why(err); })]);
      return stream;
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
