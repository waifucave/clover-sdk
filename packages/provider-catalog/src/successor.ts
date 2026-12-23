// 0.0.128: whether a model has ended, and where a session set to it goes. The catalog says both, read from the vendor's own page
// (`WinterModelDescriptor.successor`, `endsOn`); these are the one lookup, so every host answers alike.
import type { WinterCatalog, WinterModelDescriptor } from "./types.ts";

/**
 * Whether the vendor has ended this model at `now` (default: this moment): a `deprecated` row, or one whose announced day has
 * come (UTC). A day the vendor calls only the earliest possible one (`inferred`) ends nothing.
 */
export function modelEnded(row: Pick<WinterModelDescriptor, "status" | "endsOn">, now: Date = new Date()): boolean {
  if (row.status === "deprecated") return true;
  return row.endsOn !== undefined && row.endsOn.confidence !== "inferred" && now.toISOString().slice(0, 10) >= row.endsOn.value;
}

/**
 * The row that takes `key`'s place, when `key` has ended and its row names one that can still be used at `now`; `undefined`
 * for a model still served, an unknown key, and an ended model with no named successor (never a guess).
 */
export function successorOf(catalog: Pick<WinterCatalog, "models">, key: string, now: Date = new Date()): WinterModelDescriptor | undefined {
  const row = catalog.models.find((m) => m.key === key);
  if (row === undefined || row.successor === undefined || !modelEnded(row, now)) return undefined;
  const to = `${row.providerId}/${row.successor.value}`;
  return catalog.models.find((m) => m.key === to && m.status !== "blocked" && !modelEnded(m, now));
}
