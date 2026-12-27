import { expect, spyOn, test } from "bun:test";
import os from "node:os";
import { createKeyedFetch } from "../adapter-interface/keyed-fetch.ts";
import { keyedTransport } from "../adapter-interface/keyed-bridge.ts";
import { createEndpointPolicy } from "../endpoint-policy.ts";
import { runWithProviderTransport } from "../http.ts";
import { createRetryPolicy } from "../retry.ts";
import { testContext } from "./openai/testing.ts";
import { fetchTurn } from "./turn-connection.ts";

for (const keyed of [false, true]) {
  test(`${keyed ? "keyed" : "direct"} model requests reuse one socket then retire the entire old pool`, async () => {
    let addresses = ["192.0.2.1", "192.0.2.3"];
    const interfaces = spyOn(os, "networkInterfaces").mockImplementation(() => ({
      wifi: addresses.map(address => ({ address, family: "IPv4" as const, internal: false, netmask: "255.255.255.0", cidr: null, mac: "00:00:00:00:00:00" })),
    }));
    const quick: number[] = [];
    const old = new Set<number>();
    const after: number[] = [];
    const later: number[] = [];
    let finish!: () => void;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req, srv) {
        const port = srv.requestIP(req)!.port;
        const row = await req.text();
        if (row === "quick") quick.push(port);
        if (row === "warm") {
          old.add(port);
          if (old.size === 3) release();
          await gate;
        }
        if (row === "after") {
          after.push(port);
          if (old.has(port)) await Bun.sleep(500);
        }
        if (row === "later") later.push(port);
        if (row === "stream") {
          later.push(port);
          return new Response(new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("first"));
              finish = () => {
                controller.enqueue(new TextEncoder().encode("last"));
                controller.close();
              };
            },
          }));
        }
        return new Response("answer");
      },
    });
    try {
      const host = `server.invalid:${server.port}`;
      const url = `https://${host}/turn`;
      const endpoint = createEndpointPolicy(url, { generated: true });
      if (!endpoint.ok) throw new Error(endpoint.reason);
      const ctx = testContext();
      const request = (body: string, attempt = 1) => fetchTurn(ctx, createRetryPolicy(), attempt, url, {
        method: "POST", body, policy: endpoint.policy, timeoutMs: 400, maxBodyBytes: 1024,
      });
      const send = async (body: string, attempt = 1) => expect(await (await request(body, attempt)).text()).toBe("answer");
      const platform = (_url: string, init: RequestInit) => fetch(server.url, init);
      const transport = keyed ? keyedTransport(createKeyedFetch({ hosts: [host], fetch: platform }), undefined, undefined) : platform;
      await runWithProviderTransport(transport, async () => {
        for (let i = 0; i < 20; i++) await send("quick");
        addresses = ["192.0.2.1", "192.0.2.2"];
        await send("quick");
        expect(new Set(quick).size).toBe(1);
        await Promise.all([send("warm"), send("warm"), send("warm")]);
        addresses = ["192.0.2.2"];
        for (let i = 0; i < 3; i++) await send("after");
        expect(old.size).toBe(3);
        expect(after).toHaveLength(3);
        expect(after.filter(p => old.has(p))).toHaveLength(0);
        expect(new Set(after).size).toBe(1);
        // Simulate an idle gap without waiting half a minute in CI.
        const now = Date.now();
        const clock = spyOn(Date, "now").mockReturnValue(now + 31_000);
        try {
          await send("later");
          await send("later");
          await send("later", 2);
          expect(later[0]).not.toBe(after[0]);
          expect(later[1]).toBe(later[0]);
          expect(later[2]).not.toBe(later[1]);
          const stream = await request("stream");
          clock.mockReturnValue(now + 65_000);
          finish();
          expect(await stream.text()).toBe("firstlast");
          await send("later");
          expect(later[4]).toBe(later[3]);
        } finally {
          clock.mockRestore();
        }
      });
    } finally {
      interfaces.mockRestore();
      release();
      await server.stop(true);
    }
  });
}
