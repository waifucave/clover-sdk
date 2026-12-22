// Runs the local engine for real, on a GitHub runner, through the SAME door, adapter and flags a session uses, with a small model of this
// script's own (the package names none: a host brings its model). It downloads that model and the pinned engine, about 1 GB.
//
//   bun scripts/local-model/run.ts <folder>
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  LOCAL_ENGINE, createLocalEngine, createLocalEngineAdapter, createMemoryCredentialStore, localEngineTarget, localModelCatalog, openLocalEngineDoor, readLocalEngineFiles, stageLocalEngine,
  type ContentBlockLike, type LocalModelPin, type ProviderContext, type ProviderMessageLike, type TurnRequest,
} from "@waifucave/clover-provider-runtime";

const dir = process.argv[2];
const target = localEngineTarget();
if (process.env.GITHUB_ACTIONS !== "true") { console.error("run.ts: runs on a GitHub runner only"); process.exit(2); }
if (target === undefined || dir === undefined) throw new Error("usage: run.ts <folder>, on a system the engine is pinned for");
const log = (line: string): void => console.log(line);

const REPOSITORY = "ggml-org/Qwen3.5-0.8B-GGUF", REVISION = "1c0b5292de5ccd62235595d1557c0d70d46c3d9d";
const pinned = (name: string, bytes: number, sha256: string) => ({ name, url: `https://huggingface.co/${REPOSITORY}/resolve/${REVISION}/${name}`, bytes, sha256 });
const LICENSE = "https://huggingface.co/Qwen/Qwen3.5-4B/resolve/851bf6e806efd8d0a36b00ddf55e13ccb7b8cd0a/LICENSE";
const model: LocalModelPin = {
  id: "qwen3.5-0.8b", displayName: "Qwen3.5 0.8B", repository: REPOSITORY, revision: REVISION,
  license: { name: "Apache License 2.0", url: LICENSE, file: { name: "LICENSE", url: LICENSE, bytes: 11_544, sha256: "bbedc3fda3305820b977265f01b8619d87570a6739de3a5582c3464840f1e57a" } },
  weights: pinned("Qwen3.5-0.8B-Q8_0.gguf", 833_590_240, "49738991d8d1441056f9048043a518bf61ff8c83bb51eed9b621358f7797da30"),
  vision: pinned("mmproj-Qwen3.5-0.8B-Q8_0.gguf", 115_923_616, "6c956be1be0cedf25f0c0452c0ec3d084608a5207ffca064f28ced88ace4d84d"),
  contextTokens: 16_384, sampling: { temperature: 0.1, topK: 20, topP: 0.8, minP: 0, repeatPenalty: 1 },
  minTotalMemoryBytes: 4 * 1024 ** 3, minFreeMemoryBytes: 1024 ** 3,
};
const SYSTEM = "You are a helpful assistant. Answer in a few words.";
const house: ContentBlockLike = { type: "image", source: { type: "base64", media_type: "image/png", data: readFileSync(fileURLToPath(new URL("./fixtures/house.png", import.meta.url))).toString("base64") } };

const { engineFiles } = await stageLocalEngine({ dir, target, model, log });
log(`engine ${LOCAL_ENGINE.tag} for ${target}: ${engineFiles.join(" ")}`);
const read = readLocalEngineFiles(dir);
if (read === undefined) throw new Error("the staged folder isn't whole");
const staged = read;
const program = basename(staged.server);
const wrong: string[] = [];
const held = (what: string, good: boolean, saw?: unknown): void => { log(`${good ? "ok   " : "WRONG"} ${what}${good ? "" : `: ${JSON.stringify(saw)?.slice(0, 300)}`}`); if (!good) wrong.push(what); };

/** The server's memory now, in MB: what it holds of its own and mapped. */
function serverMemory(): number | undefined {
  const n = (s: string): number | undefined => { const v = Number(s.trim().split(/\s+/)[0]); return Number.isFinite(v) && v > 0 ? v : undefined; };
  if (process.platform === "win32") {
    const r = spawnSync("powershell", ["-NoProfile", "-Command", "(Get-Process llama-server | Measure-Object -Property PeakWorkingSet64 -Maximum).Maximum"], { encoding: "utf8" });
    const v = n(r.stdout); return v === undefined ? undefined : Math.round(v / 1_048_576);
  }
  const pid = spawnSync("pgrep", ["-n", "-f", program], { encoding: "utf8" }).stdout.trim();
  if (pid === "") return undefined;
  if (process.platform === "linux") {
    const kb = /^VmHWM:\s+(\d+)/m.exec((() => { try { return readFileSync(`/proc/${pid}/status`, "utf8"); } catch { return ""; } })())?.[1];
    return kb === undefined ? undefined : Math.round(Number(kb) / 1024);
  }
  const v = n(spawnSync("ps", ["-o", "rss=", "-p", pid], { encoding: "utf8" }).stdout);
  return v === undefined ? undefined : Math.round(v / 1024);
}

