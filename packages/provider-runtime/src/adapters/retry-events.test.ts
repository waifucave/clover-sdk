// A retry is told when it happens, on every adapter that streams a turn: before its wait, and before the next request.
//
// Hermetic: a server of the test's own on 127.0.0.1, made-up answers, an inline `fixture` key.
import { afterEach, describe, expect, test } from "bun:test";
import { serve, type Server } from "bun";
import { loadCatalog } from "@waifucave/clover-provider-catalog";
import { createMemoryCredentialStore } from "../credentials/memory.ts";
import type { RetryPolicyOptions } from "../retry.ts";
import { createKeyedFetch } from "../adapter-interface/keyed-fetch.ts";
import { keyedTransport } from "../adapter-interface/keyed-bridge.ts";
import { runWithProviderTransport } from "../http.ts";
import type { CredentialMaterial, ProviderAdapter, ProviderContext, ProviderEvent } from "../types.ts";
import { createAnthropicMessagesAdapter } from "./anthropic/messages.ts";
import { createBedrockConverseAdapter } from "./bedrock/converse.ts";
import { converseStreamEvent } from "./bedrock/testing.ts";
import { createGoogleGenerateContentAdapter } from "./google/generate-content.ts";
import { createChatCompletionsAdapter } from "./openai/chat-completions.ts";
import { createResponsesAdapter } from "./openai/responses.ts";

const data = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;
const named = (payload: { type: string } & Record<string, unknown>): string => `event: ${payload.type}\n${data(payload)}`;

interface Family {
  name: string;
  adapter: (retry: RetryPolicyOptions, timeoutMs?: number) => ProviderAdapter;
  connection: ProviderContext["connection"];
  model: string;
  key?: CredentialMaterial;
  answer: () => BodyInit;
  /** Bedrock says a stopped turn is done, `aborted`; the others say it as an error. */
  stopped?: "done";
  /** A reader that leaves ends the request; the OpenAI family's requests end by the turn's own signal only. */
  endsWhenLeft?: true;
}

