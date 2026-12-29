// `ollama-local` speaks Ollama's own chat API. A stand-in for the server, shaped on its source (server/routes.go,
// api/types.go): what it holds, what it refuses and what it states. No server is run.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createLocalOpenAIAdapter, type ProviderEvent, type TurnRequest } from "@waifucave/clover-provider-runtime";
import { forgetOllama, setOllamaClock } from "../../../provider-runtime/src/adapters/openai/ollama-turn.ts";
import { collect, testContext } from "../../../provider-runtime/src/adapters/openai/testing.ts";

const TOO_LONG = "the prompt is longer than the context length currently available to the model; try reducing the prompt length";

interface Fake {
  /** The window the server holds the model at when a request names none. */
  own: number;
  /** The most the model holds. */
  most?: number;
  /** About how many tokens the conversation is. */
  prompt: number;
  version?: string;
  loads?: (numCtx: number | undefined) => string | undefined;
  /** What `/api/chat` answers in Ollama's place, for an address that is not all Ollama. */
  chat?: () => Response;
  /** Why the answer ends, and how many tokens it is. */
  ends?: { reason: string; tokens: number };
  /** How many reads of `/api/version` and `/api/ps` fail before one answers. */
  versionFails?: number;
  psFails?: number;
}

const original = globalThis.fetch;
const MINUTE = 60_000;
let time = 0;
beforeEach(() => {
  forgetOllama();
  time = Date.parse("2026-12-29T12:00:00Z");
  setOllamaClock(() => time);
});
afterEach(() => {
  globalThis.fetch = original;
  forgetOllama();
});

function serve(fake: Fake) {
  const paths: string[] = [];
  const asked: Array<Record<string, any>> = [];
  // The window the model is loaded with; `undefined` when no model is.
  let held: number | undefined;
  let kept = 0;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const whole = new URL(String(input)).pathname;
    paths.push(whole);
    const path = whole.replace(/^\/ollama(?=\/)/, "");
    if (path === "/api/version") {
      if ((fake.versionFails ?? 0) > 0) {
        fake.versionFails!--;
        throw new TypeError("fetch failed");
      }
      return Response.json({ version: fake.version ?? "0.40.26" });
    }
    if (path === "/api/ps") {
      if ((fake.psFails ?? 0) > 0) {
        fake.psFails!--;
        return new Response("busy", { status: 503 });
      }
      return Response.json({ models: held === undefined ? [] : [{ name: "llama3.2:latest", context_length: held, expires_at: new Date(kept).toISOString() }] });
    }
    if (path === "/api/generate") {
      held ??= fake.own;
      return Response.json({ done: true });
    }
    const body = JSON.parse(String(init?.body)) as Record<string, any>;
    asked.push(body);
    if (path === "/v1/chat/completions") return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "old way" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    if (fake.chat !== undefined) return fake.chat();
    const numCtx = body.options?.num_ctx as number | undefined;
    const failure = fake.loads?.(numCtx);
    if (failure !== undefined) return Response.json({ error: failure }, { status: 500 });
    held = Math.min(numCtx ?? fake.own, fake.most ?? Number.MAX_SAFE_INTEGER);
    kept = time + 5 * MINUTE;
    if (fake.prompt >= held) return Response.json({ error: TOO_LONG }, { status: 400 });
    return new Response(`${JSON.stringify({ model: "llama3.2", message: { content: "hello" }, done: false })}\n${JSON.stringify({ model: "llama3.2", message: { content: "" }, done: true, done_reason: fake.ends?.reason ?? "stop", prompt_eval_count: fake.prompt, eval_count: fake.ends?.tokens ?? 2 })}\n`);
  }) as unknown as typeof fetch;
  return {
    paths,
    asked,
    /** No model is loaded any more, as after a restart or an idle unload. */
    unload: () => (held = undefined),
    load: (window: number) => (held = window),
    windows: () => asked.map((b) => b.options?.num_ctx),
  };
}

