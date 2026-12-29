// `ollama-local` speaks Ollama's own chat API. A stand-in for the server, shaped on its source (server/routes.go,
// api/types.go): what it holds, what it refuses and what it states. No server is run.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createLocalOpenAIAdapter, type ProviderEvent, type TurnRequest } from "@waifucave/clover-provider-runtime";
import { forgetOllama } from "../../../provider-runtime/src/adapters/openai/ollama-turn.ts";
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
}

const original = globalThis.fetch;
beforeEach(() => forgetOllama());
afterEach(() => {
  globalThis.fetch = original;
});

function serve(fake: Fake) {
  const paths: string[] = [];
  const asked: Array<Record<string, any>> = [];
  let held = fake.own;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    paths.push(path);
    if (path === "/api/version") return Response.json({ version: fake.version ?? "0.40.26" });
    if (path === "/api/ps") return Response.json({ models: [{ name: "llama3.2:latest", context_length: held }] });
    if (path === "/api/generate") return Response.json({ done: true });
    const body = JSON.parse(String(init?.body)) as Record<string, any>;
    asked.push(body);
    if (path === "/v1/chat/completions") return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "old way" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    const numCtx = body.options?.num_ctx as number | undefined;
    const failure = fake.loads?.(numCtx);
    if (failure !== undefined) return Response.json({ error: failure }, { status: 500 });
    held = Math.min(numCtx ?? fake.own, fake.most ?? Number.MAX_SAFE_INTEGER);
    if (fake.prompt >= held) return Response.json({ error: TOO_LONG }, { status: 400 });
    return new Response(`${JSON.stringify({ model: "llama3.2", message: { content: "hello" }, done: false })}\n${JSON.stringify({ model: "llama3.2", message: { content: "" }, done: true, done_reason: "stop", prompt_eval_count: fake.prompt, eval_count: 2 })}\n`);
  }) as unknown as typeof fetch;
  return { paths, asked };
}

const adapter = createLocalOpenAIAdapter({ descriptors: () => undefined, retry: { maxRetries: 0 } });
const turn = (over: Partial<TurnRequest> = {}, model = "llama3.2"): Promise<ProviderEvent[]> =>
  collect(adapter.streamTurn({ model, messages: [{ role: "user", content: "hello" }], ...over }, testContext({ providerId: "ollama-local", baseUrl: "http://127.0.0.1:11434/v1", local: true, apiKey: null })));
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
    expect(last).toMatchObject({ type: "error", error: { providerCode: "local_model_window_too_small", retryable: false } });
    const message = (last as Extract<ProviderEvent, { type: "error" }>).error.message;
    expect(message).toMatch(/^llama3\.2 holds at most 8192 tokens, and this bot's instructions need about \d+\. Choose a model with a longer context\.$/);
    expect(last).not.toHaveProperty("error.contextOverflow");
  });

  test("a computer that can't load it at 32k says so", async () => {
    serve({ own: 4096, prompt: 9000, loads: (numCtx) => (numCtx === undefined ? undefined : "model requires more system memory (12.0 GiB) than is available (8.0 GiB)") });
    expect((await turn()).at(-1)).toMatchObject({ type: "error", error: { providerCode: "local_model_load_failed", message: "This computer couldn't load llama3.2 with room for 32,768 tokens. Choose a smaller model for this bot." } });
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
