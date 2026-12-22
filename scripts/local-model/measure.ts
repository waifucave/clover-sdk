// Runs the local model engine for real and measures a pinned model on the tasks in `tasks.ts`, through the SAME door,
// adapter and flags a session uses. For GitHub's runners: it needs the engine and a model of a gigabyte or more.
//
//   bun scripts/local-model/measure.ts --model lfm3-vl-2b --dir <folder> [--rounds 3] [--out results.json]
//   bun scripts/local-model/measure.ts --stage-only …      downloads and lays out the files, and says what they are
//   --server <program> --weights <folder>                  another engine that speaks the same calls (native/local-engine-mlx, a Mac)
//   --weights <file> --vision <file> --name "Qwen3.5 2B"   a model with no published pin (converted on the runner)
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { loadCatalog } from "@waifucave/clover-provider-catalog";
import {
  LOCAL_ENGINE, LOCAL_MODELS, computerMemory, createLocalEngine, createLocalEngineAdapter, createMemoryCredentialStore, localEngineTarget, openLocalEngineDoor, readLocalEngineFiles, stageLocalEngine, writeLocalEngineManifest,
  type ContentBlockLike, type LocalEngineFiles, type LocalModelId, type LocalModelPin, type PinnedFile, type ProviderContext, type ProviderMessageLike, type TurnRequest,
} from "@waifucave/clover-provider-runtime";
import { SYSTEM, TASKS, TOOLS, files as diskFiles, runTool, type Call, type Outcome, type Task } from "./tasks.ts";

const { values: arg } = parseArgs({ options: { model: { type: "string" }, dir: { type: "string" }, rounds: { type: "string", default: "3" }, out: { type: "string" }, "stage-only": { type: "boolean", default: false }, server: { type: "string" }, weights: { type: "string" }, vision: { type: "string" }, name: { type: "string" }, cache: { type: "string" }, "any-memory": { type: "boolean", default: false } } });
const target = localEngineTarget();
if (target === undefined || arg.dir === undefined) throw new Error("usage: --dir <folder> --model <id>, on a system the engine is pinned for");
const dir = arg.dir;
const log = (line: string): void => console.log(line);

let model: LocalModelPin;
let staged: LocalEngineFiles | undefined;
if (arg.server !== undefined) {
  // The same model in the other engine's own form: a folder, its size the folder's.
  if (arg.weights === undefined || arg.model === undefined) throw new Error("--server needs --weights <folder> and --model <id>");
  const pin: LocalModelPin = LOCAL_MODELS[arg.model as LocalModelId];
  const bytes = readdirSync(arg.weights).reduce((n, f) => n + statSync(join(arg.weights!, f)).size, 0);
  model = { ...pin, displayName: arg.name ?? pin.displayName, weights: { name: basename(arg.weights), url: "", sha256: "", bytes }, ...(pin.vision === undefined ? {} : { vision: { ...pin.vision, bytes: 0 } }) };
  staged = { server: arg.server, model, weights: arg.weights };
} else if (arg.weights !== undefined) {
  const own = (path: string): PinnedFile => ({ name: basename(path), url: "", bytes: statSync(path).size, sha256: "" });
  model = { ...LOCAL_MODELS["qwen3.5-4b"], id: "qwen3.5-2b", displayName: arg.name ?? "converted", repository: "Qwen/Qwen3.5-2B", weights: own(arg.weights), ...(arg.vision === undefined ? {} : { vision: own(arg.vision) }), minTotalMemoryBytes: 6 * 1024 ** 3, minFreeMemoryBytes: 2 * 1024 ** 3 };
  await stageLocalEngine({ dir, target, weights: false, log, ...(arg.cache === undefined ? {} : { cache: arg.cache }) });
  mkdirSync(join(dir, "model"), { recursive: true });
  for (const f of [arg.weights, arg.vision]) if (f !== undefined) copyFileSync(f, join(dir, "model", basename(f)));
  writeLocalEngineManifest(dir, model);
} else {
  model = LOCAL_MODELS[(arg.model ?? "") as LocalModelId];
  if (model === undefined) throw new Error(`no pinned model ${arg.model}; there are ${Object.keys(LOCAL_MODELS).join(", ")}`);
  const { engineFiles } = await stageLocalEngine({ dir, target, model, log, ...(arg.cache === undefined ? {} : { cache: arg.cache }) });
  log(`engine ${LOCAL_ENGINE.tag} for ${target}: ${engineFiles.length} files, ${Math.round(engineFiles.reduce((n, f) => n + statSync(join(dir, "engine", f)).size, 0) / 1_048_576)} MB unpacked\n  ${engineFiles.join(" ")}`);
}
if (arg["stage-only"]) process.exit(0);

