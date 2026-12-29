// The Asian makers that run one site per region, each with its own accounts and keys: every row points at its own site's host.
import { describe, expect, test } from "bun:test";
import { loadCatalog, modelEnded, successorOf } from "./index.ts";

const catalog = loadCatalog();
const api = (id: string) => catalog.providers.find((p) => p.id === id)?.defaultEndpoints["api"];

// The China site's pages give the Singapore address and say calls do not cross sites
// (https://cloud.tencent.com/document/product/1823/130078, .../130079); the international site's own documentation gives
// another host (https://www.tencentcloud.com/document/product/1300/80632). Both are offered, the second as rows of its own.
describe("Tencent TokenHub", () => {
  test("the international rows keep their address, and the China rows theirs", () => {
    expect([api("tencent-tokenhub-intl"), api("tencent-tokenhub-intl-anthropic")]).toEqual(["https://tokenhub-intl.tencentmaas.com/v1", "https://tokenhub-intl.tencentmaas.com"]);
    expect([api("tencent-tokenhub"), api("tencent-tokenhub-anthropic")]).toEqual(["https://tokenhub.tencentmaas.com/v1", "https://tokenhub.tencentmaas.com"]);
  });
  test("the international site's address is offered beside them, with the same models, and says no call has tried it", () => {
    expect([api("tencent-tokenhub-intlsite"), api("tencent-tokenhub-intlsite-anthropic")]).toEqual(["https://tokenhub-intl.tencentcloudmaas.com/v1", "https://tokenhub-intl.tencentcloudmaas.com"]);
    for (const [site, beside] of [["tencent-tokenhub-intlsite", "tencent-tokenhub-intl"], ["tencent-tokenhub-intlsite-anthropic", "tencent-tokenhub-intl-anthropic"]] as const) {
      const ids = (providerId: string) => catalog.models.filter((m) => m.providerId === providerId).map((m) => m.upstreamId).sort();
      expect([site, ids(site)]).toEqual([site, ids(beside)]);
      expect([site, catalog.providers.find((p) => p.id === site)!.risk.reasons.some((r) => r.includes("no call has tried this address"))]).toEqual([site, true]);
    }
  });
});

// Its international site, with its own keys and USD prices: https://platform.stepfun.ai/docs/en/guides/developer/openai and
// .../guides/pricing/details
describe("StepFun International", () => {
  test("is offered at its own host, with its USD prices", () => {
    expect([api("stepfun-intl"), api("stepfun")]).toEqual(["https://api.stepfun.ai/v1", "https://api.stepfun.com/v1"]);
    const listed = ["step-5", "step-3.7-flash", "step-3.5-flash"].map((id) => catalog.models.find((m) => m.key === `stepfun-intl/${id}`)?.pricing?.value);
    expect(listed.map((p) => [p?.inputPerMTokUsd, p?.outputPerMTokUsd, p?.cacheReadPerMTokUsd])).toEqual([
      [1, 2.7, 0.1],
      [0.2, 1.15, 0.04],
      [0.1, 0.3, 0.02],
    ]);
  });
});

// The China site and the international one are separate accounts: https://docs.siliconflow.cn/cn/api-reference/chat-completions/chat-completions
describe("SiliconFlow China", () => {
  test("is offered at its own host, with its models discovered", () => {
    expect([api("siliconflow-cn"), api("siliconflow")]).toEqual(["https://api.siliconflow.cn/v1", "https://api.siliconflow.com/v1"]);
    expect(catalog.providers.find((p) => p.id === "siliconflow-cn")?.modelDiscovery).toBe("openai-models");
  });
});

// "Removed", and the API rejects it: https://docs.sarvam.ai/api-reference-docs/getting-started/models
describe("Sarvam 30B", () => {
  test("is ended, with Sarvam 105B in its place", () => {
    const row = catalog.models.find((m) => m.key === "sarvam/sarvam-30b")!;
    expect([modelEnded(row), successorOf(catalog, "sarvam/sarvam-30b")?.upstreamId]).toEqual([true, "sarvam-105b"]);
  });
});

// US (Virginia) has no shared host, only the workspace's own: https://www.alibabacloud.com/help/en/model-studio/regions
describe("Alibaba US", () => {
  test("is offered for the user's own workspace address", () => {
    const row = catalog.providers.find((p) => p.id === "alibaba-us");
    expect([row?.requiresUserEndpoint, row?.endpointTemplate]).toEqual([true, "https://<workspace-id>.us-east-1.maas.aliyuncs.com/compatible-mode/v1"]);
  });
});

// No page read for K3.2 Flash on the Messages API states these; they are its K3.1 sibling's, and say so.
describe("Kimi K3.2 Flash's Messages rows", () => {
  test("mark what is carried from K3.1 Pro as inferred", () => {
    for (const providerId of ["moonshot-anthropic", "moonshot-cn-anthropic"]) {
      const row = catalog.models.find((m) => m.key === `${providerId}/kimi-k3.2-flash`)!;
      expect([row.toolCalling, row.nativeTools, row.structuredOutput, row.promptCaching].map((e) => e?.confidence ?? "inferred")).toEqual(["inferred", "inferred", "inferred", "inferred"]);
    }
  });
});
