// The Asian makers' list prices, as their price pages state them (read 2026-12-29), with each prompt-length tier. A row
// priced by length records the lower tier as its base: the top one there over-charged every ordinary prompt.
import { describe, expect, test } from "bun:test";
import { loadCatalog } from "./index.ts";

const catalog = loadCatalog();
/** [input, output, ...[from, input, output]] in USD per million tokens. */
type Listed = [number, number, ...Array<[number, number, number]>];
const listed = (key: string): Listed => {
  const v = catalog.models.find((m) => m.key === key)!.pricing!.value;
  return [v.inputPerMTokUsd!, v.outputPerMTokUsd!, ...(v.longContextTiers ?? []).map((t): [number, number, number] => [t.minPromptTokens, t.inputPerMTokUsd, t.outputPerMTokUsd])];
};
const check = (table: Record<string, Listed>) => {
  for (const [key, want] of Object.entries(table)) expect([key, listed(key)]).toEqual([key, want]);
};

// https://www.alibabacloud.com/help/en/model-studio/model-pricing, International (Singapore), USD
describe("Alibaba international", () => {
  test("list prices and their tiers", () => {
    check({
      "alibaba/qwen3.5-plus": [0.4, 2.4, [262145, 0.5, 3]],
      "alibaba/qwen3.6-plus": [0.5, 3, [262145, 2, 6]],
      "alibaba/qwen3.6-flash": [0.25, 1.5, [262145, 1, 4]],
      "alibaba/qwen3.5-122b-a10b": [0.4, 3.2],
      "alibaba/qwen3.5-397b-a17b": [0.6, 3.6],
      "alibaba/qwen3.6-35b-a3b": [0.375, 2.25],
      "alibaba/qwen3-vl-plus": [0.2, 1.6, [32769, 0.3, 2.4], [131073, 0.6, 4.8]],
      "alibaba/qwen3-coder-next": [0.3, 1.5, [32769, 0.5, 2.5], [131073, 0.8, 4]],
      "alibaba/qwen3-coder-plus": [1, 5, [32769, 1.8, 9], [131073, 3, 15], [262145, 6, 60]],
    });
  });
});
