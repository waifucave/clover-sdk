// Exact canonical-id matchers, in picker order. Within each family newer versions
// precede older ones. Sibling variants have a display order, not a quality rank.
// See the rows' sources for product names and migration advice (reviewed 2027-01-01).
export type SpecialtyKind = "decision" | "image" | "voice" | "speech" | "conversation";

export interface SpecialtyFamily {
  id: string;
  displayName: string;
  vendor: string;
  readonly canonicalModelIds: readonly string[];
}

export interface SpecialtyIdentity {
  modelFamily: string;
  canonicalModelId: string;
  maker: string;
}

function family(id: string, displayName: string, vendor: string, ...canonicalModelIds: string[]): SpecialtyFamily {
  return { id, displayName, vendor, canonicalModelIds };
}

export const specialtyFamilies: Record<SpecialtyKind, readonly SpecialtyFamily[]> = {
  decision: [
    family("gpt", "GPT", "OpenAI", "gpt-6-luna"),
    family("gemini-decision", "Gemini Decision", "Google", "gemini-decision-2", "gemini-decision-1"),
    family("jev", "Jev", "TypeSafe AI", "jev-1.16.0", "jev-1.14.0"),
    family("d1", "d1", "Liquid AI", "d1.3", "d1.3-ultra", "d1.2", "d1-2b"),
    family("clef", "Clef", "Cloudflare", "clef-omni", "clef", "clef-flash"),
    family("nemotron-decision", "Nemotron 3.5 Decision", "NVIDIA", "nvidia-nemotron-3.5-decision-8b-nvfp4"),
    family("drex", "Drex", "Nace.AI", "drex-max-v2"),
    family("microsoft-decision", "Microsoft Decision", "Microsoft", "microsoft-decision-1.1"),
    family("strands-decider", "Strands Decider", "Strands Agents (AWS)",
      "strands-decider-e2b-gemma4-v2-2611", "strands-decider-e4b-gemma4-v2-2611", "strands-decider-31b-gemma4-v2-2611"),
  ],
  image: [
    family("gpt-image", "GPT Image", "OpenAI", "gpt-image-2.6-sunburst", "gpt-image-2.6-flare", "gpt-image-2.5-sunburst", "gpt-image-2.5-flare", "gpt-image-2"),
    family("nano-banana", "Nano Banana", "Google", "gemini-nano-banana-3", "gemini-nano-banana-2.1", "gemini-3.1-flash-lite-image",
      "gemini-3.1-flash-image", "gemini-3-pro-image", "gemini-2.5-flash-image"),
    family("grok-imagine", "Grok Imagine", "xAI", "grok-imagine-image-2.0", "grok-imagine-image"),
    family("flux", "FLUX", "Black Forest Labs", "flux-3.1-image", "flux-3-image", "flux-3-image-klein",
      "flux-2-max", "flux-2-pro", "flux-2-flex", "flux-2-klein-9b", "flux-2-klein-4b"),
    family("recraft", "Recraft", "Recraft", "recraftv4_1", "recraftv4_1_pro", "recraftv4_1_vector", "recraftv4_1_pro_vector", "recraftv4_1_flash_v2"),
    family("ideogram", "Ideogram", "Ideogram", "ideogram-4-6", "ideogram-4-5"),
  ],
  voice: [
    family("fish-tts", "Text to Speech", "Fish Audio", "s3-pro", "s2.1-pro", "s2-pro", "s1"),
    family("drama", "Drama", "Fish Audio", "drama-3"),
    family("grok-tts", "Grok Text to Speech", "xAI", "grok-tts"),
    family("gemini-tts", "Gemini-TTS", "Google", "gemini-3.8-flash-lite-tts", "gemini-3.8-flash-tts"),
    family("eleven-flash", "Eleven Flash", "ElevenLabs", "eleven_flash_v2_5"),
    family("eleven-multilingual", "Eleven Multilingual", "ElevenLabs", "eleven_multilingual_v2"),
    family("eleven", "Eleven", "ElevenLabs", "eleven_v4", "eleven_v4_turbo", "eleven_v3"),
    family("gpt-tts", "GPT-4o mini TTS", "OpenAI", "gpt-4o-mini-tts"),
    family("tts", "TTS", "OpenAI", "tts-1", "tts-1-hd"),
  ],
  speech: [
    family("gpt-transcribe", "GPT Transcribe", "OpenAI", "gpt-transcribe", "gpt-live-transcribe"),
    family("gemini-transcribe", "Gemini Transcribe", "Google", "gemini-transcribe-1", "gemini-transcribe-live-1"),
    family("grok-transcribe", "Grok Transcribe", "xAI", "grok-voice-transcribe-2.0"),
    family("fish-transcribe", "Transcribe", "Fish Audio", "transcribe-2-pro", "transcribe-stream-2"),
  ],
  conversation: [
    family("fish-live", "Live", "Fish Audio", "live-3"),
    family("gpt-live", "GPT Live", "OpenAI", "gpt-live-1.2", "gpt-live-1.1"),
    family("gpt-realtime", "GPT Realtime", "OpenAI", "gpt-realtime-2.1", "gpt-realtime-2.1-mini", "gpt-realtime-2"),
    family("grok-voice", "Grok Voice", "xAI", "grok-voice-3.0"),
    family("fish-realtime", "Realtime", "Fish Audio", "realtime-1-mini"),
    family("gemini-live", "Gemini Live", "Google", "gemini-live-1", "gemini-live-duplex-1", "gemini-4-live", "gemini-3.8-live"),
    family("eleven-realtime", "Eleven Realtime", "ElevenLabs", "eleven_realtime_v1_mini", "eleven_realtime_v1_max"),
    family("deepgram-voice-agent", "Deepgram Voice Agent", "Deepgram", "deepgram-voice-agent"),
    family("assemblyai-voice-agent", "AssemblyAI Voice Agent", "AssemblyAI", "assemblyai-voice-agent"),
    family("inworld-realtime", "Inworld Realtime", "Inworld", "inworld-tts-2"),
    family("nova-sonic", "Amazon Nova Sonic", "Amazon", "amazon.nova-2-5-sonic"),
    family("muse-realtime-voice", "Muse Realtime Voice", "Meta", "muse-realtime-voice-1.0"),
    family("qwen-omni", "Qwen-Omni", "Alibaba", "qwen3.8-omni-flash-realtime", "qwen3.5-omni-plus-realtime", "qwen3.5-omni-flash-realtime"),
    family("qwen-audio", "Qwen-Audio-Realtime", "Alibaba", "qwen-audio-3.1-realtime-plus", "qwen-audio-3.1-realtime-flash"),
    family("step-audio", "Step-Audio", "StepFun", "stepaudio-3-realtime", "stepaudio-2.5-realtime"),
    family("glm-realtime", "GLM-Realtime", "Zhipu AI", "glm-realtime-flash", "glm-realtime-air"),
    family("doubao-seed-realtime", "Doubao-Seed-Realtime", "ByteDance", "doubao-seed-realtime-1.0"),
    family("other", "Other", "Baidu", "qianfan-realtime-flex-v1"),
  ],
};

