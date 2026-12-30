// Decisions over a loopback stand-in for each protocol. The answers are RECONSTRUCTED from the makers' own reference pages (the catalogue's `sources`, read
// 2026-12-29), not recorded from a live account; the keys are dummies.
import { afterEach, describe, expect, test } from "bun:test";
import { DECISION_MODELS } from "@waifucave/clover-provider-catalog";
import { createKeyedFetch } from "../adapter-interface/keyed-fetch.ts";
import { ProviderRequestError } from "../http.ts";
import { decide, decisionHandlers, type DecideRequest, type Decision } from "./index.ts";

const KEY = "dummy-decision-key-0001";
interface Seen { path: string; headers: Record<string, string>; body: Record<string, any> }
let stop: (() => void) | undefined;
afterEach(() => { stop?.(); stop = undefined; });

function provider(...answers: (Response | object | "never")[]): { url: string; port: number; seen: Seen[] } {
  const seen: Seen[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      seen.push({ path: new URL(req.url).pathname, headers: Object.fromEntries(req.headers), body: req.method === "POST" ? (await req.json()) as Record<string, any> : {} });
      const a = answers.shift() ?? new Response("?", { status: 500 });
      if (a === "never") return new Promise<Response>(() => {});
      return a instanceof Response ? a : Response.json(a);
    },
  });
  stop = () => server.stop(true);
  return { url: `http://127.0.0.1:${server.port}`, port: server.port!, seen };
}
const one = (q: object, more: object = {}): object => ({ model: "m", answers: { q }, usage: { input_tokens: 1_000, output_tokens: 1 }, ...more });
const ask = (model: string, baseUrl: string, more: Partial<DecideRequest> = {}): Promise<Decision> => decide({ model, question: "Is it broken?", input: "The screen is dark.", apiKey: KEY, baseUrl, ...more });
const failure = async (p: Promise<unknown>): Promise<ProviderRequestError> => { try { await p; } catch (e) { return e as ProviderRequestError; } throw new Error("it didn't fail"); };

