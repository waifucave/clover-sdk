// What saving the transcript costs a tool round, measured: one store append, one provider-state record,
// one hook-audit journal line, and a whole tool round (five calls) with persistence off and on, with no
// hooks and with five hook callbacks per call. Real engine, a scripted model, the host answering every
// hook at once, a throwaway home per run. Prints `L4-FSYNC ` lines (median / p90 over N samples); the
// assertions only check that each run really wrote (or did not write) its transcript.
//
// It lives under tools/ so the macOS job (`build-platform`, which runs packages/runtime/src/tools) prints
// it too, beside the Linux `build` job.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WinterCompatibilitySessionStore, type ControlRequestFrame, type RuntimeConfig, type RuntimeHooksConfig, type WinterFrame } from "@waifucave/clover-agent-sdk";
import { createInMemoryChannel } from "../protocol/channel.ts";
import { runEngine, type ProviderTurn } from "../engine.ts";
import { stubExecutor } from "../provider/mock.ts";
import { resolveEngineSession } from "../store/dialect.ts";
import { appendProviderState } from "../store/provider-state.ts";
import { appendHookAuditJournal } from "../permissions/ruleset.ts";

const homes: string[] = [];
afterAll(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});
function freshHome(): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "l4-fsync-bench-")));
  homes.push(home);
  return home;
}

function stats(samples: number[]): string {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q: number): number => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
  return `n=${sorted.length} median=${at(0.5).toFixed(3)}ms p90=${at(0.9).toFixed(3)}ms`;
}
const say = (line: string): void => console.log(`L4-FSYNC ${process.platform} ${line}`);

const N = 40;

test("one transcript append (an entry plus the dialect record, as the writer sends it)", async () => {
  const home = freshHome();
  const store = new WinterCompatibilitySessionStore({ winterHome: home });
  const key = { projectKey: "bench", sessionId: "append-bench" };
  const dialect = { type: "winter_dialect_record", producerRuntime: "winter-agent", producerEngineVersion: "0.0.0", dialectFamily: "claude-code-jsonl", projectDirName: "bench", providerId: "p", modelKey: "m" };
  const samples: number[] = [];
  for (let i = 0; i < N + 5; i++) {
    const entry = { type: "assistant", uuid: `u-${i}`, timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "text", text: "x".repeat(200) }] } };
    const t0 = performance.now();
    await store.append(key, [entry, dialect]);
    if (i >= 5) samples.push(performance.now() - t0);
  }
  say(`append: ${stats(samples)}`);
  expect(readFileSync(join(home, "projects", "bench", "append-bench.jsonl"), "utf8").split("\n").filter(Boolean)).toHaveLength(N + 5);
});

test("one provider-state record and one hook-audit journal line", () => {
  const home = freshHome();
  const sidecar = join(home, "projects", "bench", "ps-bench.provider-state.jsonl");
  const ps: number[] = [];
  for (let i = 0; i < N + 5; i++) {
    const t0 = performance.now();
    appendProviderState(sidecar, { sessionId: "ps-bench", anchorUuid: `a-${i}`, provider: "p", model: "m", family: "anthropic", itemIndex: 0, kind: "origin", payload: {} });
    if (i >= 5) ps.push(performance.now() - t0);
  }
  say(`provider-state record: ${stats(ps)}`);
  const location = { winterHome: home, projectKey: "bench", sessionId: "journal-bench" };
  const journal: number[] = [];
  for (let i = 0; i < N + 5; i++) {
    const t0 = performance.now();
    appendHookAuditJournal(location, { hookId: "PreToolUse:sdk:0:0", hookEvent: "PreToolUse", sessionId: "journal-bench", uuid: `h-${i}`, outcome: "success", durationMs: 1 });
    if (i >= 5) journal.push(performance.now() - t0);
  }
  say(`hook-audit journal line: ${stats(journal)}`);
  expect(readFileSync(sidecar, "utf8").split("\n").filter(Boolean)).toHaveLength(N + 5);
});

const ROUNDS = 25;
const CALLS = 5;

