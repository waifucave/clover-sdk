// A provider's image models as the handlers a plugin that owns its key exports: `ready` (whether the person's key is there), `models` (what there is to choose from,
// with what a picture costs), `quote` (what one call would draw and cost, before it is made) and `draw` (a stream of bytes). The sister of `speechListenerHandlers`.
//
// The key stays with the host: the request goes through its keyed fetch, which adds the plugin's `auth` entry, and this code sees a placeholder. What comes to
// nothing is answered as `{ refused }`, one plain sentence; a picture is never asked for twice.
import { randomUUID } from "node:crypto";
import { IMAGE_MODELS, imageModelEnded, imagePriceAt, type ImageFormat, type ImageModelDescriptor } from "@waifucave/clover-provider-catalog";
import { keyedTransport } from "../adapter-interface/keyed-bridge.ts";
import type { KeyedFetch, KeyedFetchInit } from "../adapter-interface/types.ts";
import { ProviderRequestError, runWithProviderTransport } from "../http.ts";
import { keyTrouble, keyless, type SpeechHandlerContext } from "../speech/plugin-words.ts";
import { imageRequestTrouble, makeImages, noPicture, type GivenImage, type ImageRequest } from "./make.ts";

/** What these handlers use of the host's handler context. */
export type ImageHandlerContext = SpeechHandlerContext;

export interface ImagePluginOptions {
  /** The catalogue's provider id of the rows: the ones it can call are offered. */
  provider: "openai" | "google";
  /** The plugin's `auth` entry whose key the host adds. */
  auth: string;
  /** The provider, as the person knows it ("OpenAI"). */
  name: string;
  /** The day the rows and prices are read at (a test's). */
  now?: () => Date;
}

/** A model to choose, and what it can be asked for. */
export interface ImageChoice {
  id: string;
  title: string;
  /** What a picture costs, in a few words. */
  words: string;
  /** One picture at the size it has unless asked, where the maker states a price for a picture. */
  usd?: number;
  /** Dollars for a million tokens of a picture, where it is billed by tokens. */
  usdPerMillion?: number;
  sizes: readonly string[];
  aspectRatios: readonly string[];
  qualities: readonly string[];
  formats: readonly ImageFormat[];
  /** The most pictures of one call. */
  maxCount: number;
  /** The most pictures that can be given to change or to go by. */
  takesImages: number;
  mask: boolean;
  transparent: boolean;
}

/** What one call would draw and cost. */
export interface ImageQuote {
  model: string;
  title: string;
  count: number;
  size?: string;
  /** All its pictures together, where the maker states a price for a picture. */
  usd?: number;
  words: string;
}

export interface ImageAsked {
  model?: unknown;
  prompt?: unknown;
  images?: unknown;
  mask?: unknown;
  size?: unknown;
  aspectRatio?: unknown;
  quality?: unknown;
  count?: unknown;
  format?: unknown;
  transparent?: unknown;
}

/** The first line of what `draw` sends, as JSON; the pictures' bytes follow it in this order, with nothing between. */
export type ImageDrawn =
  | { model: string; images: { format: ImageFormat; bytes: number }[]; costUsd?: number }
  /** `billed: "maybe"`: the provider was asked, and nothing says that it doesn't bill this. */
  | { refused: string; billed?: "maybe" };

/** A free request that asks for the key. */
const CHECK: Readonly<Record<ImagePluginOptions["provider"], string>> = { openai: "https://api.openai.com/v1/models", google: "https://generativelanguage.googleapis.com/v1beta/models" };

/** Both waits, and the silence between, fit the ten minutes a host gives one call. */
const BEGIN_MS = 420_000;
const ARRIVE_MS = 150_000;
/** The host's fetch takes a body whole up to 16 MB; a larger one goes as a stream. */
const WHOLE_BYTES = 15 * 1024 * 1024;
const PIECE_BYTES = 64 * 1024;

const text = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const line = (d: ImageDrawn): Uint8Array => new TextEncoder().encode(`${JSON.stringify(d)}\n`);
const money = (usd: number): string => `$${usd < 0.01 ? usd.toFixed(4) : Number(usd.toFixed(3)).toString()}`;