describe("what each protocol is asked, and what comes of it", () => {
  test("OpenAI: a list of questions, the key as a bearer, what was read at its price", async () => {
    const p = provider({ model: "gpt-6-luna", answers: [{ type: "predicate", name: "q", probability: 0.92 }], usage: { input_tokens: 2_000 } });
    expect(await ask("openai/gpt-6-luna", p.url)).toEqual({ how: "answered", answer: true, probability: 0.92, all: { yes: 0.92, no: 1 - 0.92 }, usage: { inputTokens: 2_000 }, costUsd: 0.0002 });
    expect([p.seen[0]!.path, p.seen[0]!.headers["authorization"], p.seen[0]!.body]).toEqual(["/v1/decisions", `Bearer ${KEY}`, { model: "gpt-6-luna", input: "The screen is dark.", questions: [{ type: "predicate", name: "q", instructions: "Is it broken?" }] }]);
  });

  test("OpenAI: choices with what they mean, and pictures beside the words", async () => {
    const p = provider({ answers: [{ type: "choice", name: "q", choice: "refund", confidence: 0.8, probabilities: [{ value: "refund", probability: 0.8 }, { value: "repair", probability: 0.2 }] }] });
    const r = await ask("openai/gpt-6-luna", p.url, { choices: [{ name: "refund", means: "money back" }, "repair"], pictures: [{ bytes: new Uint8Array([1, 2]), format: "png" }] });
    expect(r).toEqual({ how: "answered", answer: "refund", probability: 0.8, all: { refund: 0.8, repair: 0.2 } });
    expect(p.seen[0]!.body["questions"][0].choices).toEqual([{ value: "refund", description: "money back" }, { value: "repair", description: "repair" }]);
    expect(p.seen[0]!.body["input"]).toEqual([{ role: "user", content: [{ type: "input_text", text: "The screen is dark." }, { type: "input_image", image_url: "data:image/png;base64,AQI=" }] }]);
  });

  test("a scale counts from its own first number, and says no probability of the mean", async () => {
    const p = provider({ answers: [{ type: "score", name: "q", score: 1.1, confidence: 0.7, probabilities: [{ label: "1", value: 0, probability: 0.1 }, { label: "2", value: 1, probability: 0.7 }, { label: "3", value: 2, probability: 0.2 }] }] });
    expect(await ask("openai/gpt-6-luna", p.url, { score: { from: 1, to: 3, means: { 1: "calm" } } })).toEqual({ how: "answered", answer: 2.1, all: { 1: 0.1, 2: 0.7, 3: 0.2 } });
    expect(p.seen[0]!.body["questions"][0].levels).toEqual([{ label: "1", description: "calm" }, { label: "2", description: "2" }, { label: "3", description: "3" }]);
  });

  test("Google: questions by name, its own key header, its count of tokens", async () => {
    const p = provider({ answers: { q: { choice: "b", probabilities: { a: 0.3, b: 0.7 }, confidence: 0.7 } }, usage: { total_input_tokens: 500 } });
    expect(await ask("google/gemini-decision-2", p.url, { choices: ["a", "b"] })).toEqual({ how: "answered", answer: "b", probability: 0.7, all: { a: 0.3, b: 0.7 }, usage: { inputTokens: 500 }, costUsd: 0.00005 });
    expect([p.seen[0]!.path, p.seen[0]!.headers["x-goog-api-key"], p.seen[0]!.headers["authorization"]]).toEqual(["/v1beta/decisions", KEY, undefined]);
    expect(p.seen[0]!.body).toEqual({ model: "gemini-decision-2", input: "The screen is dark.", questions: { q: { type: "choice", instructions: "Is it broken?", criteria: { a: "a", b: "b" } } } });
  });

  test("System One: the state, a rubric's levels in order, the likeliest level by its name", async () => {
    const p = provider(one({ type: "score", score: 1.3, probabilities: { 0: 0.1, 1: 0.5, 2: 0.4 }, legend: { 0: "x", 1: "y", 2: "z" }, confidence: 0.4 }));
    const r = await ask("typesafe/jev-1.14.0", p.url, { input: { ticket: 7 }, rubric: ["low", { name: "mid", means: "some harm" }, "high"] });
    expect([r.how, r.answer, r.probability, r.all]).toEqual(["answered", "mid", 0.5, { low: 0.1, mid: 0.5, high: 0.4 }]);
    expect(r.costUsd).toBeCloseTo(0.000042, 12);
    expect([p.seen[0]!.path, p.seen[0]!.body]).toEqual(["/v1/systemone", { model: "jev-1.14.0", state: "{\"ticket\":7}", questions: { q: { type: "score", instructions: "Is it broken?", criteria: ["low", "some harm", "high"] } } }]);
  });

  test("each host of System One: its path, its key's place, its name for the model, its envelope", async () => {
    const noul = one({ type: "noul", noul: 0.9 });
    const p = provider(noul, noul, noul, { success: true, errors: [], result: noul }, noul, noul);
    for (const id of ["liquid/d1.3", "deepinfra/Cloudflare/clef", "openrouter/liquid/d1.3", "cloudflare-workers-ai/@cf/cloudflare/clef"]) expect((await ask(id, p.url)).answer).toBe(true);
    await ask("azure-ai/Microsoft-Decision-1.1", p.url, { deployment: "my-decider" });
    await decide({ model: "llama-cpp/d1-2B", question: "Is it?", input: "x", baseUrl: p.url });
    expect(p.seen.map((s) => [s.path, s.headers["authorization"], s.headers["api-key"], s.body["model"]])).toEqual([
      ["/decisions/v1/systemone", `Bearer ${KEY}`, undefined, "d1.3"], ["/v1/decisions", `Bearer ${KEY}`, undefined, "Cloudflare/clef"], ["/api/v1/decisions", `Bearer ${KEY}`, undefined, "liquid/d1.3"],
      ["/ai/run/@cf/cloudflare/clef", `Bearer ${KEY}`, undefined, "clef"], ["/providers/microsoft/v1/systemone", undefined, KEY, "my-decider"], ["/v1/systemone", undefined, undefined, "d1-2B"],
    ]);
  });

  test("what the answer says it cost is taken from those who say it, and nothing is named where neither is known", async () => {
    const p = provider(one({ noul: 0.9 }, { usage: { input_tokens: 10, cost: 0.5 } }), one({ noul: 0.9 }), one({ noul: 0.9 }, { usage: { input_tokens: 300_000 } }));
    expect((await ask("openrouter/typesafe/jev-1.16", p.url)).costUsd).toBe(0.5);
    expect("costUsd" in (await ask("openrouter/typesafe/jev-1.16", p.url))).toBe(false);
    // On a key of one's own the figure is the gateway's fee alone.
    const own = provider(one({ noul: 0.9 }, { usage: { input_tokens: 10, cost: 0.0001, is_byok: true } }));
    expect((await ask("openrouter/typesafe/jev-1.16", own.url)).costUsd).not.toBe(0.0001);
    const long = provider({ answers: [{ type: "predicate", probability: 0.9 }], usage: { input_tokens: 300_000 } });
    expect("costUsd" in (await ask("openai/gpt-6-luna", long.url))).toBe(false);
  });
});

