// 0.0.128: where a session set to an ended model goes. The catalog names it (`WinterModelDescriptor.successor`, read from the
// vendor's own page); this is the one lookup, so every host answers alike.
import type { WinterCatalog, WinterModelDescriptor } from "./types.ts";

/**
 * The row that takes `key`'s place, when `key` is an ended (`deprecated`) model whose catalog row names one that can still
 * be used; `undefined` for a model still served, an unknown key, and an ended model with no named successor (never a guess).
 */
export function successorOf(catalog: Pick<WinterCatalog, "models">, key: string): WinterModelDescriptor | undefined {
  const row = catalog.models.find((m) => m.key === key);
  if (row === undefined || row.status !== "deprecated" || row.successor === undefined) return undefined;
  const to = `${row.providerId}/${row.successor.value}`;
  return catalog.models.find((m) => m.key === to && m.status !== "deprecated" && m.status !== "blocked");
}
