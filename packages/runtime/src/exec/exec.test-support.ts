// Test harness for the `exec` rows: the REAL engine with its own tool executors, a scripted model, and the script
// worker run in-process (`inProcessWorkerSpawner`, test-only). Every nested call goes through the real door.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ControlRequestFrame, RuntimeHooksConfig, WinterFrame } from "@waifucave/clover-agent-sdk";
import { createInMemoryChannel } from "../protocol/channel.ts";
import { runEngine, type ContentBlock, type EngineOptions, type ModelDescription, type ProviderRequest } from "../engine.ts";
import { inProcessWorkerSpawner } from "../workflows/worker-harness.ts";
import { setExecWorkerSpawnerForTest } from "./cell.ts";
import type { WorkerSpawner } from "../workflows/runtime.ts";

export interface ExecHost {
  answer(requestId: string, payload: unknown): void;
  send(subtype: string, payload: unknown): void;
}

export interface ExecRunOptions {
  /** One model round per entry: an `exec` call with this input (id `exec_<n>`), or a direct tool call. */
  rounds: Array<{ exec: unknown } | { call: { name: string; input: unknown } }>;
  execTool?: boolean;
  permissionMode?: "bypassPermissions" | "default" | "auto";
  classifier?: EngineOptions["classifier"];
  disallowedTools?: string[];
  allowedTools?: string[];
  hooks?: RuntimeHooksConfig;
  description?: ModelDescription;
  sessionId?: string;
  localComputerName?: string;
  execManualNote?: string;
  topLevelNames?: Record<string, string>;
  onFrame?: (f: WinterFrame, host: ExecHost) => void;
  /** Wait for this as well as the result frame before ending the input. */
  until?: (frames: WinterFrame[]) => boolean;
  /** Defaults to the in-process worker. */
  spawner?: WorkerSpawner;
  cwd?: string;
  timeoutMs?: number;
}

export interface ExecRun {
  requests: ProviderRequest[];
  frames: WinterFrame[];
  cwd: string;
  /** The text the MODEL got for round n's call. */
  resultText(n: number): string;
  /** The content the model got for round n's call (string or blocks). */
  resultContent(n: number): unknown;
  resultIsError(n: number): boolean;
}

export function makeDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "clover-exec-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

type ToolResult = Extract<ContentBlock, { type: "tool_result" }>;

