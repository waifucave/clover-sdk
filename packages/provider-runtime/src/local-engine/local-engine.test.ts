import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadCatalog } from "@waifucave/clover-provider-catalog";
import { createShippedAdapters } from "../adapters/index.ts";
import { createLocalEngineAdapter } from "../adapters/openai/local-engine.ts";
import { createMemoryCredentialStore } from "../credentials/memory.ts";
import type { ConnectionProfile, ProviderContext, ProviderEvent, TurnRequest } from "../types.ts";
import { localPictureMark, openLocalEngineDoor, type LocalEngineDoor } from "./door.ts";
import { createLocalEngine, LocalEngineError, localEngineArgs, memoryRefusal, type LocalEngine, type LocalEngineOptions } from "./engine.ts";
import { keptEngineFile, localEngineTarget, readLocalEngineFiles, writeLocalEngineManifest, type LocalEngineFiles } from "./files.ts";
import { localModelCatalog } from "./catalog.ts";
import { LOCAL_ENGINE, type LocalModelPin } from "./pins.ts";
import { closeSharedLocalEngine, configureLocalEngine, sharedLocalEngineUrl } from "./shared.ts";

const FAKE = fileURLToPath(new URL("./fixtures/fake-llama-server.mjs", import.meta.url));
const GIB = 1024 ** 3;
const file = (name: string) => ({ name, url: `https://example.invalid/${name}`, bytes: 1, sha256: "0".repeat(64) });
/** A host's model, as it hands one over. */
const MODEL: LocalModelPin = {
  id: "small", displayName: "Small", repository: "example/small", revision: "1", license: { name: "MIT", url: "https://example.invalid/LICENSE", file: file("LICENSE") },
  weights: file("w.gguf"), vision: file("v.gguf"), contextTokens: 16_384,
  sampling: { temperature: 0.1, topK: 50, topP: 1, minP: 0, repeatPenalty: 1.1 }, minTotalMemoryBytes: 6 * GIB, minFreeMemoryBytes: 2 * GIB,
};
const { vision: _none, ...TEXT_ONLY } = { ...MODEL, id: "words", displayName: "Words" };
const files: LocalEngineFiles = { server: "/nowhere/llama-server", model: MODEL, weights: "/nowhere/w.gguf", vision: "/nowhere/v.gguf" };

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });
const temp = (): string => { const d = mkdtempSync(join(tmpdir(), "local-engine-")); cleanups.push(() => rmSync(d, { recursive: true, force: true })); return d; };

