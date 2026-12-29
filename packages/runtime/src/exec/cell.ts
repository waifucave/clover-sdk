// The ENGINE half of an `exec` script: starts the sandboxed worker, answers its requests, runs every nested call
// through the engine's own door, keeps the clock and the output, and returns what the script printed.
//
// One script is one worker process (the workflow worker, under the same sandbox), started per call and ended with it.

import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodeNdjson, splitNdjson } from "../workflows/bridge.ts";
import { realWorkerSpawner, type WorkerProcess, type WorkerSpawner } from "../workflows/runtime.ts";
import { resolveWorkerCommand, workflowSandboxAvailable } from "../workflows/sandbox.ts";
import { currentHostCodeProcessClient, hostCodeProcessBrokerRequired } from "../sandbox/host-code-process.ts";
import { getRegisteredTool } from "../tools/registry.ts";
import type { SandboxBrand } from "../sandbox/profile.ts";
import { EXEC_WORKER_KIND, type ExecBridgeRequest, type ExecBridgeResponse, type ExecWorkerInit } from "./bridge.ts";
import {
  EXEC_DEFAULT_MAX_OUTPUT_CHARS,
  EXEC_DEFAULT_TIMEOUT_MS,
  EXEC_MAX_CALLS_PER_SCRIPT,
  EXEC_MAX_INPUT_CHARS,
  EXEC_MAX_LIVE_SCRIPTS_PER_SESSION,
  EXEC_MAX_OUTPUT_CHARS,
  EXEC_MAX_TEXTS,
  EXEC_MAX_TIMEOUT_MS,
  EXEC_OUTPUT_EXCERPT_CHARS,
  EXEC_OUTPUT_MEMORY_CHARS,
} from "./bounds.ts";
import { computerKeyFor, LockWaitStopped, lockClaimFor } from "./lock.ts";
import { FIXED_SHAPES } from "./manual.ts";
import { nestedTable, type NestedEntry } from "./names.ts";
import { execSessionState, type ExecSessionState } from "./session-state.ts";
import type { ExecEngineContext, NestedExecution, NestedResultBlock } from "./types.ts";

// --- Availability (the Windows answer) -------------------------------------------------------------------------------

let testSpawner: WorkerSpawner | undefined;

/** TEST-ONLY: run scripts on this spawner (the in-process one has no sandbox at all). Returns a restore function. */
export function setExecWorkerSpawnerForTest(spawner: WorkerSpawner | undefined): () => void {
  const previous = testSpawner;
  testSpawner = spawner;
  return () => {
    testSpawner = previous;
  };
}

/**
 * The script worker requires Seatbelt, Linux confinement, Windows AppContainer or a host broker
 * that confirms sandboxing before the script runs. Commands requested over the bridge keep their own policy.
 */
export function execCellAvailable(): boolean {
  if (testSpawner !== undefined) return true;
  if (currentHostCodeProcessClient() !== undefined) return true;
  if (hostCodeProcessBrokerRequired()) return false;
  return workflowSandboxAvailable();
}

export const EXEC_UNAVAILABLE_TEXT = "exec is not available here: no sandbox can hold the script's worker on this computer, and a script never runs unsandboxed";

// --- Input ----------------------------------------------------------------------------------------------------------

export interface ExecInput {
  code: string;
  texts?: Record<string, string>;
  /** Milliseconds; default 2 minutes, at most 15. */
  timeout?: number;
  /** Characters of printed output returned inline; over it the whole output goes to a file. */
  max_output?: number;
}

