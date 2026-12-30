// A live spoken conversation against servers of the test's own, which answer in the shapes the providers' references show. No real account, no sound played.
import { afterEach, describe, expect, test } from "bun:test";
import { createKeyedSocket, keyedSocketDoor } from "../adapter-interface/index.ts";
import { runWithProviderSocket } from "../socket-transport.ts";
import { openConversation, type ConversationAnswered, type ConversationAsk, type ConversationEnd, type ConversationRequest, type ConversationWords } from "./conversation.ts";
import { pack, unpack, type Packed } from "./msgpack.ts";

const KEY = "dummy-conversation-key";
type Message = Record<string, any>;
let stop: (() => void) | undefined;
afterEach(() => { stop?.(); stop = undefined; });

/** A provider: `on` hears each message but the sound, which is counted. */
function provider(packed: boolean, on: (m: Message, say: (m: Message) => void, close: (code?: number) => void) => void) {
  const seen = { path: "", auth: null as string | null, key: null as string | null, got: [] as Message[], sound: [] as Uint8Array[], say: (_: Message): void => {}, close: (_?: number): void => {} };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req, srv) {
      seen.path = new URL(req.url).pathname + new URL(req.url).search;
      seen.auth = req.headers.get("authorization");
      seen.key = req.headers.get("x-goog-api-key");
      return srv.upgrade(req) ? undefined : new Response("?", { status: 400 });
    },
    websocket: {
      open(ws) { seen.say = (m) => void ws.send(packed ? pack(m as Packed) : JSON.stringify(m)); seen.close = (code = 1000) => ws.close(code); },
      message(_ws, raw) {
        const m = (packed ? unpack(new Uint8Array(raw as Buffer)) : JSON.parse(raw as string)) as Message;
        if (m.type === "audio") return void seen.sound.push(m.data as Uint8Array);
        if (m.type === "session.input_audio.append") return void seen.sound.push(new Uint8Array(Buffer.from(m.audio as string, "base64")));
        seen.got.push(m);
        on(m, seen.say, seen.close);
      },
    },
  });
  stop = () => server.stop(true);
  return Object.assign(seen, { url: `http://127.0.0.1:${server.port}` });
}

/** What the host was told, and a wait for more of it. */
function host() {
  const h = { asks: [] as ConversationAsk[], words: [] as ConversationWords[], answered: [] as ConversationAnswered[], stops: 0, ending: [] as number[], trouble: [] as string[], ends: [] as ConversationEnd[], audio: [] as Uint8Array[] };
  const handlers = {
    onAudio: (b) => void h.audio.push(b), onAsk: (a) => void h.asks.push(a), onWords: (w) => void h.words.push(w), onAnswered: (a) => void h.answered.push(a), onStopSound: () => void h.stops++,
    onEnding: (s) => void h.ending.push(s), onTrouble: (e) => void h.trouble.push(e.message), onEnd: (e) => void h.ends.push(e),
  } satisfies Partial<ConversationRequest>;
  return { h, handlers };
}
const until = async (what: () => boolean, name = "it"): Promise<void> => { for (let i = 0; i < 400; i++) { if (what()) return; await Bun.sleep(5); } throw new Error(`${name} never came: ${what}`); };

