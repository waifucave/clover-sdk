/** A missing close marker can only be recovered from an actual complete argument object.
 * In particular, an empty buffer is not evidence that the tool was called with {}. */
export function completeToolInput(json: string): boolean {
  if (!json.trimEnd().endsWith("}")) return false;
  try {
    const value: unknown = JSON.parse(json);
    return value !== null && typeof value === "object" && !Array.isArray(value);
  } catch {
    return false;
  }
}
