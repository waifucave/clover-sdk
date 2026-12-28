import { expect, test } from "bun:test";
import { createEndpointPolicy } from "../endpoint-policy.ts";
import { runWithProviderTransport } from "../http.ts";
import { createRetryPolicy, withRetry } from "../retry.ts";
import type { ProviderContext } from "../types.ts";
import { testContext } from "./openai/testing.ts";
import { fetchTurn, isTurnConnectionLog, watchTurnNetwork } from "./turn-connection.ts";

// No network is used here. The transport stands in for a remote provider,
// so the address watch runs just as it would outside loopback.
const url = "https://provider.invalid/turn";
const endpoint = createEndpointPolicy(url, { generated: true });
if (!endpoint.ok) throw new Error(endpoint.reason);
const init = { policy: endpoint.policy, timeoutMs: 2_000, maxBodyBytes: 1024, method: "POST" };

test("a silent provider gets one fresh connection, not the whole server retry budget", async () => {
  const logs: Parameters<ProviderContext["log"]>[0][] = [];
  const ctx = testContext({ logs });
  const retry = createRetryPolicy({ sleep: async () => {} });
  let requests = 0;
  const error = await runWithProviderTransport(async (_, request) => {
    requests++;
    return new Promise<Response>((_, reject) => request.signal!.addEventListener("abort", () => reject(new Error("stopped")), { once: true }));
  }, () => withRetry(n => fetchTurn(ctx, retry, n, url, { ...init, timeoutMs: 15 }), retry, () => {})).catch(e => e);
  expect(requests).toBe(2);
  expect(logs.map(entry => entry.detail?.next)).toEqual(["retry", "stop"]);
  expect(error).toMatchObject({ code: "timeout", retryable: false });
  expect(error.message).toMatch(/connection.*try again/i);
});

test("the header deadline and Stop settle even when a host transport ignores abort", async () => {
  for (const stop of [false, true]) {
    const caller = new AbortController();
    let cancelled = false;
    let delayed!: (response: Response) => void;
    const pending = runWithProviderTransport(async () => new Promise<Response>(resolve => { delayed = resolve; }),
      () => fetchTurn(testContext(), createRetryPolicy({ maxRetries: 0 }), 1, url, {
        ...init, timeoutMs: stop ? 2_000 : 25, signal: caller.signal,
      }));
    if (stop) caller.abort();
    const result = await Promise.race([pending.catch(e => e), Bun.sleep(400).then(() => "still waiting")]);
    delayed(new Response(new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } })));
    await Bun.sleep(0);
    expect(result).toMatchObject({ code: stop ? "aborted" : "timeout", retryable: !stop });
    expect(cancelled).toBe(true);
  }
});

test("losing all original addresses twice ends a silent attempt early and retries once", async () => {
  const logs: Parameters<ProviderContext["log"]>[0][] = [];
  const ctx = testContext({ logs });
  const retry = createRetryPolicy({ maxRetries: 1, sleep: async () => {} });
  const samples = [["first"], ["second"], ["second"]];
  const watch = (local: boolean) => watchTurnNetwork(local, () => samples.shift() ?? ["second"], 5);
  const order: string[] = [];
  const sessions = new Set<unknown>();
  const response = await runWithProviderTransport(async (_, request) => {
    if ("session" in request) sessions.add(request.session);
    order.push("sent");
    if (order.length > 1) return new Response("answer");
    return new Promise<Response>((_, reject) => {
      request.signal!.addEventListener("abort", () => {
        order.push("aborted");
        reject(new Error("private diagnostic"));
      }, { once: true });
    });
  }, () => withRetry(n => fetchTurn(ctx, retry, n, url, init, watch), retry, () => order.push("retry")));
  expect(order).toEqual(["sent", "aborted", "retry", "sent"]);
  expect(sessions.size).toBe(2);
  expect(await response.text()).toBe("answer");
  expect(logs).toEqual([{
    kind: "provider.request.connection", providerId: "openai",
    detail: { reason: "network_changed", elapsedMs: expect.any(Number), next: "retry", attempt: 1 },
  }]);
  expect(logs[0]!.detail!.elapsedMs).toBeLessThan(1_000);
  expect(isTurnConnectionLog(logs[0]!)).toBe(true);
  expect(isTurnConnectionLog({ ...logs[0] })).toBe(false);
});

test("a slow head survives partial and transient changes, then the watch stops but caller abort still works", async () => {
  const logs: Parameters<ProviderContext["log"]>[0][] = [];
  const caller = new AbortController();
  const samples = [["a", "b"], ["b"], ["c"], undefined, ["c"], ["a"]];
  let reads = 0;
  const watch = (local: boolean) => watchTurnNetwork(local, () => {
    reads++;
    return samples.length ? samples.shift() : ["a"];
  }, 5);
  const response = await runWithProviderTransport(async (_, request) => {
    while (samples.length && !request.signal!.aborted) await Bun.sleep(5);
    expect(request.signal!.aborted).toBe(false);
    return new Response(new ReadableStream<Uint8Array>());
  }, () => fetchTurn(testContext({ logs }), createRetryPolicy(), 1, url, { ...init, signal: caller.signal }, watch));
  const atHeaders = reads;
  await Bun.sleep(25);
  expect(reads).toBe(atHeaders);
  caller.abort();
  await expect(response.text()).rejects.toMatchObject({ name: "AbortError" });
  expect(logs).toEqual([]);
});

test("no address watch for local endpoints or an unknown initial network", () => {
  expect(watchTurnNetwork(true, () => { throw new Error("unexpected lookup"); })).toBeUndefined();
  expect(watchTurnNetwork(false, () => undefined)).toBeUndefined();
  expect(watchTurnNetwork(false, () => [])).toBeUndefined();
});
