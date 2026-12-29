// xAI reads "JPEG, PNG, WebP, and ICO" pictures
// (https://docs.grok.com/developers/model-capabilities/images/understanding). A GIF stays in a conversation's history,
// so sending one would have every later turn refused.
import { afterEach, describe, expect, test } from "bun:test";
import { loadCatalog } from "@waifucave/clover-provider-catalog";
import { createShippedAdapters } from "../index.ts";
import { collect, testContext } from "./testing.ts";
import type { TurnRequest } from "../../types.ts";

const adapters = createShippedAdapters(loadCatalog());
const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});

const image = (type: string) => ({ type: "image" as const, source: { type: "base64" as const, media_type: type, data: "R0lGODlh" } });
const messages: TurnRequest["messages"] = [
  { role: "user", content: [{ type: "text", text: "look" }, image("image/gif"), image("image/png")] },
  { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "Read", input: {} }] },
  { role: "tool", content: [{ type: "tool_result", tool_use_id: "call_1", content: [image("image/gif")] }] },
];

async function sent(adapterId: string, providerId: string, model: string): Promise<string> {
  let body = "";
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    body = init!.body as string;
    return new Response("{}", { status: 400 });
  }) as unknown as typeof fetch;
  await collect(adapters.find((a) => a.id === adapterId)!.streamTurn({ model, messages }, testContext({ providerId, baseUrl: "http://127.0.0.1:1/v1", local: true })));
  return body;
}

describe("a GIF in a Grok conversation", () => {
  test("goes as a note on the API key's surface, a tool's result included; the PNG goes as it is", async () => {
    const body = await sent("winter.openai-responses", "xai", "grok-4.7");
    expect(body).not.toContain("data:image/gif");
    expect(body).toContain("data:image/png");
    expect(body.match(/an image\/gif picture was here/g)).toHaveLength(2);
  });

  test("is not what a JPEG under another spelling is", async () => {
    let body = "";
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      body = init!.body as string;
      return new Response("{}", { status: 400 });
    }) as unknown as typeof fetch;
    const spelled: TurnRequest["messages"] = [{ role: "user", content: [image("image/jpg"), image("IMAGE/PNG")] }];
    await collect(adapters.find((a) => a.id === "winter.openai-responses")!.streamTurn({ model: "grok-4.7", messages: spelled }, testContext({ providerId: "xai", baseUrl: "http://127.0.0.1:1/v1", local: true })));
    expect(body).toContain("data:image/jpeg;base64,");
    expect(body).toContain("data:image/png;base64,");
    expect(body).not.toContain("picture was here");
  });

  test("goes as it is to a provider that reads GIFs", async () => {
    expect(await sent("winter.openai-responses", "openai", "gpt-4.1")).toContain("data:image/gif");
  });
});
