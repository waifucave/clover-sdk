// A plugin's conversation handlers, against a server of the test's own that answers in the shapes Fish Audio's and OpenAI's pages show, through a host's keyed
// socket. No real account, no sound played.
import { afterEach, describe, expect, test } from "bun:test";
import { createKeyedSocket } from "../adapter-interface/index.ts";
import { pack, unpack, type Packed } from "./msgpack.ts";
import { speechConversationHandlers, type ConversationEvent } from "./index.ts";

type Message = Record<string, any>;
const KEY = "the-persons-dummy";
let stop: (() => void) | undefined;
afterEach(() => { stop?.(); stop = undefined; });
const until = async (what: () => boolean): Promise<void> => { for (let i = 0; i < 400; i++) { if (what()) return; await Bun.sleep(5); } throw new Error(`it never came: ${what}`); };

/** A provider at its real address, as far as the plugin knows; `status`: it refuses the handshake and the key's check with that. */
function provider(o: { packed?: boolean; status?: number; key?: string | null; check?: number } = {}) {
  const packed = o.packed ?? true;
  const seen = { auth: null as string | null, got: [] as Message[], sound: 0, open: 0, say: (_: Message): void => {}, close: (_?: number): void => {} };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req, srv) {
      seen.auth = req.headers.get("authorization");
      if (o.status !== undefined) return new Response("no", { status: o.status });
      return srv.upgrade(req) ? undefined : Response.json({});
    },
    websocket: {
      open(ws) { seen.open++; seen.say = (m) => void ws.send(packed ? pack(m as Packed) : JSON.stringify(m)); seen.close = (code = 1000) => ws.close(code); },
      close() { seen.open--; },
      message(_ws, raw) {
        const m = (packed ? unpack(new Uint8Array(raw as Buffer)) : JSON.parse(raw as string)) as Message;
        if (m.type === "audio" || m.type === "session.input_audio.append") return void seen.sound++;
        seen.got.push(m);
        if (m.type === "session.start") seen.say({ type: "session.started", text_rules: { numbers: "spoken" } });
      },
    },
  });
  stop = () => server.stop(true);
  const keyed = createKeyedSocket({ hosts: [`127.0.0.1:${server.port}`], auth: { mine: { source: { current: async () => (o.key === null ? null : { value: KEY, generation: 1 }), newer: async () => null } } } });
  const ctx = {
    signal: new AbortController().signal,
    api: { net: {
      fetch: async () => { if (o.key === null) throw Object.assign(new Error("none"), { code: "no_credential" }); return new Response("", { status: o.check ?? 200 }); },
      socket: (url: string, init?: any, opts?: any) => keyed(url.replace(/^wss:\/\/[^/]+/, `ws://127.0.0.1:${server.port}`), init, opts),
    } },
  } as never;
  return Object.assign(seen, { ctx });
}

/** What a host hears of a stream of frames. */
function reader(stream: ReadableStream<Uint8Array>) {
  const heard = { events: [] as ConversationEvent[], sound: [] as number[], order: [] as string[], closed: false, cancel: (): Promise<void> => r.cancel() };
  const r = stream.getReader();
  void (async () => {
    let held = new Uint8Array(0);
    for (;;) {
      const { done, value } = await r.read();
      if (done) break;
      held = Buffer.concat([held, value]);
      for (;;) {
        const size = held.length < 5 ? Infinity : new DataView(held.buffer, held.byteOffset).getUint32(1, true);
        if (held.length < 5 + size) break;
        const body = held.slice(5, 5 + size);
        if (held[0] === 1) { heard.sound.push(...body); heard.order.push("sound"); } else { const e = JSON.parse(new TextDecoder().decode(body)); heard.events.push(e); heard.order.push(e.type); }
        held = held.slice(5 + size);
      }
    }
    heard.closed = true;
  })();
  return heard;
}
const FISH = (unreadMs?: number) => speechConversationHandlers({ models: ["fish-audio/live-3", "fish-audio/realtime-1-mini"], auth: "mine", name: "Fish Audio" }, unreadMs === undefined ? {} : { unreadMs });
const of = (h: { events: ConversationEvent[] }, type: ConversationEvent["type"]) => h.events.filter((e) => e.type === type) as Message[];