// These spellings are specific to their hosts. Never trim arbitrary version
// components or quantization tags, or assume two generic service ids agree.
const aliases = new Map([
  ["openrouter/typesafe/jev-1.16", "jev-1.16.0"],
  ["fish-audio/s3-pro-free", "s3-pro"],
  ["fish-audio/s2.1-pro-free", "s2.1-pro"],
  ["deepgram/voice-agent", "deepgram-voice-agent"],
  ["assemblyai/voice-agent", "assemblyai-voice-agent"],
  ["xai/tts", "grok-tts"],
]);

export function specialtyIdentity(kind: SpecialtyKind, provider: string, upstreamId: string): SpecialtyIdentity {
  const canonicalModelId = aliases.get(`${provider}/${upstreamId}`) ??
    upstreamId.toLowerCase().replace(/^(?:@cf\/cloudflare|cloudflare|openai|liquid|nvidia|nace-ai|strandsagents)\//, "");
  const match = specialtyFamilies[kind].find((f) => f.canonicalModelIds.includes(canonicalModelId));
  return { canonicalModelId, modelFamily: match?.id ?? "other", maker: match?.vendor ?? provider };
}

export function stampSpecialty<T extends { provider: string; upstreamId: string }>(kind: SpecialtyKind, rows: readonly T[]): readonly (T & SpecialtyIdentity)[] {
  return rows.map((row) => ({ ...row, ...specialtyIdentity(kind, row.provider, row.upstreamId) }));
}
