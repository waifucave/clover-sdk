// 0.0.110 (`hook_batch`): the harness the batch-equivalence rows and the L4-HOOKS bench share. It joins the
// runtime's REAL hook runner, rpc bridge and bridge invoker to the SDK's REAL host handlers (query.ts's
// `makeHookHandler` / `makeHookBatchHandler`) through a frame hop, the way a spawned child or an embedded
// Worker joins them: every frame crosses the hop in each direction, a `control_cancel_request` aborts the
// running handler, and a cancelled request is answered afterwards only for `hook_batch` (query.ts's
// ANSWERED_AFTER_CANCEL). Two hops: a microtask (the rows) and a real `MessageChannel` (structured clone
// and an event-loop turn per frame, as a Worker's postMessage; the bench).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageChannel } from "node:worker_threads";
import type { ControlRequestFrame, ControlResponseFrame, HookCallbackMatcher, HookEvent, RuntimeHooksConfig, WinterFrame } from "@waifucave/clover-agent-sdk";
import { makeHookBatchHandler, makeHookHandler } from "../../../sdk/src/query.ts";
import { createRpcBridge } from "../rpc/bridge.ts";
import { createBridgeHookInvoker } from "./bridge-invoker.ts";
import { createCommandHookInvoker } from "./command-invoker.ts";
import { buildHookEntriesFromConfig } from "./from-config.ts";
import { buildHookRegistry, type HookRegistry, type SourcedHookEntry } from "./registry.ts";
import { runHooks, type HookAuditRecord, type HookInvoker, type RunHooksCallInfo, type RunHooksContext } from "./runner.ts";

export type HostHooks = Partial<Record<HookEvent, HookCallbackMatcher[]>>;
export type Hop = "microtask" | "message-channel";

/** The host's `Options.hooks` as the wrapper puts it on the wire (query.ts's buildRuntimeHooksConfig, restated). */
export function wireHooksOf(hooks: HostHooks): RuntimeHooksConfig {
  const out: RuntimeHooksConfig = {};
  for (const [event, groups] of Object.entries(hooks)) {
    out[event] = (groups ?? []).map((g) => ({
      ...(g.matcher !== undefined ? { matcher: g.matcher } : {}),
      hookCount: g.hooks.length,
      ...(g.timeout !== undefined ? { timeoutSec: g.timeout } : {}),
      source: "sdk" as const,
      ...(g.failClosed === true ? { failClosed: true } : {}),
    }));
  }
  return out;
}

export interface Session {
  /** One runHooks call, exactly as the engine makes it. */
  run(event: HookEvent, call: RunHooksCallInfo, extra?: Partial<Pick<RunHooksContext, "signal" | "validator" | "timeouts">>): Promise<Awaited<ReturnType<typeof runHooks>>>;
  /** Control requests the host received, by subtype. */
  counts: { hook: number; hook_batch: number };
  /** Every control request the host received, as received. */
  requests: ControlRequestFrame[];
  audit: HookAuditRecord[];
  lifecycle: Array<{ kind: "started" | "response"; hookId: string; outcome?: string }>;
  close(): void;
}