describe("a plugin's conversation", () => {
  test("an ask comes out, its answer goes in under the host's own name, and what was heard of it comes back; the key is the host's", async () => {
    const p = provider(), { talk } = FISH();
    const h = reader(await talk.open({ talk: "c1", voice: "v1", language: "de-DE", instructions: "not for this one", terms: ["Yuzu"] }, p.ctx));
    await until(() => of(h, "ready").length === 1);
    expect(of(h, "ready")[0]).toEqual({ type: "ready", words: "agent", receipts: true, rules: "Write numbers and codes as spoken words." });
    expect(p.auth).toBe(`Bearer ${KEY}`);
    expect(p.got[0]).toMatchObject({ voice: { reference_id: "v1" }, language: "de", keyterms: ["Yuzu"] });
    expect(await talk.hear({ talk: "c1", audio: new Uint8Array(4_800) })).toEqual({ on: true });
    await until(() => p.sound > 0);
    p.say({ type: "turn.committed", turn_id: "t1", kind: "turn", text: "Run the tests." });
    await until(() => of(h, "ask").length === 1);
    expect(of(h, "ask")[0]).toEqual({ type: "ask", id: "t1", text: "Run the tests." });
    await talk.answer({ talk: "c1", answer: "mine-1", ask: "t1", text: "I run " });
    await talk.answer({ talk: "c1", answer: "mine-1", text: "them.", end: true });
    await until(() => p.got.some((m) => m.last === true));
    expect(p.got.filter((m) => m.type === "reply.text").map((m) => m.text).join("")).toBe("I run them.");
    p.say({ type: "audio", data: new Uint8Array([1, 0]) });
    p.say({ type: "reply.done", reply_id: "r1", status: "completed", heard_text: "I run them.", unheard_text: "", basis: "aligned" });
    await until(() => of(h, "answered").length === 1);
    expect(of(h, "answered")[0]).toEqual({ type: "answered", id: "mine-1", ask: "t1", how: "heard", heard: "I run them.", unheard: "", exact: true });
    expect(h.sound).toEqual([1, 0]);
    // A name is one answer's: what comes late under it begins no other.
    await talk.answer({ talk: "c1", answer: "mine-1", text: "too late" });
    await talk.tell({ talk: "c1", finish: true });
    await until(() => h.closed);
    expect(h.events.at(-1)).toMatchObject({ type: "end", why: "finished" });
    expect(p.got.filter((m) => m.type === "reply.text").map((m) => m.text).join("")).toBe("I run them.");
    expect([await talk.hear({ talk: "c1", audio: new Uint8Array(2) }), await talk.answer({ talk: "c1", answer: "x" }), await talk.tell({ talk: "c1", hush: true })]).toEqual([{ on: false }, { on: false }, { on: false }]);
  });

  test("talked over: the sound that wasn't handed over yet goes, and what came before the cut stays before it", async () => {
    const p = provider(), { talk } = FISH();
    const stream = await talk.open({ talk: "c1" }, p.ctx);
    // Nobody reads yet, so it all waits.
    await until(() => p.got.length === 1);
    await talk.answer({ talk: "c1", answer: "a", text: "One.", end: true });
    await until(() => p.got.some((m) => m.last === true));
    for (let i = 0; i < 9; i++) p.say({ type: "audio", data: new Uint8Array([i, 0]) });
    p.say({ type: "reply.interrupted", reply_id: "r1", by: "caller", final: false });
    p.say({ type: "audio", data: new Uint8Array([99, 0]) });
    await Bun.sleep(60);
    const h = reader(stream);
    await until(() => h.sound.includes(99));
    expect(h.order.lastIndexOf("stop")).toBe(h.order.length - 2);
    expect(h.sound.length / 2).toBeLessThan(6);
    await talk.tell({ talk: "c1", stop: true });
  });

  test("a stream that ended before the conversation did is taken up again, and nothing is lost", async () => {
    const p = provider(), { talk } = FISH();
    const first = reader(await talk.open({ talk: "c1" }, p.ctx));
    await until(() => first.events.length === 1);
    await first.cancel();
    p.say({ type: "turn.committed", turn_id: "t1", kind: "turn", text: "Are you there?" });
    await Bun.sleep(30);
    const again = reader(await talk.open({ talk: "c1", again: true }, p.ctx));
    await until(() => of(again, "ask").length === 1);
    expect(p.open).toBe(1);
    await expect(talk.open({ talk: "c1" }, p.ctx)).rejects.toThrow("a conversation of this name is open");
    // The newer reader has it.
    const third = reader(await talk.open({ talk: "c1", again: true }, p.ctx));
    await until(() => again.closed);
    p.close(4413);
    await until(() => third.closed);
    expect(third.events).toMatchObject([{ type: "end", why: "time" }]);
    await expect(talk.open({ talk: "c1", again: true }, p.ctx)).rejects.toThrow("The conversation is over.");
  });

  test("nobody reads it any more: it is over, and the provider's line is closed", async () => {
    const p = provider(), { talk } = FISH(40);
    const h = reader(await talk.open({ talk: "c1" }, p.ctx));
    await until(() => p.open === 1 && h.events.length === 1);
    await h.cancel();
    await until(() => p.open === 0);
    await expect(talk.open({ talk: "c1", again: true }, p.ctx)).rejects.toThrow("The conversation is over.");
  });

  test("a model that talks by itself is told what it has a place for", async () => {
    const p = provider({ packed: false });
    const { talk } = speechConversationHandlers({ models: ["openai/gpt-live-1.2"], auth: "mine", name: "OpenAI" });
    const h = reader(await talk.open({ talk: "c1", instructions: "Be short.", language: "xx", history: [{ who: "person", text: "Before." }], eagerness: "low", terms: ["Yuzu"] }, p.ctx));
    await until(() => of(h, "ready").length === 1);
    expect(of(h, "ready")[0]).toMatchObject({ words: "itself", receipts: false });
    expect(JSON.stringify(p.got)).toContain("Be short.");
    expect(JSON.stringify(p.got)).not.toContain("Yuzu");
    expect(await talk.tell({ talk: "c1", note: "It is late." })).toEqual({ on: true });
    await talk.tell({ talk: "c1", stop: true });
  });

  test("what went wrong is one plain sentence for the person", async () => {
    const said = async (o: Parameters<typeof provider>[0], close?: number): Promise<unknown> => {
      const p = provider(o), h = reader(await FISH().talk.open({ talk: "c" }, p.ctx));
      if (close !== undefined) { await until(() => p.got.length > 0); p.close(close); }
      await until(() => h.closed);
      stop!();
      return (h.events.at(-1) as Message).said;
    };
    expect(await said({ key: null })).toBe("To talk, add your Fish Audio key in Settings first.");
    expect(await said({ status: 401 })).toBe("Fish Audio didn't take your key.");
    expect(await said({ status: 402 })).toBe("Your Fish Audio account has no credit left.");
    expect(await said({}, 4002)).toBe("Your Fish Audio account has no credit left.");
    const { talk, ready } = FISH(), p = provider();
    await expect(talk.open({ talk: "c", language: "sv" }, p.ctx)).rejects.toThrow("Fish Audio Live 3 doesn't speak the language you speak.");
    await expect(talk.open({ talk: "c", model: "live-9" }, p.ctx)).rejects.toThrow('Fish Audio has no conversation model "live-9" here.');
    expect(await ready({}, p.ctx)).toEqual({ ready: true });
    stop!();
    expect(await ready({}, provider({ key: null }).ctx)).toEqual({ ready: false, why: "add your Fish Audio key in Settings first" });
  });
});