describe("a model that speaks the agent's words (Fish Audio Live 3)", () => {
  const STARTED = { type: "session.started", limits: { max_session_s: 1800, max_text_bytes: 60 }, text_rules: { numbers: "spoken", ack_in_t: false, avoid: ["colon", "spaced_dash"] }, audio: { sample_rate: 24_000, output_sample_rate: 24_000 } };
  const live = async (more: Partial<ConversationRequest> = {}, on: Parameters<typeof provider>[1] = () => {}) => {
    const p = provider(true, (m, say, close) => { if (m.type === "session.start") say(STARTED); on(m, say, close); });
    const { h, handlers } = host();
    const c = openConversation({ model: "fish-audio/live-3", baseUrl: p.url, apiKey: KEY, ...handlers, ...more });
    const { rules } = await c.ready;
    return { p, h, c, rules, replies: () => p.got.filter((m) => m.type === "reply.text") };
  };
  const heardAll = (id: string, text: string) => ({ type: "reply.done", reply_id: id, status: "completed", heard_text: text, unheard_text: "", basis: "aligned" });

  test("a turn is an ask; its answer is spoken as it is written, in pieces of the size the provider takes; and what was heard is told", async () => {
    const { p, h, c, rules, replies } = await live({ voice: "v1", language: "de-AT", terms: ["Yuzu"], playbackDelayMs: 120 });
    expect([p.path, p.auth]).toEqual(["/v1/duplex/converse", `Bearer ${KEY}`]);
    expect(p.got[0]).toMatchObject({ type: "session.start", voice: { reference_id: "v1" }, language: "de", audio: { encoding: "pcm_s16le", sample_rate: 24_000, output_sample_rate: 24_000 }, turns: { interim: true }, keyterms: ["Yuzu"], playback: { delay_ms: 120 }, session_ending: true });
    expect(rules).toBe('Write numbers and codes as spoken words. Don\'t open an answer with "okay" or "sure": the voice does that itself. Use no colons, no dashes between spaces.');
    p.say({ type: "turn.interim", turn_id: "t1", text: "Run the" });
    p.say({ type: "turn.committed", turn_id: "t1", kind: "turn", text: "Run the tests.", language: "en" });
    await until(() => h.asks.length === 1, "the ask");
    expect(h.asks).toEqual([{ id: "t1", text: "Run the tests.", language: "en" }]);
    expect(h.words).toEqual([{ who: "person", turn: "t1", text: "Run the", settled: false }, { who: "person", turn: "t1", text: "Run the tests.", settled: true }]);
    const a = c.answer("t1");
    a.say("I run them. ");
    a.flush();
    a.say("All of the forty tests pass, and äöü is one of them now. Nothing else changed.");
    a.end();
    await until(() => replies().some((m) => m.last === true), "the last piece");
    expect(replies().map((m) => m.text).join("")).toBe("I run them. All of the forty tests pass, and äöü is one of them now. Nothing else changed.");
    expect(replies().every((m) => m.reply_id === "r1" && Buffer.byteLength(m.text) <= 60)).toBe(true);
    expect(replies()[1]).toMatchObject({ flush: true });
    p.say({ type: "audio", data: new Uint8Array([1, 0, 2, 0]) });
    p.say(heardAll("r1", "I run them. All of it."));
    await until(() => h.answered.length === 1, "the receipt");
    expect(h.audio).toEqual([new Uint8Array([1, 0, 2, 0])]);
    expect(h.answered).toEqual([{ id: a.id, ask: "t1", how: "heard", heard: "I run them. All of it.", unheard: "", exact: true }]);
    c.stop();
  });

  test("talked over: the sound stops at once, and the host learns what was heard and what wasn't", async () => {
    const { p, h, c, replies } = await live();
    const a = c.answer("t1");
    a.say("First part. Second part.");
    await until(() => replies().length > 0);
    p.say({ type: "reply.interrupted", reply_id: "r1", by: "caller", final: false });
    await until(() => h.stops === 1, "the stop");
    a.say(" Third part.");
    p.say({ type: "reply.interrupted", reply_id: "r1", by: "caller", final: true });
    p.say({ type: "reply.done", reply_id: "r1", status: "interrupted", by: "caller", heard_text: "First part.", unheard_text: " Second part.", basis: "estimated" });
    p.say({ type: "turn.committed", turn_id: "t2", kind: "turn", text: "Wait." });
    await until(() => h.asks.length === 1, "the ask");
    expect(h.answered).toEqual([{ id: a.id, ask: "t1", how: "interrupted", heard: "First part.", unheard: " Second part. Third part.", exact: false }]);
    a.say("too late");
    await Bun.sleep(30);
    expect([h.stops, replies().length]).toEqual([1, 1]);
    c.stop();
  });

  test("a cough, or a word to somebody else, that cut the voice off: it goes on with what wasn't heard, and is no ask", async () => {
    for (const verdict of [{ type: "turn.dropped", turn_id: "t2", reason: "nonuser" }, { type: "turn.committed", turn_id: "t2", kind: "aside", text: "not you" }]) {
      const { p, h, c, replies } = await live();
      const a = c.answer("t1");
      a.say("First part. Second part.");
      a.end();
      await until(() => replies().length > 0);
      p.say({ type: "turn.interim", turn_id: "t2", text: "not" });
      p.say({ type: "reply.interrupted", reply_id: "r1", by: "caller", final: false });
      // Whichever of the two comes first.
      if (verdict.type === "turn.dropped") p.say(verdict);
      p.say({ type: "reply.done", reply_id: "r1", status: "interrupted", by: "caller", heard_text: "First part.", unheard_text: " Second part.", basis: "aligned" });
      if (verdict.type !== "turn.dropped") p.say(verdict);
      await until(() => replies().some((m) => m.reply_id === "r2"), "the rest");
      expect(replies().at(-1)).toMatchObject({ reply_id: "r2", text: " Second part.", last: true });
      p.say(heardAll("r2", " Second part."));
      await until(() => h.answered.length === 1);
      expect(h.answered[0]).toMatchObject({ how: "heard", heard: "First part. Second part.", unheard: "" });
      expect([h.asks.length, h.words.at(-1)]).toEqual([0, { who: "person", turn: "t2", text: "", settled: true }]);
      c.stop();
      stop!();
    }
  });

  test("an answer to a newer ask takes the place of the one before; what the agent says by itself waits for the voice; hush ends both", async () => {
    const { p, h, c, replies } = await live();
    // The closing message of an answer has no words.
    const spoken = () => replies().filter((m) => m.text !== "");
    const old = c.answer("t1");
    old.say("The old one.");
    const own = c.answer();
    own.say("A question waits on your screen.");
    own.end();
    const newer = c.answer("t2");
    newer.say("The new one.");
    newer.end();
    await until(() => spoken().length === 2);
    expect(spoken().map((m) => m.text)).toEqual(["The old one.", "The new one."]);
    old.say(" More of it.");
    p.say({ type: "reply.done", reply_id: "r1", status: "replaced", by: "replaced", heard_text: "The", unheard_text: " old one.", basis: "aligned" });
    p.say(heardAll("r2", "The new one."));
    await until(() => spoken().length === 3, "what waited");
    expect(spoken()[2]).toMatchObject({ reply_id: "r3", text: "A question waits on your screen." });
    expect(h.answered.map((x) => [x.id, x.how, x.unheard])).toEqual([[old.id, "replaced", " old one. More of it."], [newer.id, "heard", ""]]);
    c.hush();
    await until(() => p.got.some((m) => m.type === "reply.cancel"));
    p.say({ type: "reply.done", reply_id: "r3", status: "interrupted", by: "client", heard_text: "A", unheard_text: " question waits on your screen.", basis: "aligned" });
    await until(() => h.answered.length === 3);
    expect([h.answered[2]!.how, h.stops]).toEqual(["interrupted", 1]);
    c.stop();
  });

  test("the sound's clock never stops: pieces of 20 to 100 ms, silence while the microphone gives none or isn't listened to", async () => {
    const from = Date.now();
    const { p, c } = await live({ sampleRate: 48_000 });
    c.send(new Uint8Array(48_000).fill(1)); // Half a second.
    await until(() => p.sound.length >= 5);
    const voice = p.sound.slice(0, 5);
    expect(voice.map((b) => b.length)).toEqual([4_800, 4_800, 4_800, 4_800, 4_800]);
    // What has gone out keeps up with the time that has passed, however slow the machine: never a second behind it, nor ahead of what was said.
    await Bun.sleep(1_000);
    const passed = Date.now() - from, all = p.sound.reduce((n, b) => n + b.length, 0) / 48;
    expect(all).toBeGreaterThan(Math.min(passed, 3_000) - 700);
    expect(all).toBeLessThan(passed + 550);
    expect(p.sound.slice(5).every((b) => b.length >= 960 && b.length <= 4_800 && b.every((x) => x === 0))).toBe(true);
    c.listen(false);
    c.send(new Uint8Array(48_000).fill(1));
    await Bun.sleep(100);
    expect(p.sound.slice(5).every((b) => b.every((x) => x === 0))).toBe(true);
    expect(() => c.send(new Uint8Array(3))).toThrow("whole 16-bit samples");
    c.stop();
  });

  test("a voice that was only thought to be cut off goes on: the provider says it spoke to its end", async () => {
    const { p, h, c, replies } = await live();
    const a = c.answer("t1");
    a.say("First part.");
    await until(() => replies().length === 1);
    p.say({ type: "reply.interrupted", reply_id: "r1", by: "caller", final: false });
    p.say(heardAll("r1", "First part."));
    p.say({ type: "session.ending", in_s: 9 });
    await until(() => h.ending.length === 1);
    a.say(" Second part.");
    a.end();
    await until(() => replies().some((m) => m.reply_id === "r2" && m.last === true));
    p.say(heardAll("r2", " Second part."));
    await until(() => h.answered.length === 1);
    expect(h.answered[0]).toMatchObject({ how: "heard", heard: "First part. Second part." });
    c.stop();
  });

  test("the conversation ends while one answer is spoken and others wait: each is told with all of its text", async () => {
    const { p, h, c, replies } = await live();
    const first = c.answer("t1");
    first.say("Being spoken.");
    const waits = ["The first to wait.", "The second to wait."].map((text) => {
      const a = c.answer();
      a.say(text);
      a.end();
      return a;
    });
    await until(() => replies().length === 1);
    p.say({ type: "reply.progress", reply_id: "r1", spoken_chars: 6, basis: "aligned" });
    p.close(1012);
    await until(() => h.ends.length === 1);
    expect(h.answered.map((a) => [a.id, a.how, a.heard, a.unheard, a.exact]).sort()).toEqual([[first.id, "failed", "Being ", "spoken.", false], [waits[0]!.id, "failed", "", "The first to wait.", true], [waits[1]!.id, "failed", "", "The second to wait.", true]]);
  });

  test("an answer the host drops is no failure, whatever word the provider has for it; one already spoken to its end was heard", async () => {
    const { p, h, c, replies } = await live();
    const words = [{ status: "interrupted", by: "client" }, { status: "failed", reason: "never_spoke" }, { status: "partial", reason: "stopped_early", by: "client" }, { status: "completed" }];
    for (const [i, word] of words.entries()) {
      const a = c.answer(`t${i}`);
      a.say("One. Two.");
      await until(() => replies().length === i + 1);
      a.drop();
      await until(() => p.got.filter((m) => m.type === "reply.cancel").length === i + 1);
      a.say(" Three.");
      p.say({ type: "reply.done", reply_id: `r${i + 1}`, heard_text: word.status === "completed" ? "One. Two." : "One.", unheard_text: word.status === "completed" ? "" : " Two.", basis: "aligned", ...word });
      await until(() => h.answered.length === i + 1);
    }
    expect(h.answered.map((a) => [a.how, a.heard, a.unheard, a.reason])).toEqual([...Array(3).fill(["interrupted", "One.", " Two.", undefined]), ["heard", "One. Two.", "", undefined]]);
    expect(replies().length).toBe(4);
    c.stop();
  });

  test("its time is up: told before, and it ends plainly; its price is by the second", async () => {
    const { p, h, c } = await live();
    const a = c.answer("t1");
    a.say("Still speaking.");
    p.say({ type: "session.ending", in_s: 30 });
    p.say({ type: "error", code: "invalid_message", message: `bad ${KEY}`, recoverable: true });
    await until(() => h.trouble.length === 1);
    p.close(4413);
    await until(() => h.ends.length === 1, "the end");
    expect(h.ending).toEqual([30]);
    expect(h.trouble).toEqual(["Fish Audio Live 3: invalid_message"]);
    const { seconds } = h.ends[0]!;
    expect([Number.isInteger(seconds), seconds > 0]).toEqual([true, true]);
    expect(h.ends[0]).toEqual({ why: "time", seconds, costUsd: seconds / 3600, exact: false });
    expect(h.answered).toMatchObject([{ id: a.id, how: "failed", reason: "ended", heard: "", unheard: "Still speaking.", exact: false }]);
    expect(await c.finish()).toEqual(h.ends[0]!);
  });

  test("the same through a host's socket: the host's key goes in, never the placeholder", async () => {
    const p = provider(true, (m, say) => { if (m.type === "session.start") say(STARTED); });
    const { h, handlers } = host();
    const keyed = createKeyedSocket({ hosts: [new URL(p.url).host], auth: { mine: { source: { current: async () => ({ value: "the-hosts-own-dummy", generation: 1 }), newer: async () => null } } } });
    const c = runWithProviderSocket(keyedSocketDoor(keyed, "placeholder-0001", "mine"), () => openConversation({ model: "fish-audio/live-3", baseUrl: p.url, apiKey: "placeholder-0001", ...handlers }));
    await c.ready;
    p.say({ type: "turn.committed", turn_id: "t1", kind: "turn", text: "Hi." });
    await until(() => h.asks.length === 1);
    expect(p.auth).toBe("Bearer the-hosts-own-dummy");
    p.close(4002);
    await until(() => h.ends.length === 1);
    expect(h.ends[0]).toMatchObject({ why: "cut", error: { message: "Fish Audio Live 3 ended the conversation (the key's spending limit is reached)" } });
  });
});

