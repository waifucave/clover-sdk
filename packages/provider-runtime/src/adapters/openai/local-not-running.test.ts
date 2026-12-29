// A local server that isn't running: given the while a starting one needs, then said in plain words. A loopback port is opened and closed to find one
// nothing listens on.
import { describe, expect, test } from "bun:test";
import { createLocalOpenAIAdapter } from "./local.ts";
import { FAST_RETRY, collect, soleError, testContext, testDiscoveryContext } from "./testing.ts";

async function closedPort(): Promise<string> {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const url = `http://127.0.0.1:${server.port}`;
  await server.stop(true);
  return url;
}

const adapter = createLocalOpenAIAdapter({ descriptors: () => undefined, retry: FAST_RETRY });

describe("a local server that isn't running", () => {
  test("a turn waits as long as a starting server takes, not as long as a lost network, then says so", async () => {
    const origin = await closedPort();
    const events = await collect(adapter.streamTurn({ model: "llama3.2", messages: [{ role: "user", content: "hello" }] }, testContext({ providerId: "ollama-local", baseUrl: `${origin}/v1`, local: true, apiKey: null })));
    expect(events.flatMap((e) => (e.type === "retry" ? [e.retryDelayMs] : []))).toEqual(Array.from({ length: Math.min(5, FAST_RETRY.maxRetries) }, () => 4000));
    expect(soleError(events).error).toMatchObject({ code: "network", retryable: false, mayFallBack: true, message: `Nothing answers at ${origin}. Start the model server there, or check its address.` });
  });

  test("one that has started by the second try answers", async () => {
    const origin = await closedPort();
    let server: ReturnType<typeof Bun.serve> | undefined;
    const late = createLocalOpenAIAdapter({ descriptors: () => undefined, retry: { maxRetries: 10, sleep: async () => {
      server ??= Bun.serve({ port: Number(new URL(origin).port), hostname: "127.0.0.1", fetch: () => new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } }) });
    } } });
    const events = await collect(late.streamTurn({ model: "m", messages: [{ role: "user", content: "hello" }] }, testContext({ providerId: "lm-studio", baseUrl: `${origin}/v1`, local: true, apiKey: null })));
    await server?.stop(true);
    expect(events.at(-1)).toMatchObject({ type: "done" });
  });

  test("listing its models says the same", async () => {
    const origin = await closedPort();
    await expect(adapter.listModels(testDiscoveryContext({ providerId: "lm-studio", baseUrl: `${origin}/v1`, local: true, apiKey: null }))).rejects.toThrow(`Nothing answers at ${origin}.`);
  });

  test("this computer's own shared engine is still tried again", async () => {
    const origin = await closedPort();
    const events = await collect(adapter.streamTurn({ model: "m", messages: [{ role: "user", content: "hello" }] }, testContext({ providerId: "local", baseUrl: `${origin}/v1`, local: true, apiKey: null })));
    expect(events.filter((e) => e.type === "retry")).toHaveLength(FAST_RETRY.maxRetries);
  });
});