export function parseExecInput(raw: unknown): { ok: true; input: ExecInput; timeoutMs: number; maxOutput: number } | { ok: false; error: string } {
  if (typeof raw !== "object" || raw === null) return { ok: false, error: "exec: input must be an object {code, texts?, timeout?, max_output?}" };
  const r = raw as Record<string, unknown>;
  const extra = Object.keys(r).filter((k) => !["code", "texts", "timeout", "max_output"].includes(k));
  if (extra.length > 0) return { ok: false, error: `exec: unknown field ${extra.map((k) => JSON.stringify(k)).join(", ")}` };
  if (typeof r.code !== "string" || r.code.trim() === "") return { ok: false, error: 'exec: "code" is required and must be a non-empty string' };
  let size = r.code.length;
  const texts: Record<string, string> = {};
  if (r.texts !== undefined) {
    if (typeof r.texts !== "object" || r.texts === null || Array.isArray(r.texts)) return { ok: false, error: 'exec: "texts" is an object of named strings' };
    const entries = Object.entries(r.texts as Record<string, unknown>);
    if (entries.length > EXEC_MAX_TEXTS) return { ok: false, error: `exec: at most ${EXEC_MAX_TEXTS} texts` };
    for (const [name, value] of entries) {
      if (!/^[a-z][a-z0-9_]{0,63}$/.test(name)) return { ok: false, error: `exec: a text's name is lower case (a-z, 0-9, _): ${JSON.stringify(name).slice(0, 80)}` };
      if (typeof value !== "string") return { ok: false, error: `exec: texts.${name} must be a string` };
      texts[name] = value;
      size += value.length;
    }
  }
  if (size > EXEC_MAX_INPUT_CHARS) return { ok: false, error: `exec: the code and texts together are ${size} characters; at most ${EXEC_MAX_INPUT_CHARS}` };
  // Codex's optional first line, `// @exec: {...}`: it may set the time limit and the output cap too.
  const pragma = parsePragma(r.code);
  if ("error" in pragma) return { ok: false, error: pragma.error };
  const timeout = r.timeout ?? pragma.timeout;
  const maxOutput = r.max_output ?? pragma.maxOutput;
  if (timeout !== undefined && (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0)) return { ok: false, error: 'exec: "timeout" is a positive number of milliseconds' };
  if (timeout !== undefined && timeout > EXEC_MAX_TIMEOUT_MS) return { ok: false, error: `exec: "timeout" is at most ${EXEC_MAX_TIMEOUT_MS} ms (15 minutes); put long work in a background command` };
  if (maxOutput !== undefined && (typeof maxOutput !== "number" || !Number.isInteger(maxOutput) || maxOutput <= 0 || maxOutput > EXEC_MAX_OUTPUT_CHARS)) {
    return { ok: false, error: `exec: "max_output" is a whole number of characters from 1 to ${EXEC_MAX_OUTPUT_CHARS}` };
  }
  return {
    ok: true,
    input: { code: r.code, texts },
    timeoutMs: (timeout as number | undefined) ?? EXEC_DEFAULT_TIMEOUT_MS,
    maxOutput: (maxOutput as number | undefined) ?? EXEC_DEFAULT_MAX_OUTPUT_CHARS,
  };
}

function parsePragma(code: string): { timeout?: unknown; maxOutput?: unknown } | { error: string } {
  const first = code.split("\n", 1)[0]!.trim();
  const match = /^\/\/\s*@exec:\s*(.*)$/.exec(first);
  if (match === null) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[1]!);
  } catch {
    return { error: "exec: the first line `// @exec: {...}` must hold a JSON object" };
  }
  if (typeof parsed !== "object" || parsed === null) return { error: "exec: the first line `// @exec: {...}` must hold a JSON object" };
  const p = parsed as Record<string, unknown>;
  return {
    ...(p.timeout !== undefined ? { timeout: p.timeout } : p.timeout_ms !== undefined ? { timeout: p.timeout_ms } : {}),
    ...(p.max_output !== undefined ? { maxOutput: p.max_output } : {}),
  };
}

// --- The run --------------------------------------------------------------------------------------------------------

export interface ExecRunOptions {
  execToolUseId: string;
  engine: ExecEngineContext;
  cwd: string;
  /** Where an over-the-cap output file is written (the session's temp folder). */
  tempDir: string;
  winterHome?: string;
  brand?: SandboxBrand;
  agentId?: string;
  /** The turn's signal: an interrupt ends the script like its limit does. */
  signal?: AbortSignal;
}

