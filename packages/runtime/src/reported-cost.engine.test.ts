// What a provider says a generation cost stands in the ledger in place of the catalogue's price: `total_cost_usd`, `modelUsage` and `maxBudgetUsd`.
import { describe, expect, test } from "bun:test";
import type { ProtocolSdkMessage as SdkMessage, RuntimeConfig, WinterFrame } from "@waifucave/clover-agent-sdk";
import { createCompactionController } from "./compaction/controller.ts";
import { runEngine, type EngineOptions, type ProviderTurn } from "./engine.ts";
import { createInMemoryChannel } from "./protocol/channel.ts";
import { foldProviderStream } from "./provider/bridge.ts";
import { stubExecutor } from "./provider/mock.ts";

/** $1 per token, so a list price IS a token count. */
const LIST: NonNullable<EngineOptions["priceUsage"]> = (key, usage) => ({ costUsd: usage.inputTokens + usage.outputTokens, costBasis: "list", canonicalModel: key });
/** One generation: 100 in, 10 out; `cost`: what the provider says it cost. */
const turn = (cost?: number): ProviderTurn => ({ kind: "text", text: "a summary or an answer", usage: { inputTokens: 100, outputTokens: 10, ...(cost !== undefined ? { reportedCostUsd: cost } : {}) } });

/** Each prompt takes the next generations of `turns`; the results, as the host reads them. */
async function drive(turns: ProviderTurn[], prompts: string[], more: { config?: Partial<RuntimeConfig>; engine?: Partial<EngineOptions> } = {}): Promise<Array<Record<string, unknown>>> {
  const { host, runtime } = createInMemoryChannel();
  const queue = [...turns];
  const config = { sessionId: "reported-cost", cwd: process.cwd(), model: "prova/m1", persistSession: false, ...more.config } as RuntimeConfig;
  const done = runEngine({ config, input: runtime.input, output: runtime.output, provider: { generate: async () => queue.shift()! }, tools: stubExecutor, priceUsage: LIST, ...more.engine });
  const results: Array<Record<string, unknown>> = [];
  const frames = host.input[Symbol.asyncIterator]();
  for (const text of prompts) {
    host.output.write({ type: "user", text });
    for (;;) {
      const next = await frames.next();
      if (next.done === true) throw new Error("the run ended early");
      const frame = next.value as WinterFrame;
      const message = frame.type === "data" ? (frame as { message: SdkMessage }).message : undefined;
      if (message?.type === "result") {
        results.push(message as unknown as Record<string, unknown>);
        break;
      }
    }
  }
  host.output.write({ type: "control_request", requestId: "end", subtype: "end_input", payload: undefined });
  while ((await frames.next()).done !== true) {}
  await done;
  return results;
}
const row = (result: Record<string, unknown>) => (result.modelUsage as Record<string, Record<string, unknown>>)["prova/m1"]!;

describe("a provider's own cost", () => {
  test("stands in place of the list price, never beside it, and the row is `reported`", async () => {
    const [result] = await drive([turn(0.25)], ["one"]);
    expect(result!.total_cost_usd).toBe(0.25);
    expect(row(result!)).toMatchObject({ costUSD: 0.25, costBasis: "reported", reportedCostUSD: 0.25 });
  });

  test("a reported 0 is 0; a missing report is the list price; both on one row are `mixed`", async () => {
    const [free, then] = await drive([turn(0), turn()], ["one", "two"]);
    expect([free!.total_cost_usd, row(free!).costBasis, row(free!).reportedCostUSD]).toEqual([0, "reported", 0]);
    expect(row(then!)).toMatchObject({ costUSD: 110, costBasis: "mixed", reportedCostUSD: 0 });
    const [listed] = await drive([turn()], ["one"]);
    expect([row(listed!).costBasis, "reportedCostUSD" in row(listed!)]).toEqual(["list", false]);
  });

  test("counts where there is no price of ours; with no report there such a generation adds nothing, and the row is `mixed`", async () => {
    const unpriced = { engine: { priceUsage: () => undefined } };
    const [none, then] = await drive([turn(), turn(0.5)], ["one", "two"], unpriced);
    expect(["total_cost_usd" in none!, "costBasis" in row(none!)]).toEqual([false, false]);
    expect(then!.total_cost_usd).toBe(0.5);
    expect(row(then!)).toMatchObject({ costUSD: 0.5, costBasis: "mixed", reportedCostUSD: 0.5, inputTokens: 200 });
  });

  test("with no price source at all, a generation that said nothing still has its tokens on the row, and makes a later report `mixed`", async () => {
    const [none, then] = await drive([turn(), turn(0.5)], ["one", "two"], { engine: { priceUsage: undefined as never } });
    expect(["total_cost_usd" in none!, "modelUsage" in none!]).toEqual([false, false]);
    expect(row(then!)).toMatchObject({ costUSD: 0.5, costBasis: "mixed", reportedCostUSD: 0.5, inputTokens: 200, outputTokens: 20 });
  });

  test("`maxBudgetUsd` follows it", async () => {
    const [first, second] = await drive([turn(2)], ["one", "two"], { config: { maxBudgetUsd: 1 }, engine: { priceUsage: () => undefined } });
    expect([first!.subtype, second!.subtype, second!.total_cost_usd]).toEqual(["success", "error_max_budget_usd", 2]);
  });

  test("a compaction's summary is spend too, at what the provider says it cost", async () => {
    const results = await drive([turn(0.1), turn(0.2), turn(0.4)], ["one", "two", "/compact"], { engine: { compactionController: createCompactionController({ retainedPairs: 1 }) } });
    const after = results[2]!;
    expect(after.total_cost_usd as number).toBeCloseTo(0.7, 10);
    expect(row(after)).toMatchObject({ inputTokens: 300, outputTokens: 30, costBasis: "reported" });
  });

  test("the engine's fold keeps what the adapter read", async () => {
    const folded = await foldProviderStream((async function* () {
      yield { type: "message_start" as const };
      yield { type: "text_delta" as const, text: "hi" };
      yield { type: "usage" as const, inputTokens: 1, outputTokens: 1, reportedCostUsd: 0.003 };
      yield { type: "done" as const, stopReason: "end_turn" as const };
    })());
    expect(folded.usage?.reportedCostUsd).toBe(0.003);
  });
});