function engineFor(o: Partial<LocalEngineOptions> & { env?: Record<string, string> } = {}): { engine: LocalEngine; log: () => string[] } {
  const logFile = join(temp(), "log");
  const engine = createLocalEngine({
    files, idleMs: 60_000, memory: () => ({ totalBytes: 16 * GIB }),
    launch: (args, env) => spawn(process.execPath, [FAKE, ...args], { env: { ...env, FAKE_LOG: logFile, ...o.env }, stdio: ["ignore", "ignore", "pipe"] }),
    ...o,
  });
  cleanups.push(() => engine.stop());
  return { engine, log: () => (existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n") : []) };
}
const starts = (lines: string[]): number => lines.filter((l) => l.startsWith("start ")).length;
const until = async (what: () => boolean): Promise<void> => { for (let i = 0; i < 300 && !what(); i++) await Bun.sleep(10); expect(what()).toBe(true); };

function ctxFor(connection: Partial<ConnectionProfile>): ProviderContext {
  return { connection: { providerId: "local", ...connection }, credentials: createMemoryCredentialStore(), authRef: { kind: "none" }, stallTimeoutMs: 5_000, log: () => {} };
}
const ask = (text: string, more: Partial<TurnRequest> = {}): TurnRequest => ({ model: MODEL.id, messages: [{ role: "user", content: text }], ...more });
async function run(events: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> { const out: ProviderEvent[] = []; for await (const e of events) out.push(e); return out; }
const adapter = () => createShippedAdapters(loadCatalog()).find((a) => a.id === "winter.local-engine")!;
async function doorTo(engine: LocalEngine): Promise<LocalEngineDoor> { const door = await openLocalEngineDoor(engine); cleanups.push(() => door.close()); return door; }

describe("the pins", () => {
  test("the engine's builds are named by its release tag and a SHA-256; this package's own catalog names no local model", () => {
    for (const a of Object.values(LOCAL_ENGINE.archives)) { expect(a.url).toContain(`/${LOCAL_ENGINE.tag}/`); expect(a.sha256).toMatch(/^[0-9a-f]{64}$/); }
    expect(loadCatalog().models.filter((m) => m.providerId === "local")).toEqual([]);
  });
  test("a host's model is described by its own facts: its context, its pictures, its tools", () => {
    const { providers, models } = localModelCatalog(MODEL);
    expect(providers.map((p) => [p.id, p.adapterId])).toEqual([["local", "winter.local-engine"]]);
    expect(models.map((m) => [m.key, m.displayName, m.contextWindow?.value, m.maxOutputTokens?.value, m.inputModalities.value, m.toolCalling.value, m.strength])).toEqual([["local/small", "Small", 16_384, 4_096, ["text", "image"], "native", "weak"]]);
    expect(localModelCatalog(TEXT_ONLY).models[0]!.inputModalities.value).toEqual(["text"]);
  });
  test("this package's targets are the four MOSS ships for", () => {
    expect([localEngineTarget("darwin", "arm64"), localEngineTarget("win32", "x64"), localEngineTarget("linux", "x64"), localEngineTarget("linux", "arm64"), localEngineTarget("darwin", "x64")]).toEqual(["darwin-arm64", "windows-x64", "linux-x64", "linux-arm64", undefined]);
  });
  test("only the server, its libraries and the licence texts are kept of the engine's archive", () => {
    expect(["llama-server", "llama-server.exe", "libllama-server-impl.so", "llama-common.dll", "ggml-vulkan.dll", "libllama.so.0.1", "libggml-metal.dylib", "LICENSE-httplib"].every(keptEngineFile)).toBe(true);
    expect(["llama-cli", "llama-bench", "libllama-bench-impl.so", "llama-cli-impl.dll", "llama-quantize.exe", "rpc-server", "README.md"].some(keptEngineFile)).toBe(false);
  });
});

describe("a staged folder", () => {
  test("reads as the engine and the model it was staged with, and as none while a part is missing", () => {
    const dir = temp();
    expect(readLocalEngineFiles(dir)).toBeUndefined();
    mkdirSync(join(dir, "engine")); mkdirSync(join(dir, "model"));
    writeLocalEngineManifest(dir, MODEL);
    expect(readLocalEngineFiles(dir)).toBeUndefined();
    writeFileSync(join(dir, "engine", process.platform === "win32" ? "llama-server.exe" : "llama-server"), "");
    writeFileSync(join(dir, "model", MODEL.weights.name), "");
    expect(readLocalEngineFiles(dir)).toBeUndefined();
    writeFileSync(join(dir, "model", MODEL.vision!.name), "");
    expect(readLocalEngineFiles(dir)?.model.id).toBe(MODEL.id);
  });
});

describe("the engine", () => {
  test("nothing runs until a turn asks; turns that ask together share one process; it is let go when idle and starts again", async () => {
    const { engine, log } = engineFor({ idleMs: 80 });
    expect(engine.state()).toBe("off");
    expect(log()).toEqual([]);
    const [a, b, c] = await Promise.all([engine.acquire(), engine.acquire(), engine.acquire()]);
    expect(a.baseUrl).toBe(b.baseUrl);
    expect(starts(log())).toBe(1);
    a.release(); b.release(); b.release();
    await Bun.sleep(200);
    expect(engine.state()).toBe("ready"); // still held once
    c.release();
    await until(() => engine.state() === "off" && log().includes("stop"));
    const again = await engine.acquire();
    expect(starts(log())).toBe(2);
    again.release();
  });
  test("a stop that comes while another is under way is over when the process has ended, as the first is", async () => {
    const { engine, log } = engineFor();
    (await engine.acquire()).release();
    const pid = Number(log().find((l) => l.startsWith("start "))!.split(" ")[1]);
    const first = engine.stop();
    await engine.stop();
    expect(() => process.kill(pid, 0)).toThrow();
    await first;
  });
  test("it is off once its process has ended; a turn that comes before that waits for it, so there is one copy", async () => {
    const { engine, log } = engineFor({ env: { FAKE_STOP_MS: "300" } });
    (await engine.acquire()).release();
    const stopped = engine.stop();
    await Bun.sleep(50);
    expect([engine.state(), engine.refusal()]).toEqual(["stopping", undefined]);
    (await engine.acquire()).release();
    expect(log().map((l) => l.split(" ")[0])).toEqual(["start", "stop", "start"]);
    await stopped;
    await engine.stop();
    expect(engine.state()).toBe("off");
  });
  test("on a computer with too little memory it says so and starts nothing", async () => {
    const { engine, log } = engineFor({ memory: () => ({ totalBytes: 4 * GIB }) });
    const err = await engine.acquire().then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(LocalEngineError);
    expect((err as Error).message).toBe("This computer has too little memory for the local model: it has 4 GB and Small needs 6 GB.");
    expect(engine.refusal()?.lasting).toBe(true);
    expect(log()).toEqual([]);
  });
  test("little free memory is said as something that may pass", () => {
    expect(memoryRefusal(MODEL, { totalBytes: 16 * GIB, freeBytes: GIB })).toMatchObject({ lasting: false });
    expect(memoryRefusal(MODEL, { totalBytes: 16 * GIB, freeBytes: 8 * GIB })).toBeUndefined();
  });
  test("a server that ends while starting is a plain failure, and the next turn may try again", async () => {
    const { engine } = engineFor({ env: { FAKE_FAIL: "1" } });
    await expect(engine.acquire()).rejects.toThrow("The local model couldn't start on this computer: error: no such model.");
    expect(engine.state()).toBe("off");
  });
  test("a graphics chip that doesn't work: the start is tried again on the processor, and every later one is on it", async () => {
    const { engine, log } = engineFor({ env: { FAKE_CHIP: "broken" } });
    (await engine.acquire()).release();
    await engine.stop();
    (await engine.acquire()).release();
    const began = log().filter((l) => l.startsWith("start "));
    expect(began.map((l) => l.includes('"--device","none","--no-mmproj-offload"'))).toEqual([false, true, true]);
  });
  test("a server that dies on the graphics chip before it answers: the turn is asked again, on the processor", async () => {
    const { engine, log } = engineFor();
    const door = await doorTo(engine);
    const ctx = ctxFor({ baseUrl: door.baseUrl, local: true, endpointOrigin: "user" });
    const events = await run(adapter().streamTurn(ask("CRASH"), ctx));
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "done" });
    expect(starts(log())).toBe(2);
    // One let go on purpose says nothing about the chip.
    const other = engineFor();
    (await other.engine.acquire()).release();
    await other.engine.stop();
    (await other.engine.acquire()).release();
    expect(other.log().filter((l) => l.startsWith("start ")).some((l) => l.includes('"--device"'))).toBe(false);
  });
  test("a turn that stops waiting for the start leaves it to the others", async () => {
    const { engine } = engineFor();
    const stop = new AbortController();
    const first = engine.acquire(stop.signal);
    const second = engine.acquire();
    stop.abort();
    await expect(first).rejects.toBeDefined();
    (await second).release();
    expect(engine.state()).toBe("ready");
  });
  test("the arguments: one slot, the row's context, offline, no page of its own, no thinking, the maker's sampling, no key on the command line", () => {
    const args = localEngineArgs(files, 4242);
    const at = (n: string) => args[args.indexOf(n) + 1];
    expect(at("--ctx-size")).toBe("16384");
    expect(at("--parallel")).toBe("1");
    expect(at("--host")).toBe("127.0.0.1");
    expect(at("--reasoning")).toBe("off");
    expect(at("--temp")).toBe("0.1");
    expect(at("--mmproj")).toBe("/nowhere/v.gguf");
    for (const flag of ["--offline", "--no-ui"]) expect(args).toContain(flag);
    expect(args.join(" ")).not.toContain("api-key");
  });
  test("a process an earlier run left behind is stopped by the next start", async () => {
    const stateDir = temp();
    const { engine, log } = engineFor({ stateDir });
    (await engine.acquire()).release();
    const pid = Number(log()[0]!.split(" ")[1]);
    // The first run "crashed": its record is still there and its server still runs.
    const next = engineFor({ stateDir });
    (await next.engine.acquire()).release();
    await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
  });
});

describe("the door and the adapter", () => {
  test("a turn through the door streams text and usage, and lets the engine go at its end", async () => {
    const { engine, log } = engineFor({ idleMs: 50 });
    const door = await doorTo(engine);
    expect(engine.state()).toBe("off");
    const events = await run(adapter().streamTurn(ask("hi", { system: "Be brief." }), ctxFor({ baseUrl: door.baseUrl, local: true, endpointOrigin: "user" })));
    expect(events.filter((e) => e.type === "text_delta").map((e) => (e as { text: string }).text).join("")).toBe("Hello");
    expect(events.find((e) => e.type === "usage")).toMatchObject({ inputTokens: 7, outputTokens: 2 });
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "end_turn" });
    expect(JSON.parse(log().find((l) => l.startsWith("ask "))!.slice(4)).messages[0]).toEqual({ role: "system", content: "Be brief." });
    await until(() => engine.state() === "off");
  });
  test("the host hears when the loaded model has a chat's request, before anything is answered; never for one that couldn't be loaded", async () => {
    const order: string[] = [];
    const { engine } = engineFor();
    const door = await openLocalEngineDoor(engine, { sent: (chat) => { order.push(`sent ${chat} ${engine.state()}`); } });
    for await (const e of adapter().streamTurn(ask("hi"), ctxFor({ baseUrl: door.addressOf("chat-1"), local: true, endpointOrigin: "user" }))) order.push(e.type);
    expect(order.slice(0, 2)).toEqual(["sent chat-1 ready", "request_sent"]);
    await door.close();
    const none: unknown[] = [];
    const small = await openLocalEngineDoor(engineFor({ memory: () => ({ totalBytes: 4 * GIB }) }).engine, { sent: (chat) => { none.push(chat); } });
    await run(adapter().streamTurn(ask("hi"), ctxFor({ baseUrl: small.baseUrl, local: true, endpointOrigin: "user" })));
    expect(none).toEqual([]);
    await small.close();
  });
  test("a tool call arrives as one, and a picture is sent as one", async () => {
    const { engine, log } = engineFor();
    const door = await doorTo(engine);
    const ctx = ctxFor({ baseUrl: door.baseUrl, local: true, endpointOrigin: "user" });
    const events = await run(adapter().streamTurn(ask("read a", { tools: [{ name: "Read", description: "Reads a file", inputSchema: { type: "object", properties: { path: { type: "string" } } } }] }), ctx));
    expect(events.find((e) => e.type === "tool_call_start")).toMatchObject({ name: "Read" });
    expect(events.filter((e) => e.type === "tool_call_delta").map((e) => (e as { argumentsJsonDelta: string }).argumentsJsonDelta).join("")).toBe("{\"path\":\"a\"}");
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "tool_use" });
    await run(adapter().streamTurn({ model: MODEL.id, messages: [{ role: "user", content: [{ type: "text", text: "what is this" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }] }] }, ctx));
    const sent = JSON.parse(log().filter((l) => l.startsWith("ask ")).at(-1)!.slice(4));
    expect(sent.messages[0].content[1]).toEqual({ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } });
  });
  test("stopping mid-answer closes the engine's own request", async () => {
    const { engine, log } = engineFor();
    const door = await doorTo(engine);
    const stop = new AbortController();
    let seen = 0;
    const events: ProviderEvent[] = [];
    for await (const e of adapter().streamTurn(ask("FOREVER", { signal: stop.signal }), ctxFor({ baseUrl: door.baseUrl, local: true, endpointOrigin: "user" }))) {
      events.push(e);
      if (e.type === "text_delta" && ++seen === 3) stop.abort();
    }
    expect(["done", "error"]).toContain(events.at(-1)!.type);
    await until(() => log().includes("closed"));
  });
  test("a prompt past the context is a context overflow, which the runtime compacts on", async () => {
    const { engine } = engineFor();
    const door = await doorTo(engine);
    const events = await run(adapter().streamTurn(ask("OVERFLOW"), ctxFor({ baseUrl: door.baseUrl, local: true, endpointOrigin: "user" })));
    expect(events.at(-1)).toMatchObject({ type: "error", error: { contextOverflow: true, retryable: false } });
  });
  test("what stops the engine reaches the session in the same plain words, and is not tried again", async () => {
    const { engine } = engineFor({ memory: () => ({ totalBytes: 4 * GIB }) });
    const door = await doorTo(engine);
    const events = await run(adapter().streamTurn(ask("hi"), ctxFor({ baseUrl: door.baseUrl, local: true, endpointOrigin: "user" })));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", error: { code: "capability", retryable: false, providerCode: "local_engine_too_little_memory", message: "This computer has too little memory for the local model: it has 4 GB and Small needs 6 GB." } });
  });
  test("the door answers its own address alone: another path and a web page's request are refused", async () => {
    const { engine } = engineFor();
    const door = await doorTo(engine);
    const origin = new URL(door.baseUrl).origin;
    expect((await fetch(`${door.baseUrl}/models`)).status).toBe(200);
    expect((await fetch(`${origin}/v1/models`)).status).toBe(404);
    expect((await fetch(`${door.baseUrl}/models`, { headers: { origin: "https://example.com" } })).status).toBe(404);
    expect(engine.state()).toBe("off");
  });

  test("a mark in the user's message becomes the picture the host has for it; an unknown one, or a model without eyes, is told there is none to see", async () => {
    const name = "a".repeat(24);
    const picture = async (asked: string) => (asked === name ? { mediaType: "image/png", data: "AAAA" } : undefined);
    const last = (lines: string[]) => (JSON.parse(lines.filter((l) => l.startsWith("ask ")).at(-1)!.slice(4)) as { messages: { role: string; content: unknown }[] }).messages;
    const { engine, log } = engineFor();
    const door = await openLocalEngineDoor(engine, { picture });
    cleanups.push(() => door.close());
    const ctx = ctxFor({ baseUrl: door.baseUrl, local: true, endpointOrigin: "user" });
    await run(adapter().streamTurn(ask(`what is this ${localPictureMark(name)} ${localPictureMark("b".repeat(24))}`, { system: localPictureMark(name) }), ctx));
    expect(last(log())).toEqual([
      { role: "system", content: localPictureMark(name) },
      { role: "user", content: [{ type: "text", text: "what is this (the picture is below) (a picture you can't see)" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] },
    ]);
    const { vision: _, ...blind } = MODEL;
    const other = engineFor({ files: { server: files.server, model: blind, weights: files.weights } });
    const plain = await openLocalEngineDoor(other.engine, { picture });
    cleanups.push(() => plain.close());
    await run(adapter().streamTurn(ask(`and this ${localPictureMark(name)}`), ctxFor({ baseUrl: plain.baseUrl, local: true, endpointOrigin: "user" })));
    expect(last(other.log())).toEqual([{ role: "user", content: "and this (a picture you can't see)" }]);
  });
});

