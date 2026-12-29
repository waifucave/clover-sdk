// Image generation: which providers make a picture from words (and change one they are given), with which model, sizes, formats, limits and price. The sister of
// `speech.ts` and `voice.ts`: a list of its own beside the language models', whose rows never reach a session's model picker.
//
// Every fact is the maker's own: from its published SDK, or from its documentation pages (`sources`) as a web search quoted them on `readOn`. These pages were
// not opened themselves, unlike those of the speech lists. What the maker doesn't state, or states in two ways, is left out here, never guessed. No row has
// been run against a real account by this repository.

/** How a request is made and answered: the provider's own call. */
export type ImageProtocol =
  /** `POST /images/generations` as JSON and `/images/edits` as a form; the pictures come back in base64. */
  | "openai-images"
  /** OpenAI's addresses, both as JSON, with `aspect_ratio` and `resolution` for a size. */
  | "xai-images"
  /** Gemini's `:generateContent`, asked for a picture; `imageConfig` holds its shape. */
  | "google-generate-content"
  /** `POST /images`, one form for every maker's model. */
  | "openrouter-images"
  /** A job: `POST /<model>` answers an address to ask until the picture is ready. */
  | "bfl-jobs"
  /** `POST /v1/images/generations`, answered with addresses to fetch. */
  | "recraft-images"
  /** `POST /v2/image/generate/<model>`. */
  | "ideogram-generate"
  /** `POST /v2beta/stable-image/generate/<model>` as a form, answered with the picture's bytes. */
  | "stability-generate";

/** What one picture costs. `size` and `quality` say for which; absent: for every one. */
export interface ImagePrice {
  usd: number;
  /** One of the row's `sizes.named`. */
  size?: string;
  /** One of the row's `qualities`. */
  quality?: string;
  /** The first day it holds (ISO date, UTC). Absent: from the start. */
  from?: string;
}

/** US dollars per million tokens. */
export interface ImageTokenPrice {
  textIn: number;
  textCached?: number;
  imageIn: number;
  imageCached?: number;
  imageOut: number;
  /** The words and the thinking that come beside a picture, where the provider bills them. */
  textOut?: number;
}

/** By the output's area, each megapixel begun counting as a whole one. */
export interface ImageAreaPrice {
  firstMegapixelUsd: number;
  nextMegapixelUsd: number;
}

export interface ImageSizes {
  /** The names a request can give, smallest first (`1K`). What pixels they come to depends on the shape. */
  named?: readonly string[];
  /** The only `WIDTHxHEIGHT` it takes. */
  exact?: readonly string[];
  /** Any width and height within these bounds. */
  custom?: { multipleOf?: number; minEdge?: number; maxEdge?: number; minPixels?: number; maxPixels?: number; /** The longer side over the shorter one. */ maxRatio?: number };
}

export interface ImageModelDescriptor {
  /** `<provider>/<upstream id>`. */
  id: string;
  /** The provider a person connects: a `providers.json` id, except those of `IMAGE_ONLY_PROVIDERS`, which have no language model and so no row there. */
  provider: string;
  upstreamId: string;
  displayName: string;
  endpoint: string;
  protocol: ImageProtocol;
  authKinds: readonly "api-key"[];
  /** The header the key goes in; in `authorization` it stands after `Bearer`. */
  keyHeader: "authorization" | "x-goog-api-key" | "x-key" | "api-key";
  /** What it takes beside words. `images`: the most pictures of one request, to change or to go by; 0: words alone. */
  takes: { images?: number; mask?: true; maxImageBytes?: number; imageTypes?: readonly ImageFormat[] };
  sizes: ImageSizes;
  /** The shapes a request can name, width first. Absent: it names none, or takes any. */
  aspectRatios?: readonly string[];
  /** Lowest first; a name that lets the model choose (`auto`) isn't one. */
  qualities?: readonly string[];
  /** The most pictures of one call. */
  maxCount?: number;
  /** What it can be asked to answer in, its own choice first. */
  formats?: readonly ImageFormat[];
  /** Whether a request can ask for a see-through background. */
  transparent?: true;
  maxPromptChars?: number;
  /** One picture's price, in the order of its sizes and days. With `estimated` it follows from `tokens`, as the provider reckons it. Empty where only `tokens` or `area` hold. */
  price: readonly ImagePrice[];
  estimated?: true;
  tokens?: ImageTokenPrice;
  area?: ImageAreaPrice;
  /** What each picture that is given costs beside the one that comes back, where that has its own price. */
  perInputImageUsd?: number;
  /** Whether unfinished pictures can be streamed. Absent: the provider doesn't say. */
  streams?: boolean;
  /** Whether this package's sister makes pictures with it (`makeImages`). */
  built: boolean;
  /** The first day it is no longer served, as the provider announced it (ISO date, UTC). */
  endsOn?: string;
  /** The upstream id its provider names in its place. Alone, it says that the model is deprecated with no day named. */
  successor?: string;
  sources: readonly string[];
  readOn: string;
  $comment?: string;
}

export type ImageFormat = "png" | "jpeg" | "webp" | "svg" | "gif";

