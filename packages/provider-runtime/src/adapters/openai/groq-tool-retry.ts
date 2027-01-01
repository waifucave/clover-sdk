// Groq answers `tool_use_failed` when the model wrote a tool call it could not read. "When a model fails to generate a
// valid tool call object, Groq API returns a 400 error", and its page advises another try with the temperature
// adjusted (https://console.groq.com/docs/tool-use/local-tool-calling). One more, lower, and only while nothing of the
// answer has reached the host: what was shown is never generated a second time.

import type { ProviderEvent } from "../../types.ts";

const SOBER = { temperature: 0.2 };
/** Events that carry nothing of the answer. */
const NOTHING_SHOWN = new Set<ProviderEvent["type"]>(["request_sent", "retry", "usage", "message_start"]);

const sentence = (twice: boolean): string => `The model wrote a tool call that Groq could not read${twice ? ", twice" : ""}. Send the message again, or switch to another model.`;

export async function* groqToolRetry(send: (body?: Record<string, unknown>) => AsyncIterable<ProviderEvent>): AsyncIterable<ProviderEvent> {
  for (let attempt = 1; ; attempt++) {
    // Held back until something follows it, so a second try never announces a second message.
    let started: ProviderEvent | undefined;
    let shown = false;
    let again = false;
    for await (const event of send(attempt === 1 ? undefined : SOBER)) {
      if (!shown && event.type === "message_start") {
        started = event;
        continue;
      }
      const unreadable = event.type === "error" && event.error.providerCode === "tool_use_failed";
      if (unreadable && attempt === 1 && !shown) {
        again = true;
        break;
      }
      if (started !== undefined) {
        yield started;
        started = undefined;
      }
      if (!NOTHING_SHOWN.has(event.type)) shown = true;
      yield unreadable ? { type: "error", error: { ...(event as Extract<ProviderEvent, { type: "error" }>).error, message: sentence(attempt > 1), retryable: false } } : event;
    }
    if (!again) {
      if (started !== undefined) yield started;
      return;
    }
    yield { type: "retry", attempt: 1, maxRetries: 1, retryDelayMs: 0, errorStatus: 400, error: "invalid_request" };
  }
}
