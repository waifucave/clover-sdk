// Ordinary mishaps of a host that builds on query(): each row is one thing a host does wrong or one
// thing that goes wrong under it, and what query() answers.
import { test, expect } from "bun:test";
import { query } from "./query.ts";
import type { Options } from "./options.ts";
import { WINTER_BRAND } from "./brand.ts";
import { WinterRpcError } from "./errors.ts";
import type { SpawnedRuntimeProcess } from "./transport.ts";
import { inMemoryProcess } from "@waifucave/clover-agent-runtime/testing";

const options = (extra: Partial<Options> = {}): Options => ({
  model: "winter-test/echo",
  brand: WINTER_BRAND,
  persistSession: false,
  settingSources: [],
  spawnClaudeCodeProcess: (opts) => inMemoryProcess(opts.args),
  ...extra,
});

/** Reads a query to its end; what it yielded, and what it threw (if it did). */
async function read(q: AsyncIterable<{ type: string }>): Promise<{ seen: string[]; thrown: unknown }> {
  const seen: string[] = [];
  try {
    for await (const message of q) seen.push(message.type);
  } catch (thrown) {
    return { seen, thrown };
  }
  return { seen, thrown: undefined };
}

test("a prompt stream that throws ends the query with its error, after the turn already sent", async () => {
  const broke = new Error("the prompt source broke");
  async function* prompts(): AsyncGenerator<string> {
    yield "first";
    throw broke;
  }
  const { seen, thrown } = await read(query({ prompt: prompts(), options: options() }));
  expect(thrown).toBe(broke);
  expect(seen).toEqual(["system", "assistant", "result"]);
});

test("a prompt stream that throws before its first item ends the query with its error", async () => {
  const broke = new Error("no prompt today");
  async function* prompts(): AsyncGenerator<string> {
    throw broke;
  }
  const { thrown } = await read(query({ prompt: prompts(), options: options() }));
  expect(thrown).toBe(broke);
});

test("a query closed before its first read closes the runtime's input and settles the calls made on it", async () => {
  let inputClosed = false;
  const proc: SpawnedRuntimeProcess = {
    stdin: { write() {}, end() { inputClosed = true; } },
    stdout: (async function* (): AsyncGenerator<string> { await new Promise(() => {}); })(),
    kill() {},
    exited: new Promise(() => {}),
    pid: null,
  };
  const q = query({ prompt: "never read", options: options({ spawnClaudeCodeProcess: () => proc }) });
  const interrupted = q.interrupt().then(() => "acknowledged", (e: unknown) => e);
  expect(await q.return(undefined)).toEqual({ value: undefined, done: true });
  expect(inputClosed).toBe(true);
  expect(await interrupted).toBeInstanceOf(WinterRpcError);
  expect(await q.setModel("other").then(() => "acknowledged", (e: unknown) => e)).toBeInstanceOf(WinterRpcError);
});