describe("what the model has read, kept", () => {
  const chatting = async (o: Parameters<typeof engineFor>[0] = {}) => {
    const dir = join(temp(), "reading");
    const { engine, log } = engineFor({ reading: { dir }, idleMs: 60, ...o });
    const door = await doorTo(engine);
    const say = (chat: string, tokens = 900) => run(adapter().streamTurn(ask(`TOKENS ${tokens} of ${chat}`), ctxFor({ baseUrl: door.addressOf(chat), local: true, endpointOrigin: "user" })));
    const kept = () => (existsSync(dir) ? readdirSync(dir).flatMap((d) => readdirSync(join(dir, d)).sort()) : []);
    const orders = () => log().filter((l) => /^(start|save|restore|stop)/.test(l)).map((l) => l.split(" ").slice(0, l.startsWith("s") && !l.startsWith("save") ? 1 : 2).join(" "));
    return { engine, door, dir, say, kept, orders, log, off: () => until(() => engine.state() === "off") };
  };

  test("a chat is written when the engine is let go, and its next message finds it back; the file is this account's alone", async () => {
    const c = await chatting();
    await c.say("s_1");
    await c.off();
    expect(c.kept()).toEqual(["s_1.kv"]);
    if (process.platform !== "win32") {
      const folder = join(c.dir, readdirSync(c.dir)[0]!);
      expect([statSync(c.dir).mode & 0o777, statSync(folder).mode & 0o777, statSync(join(folder, "s_1.kv")).mode & 0o777]).toEqual([0o700, 0o700, 0o600]);
    }
    await c.say("s_1", 1_000);
    expect(c.orders()).toEqual(["start", "save s_1.new", "stop", "start", "restore s_1.kv"]);
  });
  test("two chats in turn: the one that leaves the slot is written once it has grown enough, and each is found back after a let-go", async () => {
    const c = await chatting();
    await c.say("s_1");
    await c.say("s_2");
    await c.say("s_1", 950);
    await c.off();
    expect(c.orders()).toEqual(["start", "save s_1.new", "save s_2.new", "stop"]);
    await c.say("s_2", 1_000);
    await c.say("s_1", 1_000);
    expect(c.orders().slice(4)).toEqual(["start", "restore s_2.kv", "save s_2.new", "restore s_1.kv"]);
  });
  test("a turn that comes while a chat is being written waits for that and is answered by the same engine", async () => {
    const c = await chatting({ env: { FAKE_SAVE_MS: "300" } });
    await c.say("s_1");
    await Bun.sleep(150); // let go after 60 ms: it is being written now
    const events = await c.say("s_1", 1_000);
    expect(events.at(-1)).toMatchObject({ type: "done" });
    expect(starts(c.log())).toBe(1);
    await c.off();
  });
  test("a chat that is forgotten leaves nothing, one being written then included; forgetting all removes the folder", async () => {
    const c = await chatting({ env: { FAKE_SAVE_MS: "300" } });
    await c.say("s_1");
    await Bun.sleep(150);
    c.engine.forget("s_1");
    await c.off();
    expect(c.kept()).toEqual([]);
    await c.say("s_2");
    await c.off();
    expect(c.kept()).toEqual(["s_2.kv"]);
    c.engine.forgetAll();
    expect(existsSync(c.dir)).toBe(false);
    expect((await c.say("s_2")).at(-1)).toMatchObject({ type: "done" });
  });
  test("a file the engine won't have is removed and the chat is read again; one of another model or engine is removed unread", async () => {
    const c = await chatting();
    await c.say("s_1");
    await c.off();
    const folder = join(c.dir, readdirSync(c.dir)[0]!);
    writeFileSync(join(folder, "s_1.kv"), "broken");
    expect((await c.say("s_1")).at(-1)).toMatchObject({ type: "done" });
    await c.off();
    const other = engineFor({ reading: { dir: c.dir }, files: { ...files, model: TEXT_ONLY } });
    (await other.engine.acquire(undefined, "s_1")).release();
    expect(other.log().some((l) => l.startsWith("restore"))).toBe(false);
    expect(readdirSync(c.dir)).toHaveLength(1);
    expect(c.kept()).toEqual([]);
  });
  test("so many files and no more, the longest unused first; a short chat isn't worth one; a chat with no name, or no folder, writes nothing", async () => {
    const dir = join(temp(), "reading");
    const c = await chatting({ reading: { dir, maxFiles: 2 } });
    for (const chat of ["s_1", "s_2", "s_3"]) { await c.say(chat); await c.off(); await Bun.sleep(20); }
    await c.say("s_4", 100);
    await c.off();
    expect(readdirSync(dir).flatMap((d) => readdirSync(join(dir, d)).sort())).toEqual(["s_2.kv", "s_3.kv"]);
    expect(c.door.addressOf("../up")).toBe(c.door.baseUrl);
    const plain = engineFor({ idleMs: 60 });
    (await plain.engine.acquire(undefined, "s_1")).release(5_000);
    await until(() => plain.engine.state() === "off" && plain.log().includes("stop"));
    expect(plain.log().some((l) => l.includes("slot-save-path") || l.startsWith("save"))).toBe(false);
  });
});

