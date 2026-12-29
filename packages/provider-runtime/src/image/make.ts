// A picture from words, or from words and pictures, over the models of the image catalogue that are built: `makeImages({ model, prompt, ... })`.
//
// The key: as for `transcribe` (`../speech/transcribe.ts`). What the model's row doesn't list is refused before a request, so that nothing is paid for a size
// one didn't ask for. Nothing of the words or the pictures is kept, logged or put into an error.
import { IMAGE_MODELS, scanForSecrets, type ImageFormat, type ImageModelDescriptor } from "@waifucave/clover-provider-catalog";
import { createEndpointPolicy } from "../endpoint-policy.ts";
import { normalizeHttpError, parseProviderErrorMessage, redactCredentialMaterial } from "../errors.ts";
import { ProviderRequestError, callerStopped, fetchDocument, providerTransportActive, readRefusalBody } from "../http.ts";
import { createRetryPolicy, withRetry } from "../retry.ts";
import { IMAGE_WIRES, type GivenImage, type ImageWireAnswer } from "./wire.ts";

export type { GivenImage } from "./wire.ts";

export interface ImageRequest {
  /** An image model's id (`IMAGE_MODELS`) whose `built` is true. */
  model: string;
  prompt: string;
  /** Pictures to change or to go by. */
  images?: readonly GivenImage[];
  /** A PNG of the first picture's size, see-through where it may change. */
  mask?: Uint8Array;
  /** One of the row's `sizes`: a name, or `WIDTHxHEIGHT` within its bounds. Absent: the provider's own choice. */
  size?: string;
  /** One of the row's `aspectRatios`. */
  aspectRatio?: string;
  /** One of the row's `qualities`. */
  quality?: string;
  /** How many pictures; one when absent. */
  count?: number;
  format?: ImageFormat;
  /** A see-through background. */
  transparent?: boolean;
  /** The key, or the placeholder the host's transport puts it in place of. */
  apiKey?: string;
  /** Another address for the same API, such as a test's. The catalogue's when absent. */
  baseUrl?: string;
  signal?: AbortSignal;
  /** How long the provider may take to begin its answer, which it does once the picture is made: ten minutes when absent, since a large picture or several
   * at once take long and may be paid for already. */
  timeoutMs?: number;
  /** How long the answer may take to arrive once it has begun; five minutes when absent. */
  bodyTimeoutMs?: number;
  /** Tries after the first; none when absent, since a picture whose answer was lost may be paid for already. */
  retries?: number;
}

export interface MadeImages {
  images: { bytes: Uint8Array; format: ImageFormat }[];
  /** What the tokens the provider counted come to at the catalogue's prices. Absent when it counted none. */
  costUsd?: number;
}

/** What is known of a call that came to no picture beside its error. The words are the provider's own and may repeat the person's, so no error message holds them:
 * they are for the person alone. */
export interface NoPicture {
  words?: string;
  /** The model ran, or may have: it may be billed. */
  ran?: true;
}
const about = new WeakMap<object, NoPicture>();
export function noPicture(err: unknown): NoPicture {
  return (typeof err === "object" && err !== null ? about.get(err) : undefined) ?? {};
}
const WORDS_MAX = 600;
function withWords(err: ProviderRequestError, said: string | undefined, secrets: readonly string[], ran?: true): ProviderRequestError {
  const line = redactCredentialMaterial(said ?? "", secrets).replace(/\s+/g, " ").trim();
  const words = line === "" || scanForSecrets(line).length > 0 ? undefined : line.length > WORDS_MAX ? `${line.slice(0, WORDS_MAX).replace(/[\uD800-\uDBFF]$/, "")}…` : line;
  about.set(err, { ...(words !== undefined ? { words } : {}), ...(ran === true ? { ran } : {}) });
  return err;
}

const refused = (message: string): ProviderRequestError => new ProviderRequestError({ code: "capability", message, retryable: false });

export function imageModel(id: string): ImageModelDescriptor | undefined {
  return IMAGE_MODELS.find((m) => m.id === id);
}

function sizeFits(m: ImageModelDescriptor, size: string): boolean {
  if (m.sizes.named?.includes(size) === true || m.sizes.exact?.includes(size) === true) return true;
  const c = m.sizes.custom, found = /^([1-9]\d{0,5})x([1-9]\d{0,5})$/.exec(size);
  if (c === undefined || found === null) return false;
  const [w, h] = [Number(found[1]), Number(found[2])], [short, long] = [Math.min(w, h), Math.max(w, h)];
  return w % (c.multipleOf ?? 1) === 0 && h % (c.multipleOf ?? 1) === 0 && short >= (c.minEdge ?? 1) && long <= (c.maxEdge ?? Infinity)
    && w * h >= (c.minPixels ?? 1) && w * h <= (c.maxPixels ?? Infinity) && long / short <= (c.maxRatio ?? Infinity);
}

