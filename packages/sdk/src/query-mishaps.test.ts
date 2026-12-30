// Ordinary mishaps of a host that builds on query(): each row is one thing a host does wrong or one
// thing that goes wrong under it, and what query() answers.
import { test, expect, spyOn } from "bun:test";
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

/** A runtime whose model never answers, and what it was sent. */
function stuck(): { spawnClaudeCodeProcess: NonNullable<Options["spawnClaudeCodeProcess"]>; proc(): SpawnedRuntimeProcess; sent: string[]; stopped(): boolean; /** The model has a request. */ asked: Promise<void> } {
  const sent: string[] = [];
  let made: SpawnedRuntimeProcess | undefined;
  let stopped = false;
  let ask!: () => void;
  const asked = new Promise<void>((resolve) => { ask = resolve; });
  return {
    sent, proc: () => made!, stopped: () => stopped, asked,
    spawnClaudeCodeProcess: (opts) => {
      const inner = inMemoryProcess(opts.args, { generate: (request) => new Promise((_, reject) => { request.signal?.addEventListener("abort", () => { stopped = true; reject(new Error("stopped")); }); ask(); }) });
      made = { stdin: { write: (c) => { sent.push(c); inner.stdin.write(c); }, end: () => inner.stdin.end() }, stdout: inner.stdout, kill: (s) => inner.kill(s), exited: inner.exited, pid: null };
      return made;
    },
  };
}
const within = <T>(promise: Promise<T>, ms: number): Promise<T | "too long"> => Promise.race([promise, new Promise<"too long">((r) => setTimeout(() => r("too long"), ms))]);

test("leaving a query in the middle of a turn stops the turn, and the runtime leaves", async () => {
  for (const streaming of [false, true]) {
    let asked = 0;
    let streamClosed = false;
    async function* prompts(): AsyncGenerator<string> {
      try {
        for (;;) { asked += 1; yield `prompt ${asked}`; await new Promise((r) => setTimeout(r, 20)); }
      } finally {
        streamClosed = true;
      }
    }
    const runtime = stuck();
    for await (const _ of query({ prompt: streaming ? prompts() : "think for ever", options: options({ spawnClaudeCodeProcess: runtime.spawnClaudeCodeProcess }) })) {
      await runtime.asked; // the turn is under way
      if (streaming) await new Promise((r) => setTimeout(r, 100)); // and more prompts wait
      break;
    }
    expect(await within(runtime.proc().exited, 3_000)).toEqual({ code: 0, signal: null });
    expect(runtime.stopped()).toBe(true);
    if (streaming) expect(await within((async () => { while (!streamClosed) await new Promise((r) => setTimeout(r, 5)); return "closed"; })(), 1_000)).toBe("closed");
  }
}, 15_000);

test("leaving a query at its result interrupts nothing", async () => {
  const sent: string[] = [];
  let proc!: SpawnedRuntimeProcess;
  const spawnClaudeCodeProcess: Options["spawnClaudeCodeProcess"] = (opts) => {
    const inner = inMemoryProcess(opts.args);
    return (proc = { ...inner, stdin: { write: (c) => { sent.push(c); inner.stdin.write(c); }, end: () => inner.stdin.end() } });
  };
  for await (const message of query({ prompt: "hello", options: options({ spawnClaudeCodeProcess }) })) if (message.type === "result") break;
  expect(await within(proc.exited, 3_000)).toMatchObject({ code: 0 });
  expect(sent.join("")).not.toContain("interrupt");
});

test("leaving after a result and a status keeps background work alive, but a new turn is interruptible", async () => {
  for (const scenario of ["idle", "active", "queued", "folded"] as const) {
    const second = scenario === "queued" || scenario === "folded";
    let sendSecond!: () => void;
    const ready = new Promise<void>(resolve => { sendSecond = resolve; });
    let sentSecond!: () => void;
    const written = new Promise<void>(resolve => { sentSecond = resolve; });
    const sent: string[] = [];
    const waits: number[] = [];
    const runtime: SpawnedRuntimeProcess = {
      stdin: { write(c) { sent.push(c); }, end() {} },
      stdout: (async function* () {
        yield encodeFrame({ type: "init", protocolVersion: PROTOCOL_VERSION, sessionId: "s", cwd: "/x", model: "m", permissionMode: "default", tools: [] });
        for (const message of [
          { type: "system", subtype: "init" },
          { type: "result", subtype: "success", is_error: false },
          { type: "system", subtype: "status", status: null },
          ...(scenario === "idle" ? [] : [{ type: "system", subtype: "init" }]),
        ]) yield encodeFrame({ type: "data", message } as never);
        if (second) {
          sendSecond();
          await written;
          if (scenario === "folded") yield encodeFrame({ type: "data", message: { type: "system", subtype: "host_input_folded", count: 1 } } as never);
          yield encodeFrame({ type: "data", message: { type: "result", subtype: "success", is_error: false } } as never);
          yield encodeFrame({ type: "data", message: { type: "system", subtype: "status", status: null } } as never);
        }
      })(),
      kill() {}, exited: new Promise(() => {}), pid: null,
    };
    const real = globalThis.setTimeout;
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(((_run: () => void, ms: number) => {
      waits.push(ms);
      return real(() => {}, 0);
    }) as never);
    try {
      async function* prompts() {
        yield "hello";
        if (second) {
          await ready;
          yield "second";
          sentSecond();
        }
      }
      const stopAt = { idle: 3, active: 4, queued: 6, folded: 7 }[scenario];
      const active = scenario === "active" || scenario === "queued";
      let count = 0;
      for await (const _ of query({ prompt: prompts(), options: options({ spawnClaudeCodeProcess: () => runtime }) })) {
        if (++count === stopAt) break;
      }
      expect(count).toBe(stopAt);
      expect(sent.join("").includes('"interrupt"')).toBe(active);
      expect(waits.includes(65_000)).toBe(active);
    } finally { timers.mockRestore(); }
  }
});

