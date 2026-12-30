// Pictures over a loopback stand-in for each provider. The answers are RECONSTRUCTED from the providers' published SDKs (openai 7.82.1, @google/genai 3.12.0),
// not recorded from a live account; the keys are dummies and the "pictures" a few bytes.
import { afterEach, describe, expect, test } from "bun:test";
import { IMAGE_MODELS } from "@waifucave/clover-provider-catalog";
import { runWithProviderTransport } from "../http.ts";
import { makeImages, type ImageRequest } from "./index.ts";
import { IMAGE_WIRES } from "./wire.ts";

const KEY = "dummy-image-key-0001";
const A = new Uint8Array([1, 2, 3]), B = new Uint8Array([4, 5]);
const b64 = (b: Uint8Array): string => Buffer.from(b).toString("base64");
interface Seen { path: string; headers: Record<string, string>; json?: any; form?: Record<string, string>; files?: [field: string, name: string, type: string, bytes: number[]][] }
let stop: (() => void) | undefined;
afterEach(() => { stop?.(); stop = undefined; });

function provider(...answers: (Response | object)[]): { url: string; seen: Seen[] } {
  const seen: Seen[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const s: Seen = { path: new URL(req.url).pathname, headers: Object.fromEntries(req.headers) };
      if ((req.headers.get("content-type") ?? "").startsWith("multipart/form-data")) {
        s.form = {}; s.files = [];
        for (const [name, v] of (await req.formData()).entries()) {
          if (typeof v === "string") s.form[name] = v;
          else { const f = v as unknown as File; s.files.push([name, f.name, f.type, [...new Uint8Array(await f.arrayBuffer())]]); }
        }
      } else s.json = await req.json();
      seen.push(s);
      const a = answers.shift() ?? {};
      return a instanceof Response ? a : Response.json(a);
    },
  });
  stop = () => server.stop(true);
  return { url: `http://127.0.0.1:${server.port}`, seen };
}
const make = (model: string, baseUrl: string, more: Partial<ImageRequest> = {}) => makeImages({ model, prompt: "a red boat", apiKey: KEY, baseUrl, ...more });