describe("with no host that owns the engine", () => {
  test("with nothing staged, a turn says the local model isn't on this computer", async () => {
    configureLocalEngine(undefined);
    const events = await run(createLocalEngineAdapter({ descriptors: () => undefined }).streamTurn(ask("hi"), ctxFor({})));
    expect(events).toEqual([{ type: "error", error: { code: "capability", message: "The local model isn't on this computer.", providerCode: "local_engine_not_installed", retryable: false } }]);
  });
  test("the first turn opens the shared engine and the next ones find it", async () => {
    const dir = temp();
    const stateDir = temp();
    mkdirSync(join(dir, "engine")); mkdirSync(join(dir, "model"));
    writeFileSync(join(dir, "engine", process.platform === "win32" ? "llama-server.exe" : "llama-server"), "");
    writeFileSync(join(dir, "model", MODEL.weights.name), ""); writeFileSync(join(dir, "model", MODEL.vision!.name), "");
    writeLocalEngineManifest(dir, MODEL);
    configureLocalEngine({ dir, stateDir, engine: { memory: () => ({ totalBytes: 16 * GIB }), launch: (args, env) => spawn(process.execPath, [FAKE, ...args], { env, stdio: ["ignore", "ignore", "pipe"] }) } });
    cleanups.push(async () => { await closeSharedLocalEngine(); configureLocalEngine(undefined); });
    // The catalog's own address (stamped `reviewed` by the runtime) names no server and is never asked.
    const events = await run(adapter().streamTurn(ask("hi"), ctxFor({ baseUrl: "http://127.0.0.1:9931/v1", local: true, endpointOrigin: "reviewed" })));
    expect(events.at(-1)).toMatchObject({ type: "done" });
    const [a, b] = await Promise.all([sharedLocalEngineUrl(), sharedLocalEngineUrl()]);
    expect(a).toEqual(b);
    // Another process finds the same address where this one wrote it.
    expect(JSON.parse(readFileSync(join(stateDir, "local-engine-door.json"), "utf8")).baseUrl).toBe(a.baseUrl);
  });
});
