// A catalog price can hold rates the maker has announced for later (`ModelPricing.changes`). This is the one lookup, so every host
// counts the same day at the same rate.
import type { ModelPricing } from "./types.ts";

/** The price in force at an instant (now, unless given): the last announced change that has begun, else the price as it stands. */
export function pricingAt(pricing: ModelPricing, at: Date = new Date()): ModelPricing {
  let price = pricing;
  for (const { from, ...rates } of pricing.changes ?? []) if (Date.parse(from) <= at.getTime()) price = rates;
  return price;
}