staged ??= readLocalEngineFiles(dir);
if (staged === undefined) throw new Error("the staged folder isn't whole");
const program = basename(staged.server);
if (arg.server === undefined && process.platform !== "win32") {
  const devices = spawnSync(staged.server, ["--list-devices"], { encoding: "utf8" });
  log(`devices: ${(devices.stdout + devices.stderr).trim().split("\n").slice(-6).join(" | ")}`);
}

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

/** macOS counts what the graphics chip holds in a process's footprint, not in its resident memory: `top` prints it, in MB here. */
function serverFootprint(): number | undefined {
  if (process.platform !== "darwin") return undefined;
  const pid = spawnSync("pgrep", ["-n", "-f", program], { encoding: "utf8" }).stdout.trim();
  if (pid === "") return undefined;
  const said = /(\d+(?:\.\d+)?)([KMG])/.exec(spawnSync("top", ["-l", "1", "-pid", pid, "-stats", "mem"], { encoding: "utf8" }).stdout.trim().split("\n").at(-1) ?? "");
  return said === null ? undefined : Math.round(Number(said[1]) * ({ K: 1 / 1024, M: 1, G: 1024 } as Record<string, number>)[said[2]!]!);
}

const engine = createLocalEngine({ files: staged, idleMs: 60_000, log, ...(arg["any-memory"] ? { memory: () => ({ totalBytes: 64 * 1024 ** 3 }) } : {}) });
const no = engine.refusal();
log(`computer: ${process.platform} ${process.arch}, ${cpus().length} processors (${cpus()[0]?.model}), ${(totalmem() / 1024 ** 3).toFixed(1)} GB, free ${((computerMemory().freeBytes ?? 0) / 1024 ** 3).toFixed(1)} GB`);
const head = { model: model.id, name: model.displayName, target, engine: arg.server === undefined ? `llama.cpp ${LOCAL_ENGINE.tag}` : "MLX", processors: cpus().length, processor: cpus()[0]?.model, totalGb: Math.round(totalmem() / 1024 ** 3), downloadMb: Math.round((model.weights.bytes + (model.vision?.bytes ?? 0)) / 1_000_000) };
if (no !== undefined) {
  log(`REFUSED: ${no.reason}`);
  if (arg.out !== undefined) writeFileSync(arg.out, JSON.stringify({ ...head, refused: no.reason }, null, 2));
  process.exit(0);
}
const door = await openLocalEngineDoor(engine);
const catalog = loadCatalog();
const row = catalog.models.find((m) => m.key === `local/${model.id}`);
const adapter = createLocalEngineAdapter({ descriptors: () => row });
const ctx: ProviderContext = { connection: { providerId: "local", baseUrl: door.baseUrl, local: true, endpointOrigin: "user" }, credentials: createMemoryCredentialStore(), authRef: { kind: "none" }, stallTimeoutMs: 600_000, log: () => {} };

