// The socket door of a keyless family adapter (`keyed-bridge.ts`): a family adapter that opens a WebSocket inside
// `modelAdapterFromProviderAdapter` opens it through the plugin's keyed socket, with the call's sentinel taken out
// of the handshake and the `auth` entry named instead. Without `ctx.socket` there is no door.
import { describe, expect, test } from "bun:test";
import { providerSocketDoor, type ProviderSocketDoor } from "../socket-transport.ts";
import type { CredentialMaterial, ProviderAdapter, ProviderContext, ProviderEvent, TurnRequest } from "../types.ts";
import { SOCKET_AUTH_IDENTITY, keyedSocketDoor, modelAdapterFromProviderAdapter } from "./keyed-bridge.ts";
import { modelAdapterHandlers } from "./plugin-handlers.ts";
import type { AdapterContext, KeyedSocket, KeyedSocketInit, KeyedSocketOpen, KeyedSocketOptions } from "./types.ts";

interface Opened {
  url: string;
  init: KeyedSocketInit | undefined;
  options: KeyedSocketOptions | undefined;
}

/** A keyed socket that records each open and answers with a socket that echoes. */
function recordingSocket(): { open: KeyedSocketOpen; opened: Opened[] } {
  const opened: Opened[] = [];
  const open: KeyedSocketOpen = async (url, init, options) => {
    opened.push({ url, init, options });
    const socket: KeyedSocket = {
      protocol: "",
      send: (text) => (setTimeout(() => socket.onmessage?.(`echo:${text}`), 1), true),
      close: () => socket.onclose?.({ code: 1000, reason: "" }),
    };
    return socket;
  };
  return { open, opened };
}

/** A family adapter that opens a socket (as the Responses mode does) with its credential in `authorization`. */
function socketFamily(seen: { doors: Array<ProviderSocketDoor | undefined>; identities: Array<Record<string, string>> }, url = "wss://api.example.com/v1/responses"): ProviderAdapter {
  return {
    id: "test.socket-family",
    version: "1",
    family: "openai",
    protocol: "openai-responses",
    validateCredential: async () => ({ ok: true }) as never,
    listModels: async () => ({ models: [] }) as never,
    async *streamTurn(_req: TurnRequest, ctx: ProviderContext): AsyncIterable<ProviderEvent> {
      const material = (await ctx.credentials.get(ctx.authRef)) as Extract<CredentialMaterial, { kind: "api-key" }> | null;
      const headers = { authorization: `Bearer ${material?.key ?? ""}`, "x-trace": "t" };
      const door = providerSocketDoor();
      seen.doors.push(door);
      if (door === undefined) {
        yield { type: "text_delta", text: "no-door" };
        return;
      }
      seen.identities.push(door.identity(headers));
      const ws = door.open(url, headers);
      const outcome = await new Promise<string>((resolve) => {
        ws.onopen = () => {
          ws.onmessage = (event) => resolve(event.data);
          ws.send("hi");
        };
        ws.onerror = () => resolve("error");
      });
      ws.close();
      yield { type: "text_delta", text: outcome };
    },
    mapEffort: () => ({ ok: true, value: undefined }),
    capabilities: () => ({ toolCalling: "native", readableState: "none" }) as never,
  } as unknown as ProviderAdapter;
}

function context(socket: KeyedSocketOpen | undefined): AdapterContext {
  return {
    connection: { providerId: "openai" },
    fetch: async () => new Response("unused"),
    stallTimeoutMs: 1000,
    log: () => {},
    ...(socket !== undefined ? { socket } : {}),
  };
}

async function texts(events: AsyncIterable<ProviderEvent>): Promise<string> {
  let out = "";
  for await (const e of events) if (e.type === "text_delta") out += e.text;
  return out;
}