test("a host's socket that was open as long as one may be: the conversation ends as its time, not as a fault", async () => {
  const p = provider(false, (m, say) => { if (m.type === "session.start") say({ type: "session.started" }); });
  const { h, handlers } = host();
  const keyed = createKeyedSocket({ hosts: [new URL(p.url).host], maxLifetimeMs: 150 });
  const c = runWithProviderSocket(keyedSocketDoor(keyed, "placeholder-0001", undefined), () => openConversation({ model: "openai/gpt-live-1.1", baseUrl: p.url, apiKey: "placeholder-0001", ...handlers }));
  await c.ready;
  await until(() => h.ends.length === 1);
  expect(h.ends[0]).toMatchObject({ why: "time" });
  expect(h.ends[0]!.error).toBeUndefined();
});

test("a greeting given before the voice is there is spoken once it is", async () => {
  for (const [model, packed, type] of [["fish-audio/live-3", true, "reply.text"], ["openai/gpt-live-1.2", false, "session.commentary.append"]] as const) {
    let ready = false, early = 0;
    const p = provider(packed, (m, say) => {
      if (m.type === "session.start") setTimeout(() => { ready = true; say({ type: "session.started" }); }, 50);
      else if (!ready) early++;
    });
    const c = openConversation({ model, baseUrl: p.url, apiKey: KEY, ...host().handlers });
    const greeting = c.answer();
    greeting.say("Hello, I'm here.");
    greeting.end();
    await until(() => p.got.some((m) => m.type === type), "the greeting");
    expect([p.got.find((m) => m.type === type)!.text ?? p.got.find((m) => m.type === type)!.content, early]).toEqual(["Hello, I'm here.", 0]);
    c.stop();
    stop!();
  }
});

