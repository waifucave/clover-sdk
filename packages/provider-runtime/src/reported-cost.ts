// What a provider itself says a request cost, in US dollars: the one reader of every wire. Read only where the maker documents the field and its unit, and only on
// that maker's own connection: another server's `cost` promises nothing. `undefined` is "it didn't say", never 0; a 0 it sends is 0.
//
// An amount that isn't what the request cost the person is left out, so that the catalogue's list price stands in its place: behind a gateway, a person's own key
// is billed by its maker, and the gateway's figure is only its fee (often 0), or nothing.
//
// Not read, each looked up on 2026-12-30. Where a person's own key can serve a request and the answer doesn't say that it did, the figure may be a gateway's fee
// alone, and a much too low amount would be named as the cost: Requesty's `usage.cost` on such a key isn't stated, and it charges only a service fee there
// (https://docs.requesty.ai/features/bring-your-own-keys); LLM Gateway takes only storage costs from its credits there, and marks the key in an example of an
// unstreamed answer alone (https://docs.llmgateway.io/v1_chat_completions); Cline documents `usage.cost` (https://docs.cline.bot/api/chat-completions) and not
// that its API can't be used with a key of one's own. Perplexity calls its `usage.cost.total_cost` an estimate before discounts, not the charge
// (https://docs.perplexity.ai/docs/getting-started/pricing). DeepInfra's `usage.estimated_cost` states no unit (https://deepinfra.com/microsoft/phi-4/api), Venice's
// `cost` is in dollars and DIEM and is documented for unstreamed answers (https://docs.venice.ai/api-reference/endpoint/chat/completions), Kilo's docs and its
// wire weren't found to agree (https://kilo.ai/docs/gateway/usage-and-billing), and OpenCode documents its field for `/inference`, not for the `/zen/v1` address
// of the `opencode` row. Together, Groq and Fireworks document token counts alone (their chat completions references).

type Json = Record<string, unknown>;
const object = (v: unknown): Json | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : undefined);
const amount = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);

/** `usage.cost` in dollars, on these connections (read 2026-12-30). */
const DOLLARS: Readonly<Record<string, (usage: Json) => number | undefined>> = {
  // "What OpenRouter charges for the request, in credits. On a BYOK request this is the OpenRouter fee only."
  // (https://openrouter.ai/docs/client-sdks/python/components/decisionsv1responseusage). `is_byok` says which it is, in chat's usage too
  // (https://openrouter.ai/docs/client-sdks/typescript/models/chatusage). A credit is a US dollar (https://openrouter.ai/docs/faq).
  openrouter: (u) => (u["is_byok"] === true ? undefined : amount(u["cost"])),
  // OpenCode Go (https://opencode.ai/docs/console/api/inference/): "US dollars charged to your balance", 0 within the plan's limits. With a provider key of one's
  // own it is OpenCode's estimate (`opencode.estimated`).
  "opencode-go": (u) => (object(u["opencode"])?.["estimated"] === true ? undefined : amount(u["cost"])),
  "opencode-go-anthropic": (u) => (object(u["opencode"])?.["estimated"] === true ? undefined : amount(u["cost"])),
  // "cost_in_usd_ticks", a ten-billionth of a dollar each: "the actual amount billed, after all applicable discounts", tools included
  // (https://docs.grok.com/developers/cost-tracking). The sign-in by subscription (`xai-oauth`) isn't covered there.
  xai: (u) => {
    const ticks = amount(u["cost_in_usd_ticks"]);
    return ticks === undefined ? undefined : ticks / 1e10;
  },
};

/** The cost a `usage` object states, for the connection it came over. */
export function reportedCostUsd(providerId: string, usage: unknown): number | undefined {
  const u = object(usage);
  return u === undefined || !Object.hasOwn(DOLLARS, providerId) ? undefined : DOLLARS[providerId]!(u);
}

/**
 * The same for the `usage` of a streamed Messages answer. OpenRouter's schema for it has neither `cost` nor `is_byok`
 * (https://openrouter.ai/docs/api/api-reference/anthropic-messages/create-a-message, `MessagesDeltaEvent`, read 2027-01-01; the
 * answer that isn't streamed has both). Should one come with the cost alone, it may be OpenRouter's fee beside a bill from the
 * maker of the person's own key: it counts only where `is_byok` says `false`.
 */
export function reportedMessagesCostUsd(providerId: string, usage: unknown): number | undefined {
  return providerId === "openrouter" && object(usage)?.["is_byok"] !== false ? undefined : reportedCostUsd(providerId, usage);
}

/** A decimal string in USD, as Vercel writes it. */
const decimal = (v: unknown): number | undefined => (typeof v === "string" && /^\d+(\.\d+)?(e-?\d+)?$/i.test(v) ? amount(Number(v)) : undefined);

/**
 * Vercel AI Gateway's `provider_metadata.gateway` (https://vercel.com/docs/ai-gateway/observability-and-spend/response-metadata, read 2026-12-30): `gatewayCost` is
 * "the total charge for the request", `cost` the same without surcharges, `marketCost` the market rate. Where a key of one's own served it (the answering attempt's
 * `credentialType`, or a cost of 0 beside a market cost) the maker bills it, and nothing here says what the person paid.
 */
export function gatewayCostUsd(metadata: unknown): number | undefined {
  const g = object(metadata);
  if (g === undefined) return undefined;
  const attempts = object(g["routing"])?.["modelAttempts"];
  const ownKey = (Array.isArray(attempts) ? attempts : []).some((m) => {
    const tries = object(m)?.["providerAttempts"];
    return (Array.isArray(tries) ? tries : []).some((t) => object(t)?.["success"] === true && object(t)?.["credentialType"] === "byok");
  });
  const cost = decimal(g["cost"]);
  if (ownKey || (cost === 0 && (decimal(g["marketCost"]) ?? 0) > 0)) return undefined;
  return decimal(g["gatewayCost"]) ?? cost;
}
