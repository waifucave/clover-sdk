// `speechListenerHandlers` over the SDK's own keyed fetch and a loopback stand-in: the key a host keeps, what each failure says, and the languages.
import { afterEach, describe, expect, test } from "bun:test";
import { SPEECH_MODELS } from "@waifucave/clover-provider-catalog";
import { createKeyedFetch } from "../adapter-interface/keyed-fetch.ts";
import { speechListenerHandlers, type SpeechHandlerContext } from "./index.ts";
import { SPEECH_WIRES } from "./wire.ts";

const OPENAI = speechListenerHandlers({ model: "openai/gpt-transcribe", auth: "mine", name: "OpenAI" });
const GOOGLE = speechListenerHandlers({ model: "google/gemini-transcribe-1", auth: "mine", name: "Google" });
const SOUND = { audio: new Uint8Array(32_000), format: "pcm16-16k" };
let stop: (() => void) | undefined;
afterEach(() => { stop?.(); stop = undefined; });

/** A host: its keyed fetch, with the provider's real address served by a stand-in that answers `status` and `body`. */
function host(o: { status?: number; body?: unknown; key?: string | null; down?: true } = {}) {
  const seen: { path: string; auth: string | null; raw: string }[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const u = new URL(req.url);
    seen.push({ path: u.pathname + u.search, auth: req.headers.get("authorization") ?? req.headers.get("x-goog-api-key"), raw: JSON.stringify([...req.headers]) + new TextDecoder("latin1").decode(await req.arrayBuffer()) });
    return Response.json(o.body ?? { text: "Hello." }, { status: o.status ?? 200 });
  } });
  stop = () => server.stop(true);
  const key = o.key === undefined ? "the-persons-dummy" : o.key;
  const keyed = createKeyedFetch({
    hosts: ["api.openai.com", "generativelanguage.googleapis.com"],
    auth: { mine: { source: { current: async () => (key === null ? null : { value: key, generation: 1 }), newer: async () => null } } },
    fetch: async (url, init) => { if (o.down) throw new TypeError("no route"); const u = new URL(url); return fetch(`http://127.0.0.1:${server.port}${u.pathname}${u.search}`, init); },
  });
  const ctx: SpeechHandlerContext = { signal: new AbortController().signal, api: { net: { fetch: keyed as never } } };
  return { ctx, seen };
}

describe("a plugin's listener over a speech model", () => {
  test("writes a recording down with the host's key, which it never sees", async () => {
    const h = host();
    expect(await OPENAI.listen({ ...SOUND, language: "de" }, h.ctx)).toMatchObject({ text: "Hello." });
    expect(h.seen.map((s) => [s.path, s.auth])).toEqual([["/v1/audio/transcriptions", "Bearer the-persons-dummy"]]);
    expect(h.seen[0]!.raw).not.toContain("speech-key-");
  });

  test("says what it cost, by the seconds of the sound", async () => {
    const said = await OPENAI.listen(SOUND, host().ctx);
    expect(said).toEqual({ text: "Hello.", seconds: 1, costUsd: expect.any(Number) });
    expect((said as { costUsd: number }).costUsd).toBeCloseTo(0.27 / 3600, 12);
  });

  test("a file whose length nobody says has no cost, rather than 0", async () => {
    expect(await OPENAI.listen({ audio: new Uint8Array(100), format: "mp3" }, host().ctx)).toEqual({ text: "Hello." });
  });

  test("says what went wrong in one sentence, with nothing of the provider's own in it", async () => {
    const said = async (o: Parameters<typeof host>[0]) => { const r = await OPENAI.listen(SOUND, host({ body: { error: { message: "the-persons-dummy and more" } }, ...o }).ctx); stop!(); return r; };
    expect(await said({ key: null })).toEqual({ note: "To write down what you say, add your OpenAI key in Settings first." });
    expect(await said({ status: 401 })).toEqual({ note: "OpenAI didn't take your key." });
    expect(await said({ status: 402 })).toEqual({ note: "Your OpenAI account has no credit left." });
    expect(await said({ status: 403 })).toEqual({ note: "OpenAI doesn't let your account write down speech." });
    expect(await said({ status: 400 })).toEqual({ note: "OpenAI couldn't write it down." });
    await expect(OPENAI.listen({ format: "pcm16-16k" }, host().ctx)).rejects.toThrow("a recording");
  });

  test("one that is stopped fails, and isn't told as the provider's mistake", async () => {
    const c = new AbortController();
    c.abort();
    await expect(OPENAI.listen(SOUND, { ...host().ctx, signal: c.signal })).rejects.toMatchObject({ code: "aborted" });
  });

  test("ready: a missing or refused key and a language it doesn't list are why not; a provider that is down isn't", async () => {
    const ready = async (l: typeof OPENAI, o: Parameters<typeof host>[0], language?: string) => { const { languages, ...r } = await l.ready(language === undefined ? {} : { language }, host(o).ctx); stop!(); return r; };
    expect(await ready(OPENAI, {})).toEqual({ ready: true });
    expect(await ready(OPENAI, { key: null })).toEqual({ ready: false, why: "add your OpenAI key in Settings first" });
    expect(await ready(OPENAI, { status: 401 })).toEqual({ ready: false, why: "OpenAI didn't take your key" });
    expect(await ready(OPENAI, { status: 503 })).toEqual({ ready: true });
    expect(await ready(OPENAI, { down: true })).toEqual({ ready: true });
    expect(await ready(GOOGLE, {}, "tlh")).toEqual({ ready: false, why: "it doesn't write down the language you speak" });
    for (const l of ["es", "zh", "de-CH"]) expect(await ready(GOOGLE, {}, l)).toEqual({ ready: true });
    expect((await GOOGLE.ready({}, host().ctx)).languages).toContain("de-DE");
  });

  test("every speech model's key check is a path at its own endpoint", () => {
    for (const m of SPEECH_MODELS) expect(new URL(`${m.endpoint}${SPEECH_WIRES[m.provider]!.check}`).origin).toBe(new URL(m.endpoint).origin);
  });
});
