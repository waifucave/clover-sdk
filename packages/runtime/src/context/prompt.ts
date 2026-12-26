import type { ProviderMessage } from "../engine.ts";

/** A cut or effort change may precede a prompt, never a result. Imported sessions
 * can put results AND ordinary text on the same user entry. Attachments, including
 * tool lists, are part of the surrounding turn. */
export function isPrompt(message: ProviderMessage): boolean {
  return message.role === "user" && message.meta === undefined && message.isMeta !== true &&
    !(Array.isArray(message.content) && message.content.some((block) => block.type === "tool_result"));
}
