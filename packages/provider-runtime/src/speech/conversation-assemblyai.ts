// AssemblyAI's Voice Agent API (`/v1/ws`): it hears, thinks and speaks. JSON messages both ways, sound in base64, 24 kHz.
//
// The result of a tool is taken once it has said what it was saying (`reply.done`), and what comes later goes to it as the instructions of an answer
// (`reply.create`). It has no way to be told something silently, or what was said before.
import { ASK_AGENT, retell } from "./conversation-realtime.ts";
import { bearer, isText, Unreadable, word, ws, type Driver, type DriverMaker } from "./conversation-driver.ts";
import { talker } from "./conversation-talker.ts";

type Event = Record<string, any>;

export const assemblyai: DriverMaker = (_m, address, req, told): Driver => {
  const send = (type: string, more: Event = {}): void => told.send(JSON.stringify({ type, ...more }));
  let turns = 0, replying = false;
  const requests = new Map<string, string>();
  /** Results for the end of what it says now. */
  const results: { id: string; answer: string; working: boolean }[] = [];
  const give = (): void => { for (const r of results.splice(0)) send("tool.result", { call_id: r.id, result: JSON.stringify({ answer: r.answer }) }); };
  const t = talker(req, told, {
    say: (text) => send("reply.create", { instructions: text }),
    result(id, answer, working) { results.push({ id, answer, working }); if (!replying) give(); },
  });

  const handOver = (e: Event): void => {
    if (!isText(e.call_id) || t.known(e.call_id)) return;
    let args: unknown = e.arguments;
    if (typeof args === "string") try { args = JSON.parse(args); } catch { args = undefined; }
    const request = (args as Event | undefined)?.request as unknown;
    if (e.name !== ASK_AGENT.name || !isText(request) || request.trim() === "") { results.push({ id: e.call_id, answer: "There is nothing to do in that.", working: true }); if (!replying) give(); return; }
    requests.set(e.call_id, request);
    t.handOver(e.call_id, request);
  };

  const read = (e: Event): void => {
    switch (e.type) {
      case "session.ready": return told.ready();
      case "input.speech.started": t.person(true); return t.cutOff();
      case "input.speech.stopped": return t.person(false);
      case "transcript.user": case "transcript.agent": {
        if (!isText(e.text)) return;
        const who = e.type === "transcript.user" ? "person" : "voice", turn = `${who}-${++turns}`;
        t.words(who, turn, e.text);
        return t.settle(turn, e.interrupted === true);
      }
      case "reply.started": replying = true; return t.working(true);
      case "reply.audio": return isText(e.data) ? t.sound(new Uint8Array(Buffer.from(e.data, "base64"))) : undefined;
      case "tool.call": return handOver(e);
      case "reply.done": {
        replying = false;
        if (e.status === "interrupted") {
          t.cutOff();
          // Its pages have the results of an answer that was cut off thrown away. What the agent found isn't lost with it: it is told by itself.
          for (const r of results.splice(0)) if (!r.working) t.tell(retell(r.answer, requests.get(r.id)));
        } else give();
        return t.working(false);
      }
      case "session.error": return told.trouble(word(e.code));
      default: return;
    }
  };

  const pcm = { encoding: "audio/pcm" };
  return {
    url: `${ws(address)}/v1/ws`, headers: bearer(req.apiKey), bytes: false,
    first: JSON.stringify({
      type: "session.update",
      session: {
        ...(req.instructions !== undefined ? { system_prompt: req.instructions } : {}), tools: [ASK_AGENT],
        input: { format: pcm, ...(req.terms !== undefined ? { keyterms: [...req.terms] } : {}) }, output: { format: pcm, ...(req.voice !== undefined ? { voice: req.voice } : {}) },
      },
    }),
    sound: (s) => JSON.stringify({ type: "input.audio", audio: Buffer.from(s.buffer, s.byteOffset, s.byteLength).toString("base64") }),
    frame(f) {
      let e: Event;
      try { e = JSON.parse(typeof f === "string" ? f : new TextDecoder().decode(f)) as Event; } catch { throw new Unreadable(); }
      if (typeof e === "object" && e !== null) read(e);
    },
    answer: (ask) => t.answer(ask),
    note: (text) => t.note(text),
    hush: () => t.hush(),
    // Closed without it, the session stays open, and is paid for, for half a minute more.
    bye: JSON.stringify({ type: "session.end" }),
    closed: () => undefined,
    end: () => t.end(),
  };
};
