import { boundedFetch, ProviderRequestError, type BoundedFetchInit } from "../http.ts";
import type { RetryPolicy } from "../retry.ts";
import type { ProviderContext } from "../types.ts";
import { freshTurn, lostNetwork, networkAddresses, TurnPools } from "../turn-pool.ts";
import { isLocalModelServer } from "./openai/hosts.ts";

const pools = new TurnPools();
/** A local server that is starting (after a restart of the computer, an update) answers within this: 5 tries, 4 s apart. */
const LOCAL_START = { tries: 5, waitMs: 4000 };
// A retry already starts with a new pool. Two consecutive full header
// deadlines on the same turn rule out a single stale pooled connection.
const unanswered = new WeakSet<RetryPolicy>();

// Silence alone cannot distinguish a slow model from a lost POST. Shorten
// the wait only when *all* original addresses disappeared and stayed gone
// across two samples. Never watch a local model or a response in progress.
export function watchTurnNetwork(local: boolean, read = networkAddresses, intervalMs = 5_000) {
  const initial = local ? undefined : read();
  if (!initial?.length) return undefined;
  const lost = new AbortController();
  let missing = false;
  const timer = setInterval(() => {
    const gone = lostNetwork(initial, read());
    if (missing && gone) {
      clearInterval(timer);
      lost.abort();
    }
    missing = gone;
  }, intervalMs);
  timer.unref?.();
  return { initial, signal: lost.signal, stop: () => clearInterval(timer) };
}

// Only diagnostics created here may pass the default plugin logger. In
// particular, never include the thrown error, URL, headers or model input.
const diagnostics = new WeakSet<object>();
export const isTurnConnectionLog = (event: object) => diagnostics.has(event);

export function logTurnConnection(
  log: ProviderContext["log"], providerId: string, start: number,
  reason: "network_changed" | "no_headers" | "network" | "socket_open_failed" | "socket_send_failed" | "socket_closed" | "no_first_event"
    | "socket_refused" | "socket_auth_refused" | "socket_error" | "socket_skipped" | "socket_busy",
  next: "retry" | "stop" | "http" | "reconnect", attempt: number,
): void {
  const event = {
    kind: "provider.request.connection",
    providerId: /^[\w.-]{1,128}$/.test(providerId) ? providerId : "unknown",
    detail: { reason, elapsedMs: Math.round(performance.now() - start), attempt, next },
  };
  diagnostics.add(event);
  log(event);
}

/** Generation POSTs only. Retries get a new pool even after a retryable HTTP status. */
export async function fetchTurn(
  ctx: ProviderContext, policy: RetryPolicy, attempt: number, url: string, init: BoundedFetchInit,
  watchNetwork = watchTurnNetwork,
): Promise<Response> {
  const start = performance.now();
  const watch = watchNetwork(init.policy.local);
  // An empty list cannot start a watch, but it does rule out a previous
  // network. An unavailable interface table (undefined) proves nothing.
  const addresses = watch?.initial ?? (init.policy.local ? undefined : networkAddresses());
  try {
    const response = await pools.send(init.policy.origin, addresses, attempt > 1, options => boundedFetch(url, {
      ...init,
      ...options,
      ...(attempt > 1 && { [freshTurn]: true }),
      ...(watch && { signal: init.signal ? AbortSignal.any([init.signal, watch.signal]) : watch.signal }),
    }));
    unanswered.delete(policy);
    return response;
  } catch (err) {
    if (init.signal?.aborted || !(err instanceof ProviderRequestError)) throw err;
    const changed = watch?.signal.aborted && err.code === "aborted";
    if (!changed && err.code !== "network" && err.code !== "timeout") throw err;
    // Waiting doesn't start a model server, so one that stays down is not waited on for long. (The shared engine,
    // `local`, is this computer's to restart, so it is tried like any network.)
    if (err.providerCode === "connection_refused" && isLocalModelServer(ctx.connection.providerId)) {
      const again = !policy.committed && attempt <= Math.min(LOCAL_START.tries, policy.maxRetries);
      logTurnConnection(ctx.log, ctx.connection.providerId, start, "network", again ? "retry" : "stop", attempt);
      throw new ProviderRequestError({ code: "network", providerCode: "connection_refused", message: err.message, retryable: again, ...(again ? { retryAfterMs: LOCAL_START.waitMs } : { mayFallBack: true }) });
    }
    const silent = err.code === "timeout" && err.status === undefined && err.retryable;
    const exhausted = silent && unanswered.has(policy);
    if (silent) unanswered.add(policy);
    else unanswered.delete(policy);
    const retry = !exhausted && !policy.committed && attempt <= policy.maxRetries && (changed || err.retryable);
    logTurnConnection(ctx.log, ctx.connection.providerId, start, changed ? "network_changed" : err.code === "timeout" ? "no_headers" : "network", retry ? "retry" : "stop", attempt);
    if (exhausted) throw new ProviderRequestError({ code: "timeout", message: "The provider did not answer even on a new connection. Check your connection and try again or switch models.", retryable: false });
    if (changed) throw new ProviderRequestError({ code: "network", message: "network changed before response headers arrived", retryable: true });
    throw err;
  } finally {
    watch?.stop();
  }
}
