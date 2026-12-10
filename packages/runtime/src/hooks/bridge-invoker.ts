// Task 10 (WS-08 §10): the bridge-backed `HookInvoker` — the swap point runner.ts's own header
// names ("T10 swaps in a bridge-backed implementation... without touching anything else in this
// file, because the seam's shape is exactly the §10 request/response contract"). Mirrors
// permissions/prompt-stage.ts's createBridgePromptStage exactly: same bridge, same "the caller's own
// requestId must become the envelope's correlation id" discipline (bridge.ts's own header — a
// mismatch here would mean handleResponse never finds this pending entry, and the promise would
// never settle).
//
// Unlike the "permission" RPC, there is no out-of-band "null now, answer later" escape for hooks
// (`HookCallback` returns `Promise<HookJSONOutput>`, never a nullable result) — so this invoker is
// simpler than createBridgePromptStage in one respect: no result-validation/null-handling branch is
// needed here at all. runner.ts's own `classifyRawOutput`/`interpretSyncOutput` already treat
// whatever comes back (including a malformed shape, or a rejected promise) exactly per WS-08 §8's
// failure matrix — this file's only job is "get the bytes there and back."
//
// NO opts.timeoutMs is passed to bridge.request here, deliberately: runner.ts's own
// `invokeWithTimeout` already races this call against its own hard timer (60s gating / 30s
// observational default) and aborts the SAME AbortSignal on timeout regardless of whether the real
// host-side callback honors it (runner.ts's own HookInvoker interface comment: "a backstop, not a
// trust assumption"). Adding a SECOND, bridge-level timeout here would just be a redundant,
// independently-tuned duplicate of that same policy — the runner is the sole timeout authority for
// hook invocations, exactly as its own seam contract already promises T10.
//
// WS-24: THE TIMEOUT NOW REACHES THE CALLBACK. `opts.signal` firing IS the runner's own timeout (see
// invokeWithTimeout's `controller.abort()`). It used to reach only this side: a silent
// `bridge.cancel()` freed the pending entry (Finding 10), and the host's callback kept running --
// a timed-out reviewer went on spending model time for an answer nobody would read. The signal is now
// handed to `bridge.request` itself, which on abort drops the entry exactly as before AND writes a
// `control_cancel_request` for this requestId (rpc/bridge.ts, the permission prompt's door since lane
// C); the wrapper aborts the running handler's signal, and `makeHookHandler` (sdk query.ts) passes that
// abort into the callback's own `signal`. The same one frame in both topologies: a spawned `winter`
// child and an embedded Worker (whose hooks were the one argument for a "direct" invoker -- WS-24
// item 5 closed that as moot: the daemon's callbacks are closures on its main thread, so an embedded
// hook call crosses the Worker boundary as one message either way, and this was the one thing a direct
// call would have bought).
import { HOOK_BATCH_SUBTYPE, WinterRpcError, type HookBatchInvocationPayload, type HookBatchItemResult, type HookBatchResponsePayload } from "@waifucave/clover-agent-sdk";
import { HOOK_BATCH_UNSUPPORTED, type HookBatchInvocation, type HookBatchItemOutcome, type HookInvocationRequest, type HookInvoker } from "./runner.ts";
import type { RpcBridge } from "../rpc/bridge.ts";

/** How long a cancelled `hook_batch` waits for the host's answer (what finished) before it stops waiting. */
export const HOOK_BATCH_CANCEL_GRACE_MS = 1_000;

export interface BridgeHookInvokerOptions {
  /** 0.0.109: the host said at initialize that it answers `hook_batch` (`RuntimeConfig.hookBatch`). Absent/false: one `hook` request per callback, unchanged. */
  batch?: boolean;
}

export function createBridgeHookInvoker(bridge: RpcBridge, options: BridgeHookInvokerOptions = {}): HookInvoker {
  // Latched: once the session refused `hook_batch` as a subtype, every later run goes one by one at once.
  let refused = false;
  return {
    async invoke(request: HookInvocationRequest, opts: { signal: AbortSignal }): Promise<unknown> {
      // invokeWithTimeout always hands this a fresh, not-yet-aborted signal, so the request is always
      // issued; an abort after that settles this promise with a `cancelled` rejection nobody awaits
      // any more (the runner's own race already resolved on its timer).
      return bridge.request("hook", request, { requestId: request.requestId, signal: opts.signal });
    },
    ...(options.batch === true
      ? {
          invokeBatch: async (items: HookBatchInvocation[], opts: { signal: AbortSignal }) => {
            if (refused) return HOOK_BATCH_UNSUPPORTED;
            const outcomes = await invokeHookBatch(bridge, items, opts.signal);
            if (outcomes === HOOK_BATCH_UNSUPPORTED) refused = true;
            return outcomes;
          },
        }
      : {}),
  };
}

