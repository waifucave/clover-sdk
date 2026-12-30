/**
 * What is wrong with a file that is not valid JSON, without the piece of it a parser quotes ("Unexpected identifier
 * \"...\""): a config file can hold a key, and an unquoted one is just what the parser stumbles over.
 */
export function jsonFault(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/[\s,]*(?:["`]|'[^')]|\.\.\.).*$/s, "");
}