const adapter = createLocalOpenAIAdapter({ descriptors: () => undefined, retry: { maxRetries: 0 } });
const turn = (over: Partial<TurnRequest> = {}, model = "llama3.2", baseUrl = "http://127.0.0.1:11434/v1"): Promise<ProviderEvent[]> =>
  collect(adapter.streamTurn({ model, messages: [{ role: "user", content: "hello" }], ...over }, testContext({ providerId: "ollama-local", baseUrl, local: true, apiKey: null })));
const said = (events: ProviderEvent[]) => events.flatMap((e) => (e.type === "text_delta" ? [e.text] : [])).join("");

describe("a local Ollama", () => {
  test("the turn goes first, names no window, and asks to be refused rather than cut", async () => {
    const server = serve({ own: 65_536, prompt: 100 });
    const events = await turn();
    expect(said(events)).toBe("hello");
    expect(server.paths).toEqual(["/api/chat", "/api/version", "/api/ps"]);
    expect(server.asked[0]).toMatchObject({ truncate: false, shift: false });
    expect(server.asked[0]!.options?.num_ctx).toBeUndefined();
    expect(events.find((e) => e.type === "usage")).toMatchObject({ inputTokens: 100, contextWindow: 65_536 });
  });

  test("a small window of its own: asked once more with 32k, which then goes with every request", async () => {
    const server = serve({ own: 4096, prompt: 9000 });
    expect(said(await turn())).toBe("hello");
    expect(server.asked.map((b) => b.options?.num_ctx)).toEqual([undefined, 32_768]);
    expect(said(await turn())).toBe("hello");
    expect(server.asked.map((b) => b.options?.num_ctx)).toEqual([undefined, 32_768, 32_768]);
    // The version is asked once for a server, the window once for a model.
    expect(server.paths.filter((p) => p === "/api/version")).toHaveLength(1);
  });

  test("a window of the person's own that is larger is never shrunk: full, it is an overflow at that size", async () => {
    const server = serve({ own: 65_536, prompt: 70_000 });
    const events = await turn();
    expect(server.asked).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: "error", error: { contextOverflow: true, contextWindow: 65_536 } });
  });

  test("a conversation too long even for 32k is an overflow at 32k, to be compacted", async () => {
    serve({ own: 4096, prompt: 40_000 });
    expect((await turn()).at(-1)).toMatchObject({ type: "error", error: { contextOverflow: true, contextWindow: 32_768 } });
  });

  test("a model that holds less than the instructions need says which and by how much", async () => {
    serve({ own: 4096, most: 8192, prompt: 9000 });
    const last = (await turn({ system: "word ".repeat(6000) })).at(-1)!;
    expect(last).toMatchObject({ type: "error", error: { providerCode: "local_model_window_too_small", retryable: false, mayFallBack: true } });
    const message = (last as Extract<ProviderEvent, { type: "error" }>).error.message;
    expect(message).toMatch(/^llama3\.2 holds at most 8192 tokens, and this bot's instructions need about \d+\. Choose a model with a longer context\.$/);
    expect(last).not.toHaveProperty("error.contextOverflow");
  });

  test("a computer that can't load it at 32k says so", async () => {
    serve({ own: 4096, prompt: 9000, loads: (numCtx) => (numCtx === undefined ? undefined : "model requires more system memory (12.0 GiB) than is available (8.0 GiB)") });
    expect((await turn()).at(-1)).toMatchObject({ type: "error", error: { providerCode: "local_model_load_failed", mayFallBack: true, message: "This computer couldn't load llama3.2 with room for 32,768 tokens. Choose a smaller model for this bot." } });
  });

  test("an Ollama too old to refuse keeps today's way, and nothing of the answer it may have cut is shown", async () => {
    const server = serve({ own: 65_536, prompt: 100, version: "0.12.5" });
    expect(said(await turn())).toBe("old way");
    expect(said(await turn())).toBe("old way");
    expect(server.paths.filter((p) => p === "/api/chat")).toHaveLength(1);
  });

  test("a model on Ollama's cloud goes as it did", async () => {
    for (const model of ["qwen3-coder:480b-cloud", "kimi-k3:cloud"]) {
      const server = serve({ own: 4096, prompt: 100 });
      expect(said(await turn({}, model))).toBe("old way");
      expect(server.paths).toEqual(["/v1/chat/completions"]);
    }
  });
});