const engine = createLocalEngine({ files: staged, idleMs: 60_000, log });
const door = await openLocalEngineDoor(engine);
const row = localModelCatalog(model).models[0];
const adapter = createLocalEngineAdapter({ descriptors: () => row });
const ctxOf = (baseUrl: string): ProviderContext => ({ connection: { providerId: "local", baseUrl, local: true, endpointOrigin: "user" }, credentials: createMemoryCredentialStore(), authRef: { kind: "none" }, stallTimeoutMs: 600_000, log: () => {} });
const ctx = ctxOf(door.baseUrl);

interface Asked { text: string; calls: Array<{ id: string; name: string; input: Record<string, unknown> }>; firstMs?: number; totalMs: number; prompt: number; cached: number; output: number; genMs: number; stop?: string; error?: string }
async function ask(req: TurnRequest, onText?: () => void, at: ProviderContext = ctx): Promise<Asked> {
  const began = performance.now();
  let first: number | undefined;
  let last = began;
  const out: Asked = { text: "", calls: [], totalMs: 0, prompt: 0, cached: 0, output: 0, genMs: 0 };
  const args = new Map<string, { name: string; json: string }>();
  for await (const e of adapter.streamTurn(req, at)) {
    if (e.type === "text_delta" || e.type === "tool_call_start") { first ??= performance.now(); last = performance.now(); }
    if (e.type === "text_delta") { out.text += e.text; onText?.(); }
    else if (e.type === "tool_call_start") args.set(e.id, { name: e.name, json: "" });
    else if (e.type === "tool_call_delta") { args.get(e.id)!.json += e.argumentsJsonDelta; last = performance.now(); }
    else if (e.type === "usage") { out.prompt = e.inputTokens + (e.cacheReadTokens ?? 0); out.cached = e.cacheReadTokens ?? 0; out.output = e.outputTokens; }
    else if (e.type === "done") out.stop = e.stopReason;
    else if (e.type === "error") out.error = `${e.error.code}${e.error.contextOverflow === true ? " (context overflow)" : ""}: ${e.error.message}`;
  }
  for (const [id, a] of args) { let input: Record<string, unknown> = {}; try { input = JSON.parse(a.json || "{}") as Record<string, unknown>; } catch { out.error ??= "a tool call's arguments are not JSON"; } out.calls.push({ id, name: a.name, input }); }
  out.totalMs = performance.now() - began;
  if (first !== undefined) { out.firstMs = first - began; out.genMs = last - first; }
  return out;
}

const cold = await ask({ model: model.id, system: SYSTEM, messages: [{ role: "user", content: "What is the capital of France?" }], maxOutputTokens: 60 });
held("answers", /paris/i.test(cold.text), cold);
const next = await ask({ model: model.id, system: SYSTEM, messages: [{ role: "user", content: "What is the capital of France?" }, { role: "assistant", content: cold.text }, { role: "user", content: "Which country did I ask about?" }], maxOutputTokens: 60 });
held("follows the conversation, and reads only what is new", /france/i.test(next.text) && next.cached > 0, next);
const tool = await ask({ model: model.id, system: SYSTEM, tools: [{ name: "Weather", description: "The weather in a city now.", inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } }], messages: [{ role: "user", content: "Use the Weather tool to look up the weather in Oslo." }], maxOutputTokens: 200 });
held("calls a tool", tool.calls[0]?.name === "Weather" && /oslo/i.test(JSON.stringify(tool.calls[0].input)), tool);
const seen = await ask({ model: model.id, system: SYSTEM, messages: [{ role: "user", content: [{ type: "text", text: "What is in this picture?" }, house] }], maxOutputTokens: 60 });
held("sees a picture", /house|home|building|cottage/i.test(seen.text), seen);
log(`first word: ${Math.round(cold.firstMs ?? -1)} ms with the engine's start, ${Math.round(next.firstMs ?? -1)} ms for the next message; ${serverMemory()} MB`);

