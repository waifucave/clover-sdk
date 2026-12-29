// The Asian makers' list prices, as their price pages state them (read 2026-12-29), with each prompt-length tier. A row
// priced by length records the lower tier as its base: the top one there over-charged every ordinary prompt.
import { describe, expect, test } from "bun:test";
import { loadCatalog } from "./index.ts";

const catalog = loadCatalog();
/** [input, output, ...[from, input, output]] in USD per million tokens. */
type Listed = [number, number, ...Array<[number, number, number]>];
const listed = (key: string): Listed => {
  const v = catalog.models.find((m) => m.key === key)?.pricing?.value;
  if (v === undefined) return [0, 0];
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

// https://help.aliyun.com/zh/model-studio/model-pricing, China (Beijing), CNY at the catalog's 0.149
describe("Alibaba China", () => {
  test("list prices and their tiers", () => {
    check({
      "alibaba-cn/qwen3.5-plus": [0.1192, 0.7152, [131073, 0.298, 1.788], [262145, 0.596, 3.576]],
      "alibaba-cn/qwen3.6-plus": [0.298, 1.788, [262145, 1.192, 7.152]],
      "alibaba-cn/qwen3.6-flash": [0.1788, 1.0728, [262145, 0.7152, 4.2912]],
      "alibaba-cn/qwen3.5-122b-a10b": [0.1192, 0.9536, [131073, 0.298, 2.384]],
      "alibaba-cn/qwen3.5-397b-a17b": [0.1788, 1.0728, [131073, 0.447, 2.682]],
      "alibaba-cn/qwen3-coder-next": [0.149, 0.596, [32769, 0.2235, 0.894], [131073, 0.3725, 1.49]],
      "alibaba-cn/qwen3-coder-plus": [0.596, 2.384, [32769, 0.894, 3.576], [131073, 1.49, 5.96], [262145, 2.98, 29.8]],
    });
  });
});

// https://docs.volcengine.com/docs/82379/1099320, online inference, CNY at 0.149
describe("Ark", () => {
  test("list prices and their tiers", () => {
    check({
      "doubao/doubao-seed-evolving": [0.447, 2.235],
      "doubao/doubao-seed-2-0-pro-260215": [0.4768, 2.384, [32769, 0.7152, 3.576], [131073, 1.4304, 7.152]],
      // No tiers: the page's rows for its longer prompts could not be read, so neither could their cache price.
      "doubao/doubao-seed-2-0-code-preview-260215": [0.4768, 2.384],
      "doubao/doubao-seed-2-0-lite-260215": [0.0894, 0.5364, [32769, 0.1341, 0.8046], [131073, 0.2682, 1.6092]],
      "doubao/doubao-seed-2-0-mini-260215": [0.0298, 0.298, [32769, 0.0596, 0.596], [131073, 0.1192, 1.192]],
      "doubao/doubao-seed-1-8-251228": [0.1192, 1.192, [32769, 0.1788, 2.384], [131073, 0.3576, 3.576]],
    });
    expect(catalog.models.find((m) => m.key === "doubao/doubao-seed-evolving")!.pricing!.value.cacheReadPerMTokUsd).toBe(0.02235);
  });
});

// https://cloud.baidu.com/doc/qianfan-docs/s/Jm8r1826a, CNY at 0.149
describe("Baidu", () => {
  test("ERNIE 5 is priced by prompt length", () => {
    const five: Listed = [0.894, 3.576, [32769, 1.49, 5.96]];
    const fiveOne: Listed = [0.596, 2.682, [32769, 0.894, 3.278]];
    check({
      "baidu/ernie-5.0": five,
      "qianfan/ernie-5.0": five,
      "qianfan/ernie-5.0-thinking-exp": five,
      "qianfan/ernie-5.0-thinking-latest": five,
      "qianfan/ernie-5.0-thinking-preview": five,
      "baidu/ernie-5.1": fiveOne,
      "qianfan/ernie-5.1": fiveOne,
    });
  });
});

// One list per account: a maker's Messages endpoint bills as its chat endpoint does.
describe("the Messages rows", () => {
  test("carry the chat row's price and tiers", () => {
    const twins = catalog.models.filter((m) => /^(alibaba|alibaba-cn|qianfan)-anthropic$/.test(m.providerId) && /^(qwen3\.(5|6)-|qwen3-coder|ernie-5)/.test(m.upstreamId) && m.pricing !== undefined);
    const tiered = twins.map((row) => [row.key, `${row.providerId.replace(/-anthropic$/, "")}/${row.upstreamId}`] as const).filter(([, chat]) => listed(chat).length > 2);
    expect(tiered.length).toBeGreaterThan(8);
    for (const [messages, chat] of tiered) expect([messages, listed(messages)]).toEqual([messages, listed(chat)]);
  });
});

// https://cloud.tencent.com/document/product/1823/130055 (CNY at 0.149) and
// https://www.tencentcloud.com/document/product/1300/78937 (USD)
describe("Tencent TokenHub", () => {
  test("Hy4 and Hy4 flash are priced, on both protocols", () => {
    for (const suffix of ["", "-anthropic"]) {
      check({
        [`tencent-tokenhub${suffix}/hy4`]: [0.894, 2.682],
        [`tencent-tokenhub${suffix}/hy4-flash`]: [0.0745, 0.298],
        [`tencent-tokenhub-intl${suffix}/hy4`]: [0.834, 2.501],
        [`tencent-tokenhub-intl${suffix}/hy4-flash`]: [0.07, 0.281],
        [`tencent-tokenhub-intlsite${suffix}/hy4`]: [0.834, 2.501],
        [`tencent-tokenhub-intlsite${suffix}/hy4-flash`]: [0.07, 0.281],
      });
    }
  });
});

// The same page prices GLM-5.2 in both regions, in USD.
describe("GLM-5.2 on Model Studio", () => {
  test("is priced", () => {
    check({ "alibaba/glm-5.2": [1.4, 4.4], "alibaba-cn/glm-5.2": [1.1, 3.851] });
  });
});

// https://platform.kimi.ai/docs/guide/kimi-k3-2-flash-quickstart.md (USD), platform.kimi.com's (CNY at 0.149); both
// Messages references list the model: .../docs/api/messages.md
describe("Kimi K3.2 Flash", () => {
  test("is priced, and offered on the Messages rows too", () => {
    for (const suffix of ["", "-anthropic"]) {
      check({ [`moonshot${suffix}/kimi-k3.2-flash`]: [0.3, 1.2], [`moonshot-cn${suffix}/kimi-k3.2-flash`]: [0.298, 1.192] });
    }
  });
});

// A figure carried over from an earlier reading says when it was read, not when its tiers were written in.
describe("figures not read again on 2026-12-29", () => {
  test("keep their own instant", () => {
    const carried = [
      ...["baidu", "qianfan", "qianfan-anthropic"].map((p) => `${p}/ernie-5.0`),
      ...["exp", "latest", "preview"].flatMap((v) => [`qianfan/ernie-5.0-thinking-${v}`, `qianfan-anthropic/ernie-5.0-thinking-${v}`]),
      "doubao/doubao-seed-2-0-code-preview-260215",
      ...["qwen3.5-122b-a10b", "qwen3.5-397b-a17b", "qwen3-coder-next", "qwen3-coder-plus"].flatMap((m) => [`alibaba-cn/${m}`, `alibaba-cn-anthropic/${m}`]),
      ...["qwen3-coder-next", "qwen3-coder-plus"].flatMap((m) => [`alibaba/${m}`, `alibaba-anthropic/${m}`]),
    ];
    for (const key of carried) {
      const price = catalog.models.find((m) => m.key === key)!.pricing!;
      expect([key, (price.observedAt ?? "") < "2026-12-29"]).toEqual([key, true]);
    }
  });
});

// A tier that states no cache price charges cached tokens at its full input price (types.ts, PricingTier), so a row whose
// base has one has it on every tier.
describe("a tiered price keeps the cache rate", () => {
  test("on every Asian maker's row", () => {
    const makers = /^(alibaba|alibaba-cn|qianfan|baidu|doubao|volcengine|tencent|stepfun|xiaomi|moonshot|minimax|zai|zhipu|deepseek)/;
    const dropped = catalog.models
      .filter((m) => makers.test(m.providerId) && m.pricing?.value.longContextTiers !== undefined)
      .filter((m) => {
        const v = m.pricing!.value;
        return (v.cacheReadPerMTokUsd !== undefined && v.longContextTiers!.some((t) => t.cacheReadPerMTokUsd === undefined)) || (v.cacheWritePerMTokUsd !== undefined && v.longContextTiers!.some((t) => t.cacheWritePerMTokUsd === undefined));
      })
      .map((m) => m.key);
    expect(dropped).toEqual([]);
  });
});