describe("what isn't an answer is never one", () => {
  test("a refusal has no answer, in each protocol's way of saying it", async () => {
    const p = provider({ answers: [{ type: "refusal", name: null }] }, { prompt_feedback: { block_reason: "SAFETY" }, answers: {} }, {}, one({ type: "refusal" }));
    for (const id of ["openai/gpt-6-luna", "google/gemini-decision-2", "google/gemini-decision-2", "openrouter/liquid/d1.3"]) {
      const r = await ask(id, p.url);
      expect([r.how, "answer" in r, "probability" in r]).toEqual(["refused", false, false]);
    }
  });

  test("half and half, two choices as likely, a choice less likely than another, and less than was asked for are unsure", async () => {
    const p = provider(one({ noul: 0.5 }), one({ choice: "a", probabilities: { a: 0.4, b: 0.4, c: 0.2 } }), one({ choice: "a", probabilities: { a: 0.2, b: 0.8 } }), one({ noul: 0.7 }), one({ noul: 0.7 }), one({ choice: "a" }), one({ score: 1, probabilities: [0.4, 0.2, 0.4] }));
    const id = "liquid/d1.3";
    const all = [
      await ask(id, p.url), await ask(id, p.url, { choices: ["a", "b", "c"] }), await ask(id, p.url, { choices: ["a", "b"] }), await ask(id, p.url, { sure: 0.8 }), await ask(id, p.url, { sure: 0.7 }),
      await ask(id, p.url, { choices: ["a", "b"], sure: 0.6 }), await ask(id, p.url, { score: { from: 0, to: 2 }, sure: 0.5 }),
    ];
    expect(all.map((r) => [r.how, r.answer, r.probability])).toEqual([["unsure", undefined, 0.5], ["unsure", undefined, 0.4], ["unsure", undefined, 0.2], ["unsure", undefined, 0.7], ["answered", true, 0.7], ["unsure", undefined, undefined], ["unsure", undefined, 0.4]]);
  });

  test("no is an answer, as likely as it is", async () => {
    const p = provider(one({ noul: 0.25 }));
    expect(await ask("liquid/d1.3", p.url)).toMatchObject({ how: "answered", answer: false, probability: 0.75 });
  });

  test("a probability that wasn't given is absent, never made up", async () => {
    const p = provider(one({ choice: "a" }), one({ score: 1 }));
    const r = await ask("liquid/d1.3", p.url, { choices: ["a", "b"] });
    expect([r.how, r.answer, "probability" in r, "all" in r]).toEqual(["answered", "a", false, false]);
    // A level is found by how likely each is: without that there is none.
    expect((await ask("liquid/d1.3", p.url, { rubric: ["low", "high"] })).how).toBe("unsure");
  });

  test("what wasn't among the answers, a probability that is none, an empty answer and no JSON are errors", async () => {
    const p = provider(one({ choice: "c", probabilities: { c: 1 } }), one({ noul: 1.7 }), one({ noul: "yes" }), one({ score: 9 }), { model: "m" }, new Response("<html>"));
    for (const more of [{ choices: ["a", "b"] }, {}, {}, { score: { from: 0, to: 2 } }, {}, {}]) {
      const e = await failure(ask("liquid/d1.3", p.url, more));
      expect([e.code, e.message, e.retryable]).toEqual(["server", "d1.3 answered something that isn't one of the answers", false]);
    }
  });
});