interface Asked { text: string; calls: Array<Call & { id: string }>; firstMs?: number; totalMs: number; prompt: number; cached: number; output: number; genMs: number; stop?: string; error?: string }
async function ask(req: TurnRequest, onText?: () => void): Promise<Asked> {
  const began = performance.now();
  let first: number | undefined;
  let last = began;
  const out: Asked = { text: "", calls: [], totalMs: 0, prompt: 0, cached: 0, output: 0, genMs: 0 };
  const args = new Map<string, { name: string; json: string }>();
  for await (const e of adapter.streamTurn(req, ctx)) {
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

async function runTask(task: Task): Promise<Outcome & { ok: boolean; asked: Asked[]; error?: string }> {
  const disk = diskFiles();
  const messages: ProviderMessageLike[] = [];
  const asked: Asked[] = [];
  const calls: Call[] = [];
  let text = "";
  let error: string | undefined;
  for (const turn of task.turns) {
    messages.push({ role: "user", content: turn });
    for (let step = 0; step < 8; step++) {
      const a = await ask({ model: model.id, system: SYSTEM, tools: TOOLS, messages, maxOutputTokens: 1024 });
      asked.push(a);
      if (a.error !== undefined) { error = a.error; break; }
      text = a.text;
      messages.push({ role: "assistant", content: [...(a.text === "" ? [] : [{ type: "text" as const, text: a.text }]), ...a.calls.map((c) => ({ type: "tool_use" as const, id: c.id, name: c.name, input: c.input }))] });
      if (a.calls.length === 0) break;
      const results: ContentBlockLike[] = a.calls.map((c) => { const r = runTool(disk, c); calls.push({ name: c.name, input: c.input }); return { type: "tool_result", tool_use_id: c.id, content: r.text, ...(r.error ? { is_error: true } : {}) }; });
      messages.push({ role: "tool", content: results });
    }
  }
  const o: Outcome = { text, calls, disk };
  return { ...o, ok: error === undefined && task.ok(o), asked, ...(error === undefined ? {} : { error }) };
}

// The very first word a person waits for: the engine off, the model on disk, the whole prompt new.
const cold = await ask({ model: model.id, system: SYSTEM, tools: TOOLS, messages: [{ role: "user", content: "Hello! Who are you?" }], maxOutputTokens: 200 });
log(`cold: first word after ${Math.round(cold.firstMs ?? -1)} ms (starting the engine included), prompt ${cold.prompt} tokens, "${cold.text.slice(0, 160).replaceAll("\n", " ")}"${cold.error === undefined ? "" : ` ERROR ${cold.error}`}`);
if (cold.error !== undefined) { await engine.stop(); process.exit(1); }
const fresh = await ask({ model: model.id, system: `${SYSTEM}\nThe user's name is Sam.`, tools: [...TOOLS].reverse(), messages: [{ role: "user", content: "Hello! Who are you?" }], maxOutputTokens: 200 });
const again = await ask({ model: model.id, system: `${SYSTEM}\nThe user's name is Sam.`, tools: [...TOOLS].reverse(), messages: [{ role: "user", content: "Hello! Who are you?" }, { role: "assistant", content: fresh.text }, { role: "user", content: "And what can you do for me?" }], maxOutputTokens: 200 });
log(`running, a new prompt: first word after ${Math.round(fresh.firstMs ?? -1)} ms (${fresh.prompt - fresh.cached} tokens read); the next message: ${Math.round(again.firstMs ?? -1)} ms (${again.prompt - again.cached} read, ${again.cached} kept)`);

const rounds = Number(arg.rounds);
const results: Record<string, { what: string; ok: number; of: number; firstMs: number[]; sample?: string }> = {};
let tokens = 0;
let genMs = 0;
const firsts: number[] = [];
for (const task of TASKS) {
  if (task.vision === true && model.vision === undefined) continue;
  const r: (typeof results)[string] = { what: task.what, ok: 0, of: rounds, firstMs: [] };
  results[task.id] = r;
  for (let i = 0; i < rounds; i++) {
    const got = await runTask(task);
    if (got.ok) r.ok++;
    else r.sample = `${got.error ?? ""} calls=${JSON.stringify(got.calls).slice(0, 300)} text=${JSON.stringify(got.text.slice(0, 300))}`;
    for (const a of got.asked) { if (a.output > 8 && a.genMs > 0) { tokens += a.output - 1; genMs += a.genMs; } if (a.firstMs !== undefined) { firsts.push(a.firstMs); r.firstMs.push(Math.round(a.firstMs)); } }
  }
  log(`${r.ok}/${r.of}  ${task.id.padEnd(13)} ${task.what}${r.sample === undefined ? "" : `\n      ${r.sample}`}`);
}
const memoryMb = serverMemory();
const footprintMb = serverFootprint();

// Stopping mid-answer: the generation really ends, so the next message isn't held up by it.
const stop = new AbortController();
let words = 0;
await ask({ model: model.id, system: SYSTEM, messages: [{ role: "user", content: "Write a very long story about a lighthouse, at least 2000 words." }], signal: stop.signal, maxOutputTokens: 4000 }, () => { if (++words === 5) stop.abort(); });
const after = await ask({ model: model.id, system: SYSTEM, messages: [{ role: "user", content: "Say hi." }], maxOutputTokens: 30 });
log(`stopped after ${words} pieces; the next message's first word came after ${Math.round(after.firstMs ?? -1)} ms`);
// Past the context: a context overflow, which the runtime compacts on.
const over = await ask({ model: model.id, system: SYSTEM, messages: [{ role: "user", content: "word ".repeat(model.contextTokens + 500) }], maxOutputTokens: 30 });
log(`past the context: ${over.error ?? `no error (${over.prompt} tokens)`}`);
await door.close();
await engine.stop();
log(`after stop: ${engine.state()}, process ${serverMemory() === undefined ? "gone" : "STILL THERE"}`);

const median = (v: number[]): number => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)] ?? -1;
const ok = Object.values(results).reduce((n, r) => n + r.ok, 0);
const of = Object.values(results).reduce((n, r) => n + r.of, 0);
const summary = { ...head, success: `${ok}/${of}`, coldFirstMs: Math.round(cold.firstMs ?? -1), newPromptFirstMs: Math.round(fresh.firstMs ?? -1), nextFirstMs: Math.round(again.firstMs ?? -1), medianFirstMs: Math.round(median(firsts)), promptTokens: cold.prompt, promptTokensPerSecond: Math.round(((fresh.prompt - fresh.cached) / ((fresh.firstMs ?? 1) / 1000)) * 10) / 10, tokensPerSecond: Math.round((tokens / (genMs / 1000)) * 10) / 10, memoryMb, ...(footprintMb === undefined ? {} : { footprintMb }), stoppedNextMs: Math.round(after.firstMs ?? -1), overflow: over.error, tasks: results };
if (arg.out !== undefined) writeFileSync(arg.out, JSON.stringify(summary, null, 2));
log(JSON.stringify({ ...summary, tasks: Object.fromEntries(Object.entries(results).map(([k, r]) => [k, `${r.ok}/${r.of}`])) }));
