// A speech model as the two handlers a listening plugin exports: `listen` (one recording, written down) and `ready` (whether the person's key is there and it
// writes down the language he speaks). Beside `modelAdapterHandlers`, which does the same for a model plugin, and `speechSpeakerHandlers`, its sister.
//
// The key stays with the host: the requests go through its keyed fetch, which adds the plugin's `auth` entry, and this code sees a placeholder. What goes wrong
// is answered as `{ note }`, one plain sentence for the person (`plugin-words.ts`).
import { keyTrouble, whyNot, withHostKey, type SpeechHandlerContext } from "./plugin-words.ts";
import { speechModel, transcribe, type AudioFile } from "./transcribe.ts";
import { SPEECH_WIRES } from "./wire.ts";

export type { SpeechHandlerContext } from "./plugin-words.ts";

export interface SpeechListenerOptions {
  /** A speech model's id (`SPEECH_MODELS`). */
  model: string;
  /** The plugin's `auth` entry whose key the host adds. */
  auth: string;
  /** The provider, as the person knows it ("OpenAI"). */
  name: string;
}

/** The `format`s a recording may come in: the host's name for raw 16 kHz samples, or a file. */
const FORMATS: Readonly<Record<string, AudioFile | "pcm16">> = { "pcm16-16k": "pcm16", wav: "wav", mp3: "mp3", flac: "flac", ogg: "ogg", opus: "ogg", m4a: "m4a", webm: "webm" };
const base = (l: string): string => l.toLowerCase().split(/[-_]/)[0]!;

export function speechListenerHandlers(o: SpeechListenerOptions): {
  listen(args: { audio?: unknown; format?: unknown; language?: unknown }, ctx: SpeechHandlerContext): Promise<{ text: string; /** The length of the sound. */ seconds?: number; /** Absent where neither the provider nor the sound says how much there was. */ costUsd?: number } | { note: string }>;
  ready(args: { language?: unknown } | null | undefined, ctx: SpeechHandlerContext): Promise<{ ready: boolean; why?: string; languages?: readonly string[] }>;
} {
  const model = speechModel(o.model);
  if (model === undefined) throw new TypeError(`"${o.model}" isn't a speech-to-text model`);

  return {
    async listen(args, ctx) {
      const format = FORMATS[String(args.format)];
      if (!(args.audio instanceof Uint8Array) || format === undefined) throw new TypeError("a listener is given a recording, as its audio and format");
      const { audio } = args;
      try {
        const { text, seconds, costUsd } = await withHostKey(ctx, o.auth, (apiKey) => transcribe({
          model: model.id, audio, format, apiKey, signal: ctx.signal, ...(typeof args.language === "string" && args.language !== "" ? { language: args.language } : {}),
        }));
        return { text, ...(seconds !== undefined ? { seconds } : {}), ...(costUsd !== undefined ? { costUsd } : {}) };
      } catch (err) {
        if (ctx.signal.aborted) throw err;
        return { note: whyNot(err, { name: o.name, aim: "To write down what you say", what: "write down speech", it: "write it down" }) };
      }
    },

    async ready(args, ctx) {
      const { languages } = model;
      const answer = languages !== undefined ? { languages } : {};
      const language = args?.language;
      if (typeof language === "string" && language !== "" && languages !== undefined && !languages.some((l) => base(l) === base(language) || (base(language) === "zh" && base(l) === "cmn"))) {
        return { ready: false, why: "it doesn't write down the language you speak", ...answer };
      }
      const why = await keyTrouble(ctx, `${model.endpoint}${SPEECH_WIRES[model.provider]!.check}`, o.auth, o.name);
      return { ready: why === undefined, ...(why !== undefined ? { why } : {}), ...answer };
    },
  };
}