export interface ExecRunResult {
  output: string;
  blocks?: Array<{ type: string; [k: string]: unknown }>;
  isError?: boolean;
}

type Item = { kind: "text"; text: string } | { kind: "image"; blocks: Array<{ type: string; [k: string]: unknown }> };

interface CallRecord {
  n: number;
  name: string;
  state: "waiting" | "running" | "done" | "failed" | "not-started";
  /** When the call passed its checks and started running (ms clock). */
  startedAt?: number;
}

export async function runExecScript(rawInput: unknown, opts: ExecRunOptions): Promise<ExecRunResult> {
  const parsed = parseExecInput(rawInput);
  if (!parsed.ok) return { output: parsed.error, isError: true };
  if (!execCellAvailable()) return { output: EXEC_UNAVAILABLE_TEXT, isError: true };
  const state = execSessionState(opts.engine.sessionId);
  if (state.liveScripts >= EXEC_MAX_LIVE_SCRIPTS_PER_SESSION) {
    return { output: `exec: ${EXEC_MAX_LIVE_SCRIPTS_PER_SESSION} scripts are already running in this session; wait for one to end`, isError: true };
  }
  state.liveScripts++;
  try {
    return await new ExecCell(parsed.input, parsed.timeoutMs, parsed.maxOutput, opts, state).run();
  } finally {
    state.liveScripts--;
  }
}

