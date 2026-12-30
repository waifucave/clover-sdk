// The picture handlers a model plugin exports, over a stand-in for the host's keyed fetch. The answers are reconstructed from the providers' published shapes;
// nothing is sent anywhere and no key is used.
import { describe, expect, test } from "bun:test";
import { imagePluginHandlers, type ImageAsked, type ImageDrawn, type ImageHandlerContext } from "./index.ts";

const b64 = Buffer.from([1, 2, 3]).toString("base64");
interface Call { url: string; headers: Record<string, string>; auth: unknown; idle: unknown; body: unknown }
function host(...answers: (Response | object)[]): { ctx: ImageHandlerContext; calls: Call[]; stop: AbortController } {
  const calls: Call[] = [];
  const stop = new AbortController();
  const fetch = async (url: string, init?: RequestInit, opts?: { auth?: string | false; idleTimeoutMs?: number }): Promise<Response> => {
    calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string>, auth: opts?.auth, idle: opts?.idleTimeoutMs, body: init?.body });
    const a = answers.shift() ?? {};
    return a instanceof Response ? a : Response.json(a);
  };
  return { ctx: { signal: stop.signal, api: { net: { fetch } } }, calls, stop };
}
const now = () => new Date("2026-12-29T00:00:00Z");
const openai = imagePluginHandlers({ provider: "openai", auth: "api-key", name: "OpenAI", now });
const google = imagePluginHandlers({ provider: "google", auth: "api-key", name: "Google", now });
/** The line a draw begins with, and the bytes after it. */
async function drawn(handlers: typeof openai, args: ImageAsked, ctx: ImageHandlerContext): Promise<[ImageDrawn, number[]]> {
  const pieces: Uint8Array[] = [];
  for await (const p of handlers.draw(args, ctx)) pieces.push(p);
  const [head, ...rest] = pieces;
  return [JSON.parse(new TextDecoder().decode(head!)) as ImageDrawn, rest.flatMap((p) => [...p])];
}
const picture = { candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: b64 } }] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1_120, candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 1_120 }] } };