const FAMILIES: Family[] = [
  {
    name: "Anthropic messages",
    adapter: (retry, requestTimeoutMs) => createAnthropicMessagesAdapter({ catalog: loadCatalog(), retry, ...(requestTimeoutMs !== undefined && { requestTimeoutMs }) }),
    connection: { providerId: "anthropic" },
    endsWhenLeft: true,
    model: "claude-sonnet-5",
    answer: () =>
      named({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5", content: [], usage: { input_tokens: 5, output_tokens: 1 } } }) +
      named({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
      named({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello " } }) +
      named({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "there" } }) +
      named({ type: "content_block_stop", index: 0 }) +
      named({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } }) +
      named({ type: "message_stop" }),
  },
  {
    name: "Bedrock",
    adapter: (retry, timeoutMs) => createBedrockConverseAdapter({ descriptors: () => undefined, retry, ...(timeoutMs !== undefined && { timeoutMs }) }),
    connection: { providerId: "bedrock", region: "us-east-1" },
    stopped: "done",
    endsWhenLeft: true,
    model: "made-up",
    // The example pair AWS publishes; it opens nothing.
    key: { kind: "aws", accessKeyId: "AKIDEXAMPLE", secretAccessKey: "fixture" },
    answer: () =>
      new Blob(
        [
          converseStreamEvent("messageStart", { role: "assistant" }),
          converseStreamEvent("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "hello " } }),
          converseStreamEvent("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "there" } }),
          converseStreamEvent("contentBlockStop", { contentBlockIndex: 0 }),
          converseStreamEvent("messageStop", { stopReason: "end_turn" }),
          converseStreamEvent("metadata", { usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } }),
        ].map((frame) => new Uint8Array(frame)),
      ),
  },
  {
    name: "Google",
    adapter: (retry, requestTimeoutMs) => createGoogleGenerateContentAdapter({ catalog: loadCatalog(), retry, ...(requestTimeoutMs !== undefined && { requestTimeoutMs }) }),
    connection: { providerId: "google" },
    endsWhenLeft: true,
    model: "made-up",
    answer: () =>
      data({ candidates: [{ content: { role: "model", parts: [{ text: "hello " }] } }] }) +
      data({ candidates: [{ content: { role: "model", parts: [{ text: "there" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3 } }),
  },
  {
    name: "OpenAI Responses",
    adapter: (retry, headerTimeoutMs) => createResponsesAdapter({ descriptors: () => undefined, retry, ...(headerTimeoutMs !== undefined && { headerTimeoutMs }) }),
    connection: { providerId: "openai" },
    model: "made-up",
    answer: () =>
      named({ type: "response.created", response: { id: "resp_1", model: "made-up" } }) +
      named({ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "hello " }) +
      named({ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "there" }) +
      named({ type: "response.completed", response: { id: "resp_1", model: "made-up", status: "completed", output: [], usage: { input_tokens: 5, output_tokens: 3 } } }),
  },
  {
    name: "Chat completions",
    adapter: (retry, headerTimeoutMs) => createChatCompletionsAdapter({ descriptors: () => undefined, retry, ...(headerTimeoutMs !== undefined && { headerTimeoutMs }) }),
    connection: { providerId: "openai" },
    model: "made-up",
    answer: () =>
      data({ id: "c1", model: "made-up", choices: [{ index: 0, delta: { role: "assistant", content: "hello " } }] }) +
      data({ id: "c1", model: "made-up", choices: [{ index: 0, delta: { content: "there" } }] }) +
      data({ id: "c1", model: "made-up", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 3 } }) +
      "data: [DONE]\n\n",
  },
];

const servers: Array<Server<undefined>> = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop(true);
});

/** Answers `busy` requests with a 503, then the family's own answer. */
function start(family: Family, busy: number): { url: string; asked: () => number } {
  let asked = 0;
  const server = serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      await req.text();
      asked += 1;
      if (asked <= busy) return new Response("{}", { status: 503, headers: { "content-type": "application/json" } });
      return new Response(family.answer(), { headers: { "content-type": family.key === undefined ? "text/event-stream" : "application/vnd.amazon.eventstream" } });
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}`, asked: () => asked };
}

function turn(family: Family, url: string, retry: RetryPolicyOptions, signal?: AbortSignal, log: ProviderContext["log"] = () => {}, timeoutMs?: number): AsyncIterable<ProviderEvent> {
  const ref = { kind: "keychain" as const, account: "fixture" };
  const ctx: ProviderContext = {
    connection: { ...family.connection, baseUrl: url, local: true },
    credentials: createMemoryCredentialStore(family.key === undefined ? [] : [[ref, family.key]]),
    authRef: family.key === undefined ? { kind: "inline", value: "fixture" } : ref,
    stallTimeoutMs: 2_000,
    log,
  };
  return family.adapter(retry, timeoutMs).streamTurn({ model: family.model, messages: [{ role: "user", content: "hi" }], ...(signal !== undefined ? { signal } : {}) }, ctx);
}

/** A wait that is over once `told()` was called: a retry that is told only after its wait never gets there. */
function heldWait(): { sleep: () => Promise<void>; told: () => void; waitedUntold: () => boolean } {
  let release: (() => void) | undefined;
  let untold = false;
  return {
    sleep: () =>
      new Promise<void>((resolve) => {
        const late = setTimeout(() => {
          untold = true;
          resolve();
        }, 1_000);
        release = () => {
          clearTimeout(late);
          resolve();
        };
      }),
    told: () => release?.(),
    waitedUntold: () => untold,
  };
}

const text = (events: ProviderEvent[]): string => events.flatMap((e) => (e.type === "text_delta" ? [e.text] : [])).join("");

for (const family of FAMILIES) {
  describe(`${family.name}: a retry is told when it happens`, () => {
    test("a silent first POST, then a slow answer on a fresh socket, bypassing the idle pool", async () => {
      const idle = new Set<number>();
      const posts: number[] = [];
      const server = serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req, srv) {
          const port = srv.requestIP(req)!.port;
          await req.text();
          if (req.method === "GET") {
            idle.add(port);
            return new Response("ready");
          }
          posts.push(port);
          if (idle.has(port) || posts.length === 1) {
            await new Promise<void>(resolve => req.signal.addEventListener("abort", () => resolve(), { once: true }));
          } else {
            await Bun.sleep(50);
          }
          return new Response(family.answer(), { headers: { "content-type": family.key === undefined ? "text/event-stream" : "application/vnd.amazon.eventstream" } });
        },
      });
      servers.push(server);
      const url = server.url.origin;
      const logs: Parameters<ProviderContext["log"]>[0][] = [];
      const events: ProviderEvent[] = [];
      const run = async () => {
        await (await fetch(url)).text();
        for await (const event of turn(family, url, { maxRetries: 1, random: () => 0 }, undefined, e => logs.push(e), 250)) events.push(event);
      };
      // Exercise the plugin hop as well as native fetch.
      if (family.connection.providerId === "google") {
        const keyed = createKeyedFetch({ hosts: [server.url.host] });
        await runWithProviderTransport(keyedTransport(keyed, undefined, undefined), run);
      } else await run();
      expect(posts).toHaveLength(2);
      expect(new Set([...idle, ...posts]).size).toBe(3);
      expect(text(events)).toBe("hello there");
      expect(events.filter(e => e.type === "retry")).toHaveLength(1);
      const failed = logs.filter(e => e.kind === "provider.request.connection");
      expect(failed).toEqual([{
        kind: "provider.request.connection", providerId: family.connection.providerId,
        detail: { reason: "no_headers", elapsedMs: expect.any(Number), attempt: 1, next: "retry" },
      }]);
      expect(failed[0]!.detail!.elapsedMs).toBeGreaterThanOrEqual(200);
    });

    test("each one before its wait is over and before the next request, then the answer whole", async () => {
      const server = start(family, 2);
      const wait = heldWait();
      const events: ProviderEvent[] = [];
      const askedWhenTold: number[] = [];
      for await (const event of turn(family, server.url, { maxRetries: 3, random: () => 0, sleep: wait.sleep })) {
        events.push(event);
        if (event.type !== "retry") continue;
        askedWhenTold.push(server.asked());
        wait.told();
      }
      expect(wait.waitedUntold()).toBe(false);
      expect(askedWhenTold).toEqual([1, 2]);
      expect(events.slice(0, 2)).toEqual([
        { type: "retry", attempt: 1, maxRetries: 3, retryDelayMs: 0, errorStatus: 503, error: "server_error" },
        { type: "retry", attempt: 2, maxRetries: 3, retryDelayMs: 0, errorStatus: 503, error: "server_error" },
      ]);
      // Told once each, all of them before the answer: never inside its text.
      expect(events.slice(2).some((e) => e.type === "retry")).toBe(false);
      expect(text(events)).toBe("hello there");
      expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "end_turn" });
      expect(server.asked()).toBe(3);
    });

    test("without a connection: the first one at once, with no status, and the turn ends with the error after the last", async () => {
      const server = start(family, 0);
      await servers.pop()!.stop(true);
      const wait = heldWait();
      const events: ProviderEvent[] = [];
      const logs: Parameters<ProviderContext["log"]>[0][] = [];
      for await (const event of turn(family, server.url, { maxRetries: 2, random: () => 0, sleep: wait.sleep }, undefined, e => logs.push(e))) {
        events.push(event);
        if (event.type === "retry") wait.told();
      }
      expect(wait.waitedUntold()).toBe(false);
      expect(events.map((e) => e.type)).toEqual(["retry", "retry", "error"]);
      expect(events[0]).toMatchObject({ attempt: 1, maxRetries: 2 });
      expect(events[0]).not.toHaveProperty("errorStatus");
      expect(events[2]).toMatchObject({ error: { code: "network" } });
      expect(logs.filter(e => e.kind === "provider.request.connection").map(e => e.detail?.next)).toEqual(["retry", "retry", "stop"]);
    });

    test("a turn stopped while a retry waits ends there, with no further request", async () => {
      const server = start(family, 5);
      const stop = new AbortController();
      const events: ProviderEvent[] = [];
      for await (const event of turn(family, server.url, { maxRetries: 3, random: () => 1 }, stop.signal)) {
        events.push(event);
        if (event.type === "retry") stop.abort();
      }
      expect(events).toHaveLength(2);
      expect(events[1]).toMatchObject(family.stopped === "done" ? { type: "done", stopReason: "aborted" } : { type: "error", error: { code: "aborted" } });
      expect(server.asked()).toBe(1);
    });

    test.if(family.endsWhenLeft === true)("a reader that leaves while a retry waits ends the wait", async () => {
      const server = start(family, 5);
      let waiting: AbortSignal | undefined;
      const sleep = (_ms: number, signal?: AbortSignal): Promise<void> => {
        waiting = signal;
        return new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(new DOMException("ended", "AbortError")), { once: true }));
      };
      for await (const event of turn(family, server.url, { maxRetries: 3, random: () => 0, sleep })) if (event.type === "retry") break;
      expect(waiting?.aborted).toBe(true);
      expect(server.asked()).toBe(1);
    });
  });
}