export async function runExec(opts: ExecRunOptions): Promise<ExecRun> {
  const restore = setExecWorkerSpawnerForTest(opts.spawner ?? inProcessWorkerSpawner());
  const own = opts.cwd === undefined ? makeDir() : undefined;
  const cwd = opts.cwd ?? own!.dir;
  try {
    const requests: ProviderRequest[] = [];
    const { host, runtime } = createInMemoryChannel();
    const mode = opts.permissionMode ?? "bypassPermissions";
    const done = runEngine({
      config: {
        sessionId: opts.sessionId ?? "s-exec",
        cwd,
        model: "anthropic/claude-sonnet-5-5",
        permissionMode: mode,
        ...(mode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
        ...(opts.execTool !== false ? { execTool: true } : {}),
        ...(opts.disallowedTools !== undefined ? { disallowedTools: opts.disallowedTools } : {}),
        ...(opts.allowedTools !== undefined ? { allowedTools: opts.allowedTools } : {}),
        ...(opts.hooks !== undefined ? { hooks: opts.hooks } : {}),
        ...(opts.localComputerName !== undefined ? { localComputerName: opts.localComputerName } : {}),
        ...(opts.execManualNote !== undefined ? { execManualNote: opts.execManualNote } : {}),
        ...(opts.topLevelNames !== undefined ? { topLevelNames: opts.topLevelNames } : {}),
      },
      ...(opts.classifier ? { classifier: opts.classifier } : {}),
      input: runtime.input,
      output: runtime.output,
      provider: {
        async generate(req) {
          requests.push({ ...req, messages: structuredClone(req.messages) });
          const round = opts.rounds[requests.length - 1];
          if (round === undefined) return { kind: "text", text: "done" };
          const n = requests.length;
          return "exec" in round
            ? { kind: "tool_use", calls: [{ id: `exec_${n}`, name: "exec", input: round.exec }] }
            : { kind: "tool_use", calls: [{ id: `call_${n}`, name: round.call.name, input: round.call.input }] };
        },
      },
      providerIdentity: { providerId: "anthropic", modelKey: "anthropic/claude-sonnet-5-5", family: "anthropic" },
      describeModel: () => opts.description ?? {},
      store: { recordUserEntry() {}, recordAssistantEntry() {} },
    } as EngineOptions);
    const frames: WinterFrame[] = [];
    const handle: ExecHost = {
      answer: (requestId, payload) => host.output.write({ type: "control_response", requestId, ok: true, payload }),
      send: (subtype, payload) => host.output.write({ type: "control_request", requestId: `h-${Math.random().toString(36).slice(2)}`, subtype, payload } as WinterFrame),
    };
    const reader = (async () => {
      for await (const f of host.input) {
        frames.push(f);
        opts.onFrame?.(f, handle);
      }
    })();
    host.output.write({ type: "user", text: "go" });
    const deadline = Date.now() + (opts.timeoutMs ?? 20_000);
    const finished = (): boolean => frames.some((f) => f.type === "data" && (f as { message: { type: string } }).message.type === "result") && (opts.until?.(frames) ?? true);
    while (!finished() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    host.output.write({ type: "control_request", requestId: "end", subtype: "end_input", payload: undefined } as WinterFrame);
    await done;
    await reader;
    const resultBlock = (n: number): ToolResult => {
      const id = "exec" in (opts.rounds[n - 1] ?? {}) ? `exec_${n}` : `call_${n}`;
      for (const req of requests) {
        for (const m of req.messages) {
          if (typeof m.content === "string") continue;
          const found = m.content.find((b): b is ToolResult => b.type === "tool_result" && b.tool_use_id === id);
          if (found !== undefined) return found;
        }
      }
      throw new Error(`no result for round ${n}`);
    };
    const textOf = (content: unknown): string =>
      typeof content === "string" ? content : Array.isArray(content) ? content.filter((b) => b.type === "text").map((b) => b.text).join("\n") : String(content);
    return {
      requests,
      frames,
      cwd,
      resultText: (n) => textOf(resultBlock(n).content),
      resultContent: (n) => resultBlock(n).content,
      resultIsError: (n) => {
        const b = resultBlock(n) as ToolResult & { is_error?: boolean; error?: boolean; denied?: boolean };
        return b.is_error === true || b.error === true || b.denied === true;
      },
    };
  } finally {
    restore();
    own?.cleanup();
  }
}

/** A `permission` control request (a card), when `f` is one. */
export function permissionRequest(f: WinterFrame): { requestId: string; toolUseID?: string; toolName?: string; input?: Record<string, unknown>; suggestions?: unknown[] } | undefined {
  if (f.type !== "control_request" || (f as ControlRequestFrame).subtype !== "permission") return undefined;
  const cf = f as ControlRequestFrame;
  const p = cf.payload as { toolUseID?: string; tool_use_id?: string; toolName?: string; tool_name?: string; input?: Record<string, unknown>; suggestions?: unknown[] };
  const id = p.toolUseID ?? p.tool_use_id;
  const name = p.toolName ?? p.tool_name;
  return {
    requestId: cf.requestId,
    ...(id !== undefined ? { toolUseID: id } : {}),
    ...(name !== undefined ? { toolName: name } : {}),
    ...(p.input !== undefined ? { input: p.input } : {}),
    ...(p.suggestions !== undefined ? { suggestions: p.suggestions } : {}),
  };
}

/** A `hook` control request, when `f` is one. */
export function hookRequest(f: WinterFrame): { requestId: string; event: string; toolUseID?: string; toolName?: string } | undefined {
  if (f.type !== "control_request" || (f as ControlRequestFrame).subtype !== "hook") return undefined;
  const cf = f as ControlRequestFrame;
  const p = cf.payload as { event: string; toolUseID?: string; input?: { tool_name?: string } };
  return { requestId: cf.requestId, event: p.event, ...(p.toolUseID !== undefined ? { toolUseID: p.toolUseID } : {}), ...(p.input?.tool_name !== undefined ? { toolName: p.input.tool_name } : {}) };
}

/** The data messages of the frames (`frame.message`). */
export function dataMessages(frames: WinterFrame[]): Array<Record<string, unknown>> {
  return frames.filter((f) => f.type === "data").map((f) => (f as unknown as { message: Record<string, unknown> }).message);
}
