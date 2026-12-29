// What each provider's call for a picture looks like, and what it answers: one small form each, from the provider's own SDK and reference (the catalogue's
// `sources`). Nothing here sends anything.
import type { ImageFormat, ImageModelDescriptor, ImageProtocol } from "@waifucave/clover-provider-catalog";
import { multipart, type FormPart } from "../speech/multipart.ts";
import type { WireRequest } from "../speech/wire.ts";

export interface GivenImage {
  bytes: Uint8Array;
  format: "png" | "jpeg" | "webp";
}
/** What is asked for, checked against the model's row. */
export interface ImageAsk {
  prompt: string;
  images: readonly GivenImage[];
  mask: Uint8Array | undefined;
  size: string | undefined;
  aspectRatio: string | undefined;
  quality: string | undefined;
  count: number | undefined;
  format: ImageFormat | undefined;
  transparent: boolean;
}
export interface ImageWireAnswer {
  images: { bytes: Uint8Array; format: ImageFormat }[];
  /** Why there is none, as the provider names it. */
  why?: string;
  /** What the provider wrote in place of a picture. */
  said?: string;
  /** The model ran, so an answer without a picture may be billed too. */
  ran?: true;
  /** From the tokens the answer counts, at the row's prices. */
  costUsd?: number;
}
export interface ImageWire {
  key(apiKey: string): Record<string, string>;
  request(m: ImageModelDescriptor, base: string, ask: ImageAsk): WireRequest;
  /** `undefined`: that isn't an answer of this provider's. */
  answer(m: ImageModelDescriptor, json: Record<string, unknown>): ImageWireAnswer | undefined;
}

const json = { "content-type": "application/json" };
const text = (v: unknown): v is string => typeof v === "string" && v !== "";
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
const counted = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const FORMATS: readonly string[] = ["png", "jpeg", "webp", "svg", "gif"] satisfies ImageFormat[];
const formatOf = (v: unknown): ImageFormat | undefined => (FORMATS.includes(v as string) ? (v as ImageFormat) : undefined);

const openai: ImageWire = {
  key: (k) => ({ authorization: `Bearer ${k}` }),
  request: (m, at, a) => {
    const asked: [string, string | number][] = [["model", m.upstreamId], ["prompt", a.prompt]];
    if (a.size !== undefined) asked.push(["size", a.size]);
    if (a.quality !== undefined) asked.push(["quality", a.quality]);
    if (a.count !== undefined) asked.push(["n", a.count]);
    if (a.format !== undefined) asked.push(["output_format", a.format]);
    if (a.transparent) asked.push(["background", "transparent"]);
    if (a.images.length === 0) return { url: `${at}/images/generations`, headers: json, body: JSON.stringify(Object.fromEntries(asked)) };
    const { body, contentType } = multipart([
      ...asked.map(([k, v]): FormPart => [k, String(v)]),
      ...a.images.map((i, n): FormPart => ["image[]", i.bytes, `image-${n + 1}.${i.format}`, `image/${i.format}`]),
      ...(a.mask !== undefined ? [["mask", a.mask, "mask.png", "image/png"] as const] : []),
    ]);
    return { url: `${at}/images/edits`, headers: { "content-type": contentType }, body };
  },
  answer: (m, j) => {
    if (!Array.isArray(j.data)) return undefined;
    const format = formatOf(j.output_format) ?? "png";
    const images = (j.data as { b64_json?: unknown }[]).filter((d) => text(d?.b64_json)).map((d) => ({ bytes: new Uint8Array(Buffer.from(d.b64_json as string, "base64")), format }));
    const u = j.usage as { input_tokens_details?: { text_tokens?: unknown; image_tokens?: unknown } | null; output_tokens?: unknown } | null | undefined;
    const words = u?.input_tokens_details?.text_tokens, given = u?.input_tokens_details?.image_tokens, drawn = u?.output_tokens;
    // A count that isn't there isn't nothing: the cost is then not known.
    if (m.tokens === undefined || !counted(words) || !counted(given) || !counted(drawn)) return { images, ran: true };
    return { images, ran: true, costUsd: (words * (m.tokens.textIn ?? m.tokens.imageIn) + given * m.tokens.imageIn + drawn * m.tokens.imageOut) / 1e6 };
  },
};