describe("a model that talks by itself (GPT Live)", () => {
  const live = async (more: Partial<ConversationRequest> = {}) => {
    const p = provider(false, (m, say) => {
      if (m.type === "session.start") say({ type: "session.started", session: { id: "s" } });
      if (m.type === "session.close") say({ type: "session.closed", reason: "close_requested", usage: { seconds: 61 } });
    });
    const { h, handlers } = host();
    const c = openConversation({ model: "openai/gpt-live-1.2", baseUrl: p.url, apiKey: KEY, ...handlers, ...more });
    await c.ready;
    const says = (who: "input" | "output", delta: string, start_ms: number, end_ms: number) => p.say({ type: `session.${who}_transcript.delta`, delta, start_ms, end_ms });
    return { p, h, c, says };
  };

  test("it is told how to be and what was said before; work it asks for carries what was said since the last", async () => {
    const { p, h, c, says } = await live({ instructions: "Be brief.", eagerness: "low", history: [{ who: "person", text: "Hello." }, { who: "voice", text: "Hi." }] });
    expect([p.path, p.auth]).toEqual(["/v1/live/sessions", `Bearer ${KEY}`]);
    expect(p.got[0]).toMatchObject({ type: "session.start", session: {
      model: "gpt-live-1.2", instructions: "Be brief.", speech_eagerness: "low", delegation: { type: "client" }, audio: { format: { type: "audio/pcm", rate: 24_000 }, output: { voice: "marin" } },
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Hello." }] }, { type: "message", role: "assistant", content: [{ type: "output_text", text: "Hi." }] }],
    } });
    says("input", "Run", 1_000, 1_200);
    says("input", " the tests", 1_200, 1_600);
    p.say({ type: "session.delegation.created", offset_ms: 1_800, delegation: { id: "item_1", target: "client" } });
    says("output", "I'll look.", 1_700, 2_100);
    says("input", " again.", 1_600, 1_800);
    await until(() => h.asks.length === 1, "the ask");
    expect(h.asks[0]).toEqual({ id: "item_1", text: "Run the tests again.", since: [{ who: "person", text: "Run the tests again." }, { who: "voice", text: "I'll look." }] });
    // After a pause it is a new turn.
    says("input", "And", 9_000, 9_200);
    p.say({ type: "session.delegation.created", offset_ms: 9_900, delegation: { id: "item_2", target: "client" } });
    await until(() => h.asks.length === 2, "an ask whose last words never came");
    expect(h.asks[1]).toEqual({ id: "item_2", text: "And", since: [{ who: "person", text: "And" }] });
    expect(h.words.filter((w) => w.settled)).toEqual([{ who: "person", turn: "person-1", text: "Run the tests again.", settled: true }]);
    p.say({ type: "session.output_audio.delta", delta: Buffer.from([1, 0]).toString("base64") });
    await until(() => h.audio.length === 1);
    c.stop();
    // What was open is settled before the end is told.
    expect(h.words.filter((w) => w.settled).map((w) => w.text)).toEqual(["Run the tests again.", "And", "I'll look."]);
    expect(h.ends.map((e) => e.why)).toEqual(["stopped"]);
  });

  test("the agent's answer goes to it by paragraphs, no longer than it takes; what it is only to know isn't said", async () => {
    const { p, h, c } = await live();
    p.say({ type: "session.delegation.created", offset_ms: 0, delegation: { id: "item_1", target: "client" } });
    await until(() => h.asks.length === 1);
    expect(() => c.answer("item_9")).toThrow('no work was asked for as "item_9"');
    const a = c.answer("item_1");
    a.say("All tests pass.\n\nOne was ");
    a.say("slow.");
    a.end();
    c.note("The person's window shows the list.", "item_1");
    const own = c.answer();
    own.say("猫".repeat(400));
    own.end();
    c.hush();
    await until(() => p.got.some((m) => m.type === "session.instructions.append"));
    const appended = p.got.filter((m) => String(m.type).endsWith(".append"));
    expect(appended.slice(0, 3).map((m) => [m.type, m.delegation_id, m.content])).toEqual([["session.commentary.append", "item_1", "All tests pass."], ["session.commentary.append", "item_1", "One was slow."], ["session.thinking.append", "item_1", "The person's window shows the list."]]);
    const own2 = appended.filter((m) => m.delegation_id === null && m.type === "session.commentary.append");
    expect([own2.length, own2.map((m) => m.content).join("").length, h.stops]).toEqual([2, 400, 1]);
    c.stop();
  });

  test("the provider counts the seconds; it is over when it says so; its longest time is no error", async () => {
    const { p, h, c } = await live();
    p.say({ type: "session.usage.updated", usage: { seconds: 12 } });
    p.say({ type: "session.usage.updated", usage: { seconds: 15 } });
    await until(() => c.spent().seconds === 15);
    expect(await c.finish()).toEqual({ why: "finished", seconds: 61, costUsd: (61 / 3600) * 3, exact: true });
    stop!();
    const second = await live();
    second.p.say({ type: "session.closed", reason: "expired", usage: { seconds: 3_600 } });
    await until(() => second.h.ends.length === 1);
    expect(second.h.ends[0]).toEqual({ why: "time", seconds: 3_600, costUsd: 3, exact: true });
    stop!();
    const third = await live();
    third.p.say({ type: "session.closed", reason: "content", usage: { seconds: 5 } });
    await until(() => third.h.ends.length === 1);
    expect(third.h.ends[0]).toMatchObject({ why: "cut", error: { code: "server", message: "GPT Live 1.2 ended the conversation (content)" } });
    expect(h.ends.length).toBe(1);
  });
});