// Stopping mid-answer: the generation really ends, so the next message isn't held up by it.
const stop = new AbortController();
let words = 0;
await ask({ model: model.id, system: SYSTEM, messages: [{ role: "user", content: "Write a very long story about a lighthouse, at least 2000 words." }], signal: stop.signal, maxOutputTokens: 4000 }, () => { if (++words === 5) stop.abort(); });
const after = await ask({ model: model.id, system: SYSTEM, messages: [{ role: "user", content: "Say hi." }], maxOutputTokens: 30 });
held("stopped mid-answer, the next message is answered at once", words < 50 && after.error === undefined && (after.firstMs ?? Infinity) < 15_000, { words, after });
const over = await ask({ model: model.id, system: SYSTEM, messages: [{ role: "user", content: "word ".repeat(model.contextTokens + 500) }], maxOutputTokens: 30 });
held("past the context is a context overflow", over.error?.includes("context overflow") === true, over.error);
await door.close();
await engine.stop();
held("stopped, no process is left", engine.state() === "off" && serverMemory() === undefined, engine.state());

// COMING BACK. A long chat, the engine let go, the next message: read again from the start, and brought back from its file. Then what a file must never
// change: another chat's answer, and a chat with a picture.
const keepsIn = join(dir, "reading");
rmSync(keepsIn, { recursive: true, force: true });
async function comingBack(keep: boolean): Promise<{ firstRead: Asked; back: Asked }> {
  const one = createLocalEngine({ files: staged, idleMs: 500, log, ...(keep ? { reading: { dir: keepsIn } } : {}) });
  const its = await openLocalEngineDoor(one);
  const say = (chat: string, messages: ProviderMessageLike[]): Promise<Asked> => ask({ model: model.id, system: SYSTEM, messages, maxOutputTokens: 60 }, undefined, ctxOf(its.addressOf(chat)));
  const letGo = async (): Promise<void> => { for (let i = 0; i < 1_200 && (one.state() !== "off" || serverMemory() !== undefined); i++) await Bun.sleep(100); held("the engine is let go", one.state() === "off" && serverMemory() === undefined, one.state()); };
  const day = "The harbour keeper wrote down the wind, the tide and the names of the boats that came in before the rain. ";
  const long: ProviderMessageLike[] = [{ role: "user", content: `This is my log. The code word is walnut.\n${day.repeat(320)}\nSay only: read.` }];
  const firstRead = await say("s_long", long);
  await letGo();
  const next: ProviderMessageLike[] = [...long, { role: "assistant", content: firstRead.text }, { role: "user", content: "What is the code word in my log?" }];
  const back = await say("s_long", next);
  held("the long chat goes on as it was", /walnut/i.test(back.text), back.text || back.error);
  if (keep) {
    const other = await say("s_other", [{ role: "user", content: "What is the capital of Australia? One word." }]);
    held("another chat isn't touched by it", /canberra/i.test(other.text) && !/walnut|harbour/i.test(other.text), other.text || other.error);
    // Long enough to be worth a file: a short chat is read again quicker than it is brought back (`WORTH_TOKENS`).
    const note: ProviderMessageLike[] = [{ role: "user", content: [{ type: "text", text: `${day.repeat(40)}\nWhat is in this picture?` }, house] }];
    const seen = await say("s_picture", note);
    await letGo();
    const again = await say("s_picture", [...note, { role: "assistant", content: seen.text }, { role: "user", content: "Say in one word what the picture shows." }]);
    held("a chat with a picture is found back", /house|home|building|cottage/i.test(again.text) && again.cached > 0, { text: again.text, cached: again.cached, error: again.error });
    const longAgain = await say("s_long", [...next, { role: "assistant", content: back.text }, { role: "user", content: "And who wrote the wind down?" }]);
    held("the long chat is found back a second time, after others", /keeper/i.test(longAgain.text) && longAgain.cached > 4_000, { text: longAgain.text, cached: longAgain.cached });
  }
  await its.close();
  await one.stop();
  return { firstRead, back };
}
const without = await comingBack(false);
const with_ = await comingBack(true);
const files = readdirSync(keepsIn).flatMap((d) => readdirSync(join(keepsIn, d)).map((f) => ({ f, mb: Math.round(statSync(join(keepsIn, d, f)).size / 1_048_576) })));
rmSync(keepsIn, { recursive: true, force: true });
const comeBack = { tokens: with_.firstRead.prompt, firstReadMs: Math.round(with_.firstRead.firstMs ?? -1), readAgainMs: Math.round(without.back.firstMs ?? -1), broughtBackMs: Math.round(with_.back.firstMs ?? -1), kept: with_.back.cached, files };
log(`coming back to a chat of ${comeBack.tokens} tokens, the engine's start included: ${comeBack.readAgainMs} ms read again, ${comeBack.broughtBackMs} ms brought back (${comeBack.kept} tokens kept); ${files.map((f) => `${f.f} ${f.mb} MB`).join(", ")}`);
held("brought back, not read again", with_.back.cached > 4_000, with_.back.cached);
if (wrong.length > 0) { log(`WRONG: ${wrong.join("; ")}`); process.exit(1); }
