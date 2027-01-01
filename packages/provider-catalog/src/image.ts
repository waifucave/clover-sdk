// Image generation: which providers make a picture from words (and change one they are given), with which model, sizes, formats, limits and price. The sister of
// `speech.ts` and `voice.ts`: a list of its own beside the language models', whose rows never reach a session's model picker.
//
// Every fact is the maker's own: from its published SDK, or from its documentation pages (`sources`) as a web search quoted them on `readOn`. Not every page was
// opened itself, unlike those of the speech lists: opened and read on 2026-12-29 were Black Forest Labs' price pages, xAI's, OpenRouter's two endpoint lists,
// Ideogram's 4.6 and 4.5 references, Stability's release notes, and Google's and OpenAI's pages for what a row here says of transparency, 2.5 Flash Image's
// price, 3.1 Flash Image's end and a refused prompt; on 2026-12-30, OpenAI's table of what one picture takes ("Calculating costs"). What the maker doesn't state, or states in two ways, is left out here, never guessed. No row has been run
// against a real account by this repository.
import { stampSpecialty, type SpecialtyIdentity } from "./specialty.ts";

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
  | "ideogram-generate";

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
  /** Absent: the provider names no price for words apart. */
  textIn?: number;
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

export interface ImageModelDescriptor extends Partial<SpecialtyIdentity> {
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
export const IMAGE_ONLY_PROVIDERS: readonly string[] = ["black-forest-labs", "recraft", "ideogram"];

const READ = "2026-12-29";
// What one picture takes of output tokens, by OpenAI's guide ("Calculating costs"): at 1024x1024, then at 1536x1024, which 1024x1536 takes too. What goes in and
// the unfinished pictures that are streamed (100 tokens each) are left out. It gives no number for another size, nor for a size or quality left to the model.
const OPENAI_SIZES = ["1024x1024", "1536x1024", "1024x1536"] as const;
type OpenAiTokens = Readonly<Record<string, readonly [square: number, oblong: number]>>;
const OPENAI_2_6: OpenAiTokens = { low: [824, 664], medium: [1449, 1132], high: [1756, 1372], xhigh: [3122, 2459], max: [7024, 5488] };
const OPENAI_2_5: OpenAiTokens = { low: [196, 158], medium: [439, 343], high: [1756, 1372], xhigh: [3122, 2459], max: [7024, 5488] };
const OPENAI_2: OpenAiTokens = { low: [196, 158], medium: [1756, 1372], high: [7024, 5488] };
const OPENAI_TOKENS = { textIn: 5, textCached: 1.25, imageIn: 8, imageCached: 2, imageOut: 30 } as const;
const openaiPrices = (table: OpenAiTokens): ImagePrice[] =>
  Object.entries(table).flatMap(([quality, [square, oblong]]) =>
    OPENAI_SIZES.map((size) => ({ usd: Math.round((size === "1024x1024" ? square : oblong) * OPENAI_TOKENS.imageOut) / 1e6, size, quality })));

const OPENAI = {
  provider: "openai", endpoint: "https://api.openai.com/v1", protocol: "openai-images", authKinds: ["api-key"], keyHeader: "authorization", readOn: "2026-12-30",
  takes: { images: 16, mask: true, maxImageBytes: 50 * 1024 * 1024, imageTypes: ["png", "webp", "jpeg"] },
  sizes: { named: OPENAI_SIZES, custom: { multipleOf: 16, maxEdge: 3_840, minPixels: 655_360, maxPixels: 8_294_400, maxRatio: 3 } },
  maxCount: 10, formats: ["png", "webp", "jpeg"], transparent: true, maxPromptChars: 32_000, streams: true, built: true,
  estimated: true, tokens: OPENAI_TOKENS,
} as const satisfies Partial<ImageModelDescriptor>;
const OPENAI_PAGES = ["https://developers.openai.com/api/docs/guides/image-generation?api=image", "https://developers.openai.com/api/docs/pricing", "https://developers.openai.com/api/docs/deprecations", "https://www.npmjs.com/package/openai/v/7.82.1"];
const OPENAI_QUALITIES = ["low", "medium", "high", "xhigh", "max"] as const;
const OPENAI_NOTE = "Billed by tokens: how many a picture takes depends on its size, quality and model, and the answer says so. A price per picture is OpenAI's estimate of the picture alone, at its three named sizes and a named quality: what goes in and unfinished pictures come on top, and it gives none for another size or for `auto`. A mask is a PNG of the first picture's size, under 4 MB. GIF and SVG are for accounts let into them.";

const GOOGLE = {
  provider: "google", endpoint: "https://generativelanguage.googleapis.com", protocol: "google-generate-content", authKinds: ["api-key"], keyHeader: "x-goog-api-key", estimated: true, built: true, readOn: READ,
} as const satisfies Partial<ImageModelDescriptor>;
const GOOGLE_PAGES = ["https://aistudio.google.com/docs/image-generation", "https://aistudio.google.com/docs/pricing", "https://aistudio.google.com/docs/deprecations"];
const GOOGLE_TEN = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"] as const;
const GOOGLE_FOURTEEN = [...GOOGLE_TEN, "1:4", "4:1", "1:8", "8:1"] as const;
const GOOGLE_NOTE = "Billed by tokens; the price per picture is Google's own reckoning of them. This call has no field for a file's format or for how many pictures.";

const XAI = {
  provider: "xai", endpoint: "https://api.grok.com/v1", protocol: "xai-images", authKinds: ["api-key"], keyHeader: "authorization", maxCount: 10, built: false, readOn: READ,
  takes: { images: 5, maxImageBytes: 20 * 1024 * 1024, imageTypes: ["jpeg", "png"] },
  aspectRatios: ["1:1", "3:4", "4:3", "9:16", "16:9", "2:3", "3:2", "9:19.5", "19.5:9", "9:20", "20:9", "1:2", "2:1", "21:9", "5:2"],
} as const satisfies Partial<ImageModelDescriptor>;
const XAI_PAGES = ["https://docs.grok.com/developers/pricing", "https://docs.grok.com/developers/model-capabilities/imagine", "https://docs.x.ai/developers/model-capabilities/images/multi-image-editing", "https://docs.grok.com/developers/release-notes", "https://pypi.org/project/xai-sdk/1.21.0/"];

const OPENROUTER = {
  provider: "openrouter", endpoint: "https://openrouter.ai/api/v1", protocol: "openrouter-images", authKinds: ["api-key"], keyHeader: "authorization", takes: {}, sizes: { custom: { multipleOf: 16 } }, price: [], built: false, readOn: READ,
} as const satisfies Partial<ImageModelDescriptor>;
const OPENROUTER_PAGES = ["https://openrouter.ai/docs/guides/overview/multimodal/image-generation", "https://openrouter.ai/collections/image-models", "https://www.npmjs.com/package/@openrouter/sdk/v/1.5.291"];
const OPENROUTER_NOTE = "Two of the many its public list names (GET /images/models); each model's own list of what it takes and costs is at /images/models/<model>/endpoints. Its endpoint list prices words in, pictures in and pictures out, and no cached input. The answer says what the request cost.";

const BFL = {
  provider: "black-forest-labs", endpoint: "https://api.bfl.ai/v1", protocol: "bfl-jobs", authKinds: ["api-key"], keyHeader: "x-key", maxCount: 1, built: false, readOn: READ,
} as const satisfies Partial<ImageModelDescriptor>;
const BFL_PAGES = ["https://docs.bfl.ai/quick_start/pricing", "https://bfl.ai/pricing", "https://docs.bfl.ai/release-notes"];
const BFL_RATIOS = ["21:9", "2:1", "16:9", "3:2", "7:5", "4:3", "5:4", "1:1", "4:5", "3:4", "5:7", "2:3", "9:16", "1:2", "9:21"] as const;
const FLUX2 = { ...BFL, sizes: { custom: { multipleOf: 16, minEdge: 64, maxPixels: 4_194_304 } }, price: [], sources: [...BFL_PAGES, "https://docs.bfl.ai/flux_2", "https://help.bfl.ai/articles/6944273991-what-are-the-flux-2-technical-specifications"] } as const satisfies Partial<ImageModelDescriptor>;

const RECRAFT = {
  provider: "recraft", endpoint: "https://external.api.recraft.ai", protocol: "recraft-images", authKinds: ["api-key"], keyHeader: "authorization", maxCount: 6, maxPromptChars: 10_000, built: false, readOn: READ,
  aspectRatios: ["1:1", "2:1", "1:2", "3:2", "2:3", "4:3", "3:4", "5:4", "4:5", "6:10", "14:10", "10:14", "16:9", "9:16"],
  sources: ["https://www.recraft.ai/docs/api-reference/endpoints", "https://www.recraft.ai/docs/api-reference/pricing", "https://www.recraft.ai/docs/api-reference/appendix", "https://www.recraft.ai/docs/api-reference/models/recraft-v4-1"],
} as const satisfies Partial<ImageModelDescriptor>;
const RECRAFT_TAKES = { images: 1, maxImageBytes: 20 * 1024 * 1024, imageTypes: ["png", "jpeg", "webp"] } as const;
const RECRAFT_1K = ["1024x1024", "1536x768", "768x1536", "1280x832", "832x1280", "1216x896", "896x1216", "1152x896", "896x1152", "832x1344", "1280x896", "896x1280", "1344x768", "768x1344"] as const;
const RECRAFT_2K = ["2048x2048", "3072x1536", "1536x3072", "2560x1664", "1664x2560", "2432x1792", "1792x2432", "2304x1792", "1792x2304", "1664x2688", "2560x1792", "1792x2560", "2688x1536", "1536x2688"] as const;
const RECRAFT_NOTE = "The picture to change goes to its own address (/v1/images/imageToImage): up to 16 megapixels, 256 to 4096 pixels a side, at a price of its own.";

const IDEOGRAM = {
  provider: "ideogram", endpoint: "https://api.ideogram.ai", protocol: "ideogram-generate", authKinds: ["api-key"], keyHeader: "api-key", maxCount: 8, built: false, readOn: READ,
  sources: ["https://developer.ideogram.ai/v2/ideogram-api/models", "https://ideogram.ai/pricing/api/"],
} as const satisfies Partial<ImageModelDescriptor>;

// Stability AI has no row: it retired its image API on 10 December 2026 (https://docs.stability.ai/release-notes).

export const IMAGE_MODELS = stampSpecialty<ImageModelDescriptor>("image", [
  { ...OPENAI, id: "openai/gpt-image-2.6-sunburst", upstreamId: "gpt-image-2.6-sunburst", displayName: "GPT Image 2.6 Sunburst", qualities: OPENAI_QUALITIES, price: openaiPrices(OPENAI_2_6), sources: ["https://developers.openai.com/api/docs/models/gpt-image-2.6-sunburst", ...OPENAI_PAGES], $comment: OPENAI_NOTE },
  { ...OPENAI, id: "openai/gpt-image-2.6-flare", upstreamId: "gpt-image-2.6-flare", displayName: "GPT Image 2.6 Flare", qualities: OPENAI_QUALITIES, price: openaiPrices(OPENAI_2_6), sources: ["https://developers.openai.com/api/docs/models/gpt-image-2.6-flare", ...OPENAI_PAGES], $comment: OPENAI_NOTE },
  { ...OPENAI, id: "openai/gpt-image-2.5-sunburst", upstreamId: "gpt-image-2.5-sunburst", displayName: "GPT Image 2.5 Sunburst", qualities: OPENAI_QUALITIES, price: openaiPrices(OPENAI_2_5), sources: ["https://developers.openai.com/api/docs/models/gpt-image-2.5-sunburst", ...OPENAI_PAGES], $comment: `${OPENAI_NOTE} Above 2560x1440 its sizes are experimental.` },
  { ...OPENAI, id: "openai/gpt-image-2.5-flare", upstreamId: "gpt-image-2.5-flare", displayName: "GPT Image 2.5 Flare", qualities: OPENAI_QUALITIES, price: openaiPrices(OPENAI_2_5), sources: ["https://developers.openai.com/api/docs/models/gpt-image-2.5-flare", ...OPENAI_PAGES], $comment: `${OPENAI_NOTE} Above 2560x1440 its sizes are experimental.` },
  {
    ...OPENAI, id: "openai/gpt-image-2", upstreamId: "gpt-image-2", displayName: "GPT Image 2", qualities: ["low", "medium", "high"], price: openaiPrices(OPENAI_2), endsOn: "2027-02-10", successor: "gpt-image-2.6-sunburst",
    sources: ["https://developers.openai.com/api/docs/models/gpt-image-2", ...OPENAI_PAGES], $comment: `${OPENAI_NOTE} A see-through background is a preview here. Its page names gpt-image-2.6-flare as a successor too. gpt-image-1, 1-mini and 1.5, chatgpt-image-latest, dall-e-2 and dall-e-3 are shut down and have no row.`,
  },
  {
    ...GOOGLE, id: "google/gemini-nano-banana-3", upstreamId: "gemini-nano-banana-3", displayName: "Gemini Nano Banana 3", takes: { images: 14 }, sizes: { named: ["1K", "2K", "4K", "8K"] }, aspectRatios: GOOGLE_FOURTEEN, transparent: true,
    price: [{ usd: 0.0336, size: "1K" }, { usd: 0.0504, size: "2K" }, { usd: 0.113, size: "4K" }, { usd: 0.3402, size: "8K" }], tokens: { textIn: 1.5, imageIn: 1.5, imageOut: 30, textOut: 7.5 },
    sources: ["https://aistudio.google.com/docs/models/gemini-nano-banana-3", "https://aistudio.google.com/api-reference/generate-content", ...GOOGLE_PAGES], $comment: `${GOOGLE_NOTE} A see-through background (imageConfig.background) comes as a PNG.`,
  },
  {
    ...GOOGLE, id: "google/gemini-nano-banana-2.1", upstreamId: "gemini-nano-banana-2.1", displayName: "Gemini Nano Banana 2.1", takes: { images: 14 }, sizes: { named: ["1K", "2K", "4K"] }, aspectRatios: GOOGLE_FOURTEEN,
    price: [{ usd: 0.0336, size: "1K" }, { usd: 0.0504, size: "2K" }, { usd: 0.113, size: "4K" }], tokens: { textIn: 1.5, imageIn: 1.5, imageOut: 30, textOut: 7.5 },
    sources: ["https://aistudio.google.com/docs/models/gemini-nano-banana-2.1", ...GOOGLE_PAGES], $comment: GOOGLE_NOTE,
  },
  {
    ...GOOGLE, id: "google/gemini-3-pro-image", upstreamId: "gemini-3-pro-image", displayName: "Gemini 3 Pro Image", takes: { images: 14 }, sizes: { named: ["1K", "2K", "4K"] }, aspectRatios: GOOGLE_TEN,
    price: [{ usd: 0.134, size: "1K" }, { usd: 0.134, size: "2K" }, { usd: 0.24, size: "4K" }], tokens: { textIn: 2, imageIn: 2, imageOut: 120, textOut: 12 },
    sources: ["https://aistudio.google.com/docs/models/gemini-3-pro-image", ...GOOGLE_PAGES], $comment: `${GOOGLE_NOTE} Its page's table also shows 1:4, 4:1, 1:8 and 8:1, which another passage gives to other models alone.`,
  },
  {
    ...GOOGLE, id: "google/gemini-3.1-flash-image", upstreamId: "gemini-3.1-flash-image", displayName: "Gemini 3.1 Flash Image", takes: { images: 14 }, sizes: { named: ["512", "1K", "2K", "4K"] }, aspectRatios: GOOGLE_FOURTEEN,
    price: [{ usd: 0.045, size: "512" }, { usd: 0.067, size: "1K" }, { usd: 0.101, size: "2K" }, { usd: 0.151, size: "4K" }], tokens: { textIn: 0.5, imageIn: 0.5, imageOut: 60, textOut: 3 },
    sources: ["https://aistudio.google.com/docs/changelog", ...GOOGLE_PAGES], $comment: `${GOOGLE_NOTE} Deprecated on 2026-10-06, no day named for its end. The changelog says to move to gemini-nano-banana-2.1 and the deprecations page names gemini-nano-banana-3, so no successor is named here.`,
  },
  {
    ...GOOGLE, id: "google/gemini-3.1-flash-lite-image", upstreamId: "gemini-3.1-flash-lite-image", displayName: "Gemini 3.1 Flash-Lite Image", takes: {}, sizes: { named: ["1K"] }, aspectRatios: GOOGLE_FOURTEEN,
    price: [{ usd: 0.0336, size: "1K" }], tokens: { textIn: 0.25, imageIn: 0.25, imageOut: 30, textOut: 1.5 },
    sources: ["https://aistudio.google.com/docs/models/gemini-3.1-flash-lite-image", ...GOOGLE_PAGES], $comment: `${GOOGLE_NOTE} It takes pictures, and says it isn't made for several at once; no number is given.`,
  },
  {
    ...GOOGLE, id: "google/gemini-2.5-flash-image", upstreamId: "gemini-2.5-flash-image", displayName: "Gemini 2.5 Flash Image", takes: {}, sizes: { named: ["1K"] }, aspectRatios: GOOGLE_TEN,
    price: [{ usd: 0.039, size: "1K" }], tokens: { textIn: 0.3, imageIn: 0.3, imageOut: 30, textOut: 2.5 }, endsOn: "2027-03-15", successor: "gemini-3.1-flash-lite-image",
    sources: ["https://aistudio.google.com/docs/models/gemini-2.5-flash-image", ...GOOGLE_PAGES], $comment: `${GOOGLE_NOTE} It works best with up to three pictures; that isn't a limit. The Imagen 4 models are shut down and have no row.`,
  },
  {
    ...XAI, id: "xai/grok-imagine-image-2.0", upstreamId: "grok-imagine-image-2.0", displayName: "Grok Imagine Image 2.0", sizes: { named: ["1k", "1.5k", "2k"] }, qualities: ["low", "medium"], perInputImageUsd: 0.01,
    price: [{ usd: 0.04, size: "1k", quality: "low" }, { usd: 0.06, size: "2k", quality: "low" }],
    sources: ["https://docs.grok.com/developers/models/grok-imagine-image-2.0", "https://docs.grok.com/developers/migration/imagine-image-quality-nov-2", ...XAI_PAGES],
    $comment: "xAI bills the quality it serves. Its migration page prices low quality at 1k and 2k, and the picture given to an edit; no page read gives medium a price, nor 1.5k. Without a quality it takes low to make a picture and medium to change one. It answers an address unless base64 is asked for. grok-imagine-image-quality was retired on 2026-11-02 and is served by this model at low quality; it has no row.",
  },
  {
    ...XAI, id: "xai/grok-imagine-image", upstreamId: "grok-imagine-image", displayName: "Grok Imagine Image", sizes: { named: ["1k", "2k"] }, price: [{ usd: 0.02 }], sources: XAI_PAGES,
    $comment: "The first of the family, still served beside 2.0. An edit bills the picture given too, at a rate no page states.",
  },
  { ...OPENROUTER, id: "openrouter/openai/gpt-image-2.6-sunburst", upstreamId: "openai/gpt-image-2.6-sunburst", displayName: "GPT Image 2.6 Sunburst", tokens: { textIn: 5, imageIn: 8, imageOut: 30 }, sources: ["https://openrouter.ai/openai/gpt-image-2.6-sunburst", "https://openrouter.ai/api/v1/images/models/openai/gpt-image-2.6-sunburst/endpoints", ...OPENROUTER_PAGES], $comment: OPENROUTER_NOTE },
  { ...OPENROUTER, id: "openrouter/openai/gpt-image-2.6-flare", upstreamId: "openai/gpt-image-2.6-flare", displayName: "GPT Image 2.6 Flare", tokens: { textIn: 5, imageIn: 8, imageOut: 30 }, sources: ["https://openrouter.ai/openai/gpt-image-2.6-flare", "https://openrouter.ai/api/v1/images/models/openai/gpt-image-2.6-flare/endpoints", ...OPENROUTER_PAGES], $comment: OPENROUTER_NOTE },
  {
    ...BFL, id: "black-forest-labs/flux-3.1-image", upstreamId: "flux-3.1-image", displayName: "FLUX 3.1 Image", takes: { images: 10, mask: true }, aspectRatios: BFL_RATIOS, qualities: ["fast", "quality"], formats: ["jpeg", "png"],
    sizes: { named: ["1MP", "2MP", "4MP", "8MP", "12MP", "16MP"], custom: { minEdge: 177, minPixels: 250_000, maxPixels: 16_820_000, maxRatio: 8 } },
    price: [
      { usd: 0.015, size: "1MP", quality: "fast" }, { usd: 0.024, size: "2MP", quality: "fast" }, { usd: 0.04, size: "4MP", quality: "fast" }, { usd: 0.066, size: "8MP", quality: "fast" }, { usd: 0.089, size: "12MP", quality: "fast" }, { usd: 0.11, size: "16MP", quality: "fast" },
      { usd: 0.03, size: "1MP", quality: "quality" }, { usd: 0.042, size: "2MP", quality: "quality" }, { usd: 0.06, size: "4MP", quality: "quality" }, { usd: 0.13, size: "8MP", quality: "quality" }, { usd: 0.203, size: "12MP", quality: "quality" }, { usd: 0.28, size: "16MP", quality: "quality" },
    ],
    sources: ["https://docs.bfl.ai/flux_3_1/flux31_image_overview", ...BFL_PAGES],
    $comment: "The list price, by the nearest of the named areas; a quarter less until 2026-12-31. `qualities` are its `mode`s. The pictures it is given cost nothing more. The finished picture's address holds for an hour.",
  },
  {
    ...BFL, id: "black-forest-labs/flux-3-image", upstreamId: "flux-3-image", displayName: "FLUX 3 Image", takes: { images: 10 }, aspectRatios: BFL_RATIOS, sizes: { named: ["768sq", "1k", "1.5k", "2k", "4k"], custom: { minEdge: 256, maxEdge: 6_256 } },
    price: [{ usd: 0.041, size: "768sq" }, { usd: 0.048, size: "1k" }, { usd: 0.07, size: "1.5k" }, { usd: 0.1, size: "2k" }, { usd: 0.607, size: "4k" }],
    sources: ["https://docs.bfl.ai/flux_3/flux3_image_overview", "https://docs.bfl.ai/api-reference/utility/generate-an-image-with-flux-3", ...BFL_PAGES],
    $comment: "A size of one's own costs what the next larger named one does. Each picture given is 256x256 to 16 megapixels. Its pages differ on whether it answers PNG or JPEG.",
  },
  {
    ...BFL, id: "black-forest-labs/flux-3-image-klein", upstreamId: "flux-3-image-klein", displayName: "FLUX 3 Image Klein", takes: {}, formats: ["jpeg", "png"], sizes: { named: ["768sq", "1k", "1.5k", "2k", "4k"], custom: { minEdge: 64, maxEdge: 6_256, maxPixels: 16_822_272 } },
    price: [{ usd: 0.008, size: "768sq" }, { usd: 0.009, size: "1k" }, { usd: 0.011, size: "1.5k" }, { usd: 0.014, size: "2k" }, { usd: 0.036, size: "4k" }],
    sources: ["https://docs.bfl.ai/flux_3/flux3_image_klein", "https://docs.bfl.ai/api-reference/utility/generate-an-image-with-flux-3-klein", ...BFL_PAGES], $comment: "It changes pictures too; how many it takes wasn't found. A size of one's own costs what the next larger named one does.",
  },
  { ...FLUX2, id: "black-forest-labs/flux-2-max", upstreamId: "flux-2-max", displayName: "FLUX.2 [max]", takes: { images: 8 }, area: { firstMegapixelUsd: 0.07, nextMegapixelUsd: 0.03 }, $comment: "Each picture given is billed by its megapixels too, at 0.03 USD each, which these fields don't hold." },
  { ...FLUX2, id: "black-forest-labs/flux-2-pro", upstreamId: "flux-2-pro", displayName: "FLUX.2 [pro]", takes: { images: 8 }, formats: ["jpeg", "png", "webp"], area: { firstMegapixelUsd: 0.03, nextMegapixelUsd: 0.015 }, $comment: "Each picture given is billed by its megapixels too, at 0.015 USD each, which these fields don't hold. To change a picture costs from 0.045 USD: what it is given counts too. What goes in and comes out is 9 megapixels at most together." },
  { ...FLUX2, id: "black-forest-labs/flux-2-flex", upstreamId: "flux-2-flex", displayName: "FLUX.2 [flex]", takes: { images: 8 }, area: { firstMegapixelUsd: 0.05, nextMegapixelUsd: 0.05 }, $comment: "Each picture given is billed by its megapixels too, at 0.05 USD each, which these fields don't hold. To change a picture costs from 0.10 USD: what it is given counts too." },
  { ...FLUX2, id: "black-forest-labs/flux-2-klein-9b", upstreamId: "flux-2-klein-9b", displayName: "FLUX.2 [klein] 9B", takes: { images: 4 }, area: { firstMegapixelUsd: 0.015, nextMegapixelUsd: 0.002 }, $comment: "Each picture given is billed by its megapixels too, at 0.002 USD each, which these fields don't hold." },
  { ...FLUX2, id: "black-forest-labs/flux-2-klein-4b", upstreamId: "flux-2-klein-4b", displayName: "FLUX.2 [klein] 4B", takes: { images: 4 }, area: { firstMegapixelUsd: 0.014, nextMegapixelUsd: 0.001 }, $comment: "Each picture given is billed by its megapixels too, at 0.001 USD each, which these fields don't hold." },
  { ...RECRAFT, id: "recraft/recraftv4_1", upstreamId: "recraftv4_1", displayName: "Recraft V4.1", takes: RECRAFT_TAKES, sizes: { exact: RECRAFT_1K }, formats: ["webp", "png"], price: [{ usd: 0.035 }], $comment: RECRAFT_NOTE },
  { ...RECRAFT, id: "recraft/recraftv4_1_pro", upstreamId: "recraftv4_1_pro", displayName: "Recraft V4.1 Pro", takes: RECRAFT_TAKES, sizes: { exact: RECRAFT_2K }, formats: ["webp", "png"], price: [{ usd: 0.21 }], $comment: RECRAFT_NOTE },
  { ...RECRAFT, id: "recraft/recraftv4_1_vector", upstreamId: "recraftv4_1_vector", displayName: "Recraft V4.1 Vector", takes: RECRAFT_TAKES, sizes: {}, formats: ["svg"], price: [{ usd: 0.08 }], $comment: RECRAFT_NOTE },
  { ...RECRAFT, id: "recraft/recraftv4_1_pro_vector", upstreamId: "recraftv4_1_pro_vector", displayName: "Recraft V4.1 Pro Vector", takes: RECRAFT_TAKES, sizes: {}, formats: ["svg"], price: [{ usd: 0.3 }], $comment: RECRAFT_NOTE },
  {
    ...RECRAFT, id: "recraft/recraftv4_1_flash_v2", upstreamId: "recraftv4_1_flash_v2", displayName: "Recraft V4.1 Flash V2", takes: { images: 0 }, sizes: {}, formats: ["webp", "png"], price: [{ usd: 0.007 }],
    sources: [...RECRAFT.sources, "https://www.recraft.ai/docs/api-reference/models/recraft-v4-1-flash-v2"], $comment: "About 1024 pixels a side; its exact sizes weren't seen.",
  },
  {
    ...IDEOGRAM, id: "ideogram/ideogram-4-6", upstreamId: "ideogram-4-6", displayName: "Ideogram 4.6", takes: { images: 5, mask: true }, transparent: true, qualities: ["very_low", "low", "medium", "high"],
    sizes: { named: ["2K", "4K"], custom: { multipleOf: 32, minEdge: 256, maxEdge: 8_192, maxPixels: 16_777_216, maxRatio: 6 } },
    price: [
      { usd: 0.008, size: "2K", quality: "very_low" }, { usd: 0.03, size: "2K", quality: "low" }, { usd: 0.06, size: "2K", quality: "medium" }, { usd: 0.1, size: "2K", quality: "high" },
      { usd: 0.06, size: "4K", quality: "low" }, { usd: 0.12, size: "4K", quality: "medium" }, { usd: 0.2, size: "4K", quality: "high" },
    ],
    sources: ["https://developer.ideogram.ai/api-reference/images/generate/ideogram-4-6", "https://ideogram.ai/models/4.6/", ...IDEOGRAM.sources],
    $comment: "In a request the names are auto_2k and auto_4k; whatever is no larger than 2048x2048 costs what 2K does. The lowest quality goes up to 2K. With pictures given, high costs 0.22 USD at 2K, and 4K costs 0.06, 0.20 and 0.60.",
  },
  {
    ...IDEOGRAM, id: "ideogram/ideogram-4-5", upstreamId: "ideogram-4-5", displayName: "Ideogram 4.5", takes: { images: 5, mask: true }, transparent: true, maxPromptChars: 10_000, sizes: {}, qualities: ["low", "medium", "high"], price: [{ usd: 0.03, quality: "low" }, { usd: 0.06, quality: "medium" }, { usd: 0.1, quality: "high" }],
    sources: ["https://developer.ideogram.ai/v2/api-reference/images/generate/ideogram-4-5", ...IDEOGRAM.sources], $comment: "With a mask it takes at most three pictures beside the one that is edited. A size is one of its presets from 1K to 2K, of which only some were seen. It has a very low quality too, whose price wasn't found.",
  },
]);

/** The image models of one connected provider. */
export function imageModelsOf(provider: string): readonly (ImageModelDescriptor & SpecialtyIdentity)[] {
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