export function openSession(opts: {
  hooks: HostHooks;
  batch: boolean;
  hop?: Hop;
  extraEntries?: SourcedHookEntry[];
  cwd?: string;
  /** False: the host has no `hook_batch` handler although the runtime was told it has (it answers `unhandled_subtype`). */
  hostAnswersBatch?: boolean;
  /** Each frame the host receives waits one timer turn first: a host whose main thread is busy with other work. */
  hostTurn?: boolean;
  /** Re-orders what the registry matched (by hook id), to place a hook where the source ranking alone never would. */
  order?: string[];
}): Session {
  const hop = opts.hop ?? "microtask";
  const handlers: Record<string, ReturnType<typeof makeHookHandler>> = {
    hook: makeHookHandler(opts.hooks, opts.cwd ?? "/work", undefined),
    ...(opts.hostAnswersBatch === false ? {} : { hook_batch: makeHookBatchHandler(opts.hooks, opts.cwd ?? "/work", undefined) }),
  };
  const counts = { hook: 0, hook_batch: 0 };
  const requests: ControlRequestFrame[] = [];
  const inflight = new Map<string, AbortController>();

  let toHost: (frame: WinterFrame) => void;
  let toRuntime: (frame: ControlResponseFrame) => void;
  let channel: MessageChannel | undefined;
  const bridge = createRpcBridge({ write: (frame) => toHost(frame), end() {} });

  const onHostFrame = async (frame: WinterFrame): Promise<void> => {
    if (frame.type === "control_cancel_request") {
      inflight.get((frame as { requestId: string }).requestId)?.abort();
      return;
    }
    if (frame.type !== "control_request") return;
    const cf = frame as ControlRequestFrame;
    requests.push(cf);
    if (cf.subtype === "hook" || cf.subtype === "hook_batch") counts[cf.subtype] += 1;
    const handler = handlers[cf.subtype];
    if (handler === undefined) {
      toRuntime({ type: "control_response", requestId: cf.requestId, ok: false, error: { code: "unhandled_subtype", message: `no handler registered for control subtype '${cf.subtype}'` } });
      return;
    }
    const cancel = new AbortController();
    inflight.set(cf.requestId, cancel);
    const result = await handler(cf.payload, { signal: cancel.signal });
    inflight.delete(cf.requestId);
    if (cancel.signal.aborted && cf.subtype !== "hook_batch") return;
    toRuntime(result.ok ? { type: "control_response", requestId: cf.requestId, ok: true, ...(result.payload !== undefined ? { payload: result.payload } : {}) } : { type: "control_response", requestId: cf.requestId, ok: false, error: result.error });
  };

  if (hop === "microtask") {
    toHost = (frame) => void Promise.resolve().then(() => onHostFrame(frame));
    toRuntime = (frame) => void Promise.resolve().then(() => bridge.handleResponse(frame));
  } else {
    channel = new MessageChannel();
    const runtimeSide = channel.port1;
    const hostSide = channel.port2;
    hostSide.on("message", (frame: WinterFrame) => {
      if (opts.hostTurn === true) setTimeout(() => void onHostFrame(frame), 0);
      else void onHostFrame(frame);
    });
    runtimeSide.on("message", (frame: ControlResponseFrame) => bridge.handleResponse(frame));
    toHost = (frame) => runtimeSide.postMessage(frame);
    toRuntime = (frame) => hostSide.postMessage(frame);
  }

  const entries: SourcedHookEntry[] = [...buildHookEntriesFromConfig(wireHooksOf(opts.hooks)), ...(opts.extraEntries ?? [])];
  const ranked = buildHookRegistry(entries, { trustedWorkspace: true });
  const order = opts.order;
  const registry: HookRegistry = order === undefined ? ranked : {
    matching: (event, subject) => [...ranked.matching(event, subject)].sort((x, y) => order.indexOf(x.id) - order.indexOf(y.id)),
  };
  const bridgeInvoker = createBridgeHookInvoker(bridge, { batch: opts.batch });
  // A command hook runs in a folder this session owns (removed at close), never the test runner's cwd.
  const commandDir = (opts.extraEntries ?? []).some((e) => e.command !== undefined) ? mkdtempSync(join(tmpdir(), "winter-hook-batch-")) : undefined;
  const invoker: HookInvoker = commandDir !== undefined
    ? createCommandHookInvoker(entries, { next: bridgeInvoker, cwd: commandDir, env: { PATH: process.env["PATH"] } })
    : bridgeInvoker;
  const audit: HookAuditRecord[] = [];
  const lifecycle: Session["lifecycle"] = [];

  return {
    counts,
    requests,
    audit,
    lifecycle,
    run: (event, call, extra) =>
      runHooks(event, call, {
        registry,
        invoker,
        audit: { record: (r) => void audit.push(r) },
        sessionId: "s-batch",
        policyVersion: 1,
        lifecycle: {
          started: (i) => void lifecycle.push({ kind: "started", hookId: i.hookId }),
          response: (i) => void lifecycle.push({ kind: "response", hookId: i.hookId, outcome: i.outcome }),
        },
        mcpProvenance: () => undefined,
        ...(extra ?? {}),
      }),
    close: () => {
      channel?.port1.close();
      channel?.port2.close();
      if (commandDir !== undefined) rmSync(commandDir, { recursive: true, force: true });
    },
  };
}
