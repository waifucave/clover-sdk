// A prompt's size in tokens, estimated before it is sent, where a host's window holds the prompt and the answer together
// and the limit named for the answer has to fit beside it. Leaning high: a prompt taken for smaller than it is is refused.

/** A picture is charged by the model's own tiles, never by its bytes. */
const PICTURE_TOKENS = 1000;

/**
 * A long stretch without a space or a `/`: taken for base64, a hash or a key where it is all hex or mixes digits with
 * both cases. A file path or a long name in words is prose.
 */
const LONG_RUN = /[A-Za-z0-9+=_-]{40,}/g;
const isEncoded = (run: string): boolean => /^[0-9a-fA-F]+$/.test(run) || (/[0-9]/.test(run) && /[a-z]/.test(run) && /[A-Z]/.test(run));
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
  const prose = text.replace(LONG_RUN, (run) => {
    if (!isEncoded(run)) return run;
    encoded += Math.max(Math.ceil(run.length * TOKENS_PER_ENCODED_CHARACTER), digitsIn(run) + Math.ceil((run.length - digitsIn(run)) / 3));
    return "";
  });
  const digits = digitsIn(prose);
  return encoded + digits + Math.ceil((new TextEncoder().encode(prose).length - digits) / 3) + pictures * PICTURE_TOKENS;
}