// A subtype nobody answers on this session (the bridge's allow-list, a host without the handler): nothing ran.
const SUBTYPE_REFUSALS: ReadonlySet<string> = new Set(["unsupported_subtype", "unhandled_subtype"]);

// 0.0.109: one `hook_batch` request (runner.ts's invokeBatch contract). Each callback keeps its own
// requestId (its audit record names it); the batch envelope gets its own. A rejection of the whole
// request is the FIRST callback's rejection, with the same error a lone `hook` request would carry, and
// the runner asks again for the rest -- so a pre-aborted turn, a closed bridge or a host refusal reads
// per callback exactly as it does one by one.
async function invokeHookBatch(bridge: RpcBridge, items: HookBatchInvocation[], signal: AbortSignal): Promise<HookBatchItemOutcome[] | typeof HOOK_BATCH_UNSUPPORTED> {
  if (signal.aborted) return [{ kind: "rejected", error: new WinterRpcError("cancelled", "the 'hook' request was cancelled before it was issued"), durationMs: 0 }];
  const payload: HookBatchInvocationPayload = { requests: items.map(({ request, timeoutMs }) => ({ ...request, timeoutMs })) };
  const started = Date.now();
  let answer: unknown;
  try {
    answer = await bridge.request(HOOK_BATCH_SUBTYPE, payload, { signal, cancelGraceMs: HOOK_BATCH_CANCEL_GRACE_MS });
  } catch (err) {
    // The grace ran out with no answer from the host: the callback in flight is the first one we know of.
    if (signal.aborted && err instanceof WinterRpcError && err.code === "cancelled") return [{ kind: "cancelled", durationMs: Date.now() - started }];
    if (err instanceof WinterRpcError && SUBTYPE_REFUSALS.has(err.code)) return HOOK_BATCH_UNSUPPORTED;
    return [{ kind: "rejected", error: rewordForHook(err), durationMs: Date.now() - started }];
  }
  const results = (answer as Partial<HookBatchResponsePayload> | undefined)?.results;
  if (!Array.isArray(results) || results.length === 0) {
    if (signal.aborted) return [{ kind: "cancelled", durationMs: Date.now() - started }];
    return [{ kind: "rejected", error: new WinterRpcError("malformed_hook_batch", "the host's hook_batch answer carried no results"), durationMs: Date.now() - started }];
  }
  const out: HookBatchItemOutcome[] = [];
  for (const raw of results.slice(0, items.length) as HookBatchItemResult[]) {
    const durationMs = typeof raw?.durationMs === "number" && Number.isFinite(raw.durationMs) && raw.durationMs >= 0 ? raw.durationMs : 0;
    if (raw?.kind === "resolved") out.push({ kind: "resolved", value: raw.output, durationMs });
    else if (raw?.kind === "rejected") out.push({ kind: "rejected", error: new WinterRpcError(typeof raw.code === "string" ? raw.code : "unknown_error", typeof raw.message === "string" ? raw.message : "control request failed"), durationMs });
    else if (raw?.kind === "timeout") out.push({ kind: "timeout", durationMs });
    else if (raw?.kind === "cancelled") { out.push({ kind: "cancelled", durationMs }); break; }
    else { out.push({ kind: "rejected", error: new WinterRpcError("malformed_hook_batch", "the host's hook_batch answer carried a malformed result"), durationMs }); break; }
  }
  return out;
}

// A whole-request rejection names the subtype in its text (rpc/bridge.ts); a lone `hook` request's says 'hook'.
function rewordForHook(err: unknown): unknown {
  if (!(err instanceof WinterRpcError) || !err.message.includes(`'${HOOK_BATCH_SUBTYPE}'`)) return err;
  return new WinterRpcError(err.code, err.message.split(`'${HOOK_BATCH_SUBTYPE}'`).join("'hook'"));
}
