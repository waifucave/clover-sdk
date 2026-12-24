// Speech to text (2026-12-23): `transcribe` for a recording, `openTranscription` for sound as it is spoken.
export { speechModel, transcribe } from "./transcribe.ts";
export type { AudioFile, Transcription, TranscribeRequest } from "./transcribe.ts";
export { speechListenerHandlers } from "./plugin-listener.ts";
export type { SpeechHandlerContext, SpeechListenerOptions } from "./plugin-listener.ts";
export { openTranscription } from "./live.ts";
export type { LiveRequest, LiveTranscription, LiveWords } from "./live.ts";
// Text to speech (2026-12-23): `openSpeech` for a text while it is written, `speechVoices` for the voices to choose from.
export { openSpeech, speechVoices, voiceModel } from "./speak.ts";
export type { Heard, Speech, SpeechRequest, SpeechSpent, SpokenWord, Voice } from "./speak.ts";
export { speechSpeakerHandlers } from "./plugin-speaker.ts";
export type { SpeechSpeakerOptions } from "./plugin-speaker.ts";
// A live spoken conversation (2026-12-23): `openConversation`, over a model that speaks the agent's words or one that talks by itself and hands work over.
export { conversationModel, openConversation } from "./conversation.ts";
export type { Conversation, ConversationAnswer, ConversationAnswered, ConversationAsk, ConversationEnd, ConversationRequest, ConversationWords } from "./conversation.ts";
export { speechConversationHandlers } from "./plugin-conversation.ts";
export type { ConversationEvent, ConversationTalkHandlers, SpeechConversationOptions } from "./plugin-conversation.ts";
export type { SpeechSocketContext } from "./plugin-words.ts";