/** Why the model can't be asked for that, or `undefined`. */
export function imageRequestTrouble(m: ImageModelDescriptor, r: ImageRequest): string | undefined {
  const images = r.images ?? [];
  if (typeof r.prompt !== "string" || r.prompt.trim() === "") return "there are no words to make a picture from";
  if (m.maxPromptChars !== undefined && r.prompt.length > m.maxPromptChars) return `${m.displayName} takes at most ${m.maxPromptChars} characters`;
  if (m.takes.images !== undefined && images.length > m.takes.images) return `${m.displayName} takes at most ${m.takes.images} pictures`;
  if (images.some((i) => !(i.bytes instanceof Uint8Array) || i.bytes.length === 0)) return "a picture is empty";
  if (images.some((i) => m.takes.imageTypes !== undefined && !m.takes.imageTypes.includes(i.format))) return `${m.displayName} takes ${m.takes.imageTypes!.join(", ")} pictures`;
  if (m.takes.maxImageBytes !== undefined && images.some((i) => i.bytes.length >= m.takes.maxImageBytes!)) return `${m.displayName} takes pictures under ${Math.floor(m.takes.maxImageBytes / 1024 / 1024)} MB`;
  if (r.mask !== undefined && (m.takes.mask !== true || images.length === 0)) return m.takes.mask === true ? "a mask needs the picture it belongs to" : `${m.displayName} takes no mask`;
  if (r.size !== undefined && !sizeFits(m, r.size)) return `${m.displayName} doesn't make pictures of the size "${r.size}"`;
  if (r.aspectRatio !== undefined && m.aspectRatios?.includes(r.aspectRatio) !== true) return `${m.displayName} can't be asked for the shape "${r.aspectRatio}"`;
  if (r.quality !== undefined && m.qualities?.includes(r.quality) !== true) return `${m.displayName} has no quality "${r.quality}"`;
  if (r.count !== undefined && (!Number.isInteger(r.count) || r.count < 1 || r.count > (m.maxCount ?? 1))) return `${m.displayName} makes 1 to ${m.maxCount ?? 1} pictures at a time`;
  if (r.format !== undefined && m.formats?.includes(r.format) !== true) return `${m.displayName} can't be asked for ${r.format}`;
  if (r.transparent === true && (m.transparent !== true || r.format === "jpeg")) return m.transparent === true ? "a JPEG has no see-through background" : `${m.displayName} makes no see-through background`;
  return undefined;
}

export async function makeImages(req: ImageRequest): Promise<MadeImages> {
  const model = imageModel(req.model);
  const wire = model?.built === true ? IMAGE_WIRES[model.protocol] : undefined;
  if (model === undefined || wire === undefined) throw refused(`"${String(req.model)}" isn't an image model this package calls`);
  if (req.apiKey === undefined && !providerTransportActive()) throw new ProviderRequestError({ code: "auth", message: `no key for ${model.provider}`, retryable: false });
  const why = imageRequestTrouble(model, req);
  if (why !== undefined) throw refused(why);

  const at = (req.baseUrl ?? model.endpoint).replace(/\/+$/, "");
  const made = createEndpointPolicy(at, req.baseUrl === undefined ? { generated: true } : { generated: false, local: /^https?:\/\/(127\.0\.0\.1|\[::1\]|localhost)(:|\/|$)/.test(at) });
  if (!made.ok) throw refused(made.reason);
  const out = wire.request(model, at, {
    prompt: req.prompt, images: req.images ?? [], mask: req.mask, size: req.size, aspectRatio: req.aspectRatio, quality: req.quality, count: req.count, format: req.format, transparent: req.transparent === true,
  });
  const secrets = req.apiKey !== undefined ? [req.apiKey] : [];
  const headers = { accept: "application/json", ...out.headers, ...(req.apiKey !== undefined ? wire.key(req.apiKey) : {}) };

  const answer = await withRetry(async () => {
    // A document, not a stream: the whole picture has a limit on its arrival too, so a connection that stalls in the middle ends.
    const res = await fetchDocument(out.url, {
      // Ten large pictures in base64 fit.
      method: "POST", headers, body: out.body as BodyInit, policy: made.policy, timeoutMs: req.timeoutMs ?? 600_000, documentTimeoutMs: req.bodyTimeoutMs ?? 300_000, maxBodyBytes: 512 * 1024 * 1024, ...(req.signal !== undefined ? { signal: req.signal } : {}),
    });
    if (!res.ok) {
      const body = await readRefusalBody(res);
      const failure = normalizeHttpError(res.status, res.headers, body, secrets), said = parseProviderErrorMessage(body);
      // OpenAI's code for words or pictures its safety system refuses (the image generation guide: `error.code` is the stable one).
      if (failure.providerCode === "moderation_blocked") throw withWords(refused(`${model.displayName} refused the request (moderation_blocked)`), said, secrets);
      throw withWords(new ProviderRequestError(failure), said, secrets);
    }
    const body = await res.text();
    let read: ImageWireAnswer | undefined;
    try {
      read = wire.answer(model, JSON.parse(body) as Record<string, unknown>);
    } catch {
      read = undefined;
    }
    if (read === undefined) throw new ProviderRequestError({ code: "server", message: `${model.displayName} answered something that isn't a picture`, retryable: false });
    return read;
  }, createRetryPolicy({ maxRetries: req.retries ?? 0 }), () => {}, req.signal).catch((err: unknown) => {
    throw req.signal?.aborted === true ? callerStopped() : err;
  });

  if (answer.images.length === 0) throw withWords(refused(`${model.displayName} made no picture${answer.why !== undefined && /^[A-Z_]{1,40}$/.test(answer.why) ? ` (${answer.why})` : ""}`), answer.said, secrets, answer.ran);
  return { images: answer.images, ...(answer.costUsd !== undefined ? { costUsd: answer.costUsd } : {}) };
}