describe("a model that talks by itself over the Realtime protocol (OpenAI, xAI, Fish Audio)", () => {
  const b64 = (ms: number) => Buffer.alloc(ms * 48, 1).toString("base64");
  const live = async (model: string, more: Partial<ConversationRequest> = {}) => {
    const p = provider(false, (m, say) => { if (m.type === "session.update") say({ type: "session.updated", session: {} }); });
    const { h, handlers } = host();
    const c = openConversation({ model, baseUrl: p.url, apiKey: KEY, ...handlers, ...more });
    await c.ready;
    const items = () => p.got.filter((m) => m.type === "conversation.item.create").map((m) => m.item as Message);
    return { p, h, c, items, creates: () => p.got.filter((m) => m.type === "response.create").length, ask: (id: string, request: string) => p.say({ type: "response.function_call_arguments.done", item_id: "i", call_id: id, name: "ask_agent", arguments: JSON.stringify({ request }) }) };
  };
  const ALL = ["openai/gpt-realtime-2.1", "xai/grok-voice-3.0", "fish-audio/realtime-1-mini"];

  test("each is set up in its own way, with one tool and what was said before", async () => {
    const instructions = "Be brief.", history = [{ who: "person", text: "Hello." }, { who: "voice", text: "Hi." }] as const;
    const of = async (model: string, more: Partial<ConversationRequest>) => {
      const { p, c, items } = await live(model, { instructions, history, ...more });
      await until(() => items().length === 2);
      expect(items().map((i) => [i.role, i.content[0].type, i.content[0].text])).toEqual([["user", "input_text", "Hello."], ["assistant", "output_text", "Hi."]]);
      c.stop();
      stop!();
      const s = p.got[0]!.session as Message;
      expect([p.auth, s.instructions, s.tools.map((t: Message) => t.name)]).toEqual([`Bearer ${KEY}`, instructions, ["ask_agent"]]);
      return { path: p.path, s };
    };
    const openai = await of(ALL[0]!, { eagerness: "low", language: "de-AT" });
    expect([openai.path, openai.s.audio]).toEqual(["/v1/realtime?model=gpt-realtime-2.1", { input: { format: { type: "audio/pcm", rate: 24_000 }, turn_detection: { type: "semantic_vad", eagerness: "low" }, transcription: { model: "gpt-transcribe", languages: ["de"] } }, output: { format: { type: "audio/pcm", rate: 24_000 }, voice: "marin" } }]);
    const xai = await of(ALL[1]!, { language: "es-MX", terms: ["Yuzu"], voice: "rex" });
    expect([xai.path, xai.s.voice, xai.s.turn_detection, xai.s.audio.input.transcription]).toEqual(["/v1/realtime?model=grok-voice-3.0", "rex", { type: "server_vad" }, { language_hint: "es-MX", keyterms: ["Yuzu"] }]);
    const fishy = await of(ALL[2]!, { language: "en-GB" });
    expect([fishy.path, fishy.s.fish, fishy.s.audio.input.transcription, "voice" in fishy.s.audio.output]).toEqual(["/v1/realtime?model=realtime-1-mini", { language: "en-GB" }, { language: "en" }, false]);
  });

  test("an answer that is there at once is the call's result; one that takes long is promised, and told once the voice is free", async () => {
    for (const model of ALL) {
      const { p, h, c, items, creates, ask } = await live(model);
      const goesOn = model.startsWith("fish");
      p.say({ type: "conversation.item.input_audio_transcription.completed", item_id: "u1", transcript: " Is it green?" });
      ask("c1", "Do the tests pass?");
      await until(() => h.asks.length === 1, "the ask");
      expect(h.asks[0]).toEqual({ id: "c1", text: "Do the tests pass?", since: [{ who: "person", text: "Is it green?" }] });
      const quick = c.answer("c1");
      quick.say("They do.");
      quick.end();
      await until(() => items().length === 1);
      expect(items()[0]).toEqual({ type: "function_call_output", call_id: "c1", output: "They do." });
      if (!goesOn) await until(() => creates() === 1, "a word on it");
      p.say({ type: "response.created", response: { id: "r1" } });
      p.say({ type: "response.done", response: { status: "completed" } });
      ask("c2", "Fix them.");
      await until(() => items().length === 2, "the promise");
      expect(items()[1]!.output).toContain("being worked on");
      // It speaks of that when the agent is done: nothing talks into it.
      p.say({ type: "response.created", response: { id: "r2" } });
      p.say({ type: "response.output_audio.delta", item_id: "v2", delta: b64(300) });
      await until(() => h.audio.length === 1);
      const before = creates(), heardAt = Date.now();
      const slow = c.answer("c2");
      slow.say("Two are fixed.");
      slow.end();
      p.say({ type: "response.done", response: { status: "completed" } });
      await until(() => creates() === before + 1, "the answer's turn");
      expect(Date.now() - heardAt).toBeGreaterThanOrEqual(250);
      const told = items()[2]!;
      expect([told.role, told.content[0].text]).toEqual([model.startsWith("xai") ? "user" : "system", '(This is not the person speaking.) The agent\'s answer to "Fix them.": Two are fixed.\nTell the person now, in your own words.']);
      expect(() => c.answer("c9")).toThrow('no work was asked for as "c9"');
      c.stop();
      stop!();
    }
  }, 20_000);

  test("talked over: the sound stops, those that need it learn how much was played, and what still comes of it goes nowhere", async () => {
    for (const model of ALL) {
      const { p, h, c } = await live(model);
      p.say({ type: "response.created", response: { id: "r1" } });
      p.say({ type: "response.output_audio_transcript.delta", item_id: "v1", delta: "A long story." });
      p.say({ type: "response.output_audio.delta", item_id: "v1", delta: b64(5_000) });
      p.say({ type: "response.output_audio_transcript.done", item_id: "v1", transcript: "A long story." });
      await until(() => h.audio.length === 1);
      const from = Date.now();
      await Bun.sleep(100);
      p.say({ type: "input_audio_buffer.speech_started", item_id: "u1" });
      p.say({ type: "response.output_audio.delta", item_id: "v1", delta: b64(100) });
      p.say({ type: "response.done", response: { status: "cancelled", status_details: { type: "cancelled", reason: "turn_detected" } } });
      p.say({ type: "conversation.item.input_audio_transcription.completed", item_id: "u1", transcript: "Stop." });
      await until(() => h.words.some((w) => w.who === "person"));
      expect([h.stops, h.audio.length, h.trouble]).toEqual([1, 1, []]);
      expect(h.words.find((w) => w.settled)).toEqual({ who: "voice", turn: "v1", text: "A long story.", settled: true, cut: true });
      const cut = p.got.find((m) => m.type === "conversation.item.truncate");
      if (model.startsWith("fish")) expect(cut).toBeUndefined();
      else {
        expect(cut).toMatchObject({ item_id: "v1", content_index: 0 });
        expect(cut!.audio_end_ms).toBeGreaterThanOrEqual(90);
        expect(cut!.audio_end_ms).toBeLessThanOrEqual(Date.now() - from + 50);
      }
      c.stop();
      stop!();
    }
  });

  test("hush, a note, what the agent says by itself, a noise that was no turn, and an answer the host's request came too early for", async () => {
    const { p, h, c, items, creates } = await live(ALL[0]!);
    c.note("The window shows the list.");
    await until(() => items().length === 1);
    await Bun.sleep(30);
    expect([items()[0]!.role, creates()]).toEqual(["system", 0]);
    // The person makes a noise while the agent has something to say.
    p.say({ type: "input_audio_buffer.speech_started", item_id: "u1" });
    await Bun.sleep(30);
    const own = c.answer();
    own.say("A question waits on your screen.");
    own.end();
    await until(() => items().length === 2);
    expect(creates()).toBe(0);
    p.say({ type: "input_audio_buffer.speech_stopped", item_id: "u1" });
    await until(() => creates() === 1, "what waited").catch(() => until(() => creates() === 1, "what waited"));
    p.say({ type: "error", error: { type: "invalid_request_error", code: "conversation_already_has_active_response", message: `x ${KEY}` } });
    p.say({ type: "response.done", response: { status: "completed" } });
    await until(() => creates() === 2, "the second try");
    p.say({ type: "response.created", response: { id: "r2" } });
    p.say({ type: "response.output_audio.delta", item_id: "v2", delta: b64(2_000) });
    await until(() => h.audio.length === 1);
    c.hush();
    await until(() => p.got.some((m) => m.type === "conversation.item.truncate"));
    expect([p.got.some((m) => m.type === "response.cancel"), h.stops, h.trouble]).toEqual([true, 1, []]);
    c.stop();
  }, 20_000);

  test("what it costs: tokens as they are counted, or the time and the texts; its last minutes are told where it says when it ends", async () => {
    const { p, c, h } = await live(ALL[0]!);
    // The provider's own example.
    p.say({ type: "response.done", response: { status: "completed", usage: { input_token_details: { text_tokens: 119, audio_tokens: 13, cached_tokens: 64, cached_tokens_details: { text_tokens: 64, audio_tokens: 0 } }, output_token_details: { text_tokens: 30, audio_tokens: 91 } } } });
    p.say({ type: "conversation.item.input_audio_transcription.completed", item_id: "u1", transcript: "Hi.", usage: { type: "duration", seconds: 10 } });
    await until(() => h.words.length === 1);
    expect(c.spent().costUsd).toBeCloseTo((55 * 4 + 64 * 0.4 + 13 * 32 + 30 * 24 + 91 * 64) / 1e6 + (10 / 3600) * 0.27, 10);
    p.say({ type: "session.updated", session: { expires_at: Math.floor(Date.now() / 1000) + 3 } });
    await Bun.sleep(20);
    p.close(1000);
    await until(() => h.ends.length === 1);
    expect(h.ends[0]!.why).toBe("time");
    stop!();
    const second = await live(ALL[1]!);
    second.c.note("One.");
    second.c.note("Two.");
    const { seconds, costUsd } = second.c.spent();
    expect(costUsd).toBeCloseTo((seconds / 3600) * 4.8 + 0.008, 10);
    second.c.stop();
  });

  test("ElevenLabs is listed and not spoken with: its way in for a server isn't documented", () => {
    expect(() => openConversation({ model: "elevenlabs/eleven_realtime_v1_mini", apiKey: KEY, onAudio: () => {}, onAsk: () => {} })).toThrow("isn't spoken with here");
  });
});

