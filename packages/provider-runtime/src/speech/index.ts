// Speech to text (2026-12-23): `transcribe` for a recording, `openTranscription` for sound as it is spoken.
export { speechModel, transcribe } from "./transcribe.ts";
export type { AudioFile, Transcription, TranscribeRequest } from "./transcribe.ts";
export { speechListenerHandlers } from "./plugin-listener.ts";
export type { SpeechHandlerContext, SpeechListenerOptions } from "./plugin-listener.ts";
export { openTranscription } from "./live.ts";
export type { LiveRequest, LiveTranscription, LiveWords } from "./live.ts";
