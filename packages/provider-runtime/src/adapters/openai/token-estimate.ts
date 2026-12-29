// A prompt's size in tokens, estimated before it is sent, where a server's window is the limit. Leaning high: a
// prompt taken for smaller than it is gets cut or refused by the server.

/** A picture is charged by the model's own tiles, never by its bytes. */
const PICTURE_TOKENS = 1000;

/**
 * Three bytes of UTF-8 a token (generous for English, about a token a character for Japanese), and a token for every
 * digit: several tokenizers split a number digit by digit.
 */
export function estimatePromptTokens(prompt: unknown): number {
  let pictures = 0;
  const text = JSON.stringify(prompt, (_key, value: unknown) => {
    const picture = typeof value === "string" ? /^data:[^,]*;base64,/.test(value) : (value as { type?: unknown } | null)?.type === "image";
    if (picture) pictures++;
    return picture ? "" : value;
  });
  const digits = text.match(/[0-9]/g)?.length ?? 0;
  return digits + Math.ceil((new TextEncoder().encode(text).length - digits) / 3) + pictures * PICTURE_TOKENS;
}
