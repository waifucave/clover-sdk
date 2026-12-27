import os from "node:os";
import { boundedFetch, ProviderRequestError, type BoundedFetchInit } from "../http.ts";
import type { RetryPolicy } from "../retry.ts";
import type { ProviderContext } from "../types.ts";

// Keep addresses in memory only. Link-local addresses can outlive a change of
// Wi-Fi and say nothing about the path to a remote model.
export function networkAddresses(): string[] | undefined {
  try {
    return Object.values(os.networkInterfaces()).flatMap(list => (list ?? [])
      .filter(a => !a.internal && !/^(?:169\.254\.|fe[89ab][0-9a-f]:)/i.test(a.address))
      .map(a => a.address)).sort();
  } catch {
    return undefined;
  }
}

// Silence alone cannot distinguish a slow model from a lost POST. Shorten
// the wait only when *all* original addresses disappeared and stayed gone
// across two samples. Never watch a local model or a response in progress.
export function watchTurnNetwork(local: boolean, read = networkAddresses, intervalMs = 5_000) {
  const initial = local ? undefined : read();
  if (!initial?.length) return undefined;
  const lost = new AbortController();
  let missing = false;
  const timer = setInterval(() => {
    const now = read();
    const gone = now !== undefined && !initial.some(address => now.includes(address));
    if (missing && gone) {
      clearInterval(timer);
      lost.abort();
    }
    missing = gone;
  }, intervalMs);
  timer.unref?.();
  return { signal: lost.signal, stop: () => clearInterval(timer) };
}

// Only diagnostics created here may pass the default plugin logger. In
// particular, never include the thrown error, URL, headers or model input.
const diagnostics = new WeakSet<object>();
export const isTurnConnectionLog = (event: object) => diagnostics.has(event);

export function logTurnConnection(
  log: ProviderContext["log"], providerId: string, start: number,
  reason: "network_changed" | "no_headers" | "network" | "socket_open_failed" | "socket_send_failed" | "socket_closed" | "no_first_event",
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

/** Generation POSTs only. Bun's keepalive:false bypasses the idle pool even
 * on the first attempt after a network switch. Connection: close alone would
 * still pick an idle socket, and each retry could pick another stale one. */
export async function fetchTurn(
  ctx: ProviderContext, policy: RetryPolicy, attempt: number, url: string, init: BoundedFetchInit,
  watchNetwork = watchTurnNetwork,
): Promise<Response> {
  const start = performance.now();
  const watch = watchNetwork(init.policy.local);
  try {
    return await boundedFetch(url, {
      ...init,
      keepalive: false,
      ...(watch && { signal: init.signal ? AbortSignal.any([init.signal, watch.signal]) : watch.signal }),
    });
  } catch (err) {
    if (init.signal?.aborted || !(err instanceof ProviderRequestError)) throw err;
    const changed = watch?.signal.aborted && err.code === "aborted";
    if (!changed && err.code !== "network" && err.code !== "timeout") throw err;
    const retry = !policy.committed && attempt <= policy.maxRetries && (changed || err.retryable);
    logTurnConnection(ctx.log, ctx.connection.providerId, start, changed ? "network_changed" : err.code === "timeout" ? "no_headers" : "network", retry ? "retry" : "stop", attempt);
    if (changed) throw new ProviderRequestError({ code: "network", message: "network changed before response headers arrived", retryable: true });
    throw err;
  } finally {
    watch?.stop();
  }
}