describe("a picture is made", () => {
  test("OpenAI: from words, as JSON, with what was asked for and what its tokens cost", async () => {
    const p = provider({ created: 1, output_format: "webp", data: [{ b64_json: b64(A) }, { b64_json: b64(B) }], usage: { input_tokens: 10, input_tokens_details: { text_tokens: 10, image_tokens: 0 }, output_tokens: 2_000, total_tokens: 2_010 } });
    const r = await make("openai/gpt-image-2.6-flare", p.url, { size: "1536x864", quality: "high", count: 2, format: "webp", transparent: true });
    expect(r.images).toEqual([{ bytes: A, format: "webp" }, { bytes: B, format: "webp" }]);
    expect(r.costUsd).toBeCloseTo(10 * 5e-6 + 2_000 * 30e-6, 10);
    expect([p.seen[0]!.path, p.seen[0]!.headers.authorization]).toEqual(["/images/generations", `Bearer ${KEY}`]);
    expect(p.seen[0]!.json).toEqual({ model: "gpt-image-2.6-flare", prompt: "a red boat", size: "1536x864", quality: "high", n: 2, output_format: "webp", background: "transparent" });
  });

  test("OpenAI: from pictures, as a form, the mask beside them; no count of tokens, no cost", async () => {
    const p = provider({ created: 1, data: [{ b64_json: b64(A) }] });
    expect(await make("openai/gpt-image-2.6-sunburst", p.url, { images: [{ bytes: A, format: "png" }, { bytes: B, format: "jpeg" }], mask: B })).toEqual({ images: [{ bytes: A, format: "png" }] });
    expect([p.seen[0]!.path, p.seen[0]!.form]).toEqual(["/images/edits", { model: "gpt-image-2.6-sunburst", prompt: "a red boat" }]);
    expect(p.seen[0]!.files).toEqual([["image[]", "image-1.png", "image/png", [...A]], ["image[]", "image-2.jpeg", "image/jpeg", [...B]], ["mask", "mask.png", "image/png", [...B]]]);
  });

  test("Google: words and pictures in one turn, the shape beside them; its drafts aren't the answer", async () => {
    const p = provider({
      candidates: [{ finishReason: "STOP", content: { role: "model", parts: [{ thought: true, inlineData: { mimeType: "image/png", data: b64(B) } }, { text: "Here it is." }, { inlineData: { mimeType: "image/jpeg", data: b64(A) } }] } }],
      usageMetadata: { promptTokenCount: 1_000, candidatesTokenCount: 1_130, candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 1_120 }], thoughtsTokenCount: 90 },
    });
    const r = await make("google/gemini-nano-banana-3", p.url, { images: [{ bytes: B, format: "webp" }], aspectRatio: "16:9", size: "2K" });
    expect(r.images).toEqual([{ bytes: A, format: "jpeg" }]);
    expect(r.costUsd).toBeCloseTo((1_000 * 1.5 + 1_120 * 30 + 100 * 7.5) / 1e6, 10);
    expect([p.seen[0]!.path, p.seen[0]!.headers["x-goog-api-key"], p.seen[0]!.headers.authorization]).toEqual(["/v1beta/models/gemini-nano-banana-3:generateContent", KEY, undefined]);
    expect(p.seen[0]!.json).toEqual({
      contents: [{ role: "user", parts: [{ text: "a red boat" }, { inlineData: { mimeType: "image/webp", data: b64(B) } }] }],
      generationConfig: { responseModalities: ["TEXT", "IMAGE"], imageConfig: { aspectRatio: "16:9", imageSize: "2K" } },
    });
  });

  test("Google: Nano Banana 3 is asked for a see-through background in the shape", async () => {
    // https://aistudio.google.com/api-reference/generate-content, ImageConfig.background
    const p = provider({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: b64(A) } }] } }] });
    await make("google/gemini-nano-banana-3", p.url, { transparent: true });
    expect(p.seen[0]!.json.generationConfig).toEqual({ responseModalities: ["TEXT", "IMAGE"], imageConfig: { background: "TRANSPARENT" } });
  });

  test("Google: 2.5 Flash Image's words are counted at their own price", async () => {
    const p = provider({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: b64(A) } }] } }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1_390, candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 1_290 }] },
    });
    const r = await make("google/gemini-2.5-flash-image", p.url);
    expect(r.costUsd).toBeCloseTo((10 * 0.3 + 1_290 * 30 + 100 * 2.5) / 1e6, 12);
  });

  test("Google: a model of one size isn't told it, and one that is asked for nothing gets no shape", async () => {
    const answer = { candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: b64(A) } }] } }] };
    const p = provider(answer, answer);
    await make("google/gemini-3.1-flash-lite-image", p.url, { size: "1K" });
    await make("google/gemini-3-pro-image", p.url);
    expect(p.seen.map((s) => s.json.generationConfig)).toEqual([{ responseModalities: ["TEXT", "IMAGE"] }, { responseModalities: ["TEXT", "IMAGE"] }]);
  });
});

describe("what a picture cost", () => {
  test("a picture whose counts are missing or empty is kept, and its cost is not named", async () => {
    const openai = (usage: unknown) => ({ data: [{ b64_json: b64(A) }], usage });
    const google = (usageMetadata: unknown) => ({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: b64(A) } }] } }], usageMetadata });
    const answers: [string, object][] = [
      ["openai/gpt-image-2.6-flare", openai(null)], ["openai/gpt-image-2.6-flare", openai({ input_tokens_details: null, output_tokens: 9 })],
      ["openai/gpt-image-2.6-flare", openai({ input_tokens_details: { text_tokens: 4 }, output_tokens: 9 })],
      ["google/gemini-nano-banana-3", google(null)], ["google/gemini-nano-banana-3", google({ candidatesTokenCount: 9, candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 9 }] })],
    ];
    for (const [model, answer] of answers) {
      const made = await make(model, provider(answer).url);
      expect([made.images.length, made.costUsd]).toEqual([1, undefined]);
    }
  });
});