describe("Google's Gemini Live 1", () => {
  const b64 = (ms: number) => Buffer.alloc(ms * 48, 1).toString("base64");
  const live = async (more: Partial<ConversationRequest> = {}) => {
    const p = provider(false, (m, say) => {
      if (m.event_type === "interaction.create") say({ event_type: "interaction.created", interaction_id: "i" });
      if (m.event_type === "interaction.complete") say({ event_type: "interaction.completed" });
    });
    const { h, handlers } = host();
    const c = openConversation({ model: "google/gemini-live-1", baseUrl: p.url, apiKey: KEY, ...handlers, ...more });
    await c.ready;
    const of = (type: string) => p.got.filter((m) => m.event_type === type);
    return { p, h, c, of };
  };

  test("is set up with its key in its own header, one tool, what was said before told silently, and the sound at 16 kHz", async () => {
    const ready = Date.now();
    const { p, c, of } = await live({ instructions: "Be brief.", language: "de-DE", history: [{ who: "person", text: "Hello." }, { who: "voice", text: "Hi." }] });
    expect(p.path).toBe("/v1beta/interactions/live");
    expect([p.key, p.auth]).toEqual([KEY, null]);
    expect(p.got[0]).toMatchObject({
      event_type: "interaction.create", model: "gemini-live-1", store: false, system_instruction: "Be brief.", input_mode: "silent", tools: [{ name: "ask_agent" }],
      input: [{ type: "user_input", content: [{ type: "text", text: "Hello." }] }, { type: "model_output", content: [{ type: "text", text: "Hi." }] }],
      generation_config: { speech_config: [{ voice: "Fola", language: "de-DE" }], audio_config: { input_stream: "audio/pcm;rate=16000", vad_mode: "auto" } },
    });
    await until(() => of("input.audio.append").length >= 10, "the sound's clock");
    const pieces = of("input.audio.append").map((m) => Buffer.from(m.data as string, "base64").length);
    // Whole samples, and as many as the time that passed: 32 bytes a millisecond, not the 48 the host gives.
    const sent = pieces.reduce((n, x) => n + x, 0), took = Date.now() - ready;
    expect(pieces.every((n) => n > 0 && n % 2 === 0)).toBe(true);
    expect([sent / 32 <= took + 200, sent / 32 >= took - 400]).toEqual([true, true]);
    c.finish();
  });

  test("work is handed over with what was said; a late answer is told once the voice is free, and what is only for it to know goes with it", async () => {
    const { p, h, c, of } = await live();
    p.say({ event_type: "output.transcript.start", transcript_id: "t1", source: "user" });
    p.say({ event_type: "output.transcript.delta", transcript_id: "t1", transcription_type: "interim", text: "Fix the tents" });
    p.say({ event_type: "output.transcript.delta", transcript_id: "t1", transcription_type: "final", text: "Fix the tests." });
    p.say({ event_type: "output.transcript.stop", transcript_id: "t1" });
    p.say({ event_type: "interaction.status_update", status: "in_progress" });
    p.say({ event_type: "function_call", call_id: "c1", name: "ask_agent", arguments: { request: "Fix the tests." } });
    await until(() => h.asks.length === 1);
    expect(h.asks[0]).toEqual({ id: "c1", text: "Fix the tests.", since: [{ who: "person", text: "Fix the tests." }] });
    await until(() => of("function_result").length === 1, "the promise");
    expect(of("function_result")[0]).toMatchObject({ call_id: "c1", name: "ask_agent", is_error: false, result: { answer: expect.stringContaining("being worked on") } });
    p.say({ event_type: "output.audio.append", data: b64(300) });
    await until(() => h.audio.length === 1);
    const from = Date.now();
    c.note("The window shows the list.");
    const a = c.answer("c1");
    a.say("Two are fixed.");
    a.end();
    p.say({ event_type: "interaction.status_update", status: "idle" });
    await until(() => of("input").length === 1, "the answer's turn");
    expect(Date.now() - from).toBeGreaterThanOrEqual(250);
    const text = (of("input")[0]!.content as Message[])[0]!.text as string;
    expect([text.includes("The window shows the list."), text.includes('The agent\'s answer to "Fix the tests.": Two are fixed.')]).toEqual([true, true]);
    expect(() => c.answer("c9")).toThrow('no work was asked for as "c9"');
    c.stop();
  }, 20_000);

  test("talked over the player empties and the turn is told as cut; hushed, the rest of what it says isn't played", async () => {
    const { p, h, c } = await live();
    const speak = (id: string) => {
      p.say({ event_type: "interaction.status_update", status: "in_progress" });
      p.say({ event_type: "output.transcript.start", transcript_id: id, source: "model" });
      p.say({ event_type: "output.transcript.delta", transcript_id: id, transcription_type: "final", text: "A long story." });
      p.say({ event_type: "output.audio.append", data: b64(5_000) });
    };
    speak("v1");
    await until(() => h.audio.length === 1);
    p.say({ event_type: "output.interrupted" });
    await until(() => h.stops === 1);
    expect(h.words.find((w) => w.settled)).toEqual({ who: "voice", turn: "v1", text: "A long story.", settled: true, cut: true });
    p.say({ event_type: "interaction.status_update", status: "idle" });
    speak("v2");
    await until(() => h.audio.length === 2);
    c.hush();
    p.say({ event_type: "output.audio.append", data: b64(100) });
    p.say({ event_type: "interaction.status_update", status: "idle" });
    p.say({ event_type: "output.audio.append", data: b64(100) });
    await until(() => h.audio.length === 3);
    expect([h.stops, h.trouble]).toEqual([2, []]);
    c.stop();
  });

  test("no count, or one that counts nothing, gives no cost; several add up, and another connection counts its own", async () => {
    const count = (audio: number) => ({ event_type: "usage_update", usage: { output_tokens_by_modality: [{ modality: "audio", tokens: audio }] } });
    const first = await live();
    first.p.say({ event_type: "usage_update", usage: {} });
    await Bun.sleep(20);
    expect("costUsd" in first.c.spent()).toBe(false);
    first.p.say(count(1_000));
    first.p.say(count(500));
    await until(() => (first.c.spent().costUsd ?? 0) > 0.015);
    expect(first.c.spent().costUsd).toBeCloseTo((1_500 * 12) / 1e6, 12);
    first.p.close(1000);
    await until(() => first.h.ends.length === 1);
    const second = await live();
    second.p.say(count(100));
    await until(() => second.c.spent().costUsd !== undefined);
    expect(first.h.ends[0]!.costUsd).toBeCloseTo((1_500 * 12) / 1e6, 12);
    expect(second.c.spent().costUsd).toBeCloseTo((100 * 12) / 1e6, 12);
    second.c.stop();
    const none = await live();
    none.c.stop();
    await until(() => none.h.ends.length === 1);
    expect("costUsd" in none.h.ends[0]!).toBe(false);
  });

  test("it costs its tokens; a server that is about to restart ends it as its time; the full-duplex model is listed and not spoken with", async () => {
    const { p, c, h } = await live();
    p.say({ event_type: "usage_update", usage: { input_tokens_by_modality: [{ modality: "audio", tokens: 1_000 }, { modality: "text", tokens: 200 }], cached_tokens_by_modality: [{ modality: "audio", tokens: 400 }], output_tokens_by_modality: [{ modality: "audio", tokens: 500 }], total_thought_tokens: 10 } });
    await until(() => c.spent().costUsd! > 0);
    expect(c.spent().costUsd).toBeCloseTo((600 * 3 + 400 * 0.15 + 500 * 12 + 200 * 0.75 + 10 * 4.5) / 1e6, 12);
    p.say({ event_type: "interaction.requires_reconnection" });
    await Bun.sleep(20);
    p.close(1000);
    await until(() => h.ends.length === 1);
    expect(h.ends[0]!.why).toBe("time");
    expect(() => openConversation({ model: "google/gemini-live-duplex-1", apiKey: KEY, onAudio: () => {}, onAsk: () => {} })).toThrow("isn't spoken with here");
  });
});

