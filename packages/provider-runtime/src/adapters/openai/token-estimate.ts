// A prompt's size in tokens, estimated before it is sent, where a host's window holds the prompt and the answer together
// and the limit named for the answer has to fit beside it. Leaning high: a prompt taken for smaller than it is is refused.

/** A picture is charged by the model's own tiles, never by its bytes. */
const PICTURE_TOKENS = 1000;

/** Text that is no prose: base64, hashes, keys. A run this long without a space is taken for it. */
const ENCODED_RUN = /[A-Za-z0-9+/=_-]{40,}/g;
const TOKENS_PER_ENCODED_CHARACTER = 0.75;

const digitsIn = (text: string): number => text.match(/[0-9]/g)?.length ?? 0;

/**
 * Three bytes of UTF-8 a token (generous for English, about a token a character for Japanese), a token for every
 * digit (several tokenizers split a number digit by digit, https://arxiv.org/abs/2402.14903), and three tokens in
 * four characters of encoded data.
 */
export function estimatePromptTokens(prompt: unknown): number {
  let pictures = 0;
  const text = JSON.stringify(prompt, (_key, value: unknown) => {
    const picture = typeof value === "string" ? /^data:[^,]*;base64,/.test(value) : (value as { type?: unknown } | null)?.type === "image";
    if (picture) pictures++;
    return picture ? "" : value;
  });
  let encoded = 0;
  const prose = text.replace(ENCODED_RUN, (run) => {
    encoded += Math.max(Math.ceil(run.length * TOKENS_PER_ENCODED_CHARACTER), digitsIn(run) + Math.ceil((run.length - digitsIn(run)) / 3));
    return "";
  });
  const digits = digitsIn(prose);
  return encoded + digits + Math.ceil((new TextEncoder().encode(prose).length - digits) / 3) + pictures * PICTURE_TOKENS;
}