describe("no picture is made", () => {
  test("what the model's row doesn't list is refused before a request", async () => {
    const p = provider();
    const openai = "openai/gpt-image-2.6-flare", google = "google/gemini-nano-banana-3", one = { bytes: A, format: "png" as const };
    const cases: [string, Partial<ImageRequest>][] = [
      [openai, { prompt: " " }], [openai, { prompt: "x".repeat(32_001) }], [openai, { images: Array(17).fill(one) }], [openai, { images: [{ bytes: new Uint8Array(), format: "png" }] }], [openai, { mask: A }],
      [openai, { size: "1000x1000" }], [openai, { size: "3840x1264" }], [openai, { size: "512x512" }], [openai, { size: "3840x3840" }], [openai, { size: "1K" }], [openai, { aspectRatio: "1:1" }],
      [openai, { quality: "best" }], [openai, { count: 11 }], [openai, { count: 0 }], [openai, { format: "svg" }], [openai, { transparent: true, format: "jpeg" }],
      [google, { size: "512" }], [google, { aspectRatio: "7:5" }], [google, { count: 2 }], [google, { format: "png" }], ["google/gemini-3-pro-image", { transparent: true }], [google, { images: [one], mask: A }],
      ["black-forest-labs/flux-3-image", {}], ["openai/gpt-6", {}],
    ];
    for (const [model, more] of cases) await expect(make(model, p.url, more)).rejects.toMatchObject({ code: "capability", retryable: false });
    await expect(makeImages({ model: openai, prompt: "a", baseUrl: p.url })).rejects.toMatchObject({ code: "auth" });
    expect(p.seen).toEqual([]);
  });

  test("a refused picture says the provider's reason and nothing of the words", async () => {
    const p = provider({ promptFeedback: { blockReason: "PROHIBITED_CONTENT" } }, { candidates: [{ finishReason: "IMAGE_SAFETY", content: { parts: [{ text: "a red boat" }] } }] }, { candidates: [{ finishReason: "said: a red boat" }] });
    const said: string[] = [];
    for (let i = 0; i < 3; i++) said.push(await make("google/gemini-nano-banana-3", p.url).then(() => "made", (e: Error) => e.message));
    expect(said).toEqual(["Gemini Nano Banana 3 made no picture (PROHIBITED_CONTENT)", "Gemini Nano Banana 3 made no picture (IMAGE_SAFETY)", "Gemini Nano Banana 3 made no picture"]);
  });

  test("OpenAI's refusal of a prompt is `capability`, as Google's is; another 400 is not", async () => {
    // https://developers.openai.com/api/docs/guides/image-generation: `error.code` "moderation_blocked" is the stable discriminator
    const refusal = (code: string) => Response.json({ error: { message: `rejected: a red boat ${KEY}`, type: "image_generation_user_error", code } }, { status: 400 });
    const p = provider(refusal("moderation_blocked"), refusal("invalid_value"));
    const e = await make("openai/gpt-image-2.6-flare", p.url).then(() => undefined, (x: Error & { code?: string; retryable?: boolean }) => x);
    expect([e?.code, e?.retryable, e?.message]).toEqual(["capability", false, "GPT Image 2.6 Flare refused the request (moderation_blocked)"]);
    await expect(make("openai/gpt-image-2.6-flare", p.url)).rejects.toMatchObject({ code: "bad_request" });
    const google = provider({ promptFeedback: { blockReason: "PROHIBITED_CONTENT" } });
    await expect(make("google/gemini-nano-banana-3", google.url)).rejects.toMatchObject({ code: "capability", retryable: false });
  });

  test("a connection that stalls in the middle of a picture ends", async () => {
    const half = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new TextEncoder().encode('{"data":[{"b64_json":"AQ')) });
    const p = provider(new Response(half, { headers: { "content-type": "application/json" } }));
    await expect(make("openai/gpt-image-2.6-flare", p.url, { bodyTimeoutMs: 300 })).rejects.toMatchObject({ code: "timeout" });
  }, 4_000);

  test("a caller's stop in the middle of a picture is `aborted`, as before the answer", async () => {
    const half = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new TextEncoder().encode('{"data":[{"b64_json":"AQ')) });
    const p = provider(new Response(half, { headers: { "content-type": "application/json" } }));
    const stopped = new AbortController();
    setTimeout(() => stopped.abort(), 150);
    await expect(make("openai/gpt-image-2.6-flare", p.url, { signal: stopped.signal })).rejects.toMatchObject({ code: "aborted", retryable: false });
  }, 4_000);

  test("the answer has ten minutes to begin and five to arrive, and the caller sets each", async () => {
    const waits: number[] = [], real = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void, ms?: number, ...rest: []) => { waits.push(ms ?? 0); return real(fn, ms, ...rest); }) as typeof setTimeout;
    try {
      const p = provider({ data: [{ b64_json: b64(A) }] }, { data: [{ b64_json: b64(A) }] });
      await make("openai/gpt-image-2.6-flare", p.url);
      expect(waits.filter((ms) => ms >= 60_000)).toEqual([600_000, 300_000]);
      waits.length = 0;
      await make("openai/gpt-image-2.6-flare", p.url, { timeoutMs: 700_000, bodyTimeoutMs: 80_000 });
      expect(waits.filter((ms) => ms >= 60_000)).toEqual([700_000, 80_000]);
    } finally {
      globalThis.setTimeout = real;
    }
  });

  test("a failure has the code of a model call's, is asked for once unless told otherwise, and never holds the key", async () => {
    const busy = (): Response => Response.json({ error: { message: `slow down ${KEY}`, code: "rate_limit_exceeded" } }, { status: 429, headers: { "retry-after": "0" } });
    const p = provider(busy(), busy(), { data: [{ b64_json: b64(A) }] }, new Response("<html>"), { hello: 1 });
    const model = "openai/gpt-image-2.6-flare";
    const e = await make(model, p.url).then(() => undefined, (x: Error & { code?: string }) => x);
    expect([e?.code, e?.message.includes(KEY)]).toEqual(["rate_limit", false]);
    expect(p.seen.length).toBe(1);
    expect((await make(model, p.url, { retries: 1 })).images.length).toBe(1);
    for (let i = 0; i < 2; i++) await expect(make(model, p.url)).rejects.toMatchObject({ code: "server" });
    const gone = new AbortController();
    gone.abort();
    await expect(make(model, p.url, { signal: gone.signal })).rejects.toMatchObject({ code: "aborted" });
  });
});

test("a host's transport carries the call without a key, to the catalogue's address", async () => {
  const sent: string[] = [];
  const r = await runWithProviderTransport(async (url) => { sent.push(url); return Response.json({ data: [{ b64_json: b64(A) }] }); }, () => makeImages({ model: "openai/gpt-image-2.6-flare", prompt: "a red boat" }));
  expect([r.images.length, sent]).toEqual([1, ["https://api.openai.com/v1/images/generations"]]);
});

test("a row says it is built where its call is, and nowhere else; its key goes in the header the row names", () => {
  for (const m of IMAGE_MODELS) {
    const wire = IMAGE_WIRES[m.protocol];
    expect([m.id, m.built]).toEqual([m.id, wire !== undefined]);
    if (wire !== undefined) expect(Object.keys(wire.key("k"))).toEqual([m.keyHeader]);
  }
});