describe("a model plugin's picture handlers", () => {
  test("the models are the catalogue's, each with what a picture costs and what it can be asked for", () => {
    const flare = openai.models().find((m) => m.id === "openai/gpt-image-2.6-flare")!;
    expect([flare.title, flare.words, flare.usd, flare.maxCount, flare.mask]).toEqual(["GPT Image 2.6 Flare", "billed by tokens", undefined, 10, true]);
    expect(flare.usdPerMillion).toBeGreaterThan(0);
    const banana = google.models().find((m) => m.id === "google/gemini-nano-banana-3")!;
    expect([banana.words, banana.usd, banana.maxCount, banana.transparent]).toEqual(["about $0.034 a picture", 0.0336, 1, true]);
  });

  test("a quote says what one call draws and costs, and refuses what drawing would refuse", () => {
    expect(google.quote({ model: "google/gemini-3-pro-image", size: "4K" })).toEqual({ model: "google/gemini-3-pro-image", title: "Gemini 3 Pro Image", count: 1, size: "4K", usd: 0.24, words: "about $0.24" });
    expect(openai.quote({ model: "openai/gpt-image-2.6-flare", count: 3 })).toMatchObject({ count: 3, words: "billed by tokens" });
    expect(openai.quote({ model: "openai/gpt-image-2.6-flare", count: 11 })).toEqual({ refused: "GPT Image 2.6 Flare makes 1 to 10 pictures at a time." });
    expect(google.quote({ model: "google/gemini-nano-banana-3", size: "3K" })).toEqual({ refused: "Gemini Nano Banana 3 doesn't make pictures of the size \"3K\"." });
    expect(google.quote({ model: "openai/gpt-image-2.6-flare" })).toHaveProperty("refused");
  });

  test("a picture comes back with its cost, the key left to the host and the host's silence limit raised", async () => {
    const h = host(picture);
    const [made, bytes] = await drawn(google, { model: "google/gemini-nano-banana-3", prompt: "a red boat" }, h.ctx);
    expect(made).toMatchObject({ model: "google/gemini-nano-banana-3", images: [{ format: "png", bytes: 3 }] });
    expect(bytes).toEqual([1, 2, 3]);
    expect((made as { costUsd: number }).costUsd).toBeCloseTo((10 * 1.5 + 1_120 * 30) / 1e6, 12);
    expect([h.calls[0]!.auth, h.calls[0]!.idle, JSON.stringify(h.calls[0]!.headers).includes("image-key-")]).toEqual(["api-key", 420_000, false]);
  });

  test("a large picture to change goes out as a stream", async () => {
    const h = host({ data: [{ b64_json: b64 }] });
    await drawn(openai, { model: "openai/gpt-image-2.6-flare", prompt: "bluer", images: [{ bytes: new Uint8Array(17 * 1024 * 1024), format: "png" }] }, h.ctx);
    expect(h.calls[0]!.body).toBeInstanceOf(ReadableStream);
  });

  test("each refusal is one plain sentence, asked for once", async () => {
    const error = (status: number, code: string, message: string) => Response.json({ error: { message, code, type: "invalid_request_error" } }, { status });
    const cases: [Response | object, unknown][] = [
      [error(400, "moderation_blocked", "rejected"), { refused: "OpenAI refused to draw this: rejected." }],
      [error(429, "insufficient_quota", "You exceeded your current quota"), { refused: "Your OpenAI account can't pay for this: You exceeded your current quota." }],
      [error(401, "invalid_api_key", "bad key"), { refused: "OpenAI didn't take your key." }],
      [error(400, "invalid_value", "Invalid size for this request"), { refused: "OpenAI didn't take the request: Invalid size for this request." }],
      [error(500, "server_error", "oops"), { refused: "OpenAI didn't finish the picture. It may still be billed, so it wasn't asked for again.", billed: "maybe" }],
    ];
    for (const [answer, said] of cases) {
      const h = host(answer);
      expect(await drawn(openai, { model: "openai/gpt-image-2.6-flare", prompt: "a red boat" }, h.ctx)).toEqual([said as never, []]);
      expect(h.calls.length).toBe(1);
    }
    const blocked = host({ promptFeedback: { blockReason: "PROHIBITED_CONTENT" } });
    expect((await drawn(google, { model: "google/gemini-nano-banana-3", prompt: "x" }, blocked.ctx))[0]).toEqual({ refused: "Google refused to draw this: it is against its rules." });
    const size = host();
    expect((await drawn(google, { model: "google/gemini-nano-banana-3", prompt: "x", size: "3K" }, size.ctx))[0]).toEqual({ refused: "Gemini Nano Banana 3 doesn't make pictures of the size \"3K\"." });
    expect(size.calls).toEqual([]);
  });

  test("the provider's own words are passed on whole, however long, and as they were written", async () => {
    const h = (status: number, code: string, message: string) => host(Response.json({ error: { message, code } }, { status }));
    const say = async (handlers: typeof openai, model: string, ctx: ImageHandlerContext) => ((await drawn(handlers, { model, prompt: "a red boat" }, ctx))[0] as { refused: string }).refused;
    const flare = "openai/gpt-image-2.6-flare", banana = "google/gemini-nano-banana-3";
    const verify = `Your organization must be verified to use this model. ${"Open the organization's settings and follow the steps there. ".repeat(4)}It can take 15 minutes.`;
    expect(await say(openai, flare, h(403, "forbidden", verify).ctx)).toBe(`OpenAI doesn't let your account draw with GPT Image 2.6 Flare: ${verify}`);
    expect(await say(openai, flare, h(400, "invalid_value", 'The value "x" isn’t\nknown').ctx)).toBe('OpenAI didn\'t take the request: The value "x" isn’t known.');
    expect(await say(google, banana, h(429, "RESOURCE_EXHAUSTED", "Your plan has no pictures in it.").ctx)).toBe("Google didn't take the request now: Your plan has no pictures in it.");
    expect(await say(openai, flare, h(401, "invalid_api_key", "Incorrect API key provided: abc***xyz").ctx)).toBe("OpenAI didn't take your key.");
    expect(await say(openai, flare, h(404, "model_not_found", "").ctx)).toBe("OpenAI doesn't let your account draw with GPT Image 2.6 Flare.");
    expect(await say(openai, flare, h(400, "invalid_value", `The key sk-proj-${"a1B2".repeat(12)} is odd`).ctx)).toBe("OpenAI didn't take the request.");
  });

  test("an answer without a picture says what the provider wrote in its place, and that it may be billed", async () => {
    const say = async (answer: object) => (await drawn(google, { model: "google/gemini-nano-banana-3", prompt: "x" }, host(answer).ctx))[0];
    expect(await say({ candidates: [{ finishReason: "STOP", content: { parts: [{ thought: true, text: "hm" }, { text: "I can only draw boats." }] } }] })).toEqual({ refused: "Gemini Nano Banana 3 made no picture (STOP): I can only draw boats.", billed: "maybe" });
    expect(await say({ candidates: [{ finishReason: "IMAGE_SAFETY", finishMessage: "The picture was held back" }] })).toEqual({ refused: "Google refused to draw this: The picture was held back.", billed: "maybe" });
    expect(await say({ promptFeedback: { blockReason: "OTHER", blockReasonMessage: "Not this one" } })).toEqual({ refused: "Gemini Nano Banana 3 made no picture (OTHER): Not this one." });
  });

  test("a connection that breaks in the middle of a picture says that it may be billed, and is asked for once", async () => {
    let n = 0;
    const cut = new ReadableStream<Uint8Array>({ pull(c) { if (n++ === 0) c.enqueue(new TextEncoder().encode('{"data":[{"b64_json":"AQ')); else c.error(new TypeError("terminated")); } });
    const h = host(new Response(cut, { headers: { "content-type": "application/json" } }));
    expect((await drawn(openai, { model: "openai/gpt-image-2.6-flare", prompt: "a red boat" }, h.ctx))[0]).toMatchObject({ billed: "maybe" });
    expect(h.calls.length).toBe(1);
  });

  test("a quote without a size is for the size Google draws unasked", () => {
    expect(google.quote({ model: "google/gemini-3.1-flash-image" })).toMatchObject({ usd: 0.067 });
    expect(google.quote({ model: "google/gemini-3.1-flash-image", size: "512" })).toMatchObject({ usd: 0.045 });
    expect(google.models().find((m) => m.id === "google/gemini-3.1-flash-image")).toMatchObject({ usd: 0.067 });
  });

  test("a quote for OpenAI has a price only where the size and the quality are both named ones", () => {
    const quote = (more: object) => openai.quote({ model: "openai/gpt-image-2.6-flare", ...more });
    expect(quote({ size: "1024x1024", quality: "low", count: 2 })).toMatchObject({ usd: 0.04944, words: "about $0.049" });
    expect(openai.quote({ model: "openai/gpt-image-2", size: "1536x1024", quality: "high" })).toMatchObject({ usd: 0.16464 });
    // Another size, and a size or a quality left to the model.
    for (const more of [{ size: "1536x864", quality: "low" }, { quality: "low" }, { size: "1024x1024" }, {}]) {
      expect(quote(more)).toMatchObject({ words: "billed by tokens" });
      expect(quote(more)).not.toHaveProperty("usd");
    }
    expect(quote({ size: "auto", quality: "low" })).toHaveProperty("refused");
    expect(quote({ size: "1024x1024", quality: "auto" })).toHaveProperty("refused");
  });

  test("ready says when the key isn't there", async () => {
    const fetch = async (): Promise<Response> => { throw Object.assign(new Error("none"), { code: "no_credential" }); };
    expect(await openai.ready(null, { signal: new AbortController().signal, api: { net: { fetch } } })).toEqual({ ready: false, why: "add your OpenAI key in Settings first" });
    expect(await google.ready(null, host({ models: [] }).ctx)).toEqual({ ready: true });
  });
});