describe("what is refused, and what goes wrong", () => {
  test("before anything is sent: an unknown model, no key, a question that is none, too many answers, pictures it isn't sent", async () => {
    const p = provider();
    const many = (n: number): string[] => Array.from({ length: n }, (_, i) => `c${i}`);
    const cases: [string, Partial<DecideRequest>, RegExp][] = [
      ["openai/gpt-9", {}, /isn't a decision model/], ["liquid/d1.3", { question: " " }, /no question/], ["liquid/d1.3", { input: "" }, /nothing the question is about/], ["liquid/d1.3", { choices: ["a"] }, /at least two choices/],
      ["liquid/d1.3", { choices: ["a", "a"] }, /same name/], ["liquid/d1.3", { choices: ["a", "b"], rubric: ["a", "b"] }, /one of them/], ["liquid/d1.3", { choices: many(256) }, /at most 255 choices/],
      ["liquid/d1.3", { score: { from: 1, to: 11 } }, /at most 10 levels/], ["liquid/d1.3", { score: { from: 3, to: 3 } }, /to a higher one/], ["liquid/d1.3", { sure: 2 }, /from 0 to 1/],
      ["liquid/d1.3", { pictures: [{ bytes: new Uint8Array([1]), format: "png" }] }, /no pictures are sent/],
    ];
    for (const [id, more, why] of cases) { const e = await failure(ask(id, p.url, more)); expect([e.code, why.test(e.message), e.message]).toEqual(["capability", true, e.message]); }
    expect((await failure(decide({ model: "liquid/d1.3", question: "q", input: "i" }))).code).toBe("auth");
    expect((await failure(decide({ model: "azure-openai/gpt-6-luna", question: "q", input: "i", apiKey: KEY }))).message).toContain("https://<resource>.openai.azure.com");
    expect(p.seen).toEqual([]);
  });

  test("errors are told apart as elsewhere, asked once, and hold neither the key nor the input", async () => {
    const p = provider(...[401, 402, 429, 529, 422].map((status) => new Response(JSON.stringify({ error: { message: `bad ${KEY}` } }), { status })));
    const got = [];
    for (let i = 0; i < 5; i++) got.push(await failure(ask("typesafe/jev-1.16.0", p.url)));
    expect(got.map((e) => [e.code, e.status])).toEqual([["auth", 401], ["billing", 402], ["rate_limit", 429], ["server", 529], ["bad_request", 422]]);
    for (const e of got) { expect(e.message).not.toContain(KEY); expect(e.message).not.toContain("screen"); }
    expect(p.seen.length).toBe(5);
  });

  test("a stop is a stop, and a provider that doesn't answer runs out of time, asked once", async () => {
    const p = provider("never", "never");
    const c = new AbortController();
    setTimeout(() => c.abort(), 30);
    expect((await failure(ask("liquid/d1.3", p.url, { signal: c.signal }))).code).toBe("aborted");
    expect((await failure(ask("liquid/d1.3", p.url, { timeoutMs: 40 }))).code).toBe("timeout");
    expect(p.seen.length).toBe(2);
  });
});

describe("a plugin's decisions", () => {
  const host = (url: string, port: number, key: string | null = KEY) => {
    const keyed = createKeyedFetch({ hosts: [`127.0.0.1:${port}`], auth: { mine: { source: { current: async () => (key === null ? null : { value: key, generation: 1 }), newer: async () => null } } } });
    return { signal: new AbortController().signal, api: { net: { fetch: (u: string, init?: any, opts?: any) => keyed(u.replace(/^https:\/\/[^/]+/, url), init, opts) } } } as never;
  };
  const LIQUID = () => decisionHandlers({ models: ["liquid/d1.3", "liquid/d1.3-ultra"], auth: "mine", name: "Liquid AI" });

  test("the key is the host's, the model is named by either name, and the answer comes back whole", async () => {
    const p = provider(one({ noul: 0.9 }));
    expect(await LIQUID().decide({ model: "d1.3-ultra", question: "Is it?", input: "x" }, host(p.url, p.port))).toMatchObject({ how: "answered", answer: true, probability: 0.9 });
    expect([p.seen[0]!.headers["authorization"], p.seen[0]!.body["model"], JSON.stringify(p.seen[0]!.body).includes("speech-key")]).toEqual([`Bearer ${KEY}`, "d1.3-ultra", false]);
  });

  test("what goes wrong is one plain sentence, which says when it may be billed; a question that makes no sense isn't sent", async () => {
    const p = provider(new Response("{}", { status: 401 }), new Response("{}", { status: 402 }), new Response("{}", { status: 500 }));
    const h = LIQUID(), ctx = host(p.url, p.port), q = { question: "Is it?", input: "x" };
    expect([await h.decide(q, ctx), await h.decide(q, ctx), await h.decide(q, ctx)]).toEqual([{ failed: "Liquid AI didn't take your key." }, { failed: "Your Liquid AI account has no credit left." }, { failed: "Liquid AI couldn't decide it.", billed: "maybe" }]);
    expect(await h.decide({ ...q, choices: "a,b" }, ctx)).toHaveProperty("failed");
    expect(await h.decide({ ...q, choices: [null, 3] }, ctx)).toHaveProperty("failed");
    expect(await h.decide({ ...q, model: "d9" }, ctx)).toEqual({ failed: "Liquid AI has no decision model \"d9\" here." });
    expect(await h.decide(q, host(p.url, p.port, null))).toEqual({ failed: "To decide, add your Liquid AI key in Settings first." });
    expect(p.seen.length).toBe(3);
  });

  test("whether the key is there, what there is to choose, and what a plugin can't be made of", async () => {
    const p = provider(new Response("", { status: 404 }), new Response("", { status: 401 }));
    const h = LIQUID();
    expect([await h.ready({}, host(p.url, p.port)), await h.ready({}, host(p.url, p.port)), await h.ready({}, host(p.url, p.port, null))]).toEqual([
      { ready: true }, { ready: false, why: "Liquid AI didn't take your key" }, { ready: false, why: "add your Liquid AI key in Settings first" }]);
    expect(h.models()[0]).toEqual({ id: "liquid/d1.3", title: "d1.3", usdPerMillion: 0.02, maxChoices: 255, maxLevels: 10, pictures: false });
    expect(() => decisionHandlers({ models: ["liquid/d1.3", "openai/gpt-6-luna"], auth: "a", name: "x" })).toThrow("one provider's");
    expect(() => decisionHandlers({ models: ["azure-openai/gpt-6-luna"], auth: "a", name: "x" })).toThrow("address of the account's own");
    expect(() => decisionHandlers({ models: ["liquid/d1.3"], name: "x" })).toThrow("needs a key");
  });

  test("a server on the person's own machine needs no key", async () => {
    const p = provider(one({ noul: 0.1 }));
    const h = decisionHandlers({ models: ["llama-cpp/d1-2B"], name: "llama.cpp", baseUrl: p.url, deployments: { "llama-cpp/d1-2B": "d1.gguf" } });
    expect(await h.ready({}, host(p.url, p.port))).toEqual({ ready: true });
    expect(await h.decide({ question: "Is it?", input: "x" }, host(p.url, p.port))).toMatchObject({ how: "answered", answer: false });
    expect(p.seen[0]!.body["model"]).toBe("d1.gguf");
  });
});

test("every built row has a protocol that can ask it", () => {
  for (const m of DECISION_MODELS) if (m.built) expect(["openai-decisions", "google-decisions", "system-one"]).toContain(m.protocol);
});