describe("an address that does not speak Ollama's own API", () => {
  const chats = (server: { paths: string[] }) => server.paths.filter((p) => p.endsWith("/api/chat")).length;

  test.each([404, 405, 501])("a %i from /api/chat goes the /v1 way, asked once and remembered", async (status) => {
    const server = serve({ own: 4096, prompt: 100, chat: () => new Response("404 page not found", { status }) });
    const patient = createLocalOpenAIAdapter({ descriptors: () => undefined, retry: { maxRetries: 3, sleep: async () => {} } });
    const events = await collect(patient.streamTurn({ model: "llama3.2", messages: [{ role: "user", content: "hello" }] }, testContext({ providerId: "ollama-local", baseUrl: "http://127.0.0.1:11434/v1", local: true, apiKey: null })));
    expect(said(events)).toBe("old way");
    expect(chats(server)).toBe(1);
    expect(said(await turn())).toBe("old way");
    expect(chats(server)).toBe(1);
  });

  test("another server's own 404, in OpenAI's shape, goes the /v1 way too", async () => {
    serve({ own: 4096, prompt: 100, chat: () => Response.json({ error: { message: "Not Found", type: "invalid_request_error" } }, { status: 404 }) });
    expect(said(await turn())).toBe("old way");
  });

  test("Ollama's own 'model not found' is the answer, and nothing else is asked", async () => {
    const server = serve({ own: 4096, prompt: 100, chat: () => Response.json({ error: "model 'llama3.2' not found" }, { status: 404 }) });
    expect((await turn()).at(-1)).toMatchObject({ type: "error", error: { message: expect.stringContaining("model 'llama3.2' not found") } });
    expect(server.paths).not.toContain("/v1/chat/completions");
  });

  test.each([
    ["an event stream", `data: ${JSON.stringify({ choices: [{ delta: { content: "x" } }] })}\n\n`],
    ["a Chat Completions object", JSON.stringify({ choices: [{ message: { content: "x" } }] })],
    ["a page", "<!doctype html>\n<html></html>"],
    ["an error object", JSON.stringify({ error: { message: "unknown route" } })],
  ])("a 200 that is %s goes the /v1 way, and the answer appears once", async (_, body) => {
    const server = serve({ own: 4096, prompt: 100, chat: () => new Response(body) });
    const events = await turn();
    expect(said(events)).toBe("old way");
    expect(events.filter((e) => e.type === "message_start")).toHaveLength(1);
    expect(said(await turn())).toBe("old way");
    expect(chats(server)).toBe(1);
  });

  test("an empty 200 is a broken answer, and says nothing about the address", async () => {
    const server = serve({ own: 4096, prompt: 100, chat: () => new Response("") });
    expect((await turn()).at(-1)).toMatchObject({ type: "error" });
    await turn();
    expect(chats(server)).toBe(2);
    expect(server.paths).not.toContain("/v1/chat/completions");
  });

  test("the address is tried again after half an hour", async () => {
    const server = serve({ own: 4096, prompt: 100, chat: () => new Response("no", { status: 404 }) });
    await turn();
    time += 31 * MINUTE;
    await turn();
    expect(chats(server)).toBe(2);
  });

  test("an Ollama behind a path keeps it", async () => {
    const server = serve({ own: 4096, prompt: 9000 });
    expect(said(await turn({}, "llama3.2", "http://127.0.0.1:8080/ollama/v1"))).toBe("hello");
    expect(server.paths.every((p) => p.startsWith("/ollama/api/"))).toBe(true);
    const old = serve({ own: 65_536, prompt: 100, version: "0.12.5" });
    forgetOllama();
    expect(said(await turn({}, "llama3.2", "http://127.0.0.1:8080/ollama/v1"))).toBe("old way");
    expect(old.paths.every((p) => p.startsWith("/ollama/"))).toBe(true);
  });
});