/** What one picture costs that day, at the size and quality asked for. Without a size: Google draws 1K ("If not specified, the model will use default value `1K`", @google/genai 3.12.0); OpenAI chooses one itself, so there is no price for it. */
function each(m: ImageModelDescriptor, day: Date, size: string | undefined, quality: string | undefined): number | undefined {
  const at = size ?? (m.sizes.named?.includes("1K") === true ? "1K" : undefined);
  return imagePriceAt(m, day, { ...(at !== undefined ? { size: at } : {}), ...(quality !== undefined ? { quality } : {}) });
}

function sized(body: KeyedFetchInit["body"] | undefined): KeyedFetchInit["body"] | undefined {
  const bytes = typeof body === "string" && body.length > WHOLE_BYTES / 4 ? new TextEncoder().encode(body) : body instanceof Uint8Array ? body : undefined;
  if (bytes === undefined || bytes.length <= WHOLE_BYTES) return body;
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (at >= bytes.length) return c.close();
      c.enqueue(bytes.subarray(at, (at += PIECE_BYTES)));
    },
  });
}

const sentence = (s: string): string => (/[.!?…]$/.test(s) ? s : `${s}.`);

/** Why it came to nothing, as the person can act on it: in the provider's own words where it gave some. */
function whyNoPicture(err: unknown, name: string, title: string): { refused: string; billed?: "maybe" } {
  const e = err instanceof ProviderRequestError ? err : undefined;
  const { words, ran } = noPicture(err);
  const why = (lead: string, otherwise: string): string => (words === undefined ? otherwise : sentence(`${lead}: ${words}`));
  if (e?.code === "auth" && e.status === undefined) return { refused: `To draw, ${keyless(name)}.` };
  if (e?.code === "billing") return { refused: why(`Your ${name} account can't pay for this`, `Your ${name} account has no credit left.`) };
  // The provider's sentence here can hold a part of the key.
  if (e?.status === 401) return { refused: `${name} didn't take your key.` };
  if (e?.status === 404 || (e?.status === 403 && e.code === "auth")) return { refused: why(`${name} doesn't let your account draw with ${title}`, `${name} doesn't let your account draw with ${title}.`) };
  if (e?.code === "rate_limit") return { refused: why(`${name} didn't take the request now`, `${name} is busy. Try again in a moment.`) };
  // What has no code of its own broke off on the way: the request was sent.
  if (e === undefined || e.code === "network" || e.code === "timeout" || e.code === "stall" || e.code === "server") {
    return { refused: `${name} didn't finish the picture. It may still be billed, so it wasn't asked for again.`, billed: "maybe" };
  }
  const billed = ran === true ? { billed: "maybe" as const } : {};
  if (e.code === "capability") {
    const blocked = /\((moderation_blocked|[A-Z_]*(?:SAFETY|PROHIBITED|BLOCK|RECITATION)[A-Z_]*)\)$/.test(e.message);
    return { refused: blocked ? why(`${name} refused to draw this`, `${name} refused to draw this: it is against its rules.`) : why(e.message, `${e.message}.`), ...billed };
  }
  return { refused: why(`${name} didn't take the request`, `${name} didn't take the request.`) };
}

