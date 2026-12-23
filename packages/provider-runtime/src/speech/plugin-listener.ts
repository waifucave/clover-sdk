// A speech model as the two handlers a listening plugin exports: `listen` (one recording, written down) and `ready` (whether the person's key is there and it
// writes down the language he speaks). Beside `modelAdapterHandlers`, which does the same for a model plugin.
//
// The key stays with the host: the requests go through its keyed fetch, which adds the plugin's `auth` entry, and this code sees a placeholder. What goes wrong
// is answered as `{ note }`, one plain sentence for the person; it holds neither the sound, nor the words, nor anything the provider sent.
import { randomUUID } from "node:crypto";
import { keyedTransport } from "../adapter-interface/keyed-bridge.ts";
import type { KeyedFetch } from "../adapter-interface/types.ts";
import type { ModelHandlerContext } from "../adapter-interface/plugin-handlers.ts";
import { ProviderRequestError, runWithProviderTransport } from "../http.ts";
import { speechModel, transcribe, type AudioFile } from "./transcribe.ts";
import { SPEECH_WIRES } from "./wire.ts";

/** What these handlers use of the host's handler context. */
export type SpeechHandlerContext = { readonly signal: AbortSignal; readonly api: { readonly net: Pick<ModelHandlerContext["api"]["net"], "fetch"> } };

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
/** How long `ready` waits for the provider before it takes the key as good: a slow network isn't the person's set-up. */
const READY_MS = 5_000;
const base = (l: string): string => l.toLowerCase().split(/[-_]/)[0]!;

export function speechListenerHandlers(o: SpeechListenerOptions): {
  listen(args: { audio?: unknown; format?: unknown; language?: unknown }, ctx: SpeechHandlerContext): Promise<{ text: string } | { note: string }>;
  ready(args: { language?: unknown } | null | undefined, ctx: SpeechHandlerContext): Promise<{ ready: boolean; why?: string; languages?: readonly string[] }>;
} {
  const model = speechModel(o.model);
  if (model === undefined) throw new TypeError(`"${o.model}" isn't a speech-to-text model`);
  const keyless = `add your ${o.name} key in Settings first`;

  /** Why it wasn't written down, as the person can act on it. */
  const why = (err: unknown): string => {
    const e = err instanceof ProviderRequestError ? err : undefined;
    if (e?.code === "auth" && e.status === undefined) return `To write down what you say, ${keyless}.`;
    if (e?.code === "billing") return `Your ${o.name} account has no credit left.`;
    if (e?.status === 401) return `${o.name} didn't take your key.`;
    if (e?.status === 403 || e?.status === 404) return `${o.name} doesn't let your account write down speech.`;
    if (e?.code === "rate_limit") return `${o.name} is busy. Try again in a moment.`;
    if (e?.code === "network" || e?.code === "timeout" || e?.code === "stall") return `${o.name} couldn't be reached.`;
    return `${o.name} couldn't write it down.`;
  };

  return {
    async listen(args, ctx) {
      const format = FORMATS[String(args.format)];
      if (!(args.audio instanceof Uint8Array) || format === undefined) throw new TypeError("a listener is given a recording, as its audio and format");
      const { audio } = args;
      // Any text no request holds by itself: the host's fetch puts the key where it stands.
      const placeholder = `speech-key-${randomUUID()}`;
      const fetch: KeyedFetch = (url, init, options) => ctx.api.net.fetch(url, init as RequestInit | undefined, options);
      try {
        const { text } = await runWithProviderTransport(keyedTransport(fetch, placeholder, o.auth), () => transcribe({
          model: model.id, audio, format, apiKey: placeholder, signal: ctx.signal, ...(typeof args.language === "string" && args.language !== "" ? { language: args.language } : {}),
        }));
        return { text };
      } catch (err) {
        if (ctx.signal.aborted) throw err;
        return { note: why(err) };
      }
    },

    async ready(args, ctx) {
      const { languages } = model;
      const answer = languages !== undefined ? { languages } : {};
      const language = args?.language;
      if (typeof language === "string" && language !== "" && languages !== undefined && !languages.some((l) => base(l) === base(language) || (base(language) === "zh" && base(l) === "cmn"))) {
        return { ready: false, why: "it doesn't write down the language you speak", ...answer };
      }
      try {
        // Free, and it asks for the key. A key that is refused is said here; anything else isn't the person's set-up, and the first recording says what it is.
        const res = await ctx.api.net.fetch(`${model.endpoint}${SPEECH_WIRES[model.provider]!.check}`, { signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(READY_MS)]) }, { auth: o.auth });
        await res.body?.cancel().catch(() => undefined);
        if (res.status === 401) return { ready: false, why: `${o.name} didn't take your key`, ...answer };
      } catch (err) {
        if ((err as { code?: unknown } | null)?.code === "no_credential") return { ready: false, why: keyless, ...answer };
      }
      return { ready: true, ...answer };
    },
  };
}