describe("the 32k a small window needed", () => {
  test("is looked at again after a restart", async () => {
    const fake: Fake = { own: 4096, prompt: 9000 };
    const server = serve(fake);
    await turn();
    fake.own = 131_072;
    server.unload();
    time += MINUTE;
    const events = await turn();
    expect(server.windows()).toEqual([undefined, 32_768, undefined]);
    expect(events.find((e) => e.type === "usage")).toMatchObject({ contextWindow: 131_072 });
  });

  test("stays through an idle unload for half an hour, then is looked at again", async () => {
    const server = serve({ own: 4096, prompt: 9000 });
    await turn();
    server.unload();
    time += 20 * MINUTE;
    await turn();
    expect(server.windows()).toEqual([undefined, 32_768, 32_768]);
    server.unload();
    time += 31 * MINUTE;
    await turn();
    expect(server.windows()).toEqual([undefined, 32_768, 32_768, undefined, 32_768]);
  });

  test("gives way to a larger window the model is found loaded with", async () => {
    const server = serve({ own: 4096, prompt: 9000 });
    await turn();
    server.load(131_072);
    await turn();
    expect(server.windows()).toEqual([undefined, 32_768, 131_072]);
  });

  test("is kept when the server can't say what is loaded", async () => {
    const fake: Fake = { own: 4096, prompt: 9000 };
    const server = serve(fake);
    await turn();
    server.unload();
    time += 60 * MINUTE;
    fake.psFails = 1;
    await turn();
    expect(server.windows()).toEqual([undefined, 32_768, 32_768]);
  });

  test("a window that can't be read is read once more, and is not taken for a small one", async () => {
    const fake: Fake = { own: 4096, prompt: 9000, psFails: 1 };
    const server = serve(fake);
    expect(said(await turn())).toBe("hello");
    expect(server.windows()).toEqual([undefined, 32_768]);

    forgetOllama();
    const silent = serve({ own: 65_536, prompt: 70_000, psFails: 9 });
    const last = (await turn()).at(-1)!;
    expect(last).toMatchObject({ type: "error", error: { contextOverflow: true } });
    expect(last).not.toHaveProperty("error.contextWindow");
    expect(silent.windows()).toEqual([undefined]);
  });
});

describe("a window under 32k that was not asked for", () => {
  test("is not reported, so the engine does not hold the conversation inside it", async () => {
    serve({ own: 4096, prompt: 100 });
    expect((await turn()).find((e) => e.type === "usage")).not.toHaveProperty("contextWindow");
  });

  test("that cut an answer short is asked larger next time", async () => {
    const server = serve({ own: 4096, prompt: 4000, ends: { reason: "length", tokens: 96 } });
    await turn();
    await turn();
    expect(server.windows()).toEqual([undefined, 32_768]);
  });
});

test("an Ollama that updated itself is spoken to on its own API after half an hour", async () => {
  const fake: Fake = { own: 65_536, prompt: 100, version: "0.12.5" };
  const server = serve(fake);
  await turn();
  fake.version = "0.40.26";
  expect(said(await turn())).toBe("old way");
  time += 31 * MINUTE;
  expect(said(await turn())).toBe("hello");
  expect(server.paths.filter((p) => p === "/api/chat")).toHaveLength(2);
});

describe("a version that can't be read", () => {
  test("is read once more, so an old server's cut answer is still dropped", async () => {
    const server = serve({ own: 65_536, prompt: 100, version: "0.12.5", versionFails: 1 });
    expect(said(await turn())).toBe("old way");
    expect(server.paths.filter((p) => p === "/api/version")).toHaveLength(2);
  });

  test("is not remembered: the next turn asks again", async () => {
    const server = serve({ own: 65_536, prompt: 100, version: "0.12.5", versionFails: 2 });
    await turn();
    expect(said(await turn())).toBe("old way");
    expect(server.paths.filter((p) => p === "/api/chat")).toHaveLength(2);
  });
});