/** Providers that make pictures and have no language model here. */
export const IMAGE_ONLY_PROVIDERS: readonly string[] = [];

const READ = "2026-12-29";
const OPENAI = {
  provider: "openai", endpoint: "https://api.openai.com/v1", protocol: "openai-images", authKinds: ["api-key"], keyHeader: "authorization", readOn: READ,
  takes: { images: 16, mask: true, maxImageBytes: 50 * 1024 * 1024, imageTypes: ["png", "webp", "jpeg"] },
  sizes: { named: ["1024x1024", "1536x1024", "1024x1536"], custom: { multipleOf: 16, maxEdge: 3_840, minPixels: 655_360, maxPixels: 8_294_400, maxRatio: 3 } },
  maxCount: 10, formats: ["png", "webp", "jpeg"], transparent: true, maxPromptChars: 32_000, streams: true, built: false,
  price: [], tokens: { textIn: 5, textCached: 1.25, imageIn: 8, imageCached: 2, imageOut: 30 },
} as const satisfies Partial<ImageModelDescriptor>;
const OPENAI_PAGES = ["https://developers.openai.com/api/docs/guides/image-generation", "https://developers.openai.com/api/docs/pricing", "https://developers.openai.com/api/docs/deprecations", "https://www.npmjs.com/package/openai/v/7.82.1"];
const OPENAI_QUALITIES = ["low", "medium", "high", "xhigh", "max"] as const;
const OPENAI_NOTE = "Billed by tokens: how many a picture takes depends on its size, quality and model, and the answer says so. A mask is a PNG of the first picture's size, under 4 MB. GIF and SVG are for accounts let into them.";

export const IMAGE_MODELS: readonly ImageModelDescriptor[] = [
  { ...OPENAI, id: "openai/gpt-image-2.6-sunburst", upstreamId: "gpt-image-2.6-sunburst", displayName: "GPT Image 2.6 Sunburst", qualities: OPENAI_QUALITIES, sources: ["https://developers.openai.com/api/docs/models/gpt-image-2.6-sunburst", ...OPENAI_PAGES], $comment: OPENAI_NOTE },
  { ...OPENAI, id: "openai/gpt-image-2.6-flare", upstreamId: "gpt-image-2.6-flare", displayName: "GPT Image 2.6 Flare", qualities: OPENAI_QUALITIES, sources: ["https://developers.openai.com/api/docs/models/gpt-image-2.6-flare", ...OPENAI_PAGES], $comment: OPENAI_NOTE },
  { ...OPENAI, id: "openai/gpt-image-2.5-sunburst", upstreamId: "gpt-image-2.5-sunburst", displayName: "GPT Image 2.5 Sunburst", qualities: OPENAI_QUALITIES, sources: ["https://developers.openai.com/api/docs/models/gpt-image-2.5-sunburst", ...OPENAI_PAGES], $comment: `${OPENAI_NOTE} Above 2560x1440 its sizes are experimental.` },
  { ...OPENAI, id: "openai/gpt-image-2.5-flare", upstreamId: "gpt-image-2.5-flare", displayName: "GPT Image 2.5 Flare", qualities: OPENAI_QUALITIES, sources: ["https://developers.openai.com/api/docs/models/gpt-image-2.5-flare", ...OPENAI_PAGES], $comment: `${OPENAI_NOTE} Above 2560x1440 its sizes are experimental.` },
  {
    ...OPENAI, id: "openai/gpt-image-2", upstreamId: "gpt-image-2", displayName: "GPT Image 2", qualities: ["low", "medium", "high"], endsOn: "2027-02-10", successor: "gpt-image-2.6-sunburst",
    sources: ["https://developers.openai.com/api/docs/models/gpt-image-2", ...OPENAI_PAGES], $comment: `${OPENAI_NOTE} A see-through background is a preview here. Its page names gpt-image-2.6-flare as a successor too. gpt-image-1, 1-mini and 1.5, chatgpt-image-latest, dall-e-2 and dall-e-3 are shut down and have no row.`,
  },
];

/** The image models of one connected provider. */
export function imageModelsOf(provider: string): readonly ImageModelDescriptor[] {
  return IMAGE_MODELS.filter((m) => m.provider === provider);
}

/** What one picture costs on that day, or `undefined` where the row has no price for it: a size or quality it doesn't list, or a model billed by `tokens` or `area` alone. */
export function imagePriceAt(m: Pick<ImageModelDescriptor, "price">, at: Date, which: { size?: string; quality?: string } = {}): number | undefined {
  const day = at.toISOString().slice(0, 10);
  let now: number | undefined;
  for (const p of m.price) {
    if ((p.size === undefined || p.size === which.size) && (p.quality === undefined || p.quality === which.quality) && (p.from === undefined || p.from <= day)) now = p.usd;
  }
  return now;
}

/** Whether the provider no longer serves it at `at`. */
export function imageModelEnded(m: Pick<ImageModelDescriptor, "endsOn">, at: Date = new Date()): boolean {
  return m.endsOn !== undefined && at.toISOString().slice(0, 10) >= m.endsOn;
}