export function imagePluginHandlers(o: ImagePluginOptions): {
  ready(args: unknown, ctx: ImageHandlerContext): Promise<{ ready: boolean; why?: string }>;
  models(): ImageChoice[];
  quote(args: ImageAsked | null | undefined): ImageQuote | { refused: string };
  /** A stream: one line of JSON (`ImageDrawn`), then the pictures. A host carries an answer as one message of a few megabytes; pictures can be more. */
  draw(args: ImageAsked, ctx: ImageHandlerContext): AsyncGenerator<Uint8Array, void, undefined>;
} {
  const day = (): Date => o.now?.() ?? new Date();
  const all = IMAGE_MODELS.filter((m) => m.provider === o.provider && m.built);
  if (all.length === 0) throw new TypeError(`"${o.provider}" has no image model this package calls`);
  const rows = (): ImageModelDescriptor[] => all.filter((m) => !imageModelEnded(m, day()));
  const row = (id: unknown): ImageModelDescriptor | undefined => rows().find((m) => m.id === id);
  const none = (id: unknown): { refused: string } => ({ refused: `${o.name} has no image model "${String(id)}".` });

  /** What was asked for, as `makeImages` takes it; a value of another kind is left out. */
  const request = (m: ImageModelDescriptor, a: ImageAsked): ImageRequest => ({
    model: m.id,
    prompt: typeof a.prompt === "string" ? a.prompt : "",
    ...(Array.isArray(a.images) ? { images: a.images as readonly GivenImage[] } : {}),
    ...(a.mask instanceof Uint8Array ? { mask: a.mask } : {}),
    ...(text(a.size) !== undefined ? { size: text(a.size)! } : {}),
    ...(text(a.aspectRatio) !== undefined ? { aspectRatio: text(a.aspectRatio)! } : {}),
    ...(text(a.quality) !== undefined ? { quality: text(a.quality)! } : {}),
    ...(typeof a.count === "number" ? { count: a.count } : {}),
    ...(text(a.format) !== undefined ? { format: text(a.format) as ImageFormat } : {}),
    ...(a.transparent === true ? { transparent: true } : {}),
  });

  return {
    async ready(_args, ctx) {
      const why = await keyTrouble(ctx, CHECK[o.provider], o.auth, o.name);
      return { ready: why === undefined, ...(why !== undefined ? { why } : {}) };
    },

    models() {
      return rows().map((m) => {
        const usd = each(m, day(), undefined, undefined);
        const perMillion = usd === undefined ? m.tokens?.imageOut : undefined;
        return {
          id: m.id, title: m.displayName, words: usd === undefined ? "billed by tokens" : `about ${money(usd)} a picture`, ...(usd !== undefined ? { usd } : {}),
          ...(perMillion !== undefined ? { usdPerMillion: perMillion } : {}),
          sizes: m.sizes.named ?? m.sizes.exact ?? [], aspectRatios: m.aspectRatios ?? [], qualities: m.qualities ?? [], formats: m.formats ?? [],
          maxCount: m.maxCount ?? 1, takesImages: m.takes.images ?? 0, mask: m.takes.mask === true, transparent: m.transparent === true,
        };
      });
    },

    quote(args) {
      const a = args ?? {};
      const m = row(a.model);
      if (m === undefined) return none(a.model);
      const r = request(m, a);
      // The pictures given aren't needed to say what it costs: their number and kind are checked when it is drawn.
      const { images: _given, mask: _mask, ...asked } = r;
      const why = imageRequestTrouble(m, { ...asked, prompt: asked.prompt || "a picture" });
      if (why !== undefined) return { refused: `${why}.` };
      const count = r.count ?? 1;
      const one = each(m, day(), r.size, r.quality);
      const usd = one === undefined ? undefined : Number((one * count).toFixed(6));
      return {
        model: m.id, title: m.displayName, count, ...(r.size !== undefined ? { size: r.size } : {}), ...(usd !== undefined ? { usd } : {}),
        words: usd === undefined ? "billed by tokens" : `about ${money(usd)}`,
      };
    },

    async *draw(args, ctx) {
      const m = row(args.model);
      if (m === undefined) return yield line(none(args.model));
      // Any text no request holds by itself.
      const placeholder = `image-key-${randomUUID()}`;
      // A large picture takes longer to begin than the silence the host's fetch allows unless asked.
      const fetch: KeyedFetch = (url, init, options) =>
        ctx.api.net.fetch(url, { ...init, body: sized(init?.body) } as RequestInit, { ...options, idleTimeoutMs: BEGIN_MS });
      try {
        const made = await runWithProviderTransport(keyedTransport(fetch, placeholder, o.auth), () =>
          makeImages({ ...request(m, args), apiKey: placeholder, signal: ctx.signal, timeoutMs: BEGIN_MS, bodyTimeoutMs: ARRIVE_MS }));
        yield line({ model: m.id, images: made.images.map((i) => ({ format: i.format, bytes: i.bytes.length })), ...(made.costUsd !== undefined ? { costUsd: made.costUsd } : {}) });
        for (const image of made.images) yield image.bytes;
      } catch (err) {
        if (ctx.signal.aborted) throw err;
        yield line(whyNoPicture(err, o.name, m.displayName));
      }
    },
  };
}
