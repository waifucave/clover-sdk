// Live spoken conversations: which providers hold one, what each does itself, and its price. The sister of `voice.ts` (a text spoken) and `speech.ts` (speech
// written down): a list of its own beside the language models', whose rows never reach a session's model picker.
//
// Every fact is from the provider's own pages (`sources`), read on `readOn`. What a provider doesn't state is left out here, never guessed. A row says that the
// provider documents it; no row has been run against a real account by this repository unless its `$comment` says so.
import { voicePriceAt, type VoicePrice } from "./voice.ts";

export interface ConversationVoice {
  id: string;
  name: string;
  language?: string;
}

export interface ConversationModelDescriptor {
  /** `<provider>/<upstream id>`. */
  id: string;
  /** The provider a person connects: a `providers.json` id, except `fish-audio`, which has no language model and so no row there. */
  provider: string;
  upstreamId: string;
  displayName: string;
  endpoint: string;
  authKinds: readonly "api-key"[];
  /**
   * Whose words are heard. `agent`: the host's own agent thinks and writes, and this model hears the person out and speaks what it is given, as it stands.
   * `itself`: this model talks by itself, by its own `instructions`, and hands work to the agent, whose results it retells in its own words.
   */
  words: "agent" | "itself";
  /** By the hour the conversation is open, silence included; the agent's own work is paid beside it. In the order the prices came into force. */
  price: readonly VoicePrice[];
  /** The longest one conversation may last, where the provider states it: another can be opened then. */
  maxSeconds?: number;
  /** Whether it says how much of each answer was heard. */
  receipts: boolean;
  /** The languages it speaks, where it lists them; the person may speak others. */
  languages?: readonly string[];
  /** Absent: the provider picks one itself. */
  defaultVoice?: string;
  /** Those its pages name for this use. It takes others too (`otherVoices` says which). */
  voices: readonly ConversationVoice[];
  otherVoices?: string;
  built: boolean;
  /** The first day it is no longer served, as the provider announced it (ISO date, UTC). */
  endsOn?: string;
  successor?: string;
  sources: readonly string[];
  readOn: string;
  $comment?: string;
}

const READ = "2026-12-23";
const voices = (list: string, language?: string): ConversationVoice[] => list.split(" ").map((v) => { const [name, id] = v.split("="); return { id: id ?? name!.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase(), name: name!, ...(language !== undefined ? { language } : {}) }; });

const OPENAI = {
  provider: "openai", endpoint: "https://api.openai.com", authKinds: ["api-key"], words: "itself", receipts: false, built: true, readOn: READ,
  // 0.05 USD a minute.
  price: [{ usd: 3, per: "hour" }],
  defaultVoice: "marin",
  voices: [
    ...voices("Marin"),
    ...voices("Pearl Quartz Ripple Halo Vesper Aabha Willow Stone Gleam Meridian Beacon Delta Cinder", "en"), ...voices("Yomna Nader", "ar"), ...voices("Bossa Tempo", "pt"),
    ...voices("Calandria Compás Hornero Luciérnaga Destello Senda Lino", "es"), ...voices("Nuri Juni Flitz", "de"), ...voices("Brise Sillage", "fr"), ...voices("Nira", "hi"),
    ...voices("Harema Shida", "ja"), ...voices("Noeul Sandeul", "ko"), ...voices("Bailin Tanyang", "zh"), ...voices("Yaz Orkun", "tr"),
  ],
  otherVoices: "a custom voice of the account",
} as const satisfies Partial<ConversationModelDescriptor>;

export const CONVERSATION_MODELS: readonly ConversationModelDescriptor[] = [
  {
    id: "fish-audio/live-3", provider: "fish-audio", upstreamId: "live-3", displayName: "Fish Audio Live 3", endpoint: "https://api.fish.audio", authKinds: ["api-key"], words: "agent",
    price: [{ usd: 1, per: "hour" }], maxSeconds: 1_800, receipts: true, languages: ["en", "zh", "ja", "es", "pt", "fr", "de", "ko"],
    voices: voices("Clara=1c8ce946e6c847e6a3b32a88cce2a1e4 Nora=ea43bb2019214265a675f69fe4bcc14e Owen=a47bfeff3bc1493cb92a04c8fe4eb762 Marco=b905eff67d954eb7bbe0754e6e62b3ea Milo=f022291776c7474eb71403c454142ba6 Jonah=c2bc3b0c9c7943f3a49e5b7cdb730792 Harper=95df3b76803249da8b36795a55e9a535 Patricia=c4e84d4cd97b4153bcd78560460f1c61 Maddie=90f9c20fa030430c85ddf3b6608ed1ad Ethan=283c705d24334216964ff9ec67c6b987 Tyler=6b352181d9064977b3ec46de5cf01b39 Brianna=d50f7dccfb994c238f639be665dc325b"),
    otherVoices: "any voice of the Fish Voice Library, by its id", built: true, readOn: READ,
    sources: ["https://docs.fish.audio/features/duplex-api", "https://docs.fish.audio/api-reference/endpoint/websocket/duplex-api-converse", "https://docs.fish.audio/developer-guide/models-pricing/pricing-and-rate-limits"],
    $comment: "Billed by the second from its start to its close. It does not take the voice's echo out of the microphone's sound: the host must.",
  },
  { ...OPENAI, id: "openai/gpt-live-1.2", upstreamId: "gpt-live-1.2", displayName: "GPT Live 1.2", sources: ["https://developers.openai.com/api/docs/models/gpt-live-1.2", "https://developers.openai.com/api/docs/guides/voice-websockets?api=live", "https://developers.openai.com/api/docs/guides/live-conversations"] },
  { ...OPENAI, id: "openai/gpt-live-1.1", upstreamId: "gpt-live-1.1", displayName: "GPT Live 1.1", sources: ["https://developers.openai.com/api/docs/models/gpt-live-1.1", "https://developers.openai.com/api/docs/guides/live-conversations"] },
];

export const conversationModelsOf = (provider: string): ConversationModelDescriptor[] => CONVERSATION_MODELS.filter((m) => m.provider === provider);
/** US dollars an hour on that day. */
export const conversationPriceAt = (m: Pick<ConversationModelDescriptor, "price">, at: Date): number => voicePriceAt(m.price, at).usd;