interface Counted { modality?: unknown; tokenCount?: unknown }
const google: ImageWire = {
  key: (k) => ({ "x-goog-api-key": k }),
  request: (m, at, a) => {
    // A model with one size isn't told it: naming a field a model doesn't know is an error there.
    const size = a.size !== undefined && (m.sizes.named?.length ?? 0) > 1 ? { imageSize: a.size } : {};
    const shape = { ...(a.aspectRatio !== undefined ? { aspectRatio: a.aspectRatio } : {}), ...size, ...(a.transparent ? { background: "TRANSPARENT" } : {}) };
    return {
      url: `${at}/v1beta/models/${encodeURIComponent(m.upstreamId)}:generateContent`, headers: json,
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: a.prompt }, ...a.images.map((i) => ({ inlineData: { mimeType: `image/${i.format}`, data: Buffer.from(i.bytes.buffer, i.bytes.byteOffset, i.bytes.byteLength).toString("base64") } }))] }],
        generationConfig: { responseModalities: ["TEXT", "IMAGE"], ...(Object.keys(shape).length > 0 ? { imageConfig: shape } : {}) },
      }),
    };
  },
  answer: (m, j) => {
    const feedback = j.promptFeedback as { blockReason?: unknown; blockReasonMessage?: unknown } | null | undefined;
    const blocked = feedback?.blockReason;
    if (!Array.isArray(j.candidates)) return text(blocked) ? { images: [], why: blocked, ...(text(feedback?.blockReasonMessage) ? { said: feedback.blockReasonMessage } : {}) } : undefined;
    const candidates = j.candidates as { finishReason?: unknown; finishMessage?: unknown; content?: { parts?: unknown } }[];
    const parts = candidates.flatMap((c) => (Array.isArray(c?.content?.parts) ? (c.content.parts as { thought?: unknown; text?: unknown; inlineData?: { mimeType?: unknown; data?: unknown } }[]) : []));
    const images = parts.flatMap((p) => {
      // The drafts it thinks with come as pictures too.
      if (p?.thought === true || !text(p?.inlineData?.data)) return [];
      const format = formatOf(String(p.inlineData.mimeType).replace(/^image\//, ""));
      return format === undefined ? [] : [{ bytes: new Uint8Array(Buffer.from(p.inlineData.data, "base64")), format }];
    });
    const reason = blocked ?? candidates[0]?.finishReason;
    const wrote = parts.flatMap((p) => (p?.thought !== true && text(p?.text) ? [p.text] : [])).join(" ");
    const said = [feedback?.blockReasonMessage, candidates[0]?.finishMessage, wrote].find(text);
    const why = { ...(candidates.length > 0 ? { ran: true as const } : {}), ...(images.length === 0 && text(reason) ? { why: reason } : {}), ...(images.length === 0 && said !== undefined ? { said } : {}) };
    const u = j.usageMetadata as { promptTokenCount?: unknown; candidatesTokenCount?: unknown; candidatesTokensDetails?: Counted[]; thoughtsTokenCount?: unknown } | undefined;
    const drawn = Array.isArray(u?.candidatesTokensDetails) ? u.candidatesTokensDetails.filter((d) => d?.modality === "IMAGE").reduce((n, d) => n + num(d.tokenCount), 0) : 0;
    if (m.tokens === undefined || u === undefined || drawn === 0 || !counted(u.promptTokenCount) || !counted(u.candidatesTokenCount)) return { images, ...why };
    // The prompt's words and pictures have one price in every row of this provider.
    const beside = Math.max(0, u.candidatesTokenCount - drawn) + num(u.thoughtsTokenCount);
    if (beside > 0 && m.tokens.textOut === undefined) return { images, ...why };
    return { images, ...why, costUsd: (u.promptTokenCount * m.tokens.imageIn + drawn * m.tokens.imageOut + beside * (m.tokens.textOut ?? 0)) / 1e6 };
  },
};

export const IMAGE_WIRES: Readonly<Partial<Record<ImageProtocol, ImageWire>>> = { "openai-images": openai, "google-generate-content": google };