async function toolRounds(persist: boolean, hooks: RuntimeHooksConfig | undefined): Promise<{ rounds: number[]; home: string; sessionId: string }> {
  const home = freshHome();
  const sessionId = `rounds-${persist ? "on" : "off"}-${hooks ? "hooks" : "nohooks"}`;
  const turns: ProviderTurn[] = [];
  for (let r = 0; r < ROUNDS; r++) turns.push({ kind: "tool_use", calls: Array.from({ length: CALLS }, (_, c) => ({ id: `c${r}-${c}`, name: "t", input: { x: c } })) });
  turns.push({ kind: "text", text: "done" });
  const at: number[] = [];
  let i = 0;
  const provider = {
    async generate(): Promise<ProviderTurn> {
      at.push(performance.now());
      return turns[Math.min(i++, turns.length - 1)]!;
    },
  };
  const base: RuntimeConfig = { sessionId, cwd: home, model: "winter-test/echo", winterHome: home, allowedTools: ["t"], ...(hooks ? { hooks } : {}), ...(persist ? {} : { persistSession: false }) };
  const resolved = persist ? await resolveEngineSession({ config: base, resolveWinterHome: () => home, env: {} }) : undefined;
  const { host, runtime } = createInMemoryChannel();
  const done = runEngine({
    config: resolved?.config ?? base,
    input: runtime.input,
    output: runtime.output,
    provider,
    tools: stubExecutor,
    ...(resolved?.store ? { store: resolved.store } : {}),
    providerIdentity: { providerId: "winter-test", modelKey: "winter-test/echo", family: "anthropic" },
  });
  host.output.write({ type: "user", text: "go" });
  host.output.write({ type: "control_request", requestId: "end", subtype: "end_input", payload: undefined });
  for await (const f of host.input as AsyncIterable<WinterFrame>) {
    if (f.type === "control_request" && (f as ControlRequestFrame).subtype === "hook") {
      host.output.write({ type: "control_response", requestId: (f as ControlRequestFrame).requestId, ok: true, payload: {} });
    }
  }
  await done;
  const rounds: number[] = [];
  for (let k = 2; k < at.length; k++) rounds.push(at[k]! - at[k - 1]!); // skip the first round (warm-up)
  return { rounds, home, sessionId };
}

const FIVE_HOOKS: RuntimeHooksConfig = { PreToolUse: [{ hookCount: 3, source: "sdk" }], PostToolUse: [{ hookCount: 2, source: "sdk" }] };

for (const persist of [false, true]) {
  for (const hooks of [undefined, FIVE_HOOKS]) {
    test(`a ${CALLS}-call tool round, persistence ${persist ? "on" : "off"}, ${hooks ? "5 hook callbacks per call" : "no hooks"}`, async () => {
      const { rounds, home, sessionId } = await toolRounds(persist, hooks);
      say(`round persist=${persist ? "on" : "off"} hooks=${hooks ? 5 : 0}: ${stats(rounds)}`);
      expect(rounds.length).toBe(ROUNDS - 1);
      expect(existsSync(join(home, "projects"))).toBe(persist);
      if (!persist) return;
      // The engine's turn-end flush reached disk: the summary covers the whole transcript and counts every line.
      const [projectKey] = readdirSync(join(home, "projects"));
      const dir = join(home, "projects", projectKey!);
      const lines = (name: string): number => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8").split("\n").filter(Boolean).length : 0);
      const summary = JSON.parse(readFileSync(join(dir, `${sessionId}.summary.json`), "utf8")) as { entryCount?: number; coveredBytes?: number };
      const transcriptLines = lines(`${sessionId}.jsonl`);
      const sidecarLines = lines(`${sessionId}.provider-state.jsonl`);
      const journalLines = lines(`${sessionId}.permission-journal.jsonl`);
      say(`files persist=on hooks=${hooks ? 5 : 0}: transcript=${transcriptLines} summary.entryCount=${summary.entryCount} coveredBytes=${summary.coveredBytes}/${statSync(join(dir, `${sessionId}.jsonl`)).size} provider-state=${sidecarLines} journal=${journalLines}`);
      expect(summary.entryCount).toBe(transcriptLines);
      expect(summary.coveredBytes).toBe(statSync(join(dir, `${sessionId}.jsonl`)).size);
      expect(sidecarLines).toBeGreaterThanOrEqual(ROUNDS);
      if (hooks) expect(journalLines).toBeGreaterThanOrEqual(ROUNDS * CALLS);
    }, 60_000);
  }
}