describe("what goes wrong", () => {
  const silent = { onAudio: () => {}, onAsk: () => {} };
  test("what a model has no place for is refused, not left out", () => {
    const open = (r: Partial<ConversationRequest>) => () => openConversation({ apiKey: KEY, ...silent, model: "fish-audio/live-3", ...r });
    expect(open({ model: "fish-audio/live-9" })).toThrow("isn't a conversation model");
    expect(open({ instructions: "Be brief." })).toThrow("it takes no instructions");
    expect(open({ language: "it" })).toThrow('not "it"');
    expect(open({ model: "openai/gpt-live-1.2", terms: ["Yuzu"] })).toThrow("it takes no terms");
    expect(open({ model: "openai/gpt-live-1.2", language: "de" })).toThrow("it takes no language");
    expect(open({ sampleRate: 4_000 })).toThrow("8 to 48 kHz");
    expect(() => openConversation({ ...silent, model: "fish-audio/live-3" })).toThrow("no key for fish-audio");
  });
  test("not ready in time, refused at the start, stopped by its signal: told once, and the key is in no message", async () => {
    let p = provider(false, () => {});
    let { h, handlers } = host();
    let c = openConversation({ model: "openai/gpt-live-1.2", baseUrl: p.url, apiKey: KEY, ...handlers, readyMs: 40 });
    await expect(c.ready).rejects.toMatchObject({ code: "timeout" });
    stop!();
    p = provider(false, (_m, say, close) => { say({ type: "error", error: { type: "invalid_request_error", code: "invalid_model", message: `no ${KEY}` } }); close(); });
    ({ h, handlers } = host());
    c = openConversation({ model: "openai/gpt-live-1.2", baseUrl: p.url, apiKey: KEY, ...handlers });
    await expect(c.ready).rejects.toMatchObject({ code: "server", message: "GPT Live 1.2 ended the conversation (invalid_model)" });
    expect([h.ends.length, h.trouble]).toEqual([1, []]);
    stop!();
    p = provider(true, (_m, say) => say({ type: "session.started" }));
    ({ h, handlers } = host());
    const by = new AbortController();
    c = openConversation({ model: "fish-audio/live-3", baseUrl: p.url, apiKey: KEY, ...handlers, signal: by.signal });
    await c.ready;
    expect(() => c.note("a fact")).toThrow("nothing it could be told without saying it");
    by.abort();
    expect(await c.finish()).toMatchObject({ why: "stopped" });
    expect(h.ends.length).toBe(1);
  });
});
