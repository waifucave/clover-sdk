// Ordinary mishaps of a host that builds on query(): each row is one thing a host does wrong or one
// thing that goes wrong under it, and what query() answers.
import { test, expect } from "bun:test";
import { query } from "./query.ts";
import type { Options } from "./options.ts";
import { WINTER_BRAND } from "./brand.ts";
import { CLIConnectionError, ProcessError, WinterRpcError } from "./errors.ts";
import { defaultSpawn, type SpawnedRuntimeProcess } from "./transport.ts";
import { encodeFrame } from "./protocol/codec.ts";
import { PROTOCOL_VERSION } from "./protocol/frames.ts";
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

test("a prompt stream is closed when its runtime can take no more prompts, and no further item is asked for", async () => {
  let asked = 0;
  let closed!: () => void;
  const streamClosed = new Promise<string>((resolve) => { closed = () => resolve("closed"); });
  const prompts: AsyncIterable<string> = {
    [Symbol.asyncIterator]: () => ({
      next: async () => { asked += 1; return { value: `prompt ${asked}`, done: asked > 50 }; },
      return: async () => { closed(); return { value: undefined, done: true as const }; },
    }),
  };
  const gone: SpawnedRuntimeProcess = {
    stdin: { write() { throw new Error("write EPIPE"); }, end() {} },
    stdout: (async function* () {
      yield encodeFrame({ type: "init", protocolVersion: PROTOCOL_VERSION, sessionId: "s", cwd: "/x", model: "m", permissionMode: "default", tools: [] });
      await streamClosed;
    })(),
    kill() {},
    exited: Promise.resolve({ code: 1, signal: null }),
    pid: null,
  };
  const reading = read(query({ prompt: prompts, options: options({ spawnClaudeCodeProcess: () => gone }) }));
  expect(await Promise.race([streamClosed, new Promise((r) => setTimeout(() => r("still open"), 2_000))])).toBe("closed");
  expect(asked).toBe(1);
  expect((await reading).thrown).toBeInstanceOf(ProcessError); // the runtime's end is what the query reports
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

test("a runtime that cannot be started says why", async () => {
  const start = (extra: Partial<Options>) => read(query({ prompt: "hello", options: options({ spawnClaudeCodeProcess: defaultSpawn, ...extra }) }));
  const missing = await start({ pathToClaudeCodeExecutable: "/no/such/winter" });
  expect(missing.thrown).toBeInstanceOf(CLIConnectionError);
  expect((missing.thrown as CLIConnectionError).reason).toMatch(/ENOENT.*\/no\/such\/winter|\/no\/such\/winter.*ENOENT/);
  const nowhere = await start({ pathToClaudeCodeExecutable: process.execPath, cwd: "/no/such/folder" });
  expect((nowhere.thrown as CLIConnectionError).reason).toBe("the working directory /no/such/folder does not exist");
});

test("a runtime that dies in the middle of a turn says why, where it said so", async () => {
  const dying: SpawnedRuntimeProcess = {
    stdin: { write() {}, end() {} },
    stdout: (async function* () {
      yield encodeFrame({ type: "init", protocolVersion: PROTOCOL_VERSION, sessionId: "s", cwd: "/x", model: "m", permissionMode: "default", tools: [] });
    })(),
    stderr: (async function* () { yield "winter: fatal: Error: the disk is full\n    at write (file.ts:1:1)\n"; })(),
    kill() {},
    exited: Promise.resolve({ code: 1, signal: null }),
    pid: null,
  };
  const { thrown } = await read(query({ prompt: "hello", options: options({ spawnClaudeCodeProcess: () => dying }) }));
  expect(thrown).toBeInstanceOf(ProcessError);
  expect((thrown as ProcessError).reason).toBe("Error: the disk is full");
});

test("a prompt that is missing or is no prompt is refused before anything is started", () => {
  let started = 0;
  const spawnClaudeCodeProcess: Options["spawnClaudeCodeProcess"] = (opts) => { started += 1; return inMemoryProcess(opts.args); };
  for (const prompt of [undefined, null, 42, {}, { type: "user" }] as unknown as string[]) {
    expect(() => query({ prompt, options: options({ spawnClaudeCodeProcess }) })).toThrow(/^query\(\): prompt must be a string/);
  }
  expect(started).toBe(0);
});

test("a prompt stream's item that is no prompt ends the query with an error that says so", async () => {
  async function* prompts(): AsyncGenerator<string> {
    yield "first";
    yield { type: "user", message: { role: "user", content: "second" } } as unknown as string;
  }
  const { seen, thrown } = await read(query({ prompt: prompts(), options: options() }));
  expect(thrown).toBeInstanceOf(TypeError);
  expect((thrown as Error).message).toContain("each item of a prompt stream must be a string or { text, images? }");
  expect(seen).toEqual(["system", "assistant", "result"]);
});

test("query() needs no options where a brand is installed", async () => {
  let thrown: unknown;
  try {
    await query({ prompt: "hello" }).return(undefined);
  } catch (e) {
    thrown = e; // a machine without the platform package has no runtime to start, and says so
  }
  expect(thrown).not.toBeInstanceOf(TypeError);
});

test("a prompt stream without a single item ends the query without an error", async () => {
  async function* prompts(): AsyncGenerator<string> {}
  const { seen, thrown } = await read(query({ prompt: prompts(), options: options() }));
  expect(thrown).toBeUndefined();
  expect(seen).toEqual(["system"]);
});

const within = <T>(promise: Promise<T>, ms: number): Promise<T | "too long"> => Promise.race([promise, new Promise<"too long">((r) => setTimeout(() => r("too long"), ms))]);

test("a control call made before the first read takes effect, and the messages read for it reach the consumer", async () => {
  const q = query({ prompt: "hello", options: options() });
  expect(await within(q.setPermissionMode("plan").then(() => "done"), 3_000)).toBe("done");
  expect(await within(q.interrupt().then(() => "done"), 3_000)).toBe("done"); // nothing runs yet: nothing to stop
  const { seen, thrown } = await read(q);
  expect(thrown).toBeUndefined();
  expect(seen).toEqual(["system", "assistant", "result"]);
});

test("a control call made before the first read is refused when the runtime is gone, and the read then says what happened", async () => {
  const q = query({ prompt: "hello", options: options({ spawnClaudeCodeProcess: defaultSpawn, pathToClaudeCodeExecutable: "/no/such/winter" }) });
  const outcome = await within(q.setModel("other").then(() => "done", (e: unknown) => e), 3_000);
  expect(outcome).toBeInstanceOf(WinterRpcError);
  expect((await read(q)).thrown).toBeInstanceOf(CLIConnectionError);
});
