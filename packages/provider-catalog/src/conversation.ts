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

/** US dollars per million tokens, for a model whose provider bills those: what an hour comes to depends on who speaks how much. */
export interface ConversationTokenPrice {
  audioIn: number;
  audioCached: number;
  audioOut: number;
  textIn: number;
  /** Absent: not stated, and what was said before is counted at the full price, so that a cost is never too low. */
  textCached?: number;
  textOut: number;
}

/** What `openConversation` can be told for a model, beside its voice. */
export type ConversationSetting = "instructions" | "history" | "eagerness" | "language" | "terms";

export interface ConversationModelDescriptor {
  /** `<provider>/<upstream id>`. */
  id: string;
  /** The provider a person connects: a `providers.json` id, except those of `CONVERSATION_ONLY_PROVIDERS`. */
  provider: string;
  upstreamId: string;
  displayName: string;
  /** Absent: the address is the account's own, and `ownAddress` says what it looks like. */
  endpoint?: string;
  ownAddress?: string;
  /** A person names it themselves where they set it up: that name is what a request says. */
  deployed?: true;
  /** `access-token`: a sign-in's short-lived token, not a key. */
  authKinds: readonly ("api-key" | "access-token")[];
  /**
   * Whose words are heard. `agent`: the host's own agent thinks and writes, and this model hears the person out and speaks what it is given, as it stands.
   * `itself`: this model talks by itself, by its own `instructions`, and hands work to the agent, whose results it retells in its own words.
   */
  words: "agent" | "itself";
  settings: readonly ConversationSetting[];
  /** By the hour the conversation is open, silence included; the agent's own work is paid beside it. In the order the prices came into force. Empty with `tokens`, and where no price in dollars is stated (`$comment` says how it is billed). */
  price: readonly VoicePrice[];
  tokens?: ConversationTokenPrice;
  /** What each text it is given costs beside its time. */
  perTextUsd?: number;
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

/** Providers that hold a conversation and have no language model here. */
export const CONVERSATION_ONLY_PROVIDERS: readonly string[] = ["fish-audio", "elevenlabs", "inworld", "deepgram", "assemblyai"];

const READ = "2026-12-23";
// Read that day from the maker's published SDK and from its pages as a web search quoted them, not from the pages opened themselves.
const SEARCHED = "2026-12-29";
// The fields added to older rows on 2026-12-29 (the longest conversation of GPT Realtime and Grok Voice) were read as `SEARCHED` says.
const voices = (list: string, language?: string): ConversationVoice[] => list.split(" ").map((v) => { const [name, id] = v.split("="); return { id: id ?? name!.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase(), name: name!, ...(language !== undefined ? { language } : {}) }; });

const OPENAI = {
  provider: "openai", endpoint: "https://api.openai.com", authKinds: ["api-key"], words: "itself", settings: ["instructions", "history", "eagerness"], receipts: false, built: true, readOn: READ,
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

// The OpenAI Realtime protocol, which three others speak as well.
const REALTIME = {
  provider: "openai", endpoint: "https://api.openai.com", authKinds: ["api-key"], words: "itself", settings: ["instructions", "history", "eagerness", "language"], receipts: false, built: true, readOn: READ,
  // An hour, by its guide.
  price: [], maxSeconds: 3_600, defaultVoice: "marin", voices: voices("Marin Cedar Alloy Ash Ballad Coral Echo Sage Shimmer Verse"),
  $comment: "Billed by tokens: a second heard is about 10, a second spoken about 20, and what was said before counts again, mostly at the cached price, with each answer. The person's words are written down by gpt-transcribe, billed beside it.",
} as const satisfies Partial<ConversationModelDescriptor>;
const REALTIME_PAGES = ["https://developers.openai.com/api/docs/guides/realtime-conversations", "https://developers.openai.com/api/reference/resources/realtime/client-events", "https://developers.openai.com/api/docs/guides/voice-latency-cost"];
const ELEVEN = {
  provider: "elevenlabs", endpoint: "https://api.elevenlabs.io", authKinds: ["api-key"], words: "itself", settings: ["instructions"], receipts: false, built: false, readOn: READ,
  // 0.08 USD a minute, and its tokens beside it, whose price stands on its price page alone.
  price: [{ usd: 4.8, per: "hour" }], voices: [], otherVoices: "any voice of the account's library",
  sources: ["https://elevenlabs.io/docs/overview/models", "https://elevenlabs.io/docs/eleven-agents/guides/openai-realtime-compatibility", "https://elevenlabs.io/pricing/api"],
  $comment: "It speaks the Realtime protocol, but only its browser way in, by a short-lived secret, is documented: its guide says connecting from a server isn't published yet, and that the models reach accounts gradually. Tokens are billed beside the hour.",
} as const satisfies Partial<ConversationModelDescriptor>;

const AZURE = {
  provider: "azure-openai", ownAddress: "https://<resource>.openai.azure.com", deployed: true, authKinds: ["api-key"], words: "itself", settings: ["instructions", "history"], receipts: false, built: true, readOn: SEARCHED,
  price: [], voices: [], otherVoices: "those of GPT Realtime, by name",
  sources: ["https://learn.microsoft.com/en-us/azure/foundry/openai/concepts/realtime-2", "https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/realtime-audio", "https://techcommunity.microsoft.com/blog/azure-ai-foundry-blog/a-new-chapter-for-realtime-ai-reasoning-translation-and-real-time-transcription/4517124"],
  $comment: "OpenAI's model under the name the account gave it. Billed by tokens, at the price for global deployments. The person's words are written down by another model of the account (`transcriber`), billed beside it and not counted here. GPT Live wasn't found among Azure's models.",
} as const satisfies Partial<ConversationModelDescriptor>;

export const CONVERSATION_MODELS: readonly ConversationModelDescriptor[] = [
  {
    id: "fish-audio/live-3", provider: "fish-audio", upstreamId: "live-3", displayName: "Fish Audio Live 3", endpoint: "https://api.fish.audio", authKinds: ["api-key"], words: "agent", settings: ["language", "terms"],
    price: [{ usd: 1, per: "hour" }], maxSeconds: 1_800, receipts: true, languages: ["en", "zh", "ja", "es", "pt", "fr", "de", "ko"],
    voices: voices("Clara=1c8ce946e6c847e6a3b32a88cce2a1e4 Nora=ea43bb2019214265a675f69fe4bcc14e Owen=a47bfeff3bc1493cb92a04c8fe4eb762 Marco=b905eff67d954eb7bbe0754e6e62b3ea Milo=f022291776c7474eb71403c454142ba6 Jonah=c2bc3b0c9c7943f3a49e5b7cdb730792 Harper=95df3b76803249da8b36795a55e9a535 Patricia=c4e84d4cd97b4153bcd78560460f1c61 Maddie=90f9c20fa030430c85ddf3b6608ed1ad Ethan=283c705d24334216964ff9ec67c6b987 Tyler=6b352181d9064977b3ec46de5cf01b39 Brianna=d50f7dccfb994c238f639be665dc325b"),
    otherVoices: "any voice of the Fish Voice Library, by its id", built: true, readOn: READ,
    sources: ["https://docs.fish.audio/features/duplex-api", "https://docs.fish.audio/api-reference/endpoint/websocket/duplex-api-converse", "https://docs.fish.audio/developer-guide/models-pricing/pricing-and-rate-limits"],
    $comment: "Billed by the second from its start to its close. It does not take the voice's echo out of the microphone's sound: the host must.",
  },
  { ...OPENAI, id: "openai/gpt-live-1.2", upstreamId: "gpt-live-1.2", displayName: "GPT Live 1.2", sources: ["https://developers.openai.com/api/docs/models/gpt-live-1.2", "https://developers.openai.com/api/docs/guides/voice-websockets?api=live", "https://developers.openai.com/api/docs/guides/live-conversations"] },
  { ...OPENAI, id: "openai/gpt-live-1.1", upstreamId: "gpt-live-1.1", displayName: "GPT Live 1.1", sources: ["https://developers.openai.com/api/docs/models/gpt-live-1.1", "https://developers.openai.com/api/docs/guides/live-conversations"] },
  { ...REALTIME, id: "openai/gpt-realtime-2.1", upstreamId: "gpt-realtime-2.1", displayName: "GPT Realtime 2.1", tokens: { audioIn: 32, audioCached: 0.4, audioOut: 64, textIn: 4, textCached: 0.4, textOut: 24 }, sources: ["https://developers.openai.com/api/docs/models/gpt-realtime-2.1", ...REALTIME_PAGES] },
  { ...REALTIME, id: "openai/gpt-realtime-2.1-mini", upstreamId: "gpt-realtime-2.1-mini", displayName: "GPT Realtime 2.1 mini", tokens: { audioIn: 10, audioCached: 0.3, audioOut: 20, textIn: 0.6, textCached: 0.06, textOut: 2.4 }, sources: ["https://developers.openai.com/api/docs/models/gpt-realtime-2.1-mini", ...REALTIME_PAGES] },
  {
    ...REALTIME, id: "openai/gpt-realtime-2", upstreamId: "gpt-realtime-2", displayName: "GPT Realtime 2", tokens: { audioIn: 32, audioCached: 0.4, audioOut: 64, textIn: 4, textCached: 0.4, textOut: 24 }, built: false, endsOn: "2027-06-01", successor: "gpt-realtime-2.1", readOn: SEARCHED,
    sources: ["https://developers.openai.com/api/docs/models/gpt-realtime-2", "https://developers.openai.com/api/docs/deprecations", ...REALTIME_PAGES], $comment: "Listed for its end, never built: its successor costs the same.",
  },
  {
    id: "xai/grok-voice-3.0", provider: "xai", upstreamId: "grok-voice-3.0", displayName: "Grok Voice 3.0", endpoint: "https://api.grok.com", authKinds: ["api-key"], words: "itself", settings: ["instructions", "history", "language", "terms"],
    // 0.08 USD a minute.
    price: [{ usd: 4.8, per: "hour" }], perTextUsd: 0.004, maxSeconds: 7_200, receipts: false, built: true, readOn: READ,
    languages: ["en", "ar", "bn", "zh", "fr", "de", "hi", "id", "it", "ja", "ko", "pt", "ru", "es", "tr", "vi"], defaultVoice: "eve", voices: voices("Eve"), otherVoices: "any voice of xAI's text to speech, by its id (speechVoices), or a custom one",
    sources: ["https://docs.x.ai/developers/model-capabilities/audio/speech-to-speech", "https://docs.x.ai/developers/rest-api-reference/inference/voice", "https://docs.x.ai/developers/pricing", "https://docs.x.ai/developers/models/speech-to-speech"],
    $comment: "It finds the person's language itself; `language` helps it write their words down (Spanish and Portuguese with their region). What counts as a text input isn't defined: each message given to it is counted as one.",
  },
  {
    id: "fish-audio/realtime-1-mini", provider: "fish-audio", upstreamId: "realtime-1-mini", displayName: "Fish Audio Realtime 1 mini", endpoint: "https://api.fish.audio", authKinds: ["api-key"], words: "itself", settings: ["instructions", "history", "eagerness", "language"],
    price: [{ usd: 1.2, per: "hour" }], receipts: false, built: true, readOn: READ, defaultVoice: "2321552f1b0d4120b89e59a108bfa9d7", voices: voices("Reese=2321552f1b0d4120b89e59a108bfa9d7", "en"), otherVoices: "any voice of the Fish Voice Library, by its id",
    sources: ["https://docs.fish.audio/features/fish-realtime", "https://docs.fish.audio/developer-guide/models-pricing/pricing-and-rate-limits"],
    $comment: "Tried by its maker on English calls only. Billed by the second, silence included.",
  },
  {
    id: "google/gemini-live-1", provider: "google", upstreamId: "gemini-live-1", displayName: "Gemini Live 1", endpoint: "https://generativelanguage.googleapis.com", authKinds: ["api-key"], words: "itself", settings: ["instructions", "history", "language"],
    price: [], tokens: { audioIn: 3, audioCached: 0.15, audioOut: 12, textIn: 0.75, textCached: 0.0375, textOut: 4.5 }, receipts: false, built: true, readOn: READ,
    defaultVoice: "Fola", voices: voices("Fola=Fola"), otherVoices: "any of its over 2,000 preset voices, by name",
    sources: ["https://aistudio.google.com/docs/models/gemini-live-1", "https://aistudio.google.com/docs/live-api/live-interactions"],
    $comment: "Over 70 languages, which its page doesn't list. Billed by tokens: a minute heard comes to about 0.005 USD, a minute spoken to 0.018. A connection lasts an hour at most, and less when Google's server restarts.",
  },
  {
    id: "google/gemini-live-duplex-1", provider: "google", upstreamId: "gemini-live-duplex-1", displayName: "Gemini Live Duplex 1", endpoint: "https://generativelanguage.googleapis.com", authKinds: ["api-key"], words: "itself", settings: ["instructions", "history", "language"],
    // 0.09 USD a minute, and its thinking's tokens beside it.
    price: [{ usd: 5.4, per: "hour" }], receipts: false, built: false, readOn: READ, defaultVoice: "Fola", voices: voices("Fola=Fola", "en"),
    sources: ["https://aistudio.google.com/docs/models/gemini-live-duplex-1", "https://aistudio.google.com/docs/live-api/duplex"],
    $comment: "Both speak at once, made for English. It takes no text during a conversation, and a tool's answer has to come within about 20 seconds, so the answer to work that takes longer has no way back to it; nor has anything the agent says by itself.",
  },
  { ...ELEVEN, id: "elevenlabs/eleven_realtime_v1_mini", upstreamId: "eleven_realtime_v1_mini", displayName: "Eleven Realtime v1 Mini" },
  { ...ELEVEN, id: "elevenlabs/eleven_realtime_v1_max", upstreamId: "eleven_realtime_v1_max", displayName: "Eleven Realtime v1 Max" },
  { ...AZURE, id: "azure-openai/gpt-realtime-2.1", upstreamId: "gpt-realtime-2.1", displayName: "GPT Realtime 2.1 on Azure", tokens: { audioIn: 32, audioCached: 0.4, audioOut: 64, textIn: 4, textOut: 24 } },
  { ...AZURE, id: "azure-openai/gpt-realtime-2.1-mini", upstreamId: "gpt-realtime-2.1-mini", displayName: "GPT Realtime 2.1 mini on Azure", tokens: { audioIn: 10, audioCached: 0.3, audioOut: 20, textIn: 0.6, textOut: 2.4 } },
  {
    id: "vertex/gemini-3.8-live", provider: "vertex", upstreamId: "gemini-3.8-live", displayName: "Gemini 3.8 Live on Google Cloud", ownAddress: "https://aiplatform.googleapis.com/v1/projects/<project>/locations/global", authKinds: ["access-token"], words: "itself", settings: ["instructions", "history"],
    price: [], maxSeconds: 600, receipts: false, built: true, readOn: SEARCHED, voices: voices("Aoede=Aoede Puck=Puck"), otherVoices: "its other preset voices, by name",
    sources: ["https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/gemini/3-8-live", "https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/guides/gemini-3-8-live", "https://docs.cloud.google.com/gemini-enterprise-agent-platform/reference/models/live-api", "https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/live-api/start-manage-session", "https://cloud.google.com/gemini-enterprise-agent-platform/generative-ai/pricing"],
    $comment: "What Google Cloud recommends for a conversation: Gemini Live 1 wasn't found there. A connection lasts about ten minutes and says a minute before that it ends. Billed by tokens; the price found is the one outside the global location (a million: words in 0.75 USD, sound in 3, words out 4.5, sound out 12), so what a conversation costs isn't reckoned here.",
  },
  {
    id: "deepgram/voice-agent", provider: "deepgram", upstreamId: "voice-agent", displayName: "Deepgram Voice Agent", endpoint: "https://agent.deepgram.com", authKinds: ["api-key"], words: "itself", settings: ["instructions", "history"],
    // 0.075 USD a minute.
    price: [{ usd: 4.5, per: "hour" }], receipts: false, built: true, readOn: SEARCHED, languages: ["en"], defaultVoice: "flux-kit-en", voices: voices("Kit=flux-kit-en Thalia=aura-2-thalia-en", "en"), otherVoices: "any English voice of Deepgram's Flux and Aura-2, by its model name",
    sources: ["https://developers.deepgram.com/docs/voice-agent-settings", "https://developers.deepgram.com/docs/voice-agent-outputs", "https://developers.deepgram.com/docs/voice-agent-function-call-request", "https://developers.deepgram.com/docs/voice-agent-inject-user-message", "https://developers.deepgram.com/docs/voice-agent-llm-models", "https://deepgram.com/pricing"],
    $comment: "Not one model but three, billed together by the minute it is open: what hears (flux-general-en), what thinks (OpenAI's gpt-5.4-mini, one of those its standard price holds for) and what speaks. It has others for other languages, which aren't set up here.",
  },
  {
    id: "assemblyai/voice-agent", provider: "assemblyai", upstreamId: "voice-agent", displayName: "AssemblyAI Voice Agent", endpoint: "https://agents.assemblyai.com", authKinds: ["api-key"], words: "itself", settings: ["instructions", "terms"],
    price: [{ usd: 4.5, per: "hour" }], receipts: false, built: true, readOn: SEARCHED, languages: ["en", "it", "es", "de", "pt", "fr"],
    voices: [...voices("Alba Eve George Jane Jean Mary Michael Anna Charles Paul Vera", "en"), ...voices("Lola", "es"), ...voices("Estelle", "fr")],
    sources: ["https://www.assemblyai.com/docs/voice-agents/voice-agent-api/session-configuration", "https://www.assemblyai.com/docs/voice-agents/voice-agent-api/audio-format", "https://www.assemblyai.com/docs/voice-agents/voice-agent-api/voices", "https://www.assemblyai.com/changelog", "https://www.assemblyai.com/blog/raw-websocket-voice-agent-voice-agent-api", "https://www.assemblyai.com/pricing"],
    $comment: "Everything it does is in its one price. It takes no history. How its messages look is from its maker's guides and change log: its reference of them wasn't found by the search.",
  },
  {
    id: "inworld/inworld-tts-2", provider: "inworld", upstreamId: "inworld-tts-2", displayName: "Inworld Realtime (TTS-2)", endpoint: "https://api.inworld.ai", authKinds: ["api-key"], words: "itself", settings: ["instructions", "history", "eagerness"],
    price: [], receipts: false, built: true, readOn: SEARCHED, voices: [], otherVoices: "any voice of the account, by its id",
    sources: ["https://docs.inworld.ai/realtime/connect/websocket", "https://docs.inworld.ai/api-reference/realtimeAPI/realtime/realtime-websocket", "https://docs.inworld.ai/realtime/usage/using-realtime-models", "https://docs.inworld.ai/realtime/usage/tool-calling", "https://docs.inworld.ai/portal/billing"],
    $comment: "The voice of a chain whose language model Inworld picks, and may change. It has no price by the hour: hearing, thinking and speaking are each billed at the plan's own rate, so what a conversation costs isn't reckoned here. Speech that was cut off is billed too.",
  },
  {
    id: "google/gemini-4-live", provider: "google", upstreamId: "gemini-4-live", displayName: "Gemini 4 Live", endpoint: "https://generativelanguage.googleapis.com", authKinds: ["api-key"], words: "itself", settings: ["instructions", "history"],
    price: [], receipts: false, built: false, readOn: SEARCHED, voices: [], otherVoices: "any of its over 2,000 preset voices, by name", successor: "gemini-live-1",
    sources: ["https://aistudio.google.com/docs/models/gemini-4-live", "https://aistudio.google.com/docs/deprecations"], $comment: "Google recommends Gemini Live 1 in its place, at the same price, and names no day it ends.",
  },
  {
    id: "bedrock/amazon.nova-2-5-sonic", provider: "bedrock", upstreamId: "amazon.nova-2-5-sonic", displayName: "Amazon Nova 2.5 Sonic", ownAddress: "https://bedrock-runtime.<region>.amazonaws.com", authKinds: ["api-key"], words: "itself", settings: ["instructions"],
    price: [], maxSeconds: 480, receipts: false, built: false, readOn: SEARCHED, voices: [],
    sources: ["https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-nova-2-5-sonic.html", "https://docs.aws.amazon.com/nova/latest/userguide/speech-bidirection.html", "https://aws.amazon.com/blogs/machine-learning/build-conversational-voice-agents-on-webrtc-with-amazon-ivs/"],
    $comment: "Its only way in is a stream both ways within one HTTP/2 request, in Amazon's own framing. A host's keyed connection holds a socket or sends a request and reads its answer: it has no such stream. Billed by tokens, whose price stands on Amazon's price page alone.",
  },
  {
    id: "meta/muse-realtime-voice-1.0", provider: "meta", upstreamId: "muse-realtime-voice-1.0", displayName: "Muse Realtime Voice 1.0", endpoint: "https://api.meta.ai", authKinds: ["api-key"], words: "itself", settings: ["instructions"],
    // 0.02 USD a minute.
    price: [{ usd: 1.2, per: "hour" }], maxSeconds: 3_600, receipts: false, built: false, readOn: SEARCHED, voices: [],
    sources: ["https://dev.meta.ai/docs/muse-realtime-voice", "https://dev.meta.ai/docs/pricing-rate-limits"],
    $comment: "It takes its key in the first message, not in a header, so the key can't stay with a host that puts it there.",
  },
];

export const conversationModelsOf = (provider: string): ConversationModelDescriptor[] => CONVERSATION_MODELS.filter((m) => m.provider === provider);
/** US dollars an hour on that day; none for a model billed by its `tokens`. */
export const conversationPriceAt = (m: Pick<ConversationModelDescriptor, "price">, at: Date): number | undefined => (m.price.length === 0 ? undefined : voicePriceAt(m.price, at).usd);
