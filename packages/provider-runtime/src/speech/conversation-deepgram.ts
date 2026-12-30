// Deepgram's Voice Agent (`/v1/agent/converse`): it hears, has a language model of its own choice think, and speaks. JSON messages both ways, sound as bytes.
//
// It speaks first (`Welcome`), and is told its settings then. A text it is given is a turn it answers, as with Google's, so a note waits for the next one.
import { ASK_AGENT } from "./conversation-realtime.ts";
import { CONVERSATION_RATE, isText, Unreadable, word, ws, type Driver, type DriverMaker } from "./conversation-driver.ts";
import { talker } from "./conversation-talker.ts";

/** Of its lists: what hears, what thinks (of its standard price) and what speaks unless a voice is named. */
const HEARS = { type: "deepgram", model: "flux-general-en", version: "v2" }, THINKS = { type: "open_ai", model: "gpt-5.4-mini" };
type Event = Record<string, any>;

export const deepgram: DriverMaker = (m, address, req, told): Driver => {
  const send = (type: string, more: Event = {}): void => told.send(JSON.stringify({ type, ...more }));
  const pcm = { encoding: "linear16", sample_rate: CONVERSATION_RATE };
  let turns = 0;
  /** What it was given to answer comes back as if the person had said it. */
  const given = new Set<string>();
  const t = talker(req, told, {
    say(text) { given.add(text); send("InjectUserMessage", { content: text }); },
    result: (id, answer) => send("FunctionCallResponse", { id, name: ASK_AGENT.name, content: answer }),
  });
  const voice = req.voice ?? m.defaultVoice!;
  const history = (req.history ?? []).filter((h) => h.text.trim() !== "").map((h) => ({ type: "History", role: h.who === "person" ? "user" : "assistant", content: h.text }));
  const settings = JSON.stringify({
    type: "Settings", audio: { input: pcm, output: { ...pcm, container: "none" } },
    agent: {
      ...(history.length > 0 ? { context: { messages: history } } : {}),
      listen: { provider: HEARS },
      think: { provider: THINKS, ...(req.instructions !== undefined ? { prompt: req.instructions } : {}), functions: [{ name: ASK_AGENT.name, description: ASK_AGENT.description, parameters: ASK_AGENT.parameters }] },
      speak: { provider: { type: "deepgram", model: voice, version: voice.startsWith("flux-") ? "v2" : "v1" } },
    },
  });

  const handOver = (f: Event): void => {
    // One of the server's own isn't answered here.
    if (!isText(f.id) || f.client_side === false || t.known(f.id)) return;
    let request: unknown;
    try { request = (typeof f.arguments === "string" ? JSON.parse(f.arguments) as Event : f.arguments as Event)?.request; } catch { /* said below */ }
    if (f.name !== ASK_AGENT.name || !isText(request) || request.trim() === "") return send("FunctionCallResponse", { id: f.id, name: String(f.name), content: "There is nothing to do in that." });
    t.handOver(f.id, request);
  };

  const read = (e: Event): void => {
    switch (e.type) {
      case "Welcome": return told.now(settings);
      case "SettingsApplied": return told.ready();
      case "UserStartedSpeaking": t.person(true); return t.cutOff();
      case "AgentThinking": case "AgentStartedSpeaking": return t.working(true);
      case "AgentAudioDone": return t.working(false);
      case "ConversationText": {
        if (!isText(e.content) || (e.role === "user" && given.delete(e.content))) return;
        const who = e.role === "user" ? "person" : "voice", turn = `${who}-${++turns}`;
        if (who === "person") t.person(false);
        // Each comes whole.
        t.words(who, turn, e.content);
        return t.settle(turn);
      }
      case "FunctionCallRequest": for (const f of Array.isArray(e.functions) ? e.functions as Event[] : []) handOver(f); return;
      case "Error": return told.trouble(word(e.code), true);
      case "Warning": return told.trouble(word(e.code));
      default: return;
    }
  };

  return {
    url: `${ws(address)}/v1/agent/converse`, headers: req.apiKey === undefined ? {} : { authorization: `Token ${req.apiKey}` }, bytes: true,
    sound: (s) => s.slice(),
    frame(f) {
      if (typeof f !== "string") return t.sound(f);
      let e: Event;
      try { e = JSON.parse(f) as Event; } catch { throw new Unreadable(); }
      if (typeof e === "object" && e !== null) read(e);
    },
    answer: (ask) => t.answer(ask),
    note: (text) => t.note(text),
    hush: () => t.hush(),
    closed: () => undefined,
    end: () => t.end(),
  };
};