describe("the keyed bridge's socket door", () => {
  test("the handshake carries no sentinel: the door takes it out of authorization and names the auth entry", async () => {
    const seen = { doors: [] as Array<ProviderSocketDoor | undefined>, identities: [] as Array<Record<string, string>> };
    const rec = recordingSocket();
    const adapter = modelAdapterFromProviderAdapter(socketFamily(seen), { auth: { name: "openai-key", material: "api-key" } });
    expect(await texts(adapter.streamTurn({ model: "m", messages: [] }, context(rec.open)))).toBe("echo:hi");
    expect(rec.opened.length).toBe(1);
    expect(rec.opened[0]!.url).toBe("wss://api.example.com/v1/responses");
    expect(rec.opened[0]!.init?.headers).toEqual({ "x-trace": "t" });
    expect(rec.opened[0]!.options).toEqual({ auth: "openai-key" });
    expect(JSON.stringify(rec.opened[0])).not.toContain("clover-keyed-");
  });

  test("two calls of one conversation give one socket identity (the per-call sentinel is not part of it)", async () => {
    const seen = { doors: [] as Array<ProviderSocketDoor | undefined>, identities: [] as Array<Record<string, string>> };
    const rec = recordingSocket();
    const adapter = modelAdapterFromProviderAdapter(socketFamily(seen), { auth: { name: "openai-key", material: "api-key" } });
    await texts(adapter.streamTurn({ model: "m", messages: [] }, context(rec.open)));
    await texts(adapter.streamTurn({ model: "m", messages: [] }, context(rec.open)));
    expect(seen.identities.length).toBe(2);
    expect(seen.identities[0]).toEqual({ "x-trace": "t", [SOCKET_AUTH_IDENTITY]: "openai-key" });
    expect(seen.identities[1]).toEqual(seen.identities[0]!);
  });

  test("a sentinel in the socket URL fails the open (an error before open) and the keyed socket is never called", async () => {
    const rec = recordingSocket();
    const door = keyedSocketDoor(rec.open, "sentinel-123", "k");
    const ws = door.open("wss://api.example.com/v1?key=sentinel-123", { "x-a": "b" });
    const outcome = await new Promise<string>((resolve) => {
      ws.onopen = () => resolve("open");
      ws.onerror = () => resolve("error");
    });
    expect(outcome).toBe("error");
    expect(rec.opened.length).toBe(0);
  });

  test("a refused keyed socket is an error before open, never a throw", async () => {
    const refused: KeyedSocketOpen = async () => {
      throw Object.assign(new Error("refused"), { code: "host_not_declared" });
    };
    const ws = keyedSocketDoor(refused, undefined, undefined).open("wss://api.example.com/v1", {});
    const events: string[] = [];
    await new Promise<void>((resolve) => {
      ws.onerror = () => events.push("error");
      ws.onclose = () => (events.push("close"), resolve());
    });
    expect(events).toEqual(["error", "close"]);
  });

  test("messages that arrive before the consumer sets onmessage are delivered when it does", async () => {
    let keyed: KeyedSocket | undefined;
    const open: KeyedSocketOpen = async () => {
      keyed = { protocol: "", send: () => true, close: () => {} };
      return keyed;
    };
    const ws = keyedSocketDoor(open, undefined, undefined).open("wss://api.example.com/v1", {});
    await new Promise<void>((resolve) => (ws.onopen = () => resolve()));
    keyed!.onmessage?.("one");
    keyed!.onmessage?.("two");
    const got: string[] = [];
    ws.onmessage = (event) => got.push(event.data);
    keyed!.onmessage?.("three");
    expect(got).toEqual(["one", "two", "three"]);
  });

  test("a send the socket does not take throws (the mode reads that as a failed send)", async () => {
    const tiny: KeyedSocketOpen = async () => ({ protocol: "", send: () => false, close: () => {} });
    const ws = keyedSocketDoor(tiny, undefined, undefined).open("wss://api.example.com/v1", {});
    await new Promise<void>((resolve) => (ws.onopen = () => resolve()));
    expect(() => ws.send("x")).toThrow();
  });

  test("without ctx.socket there is no door: the family path sees none", async () => {
    const seen = { doors: [] as Array<ProviderSocketDoor | undefined>, identities: [] as Array<Record<string, string>> };
    const adapter = modelAdapterFromProviderAdapter(socketFamily(seen), { auth: { name: "openai-key", material: "api-key" } });
    expect(await texts(adapter.streamTurn({ model: "m", messages: [] }, context(undefined)))).toBe("no-door");
    expect(seen.doors).toEqual([undefined]);
  });

  test("a plugin handler gets ctx.socket from the plugin API's net.socket, and none when the API has none", async () => {
    const seen = { doors: [] as Array<ProviderSocketDoor | undefined>, identities: [] as Array<Record<string, string>> };
    const rec = recordingSocket();
    const handlers = modelAdapterHandlers(modelAdapterFromProviderAdapter(socketFamily(seen), { auth: { name: "openai-key", material: "api-key" } }));
    const args = { req: { model: "m", messages: [] }, connection: { providerId: "openai" }, stallTimeoutMs: 1000 };
    const withSocket = { signal: new AbortController().signal, api: { net: { fetch: async () => new Response(""), socket: rec.open } } };
    expect(await texts(handlers.streamTurn(args, withSocket))).toBe("echo:hi");
    const without = { signal: new AbortController().signal, api: { net: { fetch: async () => new Response("") } } };
    expect(await texts(handlers.streamTurn(args, without))).toBe("no-door");
    expect(rec.opened.length).toBe(1);
  });
});
