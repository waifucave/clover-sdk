# Decision, image and audio model families

Use the package root exports. For example, a decision picker can list families and show the routes for Jev.

```ts
import { specialtyFamiliesOf, specialtyModelsOfFamily, specialtyAlternatives } from "@waifucave/clover-provider-catalog";

const families = specialtyFamiliesOf("decision");
const rows = specialtyModelsOfFamily("decision", "jev");
const alternatives = rows[0] ? specialtyAlternatives("decision", rows[0]) : [];
```

Show the family's `displayName` and `vendor`. Group rows by `canonicalModelId` and let the person pick a provider and pricing tier.
Keep the selected row's `id` for routing. Apply existing availability, retirement and account filters to each route.
Versions are newest first where known. Sibling variants have a stable order. Follow `successor` for migration advice,
including OpenAI's move from text to speech to a conversation model. Live transcription stays under `row.live` with its own identity.

## Inventory on 2027-01-01

Counts cover distinct top-level models and provider rows. The four live transcription entries add three more identities.
Links give maker wording alongside the sources on each row. A star marks a product label used without a separate family name.
Baidu's documentation did not establish the family for the listed Flex model.

| Kind | Family | Maker | Models | Rows |
|---|---|---|---:|---:|
| Decision | [GPT](https://developers.openai.com/api/docs/models/all) | OpenAI | 1 | 2 |
| Decision | [Gemini Decision](https://aistudio.google.com/models/decision-2) | Google | 2 | 3 |
| Decision | [Jev](https://typesafe.ai/blog/introducing-system-one-models-and-jev) | TypeSafe AI | 2 | 3 |
| Decision | [d1](https://docs.liquid.ai/deployment/on-device/mlx) | Liquid AI | 4 | 5 |
| Decision | [Clef](https://developers.cloudflare.com/workers-ai/models/clef/) | Cloudflare | 3 | 5 |
| Decision | [Nemotron 3.5 Decision](https://developer.nvidia.com/blog/nvidia-nemotron-3-5-decision-brings-fast-accurate-decisions-to-ai-agents)* | NVIDIA | 1 | 1 |
| Decision | [Drex](https://console.nace.ai/docs/drex/guides/drex-max) | Nace.AI | 1 | 1 |
| Decision | [Microsoft Decision](https://learn.microsoft.com/en-us/azure/foundry/foundry-models/how-to/use-foundry-models-microsoft-decision)* | Microsoft | 1 | 1 |
| Decision | [Strands Decider](https://strandsagents.com/docs/labs/strands-decider/introduction/)* | Strands Agents (AWS) | 3 | 3 |
| Image | [GPT Image](https://developers.openai.com/api/docs/guides/image-prompting?model=gpt-image-2.6) | OpenAI | 5 | 7 |
| Image | [Nano Banana](https://deepmind.google/models/nano-banana/flash-lite/) | Google | 6 | 6 |
| Image | [Grok Imagine](https://docs.grok.com/developers/model-capabilities/imagine) | xAI | 2 | 2 |
| Image | [FLUX](https://help.bfl.ai/articles/7655484417-what-flux-models-are-available) | Black Forest Labs | 8 | 8 |
| Image | [Recraft](https://www.recraft.ai/ai-models/recraft) | Recraft | 5 | 5 |
| Image | [Ideogram](https://developer.ideogram.ai/ideogram-api/models) | Ideogram | 2 | 2 |
| Voice | [Text to Speech](https://docs.fish.audio/features/text-to-speech)* | Fish Audio | 4 | 6 |
| Voice | [Drama](https://docs.fish.audio/overview/capabilities)* | Fish Audio | 1 | 1 |
| Voice | [Grok Text to Speech](https://docs.x.ai/developers/model-capabilities/audio/text-to-speech)* | xAI | 1 | 1 |
| Voice | [Gemini-TTS](https://docs.cloud.google.com/text-to-speech/docs/gemini-tts) | Google | 2 | 2 |
| Voice | [Eleven Flash](https://elevenlabs.io/text-to-speech-api) | ElevenLabs | 1 | 1 |
| Voice | [Eleven Multilingual](https://elevenlabs.io/text-to-speech-api) | ElevenLabs | 1 | 1 |
| Voice | [Eleven](https://elevenlabs.io/blog/eleven-v4) | ElevenLabs | 3 | 3 |
| Voice | [GPT-4o mini TTS](https://developers.openai.com/api/docs/guides/text-to-speech)* | OpenAI | 1 | 1 |
| Voice | [TTS](https://developers.openai.com/api/docs/guides/text-to-speech) | OpenAI | 2 | 2 |
| Speech | [GPT Transcribe](https://developers.openai.com/api/docs/models/gpt-transcribe) | OpenAI | 1 | 2 |
| Speech | [Gemini Transcribe](https://aistudio.google.com/models/transcribe) | Google | 1 | 1 |
| Speech | [Grok Transcribe](https://docs.grok.com/developers/models/speech-to-text)* | xAI | 1 | 1 |
| Speech | [Transcribe](https://docs.fish.audio/overview/capabilities)* | Fish Audio | 1 | 1 |
| Conversation | [Live](https://docs.fish.audio/overview/capabilities)* | Fish Audio | 1 | 1 |
| Conversation | [GPT Live](https://developers.openai.com/api/docs/guides/live-partner-integrations) | OpenAI | 2 | 2 |
| Conversation | [GPT Realtime](https://developers.openai.com/api/docs/models/all) | OpenAI | 3 | 5 |
| Conversation | [Grok Voice](https://docs.grok.com/developers/release-notes) | xAI | 1 | 1 |
| Conversation | [Realtime](https://docs.fish.audio/overview/capabilities)* | Fish Audio | 1 | 1 |
| Conversation | [Gemini Live](https://deepmind.google/models/model-cards/gemini-live-1/) | Google | 4 | 4 |
| Conversation | [Eleven Realtime](https://elevenlabs.io/blog/realtime)* | ElevenLabs | 2 | 2 |
| Conversation | [Deepgram Voice Agent](https://developers.deepgram.com/docs/voice-agent-settings)* | Deepgram | 1 | 1 |
| Conversation | [AssemblyAI Voice Agent](https://www.assemblyai.com/docs/voice-agents/voice-agent-api/session-configuration)* | AssemblyAI | 1 | 1 |
| Conversation | [Inworld Realtime](https://docs.inworld.ai/models)* | Inworld | 1 | 1 |
| Conversation | [Amazon Nova Sonic](https://aws.amazon.com/about-aws/whats-new/2025/04/amazon-nova-sonic-speech-to-speech-conversations-bedrock/) | Amazon | 1 | 1 |
| Conversation | [Muse Realtime Voice](https://dev.meta.ai/docs/muse-realtime-voice)* | Meta | 1 | 1 |
| Conversation | [Qwen-Omni](https://www.alibabacloud.com/help/en/model-studio/qwen-omni) | Alibaba | 3 | 3 |
| Conversation | [Qwen-Audio-Realtime](https://www.alibabacloud.com/help/en/model-studio/qwen-audio-realtime-user-guides) | Alibaba | 2 | 2 |
| Conversation | [Step-Audio](https://static.stepfun.com/blog/stepaudio3/realtime/) | StepFun | 2 | 2 |
| Conversation | [GLM-Realtime](https://docs.bigmodel.cn/cn/guide/models/sound-and-video/glm-realtime) | Zhipu AI | 2 | 2 |
| Conversation | [Doubao-Seed-Realtime](https://docs.volcengine.com/docs/doubao-voice/seedrealtime?lang=en) | ByteDance | 1 | 1 |
| Conversation | [Other](https://cloud.baidu.com/doc/qianfan-api/s/Qmwbqlko2) | Baidu | 1 | 1 |