class ExecCell {
  private worker: WorkerProcess | undefined;
  private carry = "";
  private readonly items: Item[] = [];
  /** Characters of text held in `items`. */
  private heldChars = 0;
  /** Past EXEC_OUTPUT_MEMORY_CHARS, the output goes to its file as it arrives; only its head and tail stay here. */
  private spill: { path: string; total: number; head: string; tail: string } | undefined;
  private readonly calls: CallRecord[] = [];
  private readonly inFlight = new Set<Promise<unknown>>();
  private readonly myIds = new Set<string>();
  private readonly images = new Map<string, Array<{ type: string; [k: string]: unknown }>>();
  private readonly storeWrites = new Map<string, string>();
  private readonly table: Map<string, NestedEntry>;
  private stopping: "limit" | "interrupt" | undefined;
  /** Fires at the stop: a call still queued for its computer's lock leaves the queue and is not started. */
  private readonly stopped = new AbortController();
  /** The tool calls that failed, by the worker's own number for them. */
  private readonly failures = new Map<number, { name: string; error: string }>();
  private terminal: { kind: "done"; value?: string; open?: number[]; notAwaited?: number[] } | { kind: "error"; message: string } | undefined;
  private settle!: () => void;
  private readonly ended = new Promise<void>((resolve) => (this.settle = resolve));
  // The clock: active time only, paused while one of this script's calls has a card open.
  private activeMs = 0;
  private runningSince: number | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly input: ExecInput,
    private readonly timeoutMs: number,
    private readonly maxOutput: number,
    private readonly opts: ExecRunOptions,
    private readonly state: ExecSessionState,
  ) {
    this.table = nestedTable(opts.engine.callableTools());
  }

  async run(): Promise<ExecRunResult> {
    const onAbort = (): void => this.stop("interrupt");
    if (this.opts.signal?.aborted === true) return { output: "exec: the turn was interrupted before the script started", isError: true };
    let stopCards: (() => void) | undefined;
    this.opts.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      stopCards = this.state.onCard((id) => {
        if (this.myIds.has(id)) this.syncClock();
      });
      try {
        this.worker = this.spawn();
      } catch (err) {
        return { output: `exec: the script's worker could not start: ${err instanceof Error ? err.message : String(err)}`, isError: true };
      }
      this.worker.stdout.on("data", (chunk: Buffer | string) => this.onData(chunk));
      this.worker.onExit(() => this.settle());
      this.worker.onError(() => this.settle());
      const init: ExecWorkerInit = {
        kind: EXEC_WORKER_KIND,
        source: this.input.code,
        texts: this.input.texts ?? {},
        tools: [...this.table.values()].map((e) => ({ name: e.name, description: e.line })),
      };
      this.worker.stdin.write(encodeNdjson(init));
      this.syncClock();
      await this.ended;
      // Calls already started finish (an edit is never cut in the middle; a command keeps its own timeout).
      while (this.inFlight.size > 0) await Promise.all([...this.inFlight]);
      return this.finish();
    } finally {
      this.clearTimer();
      stopCards?.();
      this.opts.signal?.removeEventListener("abort", onAbort);
      this.worker?.kill();
    }
  }

  private spawn(): WorkerProcess {
    const spawner = testSpawner ?? realWorkerSpawner();
    const broker = currentHostCodeProcessClient() !== undefined;
    return spawner(resolveWorkerCommand(), {
      cwd: this.opts.cwd,
      ...(this.opts.winterHome !== undefined ? { home: parentOf(this.opts.winterHome), winterHome: this.opts.winterHome } : {}),
      ...(this.opts.brand !== undefined ? { brand: this.opts.brand } : {}),
      ...(broker
        ? {
            runId: `exec_${this.opts.execToolUseId}`.slice(0, 120),
            hostCodeScope: { sessionId: this.opts.engine.sessionId, toolUseId: this.opts.execToolUseId, ...(this.opts.agentId !== undefined ? { agentId: this.opts.agentId } : {}) },
          }
        : {}),
    });
  }

  // --- The clock ---

  private paused(): boolean {
    for (const id of this.myIds) if (this.state.cardOpen(id)) return true;
    return false;
  }

  private syncClock(): void {
    if (this.stopping !== undefined || this.terminal !== undefined) return;
    const now = Date.now();
    if (this.paused()) {
      if (this.runningSince !== undefined) {
        this.activeMs += now - this.runningSince;
        this.runningSince = undefined;
      }
      this.clearTimer();
      return;
    }
    if (this.runningSince === undefined) this.runningSince = now;
    this.clearTimer();
    const left = this.timeoutMs - this.activeMs - (now - this.runningSince);
    if (left <= 0) this.stop("limit");
    else this.timer = setTimeout(() => this.syncClockOrStop(), left);
  }

  private syncClockOrStop(): void {
    this.timer = undefined;
    this.syncClock();
  }

  private clearTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** At the limit (or an interrupt): no new call starts, the worker ends, calls in flight finish. */
  private stop(why: "limit" | "interrupt"): void {
    if (this.stopping !== undefined || this.terminal !== undefined) return;
    this.stopping = why;
    this.stopped.abort();
    this.clearTimer();
    this.worker?.kill();
    this.settle();
  }

  // --- The bridge ---

  private onData(chunk: Buffer | string): void {
    this.carry += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    const { lines, rest } = splitNdjson(this.carry);
    this.carry = rest;
    for (const line of lines) {
      let message: ExecBridgeRequest;
      try {
        message = JSON.parse(line) as ExecBridgeRequest;
      } catch {
        continue;
      }
      this.onRequest(message);
    }
  }

  private reply(response: ExecBridgeResponse): void {
    if (this.stopping !== undefined || this.terminal !== undefined) return;
    try {
      this.worker?.stdin.write(encodeNdjson(response));
    } catch {
      /* the worker is gone */
    }
  }

  private track(callId: number, work: Promise<unknown>): void {
    const tracked = work.then(
      (value) => this.reply({ callId, ok: true, ...(value !== undefined ? { value } : {}) }),
      (err: unknown) => this.reply({ callId, ok: false, error: err instanceof Error ? err.message : String(err) }),
    );
    this.inFlight.add(tracked);
    void tracked.finally(() => this.inFlight.delete(tracked));
  }

  private onRequest(message: ExecBridgeRequest): void {
    if (this.stopping !== undefined || this.terminal !== undefined) {
      // A frame after the end: a call is recorded as not started; nothing else is kept.
      if (message.op === "call") this.calls.push({ n: this.calls.length + 1, name: message.name, state: "not-started" });
      return;
    }
    switch (message.op) {
      case "text":
        this.addText(message.text);
        return;
      case "notify":
        // The person sees it at once; the model gets it in order with the rest of the output.
        this.addText(message.text);
        this.opts.engine.write({ type: "system", subtype: "exec_notify", tool_use_id: this.opts.execToolUseId, text: message.text, session_id: this.opts.engine.sessionId });
        return;
      case "done":
        this.terminal = { kind: "done", ...(message.value !== undefined ? { value: message.value } : {}), ...(Array.isArray(message.open) ? { open: message.open } : {}), ...(Array.isArray(message.notAwaited) ? { notAwaited: message.notAwaited } : {}) };
        this.settle();
        return;
      case "error":
        this.terminal = { kind: "error", message: message.message };
        this.settle();
        return;
      case "call":
        this.track(
          message.callId,
          this.nestedCall(message.name, message.input).catch((err: unknown) => {
            this.failures.set(message.callId, { name: message.name, error: err instanceof Error ? err.message : String(err) });
            throw err;
          }),
        );
        return;
      case "describe":
        this.track(message.callId, Promise.resolve().then(() => this.describe(message.name)));
        return;
      case "store":
        this.track(message.callId, Promise.resolve().then(() => this.store(message.key, message.json)));
        return;
      case "load":
        this.track(message.callId, Promise.resolve(this.storeWrites.get(message.key) ?? this.state.load(message.key)));
        return;
      case "image":
        this.track(message.callId, this.image(message.ref));
        return;
      case "audio":
        // No model this runtime speaks to takes sound as input: one line with the path, and the script goes on.
        this.addText(`[audio not shown: this model does not take sound; the file is ${message.path}]`);
        this.track(message.callId, Promise.resolve());
        return;
    }
  }

  private describe(name: string): unknown {
    const entry = this.table.get(name);
    if (entry === undefined) throw new Error(`describe_tool: no tool named "${name}" in this script (ALL_TOOLS lists them)`);
    if (entry.spec.tool === undefined) return { name, description: entry.line, available: false };
    const tool = this.opts.engine.callableTools().find((t) => t.registered === entry.spec.tool);
    return { name, description: tool?.description ?? entry.line, input_schema: FIXED_SHAPES[name] ?? tool?.inputSchema ?? null };
  }

  private store(key: string, json: string): void {
    const refusal = this.state.checkValue(key, json, this.storeWrites);
    if (refusal !== undefined) throw new Error(refusal);
    this.storeWrites.set(key, json);
  }

  private async image(ref: { handle: string } | { path: string }): Promise<void> {
    let blocks: Array<{ type: string; [k: string]: unknown }> | undefined;
    let path: string | undefined;
    if ("handle" in ref) {
      blocks = this.images.get(ref.handle);
      path = this.imagePaths.get(ref.handle);
      if (blocks === undefined && path === undefined) throw new Error("image(): that image handle is not from this script");
    } else {
      path = ref.path;
      if (!this.opts.engine.modelReadsImages()) {
        this.addText(`[image not shown: this model does not take pictures; the file is ${path}]`);
        return;
      }
      const loaded = (await this.nestedCall("view_image", { path })) as { image: string };
      blocks = this.images.get(loaded.image);
    }
    if (!this.opts.engine.modelReadsImages() || blocks === undefined || blocks.length === 0) {
      this.addText(`[image not shown: this model does not take pictures; the file is ${path ?? "(unknown)"}]`);
      return;
    }
    if (this.spill !== undefined) this.addText("[image]");
    else this.items.push({ kind: "image", blocks });
  }

  private readonly imagePaths = new Map<string, string>();

  /** One nested call: name table, lock, door, result. Rejects with the call's own text when it fails. */
  private async nestedCall(name: string, rawInput: unknown): Promise<unknown> {
    const record: CallRecord = { n: this.calls.length + 1, name, state: "waiting" };
    this.calls.push(record);
    if (this.calls.length > EXEC_MAX_CALLS_PER_SCRIPT) {
      record.state = "not-started";
      throw new Error(`a script makes at most ${EXEC_MAX_CALLS_PER_SCRIPT} tool calls`);
    }
    const entry = this.table.get(name);
    if (entry === undefined) {
      record.state = "not-started";
      throw new Error(`no tool named "${name}" in this script (ALL_TOOLS lists them)`);
    }
    const input = (rawInput === undefined ? {} : rawInput) as Record<string, unknown>;
    if (entry.spec.name !== "apply_patch" && (typeof input !== "object" || input === null || Array.isArray(input))) {
      record.state = "not-started";
      throw new Error(`${name}: the input is an object`);
    }
    const translated = entry.spec.translate(input);
    if (!translated.ok) {
      record.state = "not-started";
      throw new Error(translated.error);
    }
    if (getRegisteredTool(translated.tool) === undefined) {
      record.state = "not-started";
      throw new Error(`${name} is not available yet`);
    }
    const id = `${this.opts.execToolUseId}__n${record.n}`;
    const engine = this.opts.engine;
    const computerKey = (engine.lockKeyFor?.({ name: translated.tool, input: translated.input }) ?? computerKeyFor(translated.input, this.state.attachedComputer, engine.localName)).toLowerCase();
    const claim = lockClaimFor(translated.tool, computerKey, engine.serverOf(translated.tool), translated.input);
    this.myIds.add(id);
    let held: { gateDone: () => void; done: () => void };
    try {
      held = await this.state.locks.enter(claim, this.stopped.signal);
    } catch (err) {
      this.myIds.delete(id);
      record.state = "not-started";
      throw err instanceof LockWaitStopped ? new Error(err.message) : err;
    }
    try {
      if (this.stopping !== undefined) {
        record.state = "not-started";
        throw new Error("the script stopped before this call started");
      }
      engine.write({
        type: "assistant",
        message: { content: [{ type: "tool_use", id, name: translated.tool, input: translated.input }] },
        parent_tool_use_id: this.opts.execToolUseId,
      });
      let block: NestedResultBlock | undefined;
      let execution: NestedExecution | undefined;
      let thrown: string | undefined;
      record.state = "running";
      await engine.door(
        { id, name: translated.tool, input: translated.input },
        {
          record: (b) => {
            block = b;
          },
          read: () => block,
          onExecution: (r) => {
            execution = r;
          },
          onThrow: (text) => {
            thrown = text;
          },
          ready: () => {
            record.startedAt = performance.now();
            held.gateDone();
          },
        },
      );
      if (thrown !== undefined && block === undefined) block = { type: "tool_result", tool_use_id: id, content: `[error: ${thrown}]`, is_error: true };
      if (block === undefined) block = { type: "tool_result", tool_use_id: id, content: "[not executed: the turn is ending]", is_error: true };
      engine.write({ type: "user", message: { content: [block] }, parent_tool_use_id: this.opts.execToolUseId });
      return this.shape(entry, block, execution, translated.input, record);
    } catch (err) {
      if (record.state !== "not-started") record.state = "failed";
      throw err;
    } finally {
      held.done();
      this.myIds.delete(id);
      this.syncClock();
    }
  }

  private shape(entry: NestedEntry, block: NestedResultBlock, execution: NestedExecution | undefined, input: Record<string, unknown>, record: CallRecord): unknown {
    const text = blockText(block);
    const structured = execution?.structured;
    // A non-zero exit is an ordinary result, as in Codex: the shell's structured value carries it.
    if (entry.spec.result === "shell" && block.denied !== true && block.deferred !== true && typeof structured === "object" && structured !== null) {
      record.state = "done";
      // A finished command also says how long it ran (Codex's wall_time_seconds); a background one returns at once.
      if ("exit_code" in structured && record.startedAt !== undefined) {
        return { ...structured, wall_time_seconds: Math.round((performance.now() - record.startedAt) / 10) / 100 };
      }
      return structured;
    }
    if (block.denied === true || block.deferred === true || block.is_error === true || block.error === true) {
      record.state = "failed";
      throw new Error(text);
    }
    record.state = "done";
    if (entry.spec.result === "image") {
      const handle = `img_${record.n}`;
      const images = Array.isArray(block.content) ? (block.content as Array<{ type: string }>).filter((b) => b.type === "image") : [];
      if (images.length > 0) this.images.set(handle, images as Array<{ type: string; [k: string]: unknown }>);
      this.imagePaths.set(handle, String(input.file_path ?? ""));
      return { image: handle, path: input.file_path };
    }
    if (entry.spec.result === "patch" && structured !== undefined) return structured;
    if (entry.spec.result === "json") {
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    }
    return structured ?? text;
  }

  // --- The end ---

  private finish(): ExecRunResult {
    const limitHit = this.stopping === "limit";
    let isError = false;
    const tail: string[] = [];
    if (!limitHit && this.stopping !== "interrupt") {
      const refused = this.state.commit(this.storeWrites);
      if (refused !== undefined) tail.push(refused);
    }
    const printed = this.items.length > 0 || this.spill !== undefined;
    if (this.terminal?.kind === "done") {
      if (!printed && this.terminal.value !== undefined) this.addText(this.terminal.value);
      // The script never saw these fail: said here, or the failure is lost. Only a call nothing waited for is said to
      // be one without `await`; another (the loser of a `Promise.race`) was waited for, and its answer came too late.
      const notAwaited = new Set(this.terminal.notAwaited);
      for (const [callId, failure] of [...this.failures].sort(([a], [b]) => a - b)) {
        if (notAwaited.has(callId)) tail.push(`${failure.name} was called without await and failed: ${failure.error}`);
        else if (this.terminal.open?.includes(callId)) tail.push(`${failure.name} failed after the script had ended: ${failure.error}`);
      }
    } else if (this.terminal?.kind === "error") {
      isError = true;
      tail.push(`Script error: ${this.terminal.message}`);
      tail.push(...this.callSummary());
    } else if (limitHit) {
      isError = true;
      tail.push(`Script stopped at its time limit (${Math.round(this.timeoutMs / 1000)} s). Its store() writes were not kept. Long work goes into a background command, not into a long script.`);
      tail.push(...this.callSummary());
    } else if (this.stopping === "interrupt") {
      isError = true;
      tail.push("Script stopped: the turn was interrupted.");
      tail.push(...this.callSummary());
    } else {
      isError = true;
      tail.push(`Script error: the script's worker ended without a result${this.worker?.lastStderrLine?.() !== undefined ? ` (${this.worker.lastStderrLine!()})` : ""}`);
      tail.push(...this.callSummary());
    }
    for (const line of tail) this.addText(line);
    if (this.spill !== undefined) return { output: this.spilled(this.spill), ...(isError ? { isError: true } : {}) };

    const textOnly = this.items.map((i) => (i.kind === "text" ? i.text : "[image]")).join("\n");
    const hasImages = this.items.some((i) => i.kind === "image");
    const capped = this.cap(textOnly);
    if (!hasImages || capped !== textOnly) return { output: capped, ...(isError ? { isError: true } : {}) };
    const blocks: Array<{ type: string; [k: string]: unknown }> = [];
    let pending: string[] = [];
    const flush = (): void => {
      if (pending.length > 0) blocks.push({ type: "text", text: pending.join("\n") });
      pending = [];
    };
    for (const item of this.items) {
      if (item.kind === "text") pending.push(item.text);
      else {
        flush();
        blocks.push(...item.blocks);
      }
    }
    flush();
    return { output: textOnly, blocks, ...(isError ? { isError: true } : {}) };
  }

  private callSummary(): string[] {
    const done = this.calls.filter((c) => c.state === "done").map((c) => `#${c.n} ${c.name}`);
    const notDone = this.calls.filter((c) => c.state !== "done").map((c) => `#${c.n} ${c.name} (${c.state === "failed" ? "failed" : "did not run"})`);
    return [`Completed calls: ${done.length > 0 ? done.join(", ") : "none"}`, ...(notDone.length > 0 ? [`Not completed: ${notDone.join(", ")}`] : [])];
  }

  /** One line of output: held, or once past the memory bound, written to the output file as it arrives. */
  private addText(text: string): void {
    if (this.spill === undefined && this.heldChars + text.length + 1 <= EXEC_OUTPUT_MEMORY_CHARS) {
      this.items.push({ kind: "text", text });
      this.heldChars += text.length + 1;
      return;
    }
    if (this.spill === undefined) {
      const held = this.items.map((i) => (i.kind === "text" ? i.text : "[image]")).join("\n");
      const path = this.outputPath();
      try {
        mkdirSync(join(this.opts.tempDir, "exec-output"), { recursive: true, mode: 0o700 });
        writeFileSync(path, held, { mode: 0o600 });
      } catch {
        /* the result says so below if the file is missing */
      }
      this.spill = { path, total: held.length, head: held.slice(0, EXEC_OUTPUT_EXCERPT_CHARS), tail: held.slice(-EXEC_OUTPUT_EXCERPT_CHARS) };
      this.items.length = 0;
      this.heldChars = 0;
    }
    const spill = this.spill;
    const piece = spill.total === 0 ? text : `\n${text}`;
    try {
      appendFileSync(spill.path, piece);
    } catch {
      /* kept in the head and tail only */
    }
    spill.total += piece.length;
    if (spill.head.length < EXEC_OUTPUT_EXCERPT_CHARS) spill.head = (spill.head + piece).slice(0, EXEC_OUTPUT_EXCERPT_CHARS);
    spill.tail = (spill.tail + piece).slice(-EXEC_OUTPUT_EXCERPT_CHARS);
  }

  private outputPath(): string {
    return join(this.opts.tempDir, "exec-output", `${this.opts.execToolUseId.replace(/[^A-Za-z0-9_.-]/g, "_")}.txt`);
  }

  private spilled(spill: { path: string; total: number; head: string; tail: string }): string {
    const excerpt = Math.min(EXEC_OUTPUT_EXCERPT_CHARS, Math.floor(this.maxOutput / 2));
    return `[output of ${spill.total} characters is over the cap of ${this.maxOutput}; the whole output is in ${spill.path}]\n${spill.head.slice(0, excerpt)}\n...\n${spill.tail.slice(-excerpt)}`;
  }

  /** Over the cap, the whole output goes to a file and the result gives its path with the head and the tail. */
  private cap(text: string): string {
    if (text.length <= this.maxOutput) return text;
    const dir = join(this.opts.tempDir, "exec-output");
    const path = this.outputPath();
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(path, text, { mode: 0o600 });
    } catch (err) {
      return `${text.slice(0, EXEC_OUTPUT_EXCERPT_CHARS)}\n... [output of ${text.length} characters; it could not be saved: ${err instanceof Error ? err.message : String(err)}] ...\n${text.slice(-EXEC_OUTPUT_EXCERPT_CHARS)}`;
    }
    const excerpt = Math.min(EXEC_OUTPUT_EXCERPT_CHARS, Math.floor(this.maxOutput / 2));
    return `[output of ${text.length} characters is over the cap of ${this.maxOutput}; the whole output is in ${path}]\n${text.slice(0, excerpt)}\n...\n${text.slice(-excerpt)}`;
  }
}

/** A result block's text: a string, or the text parts of a content array. */
export function blockText(block: NestedResultBlock): string {
  const content = block.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b): b is { type: string; text: string } => typeof b === "object" && b !== null && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string")
      .map((b) => b.text)
      .join("\n");
  }
  return content === undefined ? "" : JSON.stringify(content);
}

function parentOf(dir: string): string {
  const trimmed = dir.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  return idx <= 0 ? "/" : trimmed.slice(0, idx);
}

