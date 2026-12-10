// 0.0.108: a FASTER MODE's row (the catalog row's `variant`), shared by the adapters that run one.
//
// A variant row is the same model as its base at the provider's own faster setting. THE RULES, the same for every adapter:
//   * on the wire it is the BASE row's id plus the mode's knob (`variantOf`): Anthropic's `speed`, OpenAI's and the Codex
//     backend's `service_tier`, and the mode's `anthropic-beta` where the row names one;
//   * a turn never fails ONLY because the faster mode was unavailable: a 429 (or Anthropic's 529) on a request that
//     carried the knob is waited out once when the provider names a short `retry-after` (`FAST_RETRY_MAX_MS`), and
//     otherwise re-sent at standard speed at once, without the knob; a refusal of any other kind (an account that may
//     not use the tier) is reported as it is;
//   * the usage event says what really ran (`speed`: the mode's word, or `"standard"`) and why a faster request ran at
//     standard (`speedNote`); a `"standard"` generation is priced at the base row (`registry.ts`'s `estimateCostUsd`).
import type { ModelVariant, WinterModelDescriptor } from "@waifucave/clover-provider-catalog";

/** The longest provider-named `retry-after` a faster request waits out once before it runs at standard speed. */
export const FAST_RETRY_MAX_MS = 5_000;

/** The statuses that mean "the faster mode's capacity or limit is exhausted": a 429, and Anthropic's 529. */
export function isSpeedLimitStatus(status: number): boolean {
  return status === 429 || status === 529;
}

/** The row's faster mode, or `undefined` for an ordinary row. */
export function variantOf(descriptor: WinterModelDescriptor | undefined): ModelVariant | undefined {
  return descriptor?.variant?.value;
}

/** The model id a request names on the wire: a variant's base id, every other row's own. */
export function wireModelIdFor(model: string, descriptor: WinterModelDescriptor | undefined): string {
  const variant = variantOf(descriptor);
  return variant !== undefined && (model === descriptor!.upstreamId || model === descriptor!.key) ? variant.of : model;
}

/** The words a turn's usage carries when a faster request ran at standard speed because the limit was reached. */
export function speedLimitNote(label: string): string {
  return `ran at standard speed: the ${label} limit was reached`;
}

/** The words when the provider served a faster request at standard speed of its own accord (OpenAI's ramp-limit downgrade). */
export function speedDowngradeNote(label: string): string {
  return `ran at standard speed: the provider served this ${label} request at standard speed`;
}

/** The words when the account's own model list does not show the tier (the Codex backend's per-plan tiers). */
export function speedNotListedNote(label: string): string {
  return `ran at standard speed: ${label} is not offered for this account`;
}

/** The words when the account's model list could not be read, so its tiers are unknown. */
export function speedListUnreadNote(label: string): string {
  return `ran at standard speed: the account's model list could not be read to confirm ${label}`;
}

/** Waits `ms`; resolves `false` (without waiting on) when `signal` aborts. */
export function sleepFor(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) return resolve(false);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
