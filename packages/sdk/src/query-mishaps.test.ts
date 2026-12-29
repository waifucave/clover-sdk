// Ordinary mishaps of a host that builds on query(): each row is one thing a host does wrong or one
// thing that goes wrong under it, and what query() answers.
import { test, expect } from "bun:test";
import { query } from "./query.ts";
import type { Options } from "./options.ts";
import { WINTER_BRAND } from "./brand.ts";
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
