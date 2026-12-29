// The Asian makers that run one site per region, each with its own accounts and keys: every row points at its own site's host.
import { describe, expect, test } from "bun:test";
import { loadCatalog } from "./index.ts";

const catalog = loadCatalog();
const api = (id: string) => catalog.providers.find((p) => p.id === id)?.defaultEndpoints["api"];

// International: https://www.tencentcloud.com/document/product/1300/80632. China: https://cloud.tencent.com/document/product/1823/130078
describe("Tencent TokenHub", () => {
  test("the international rows use the international site's host, the China rows the China site's", () => {
    expect([api("tencent-tokenhub-intl"), api("tencent-tokenhub-intl-anthropic")]).toEqual(["https://tokenhub-intl.tencentcloudmaas.com/v1", "https://tokenhub-intl.tencentcloudmaas.com"]);
    expect([api("tencent-tokenhub"), api("tencent-tokenhub-anthropic")]).toEqual(["https://tokenhub.tencentmaas.com/v1", "https://tokenhub.tencentmaas.com"]);
  });
});