test("a runtime that is still there long after its consumer left in mid-turn is stopped", async () => {
  const killed: Array<string | undefined> = [];
  const deaf: SpawnedRuntimeProcess = {
    stdin: { write() {}, end() {} },
    stdout: (async function* () {
      yield encodeFrame({ type: "init", protocolVersion: PROTOCOL_VERSION, sessionId: "s", cwd: "/x", model: "m", permissionMode: "default", tools: [] }) + encodeFrame({ type: "data", message: { type: "system", subtype: "init" } } as never);
      await new Promise(() => {});
    })(),
    kill: (signal) => { killed.push(signal); },
    exited: new Promise(() => {}),
    pid: null,
  };
  const waits: Array<{ ms: number | undefined; run: () => void }> = [];
  const real = globalThis.setTimeout;
  const timers = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) => { waits.push({ ms, run }); return real(() => {}, 0); }) as never);
  try {
    for await (const _ of query({ prompt: "hello", options: options({ spawnClaudeCodeProcess: () => deaf }) })) break;
    const bound = waits.find((w) => w.ms === 65_000);
    expect(killed).toEqual([]);
    bound!.run();
    expect(killed).toEqual([undefined]);
    waits.at(-1)!.run();
    expect(killed).toEqual([undefined, "SIGKILL"]);
  } finally {
    timers.mockRestore();
  }
});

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

const agent = { description: "reads", prompt: "You read." };
test.each([
  [{ maxTurns: -1 }, "maxTurns must be a finite nonnegative number; it is -1"],
  [{ maxTurns: Number.NaN }, "maxTurns must be a finite nonnegative number"],
  [{ maxTurns: "-5" }, "maxTurns must be a finite nonnegative number"],
  [{ effort: 5 }, "effort must be text; it is 5"],
  [{ thinking: { type: "sometimes" } }, 'thinking must be an object whose type is one of "adaptive", "enabled", "disabled"; its type is "sometimes"'],
  [{ outputFormat: { type: "yaml", schema: {} } }, 'outputFormat must be { type: "json_schema", schema } with a JSON schema object; its type is "yaml"'],
  [{ outputFormat: { type: "json_schema" } }, "its schema is undefined"],
  [{ autoMemory: { directory: 7 } }, "autoMemory.directory must be a path; it is 7"],
  [{ agents: { reader: { prompt: "You read." } } }, 'agents: the definition of "reader" needs a description (a string); it is undefined'],
  [{ agents: { reader: agent, writer: null } }, 'agents: the definition of "writer" must be an object with a description and a prompt; it is null'],
] as Array<[Record<string, unknown>, string]>)("the options %j are refused before anything is started, naming the option", (extra, says) => {
  let started = 0;
  const spawnClaudeCodeProcess: Options["spawnClaudeCodeProcess"] = (opts) => { started += 1; return inMemoryProcess(opts.args); };
  let refused: unknown;
  try {
    query({ prompt: "hello", options: options({ spawnClaudeCodeProcess, ...(extra as Partial<Options>) }) });
  } catch (e) {
    refused = e;
  }
  expect(refused).toBeInstanceOf(TypeError);
  expect((refused as Error).message).toContain(says);
  expect(started).toBe(0);
});

test("query leaves effort names to the model and accepts existing turn and resume options", async () => {
  for (const extra of [{ effort: "none" }, { effort: "minimal" }, { effort: "custom" }, { maxTurns: 2.5 }, { maxTurns: "5" }, { resumeSessionAt: "some-message" }]) {
    const out = await read(query({ prompt: "hello", options: options(extra as Partial<Options>) }));
    expect(out).toEqual({ seen: ["system", "assistant", "result"], thrown: undefined });
  }
});

test("the values the options take are taken", async () => {
  for (const extra of [{ maxTurns: 0 }, { maxTurns: 3, effort: "max", thinking: { type: "disabled" }, agents: { reader: agent } }, { agents: { reader: agent, writer: undefined } }] as unknown as Array<Partial<Options>>) {
    expect(await read(query({ prompt: "hello", options: options(extra) }))).toEqual({ seen: ["system", "assistant", "result"], thrown: undefined });
  }
});
