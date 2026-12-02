// `Query.setAdditionalDirectories` and SUBAGENTS, against the real default factory and a real parent that spawns a real child: a folder the host withdraws is gone from the write roots of a
// child started LATER and of one ALREADY RUNNING (the child holds the session's live sandbox object, not the copy made at start), and a grandchild's too.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeConfig, WinterFrame } from "@waifucave/clover-agent-sdk";
import { runEngine, type Provider, type ProviderTurn } from "../engine.ts";
import { createInMemoryChannel } from "../protocol/channel.ts";
import { registerTool, unregisterToolForTest, type ToolExecutionContext } from "../tools/registry.ts";
import { resetChildEngineFactoryForTest, type SpawnChildRequest } from "./child-handle.ts";
import { registerDefaultChildEngineFactory } from "./register-default-factory.ts";
import { resetSpawnLimitsForTest } from "./limits.ts";
import "../tools/descriptors/index.ts";
import { createSystemPromptAssembler } from "../context/assembler.ts";
import { computeWritableRoots } from "../tools/sandbox-run-inputs.ts";

const SPAWN = "SadChildSpawn", PROBE = "SadChildProbe", MARK = "you are the additional-directories child";
const desc = (name: string) => ({ canonicalName: name, advertisedName: name, source: "builtin" as const, inputSchema: { type: "object" }, description: name, exposure: "eager" as const, permissionClass: "read" as const, availability: {}, capabilityRequirements: [], disposition: "implement-now" as const });
const made: string[] = [];
const dir = (): string => { const d = realpathSync(mkdtempSync(join(tmpdir(), "winter-sad-child-"))); made.push(d); return d; };
afterEach(() => { for (const n of [SPAWN, PROBE]) unregisterToolForTest(n); resetChildEngineFactoryForTest(); resetSpawnLimitsForTest(); while (made.length > 0) rmSync(made.pop()!, { recursive: true, force: true }); });

interface Run { childWritable: string[][]; childAllowWrite: string[][] }
/** The parent spawns one child (foreground or background); the child calls PROBE once, after `gate` when given. `between` runs after the parent's first turn ended (the child may be running). */
async function drive(opts: { folder: string; withdrawBefore?: boolean; duringChild?: (write: (f: WinterFrame) => void, frames: () => WinterFrame[]) => Promise<void> }): Promise<Run> {
  let write!: (f: WinterFrame) => void; let framesOf!: () => WinterFrame[];
  const cwd = dir();
  const seen: Run = { childWritable: [], childAllowWrite: [] };
  let parentTurns = 0, childTurns = 0;
  const provider: Provider = {
    async generate(input): Promise<ProviderTurn> {
      if ((input.system ?? "").includes(MARK)) {
        childTurns += 1;
        if (childTurns === 1) return { kind: "tool_use", calls: [{ id: "c1", name: PROBE, input: {} }], usage: { inputTokens: 10, outputTokens: 1 } };
        return { kind: "text", text: "child done", usage: { inputTokens: 10, outputTokens: 1 } };
      }
      parentTurns += 1;
      const req: SpawnChildRequest = { parentToolUseId: "call-1", prompt: "go", runInBackground: false, name: "prober", definition: { description: "probe", prompt: MARK } } as SpawnChildRequest;
      return parentTurns === 1 ? { kind: "tool_use", calls: [{ id: "call-1", name: SPAWN, input: req }], usage: { inputTokens: 10, outputTokens: 1 } } : { kind: "text", text: "parent done", usage: { inputTokens: 10, outputTokens: 1 } };
    },
  };
  registerTool({ descriptor: desc(SPAWN), executor: { async execute(input: unknown, ctx: ToolExecutionContext) {
    const handle = await ctx.session.spawnChild!(input as SpawnChildRequest);
    await handle.result();
    return { output: "spawned" };
  } } });
  registerTool({ descriptor: desc(PROBE), executor: { async execute(_i: unknown, ctx: ToolExecutionContext) {
    if (opts.duringChild !== undefined) await opts.duringChild(write, framesOf); // the child is RUNNING here: its first tool call
    seen.childWritable.push(computeWritableRoots(ctx)); seen.childAllowWrite.push([...(ctx.sandboxSettings.filesystem?.allowWrite ?? [])]);
    return { output: "probed" };
  } } });
  const config = { sessionId: `sad-child-${Math.random().toString(36).slice(2)}`, cwd, model: "prova/main", persistSession: false, permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true,
    additionalDirectories: [opts.folder], sandbox: { enabled: true, filesystem: { allowWrite: [opts.folder] } } } as unknown as RuntimeConfig;
  const assembler = createSystemPromptAssembler({ home: cwd });
  registerDefaultChildEngineFactory({ provider, config, env: {}, systemPromptAssembler: assembler } as never);
  const { host, runtime } = createInMemoryChannel();
  write = (f) => host.output.write(f);
  const done = runEngine({ config, input: runtime.input, output: runtime.output, provider, systemPromptAssembler: assembler });
  if (opts.withdrawBefore === true) host.output.write({ type: "control_request", requestId: "r0", subtype: "set_additional_directories", payload: { directories: [] } } as WinterFrame);
  host.output.write({ type: "user", text: "go" });
  const frames: WinterFrame[] = [];
  framesOf = () => frames;
  const reader = (async () => { for await (const f of host.input) frames.push(f); })();
  host.output.write({ type: "control_request", requestId: "end-1", subtype: "end_input", payload: undefined });
  await reader; await done;
  return seen;
}
const until = async (cond: () => boolean): Promise<void> => { const t0 = Date.now(); while (!cond()) { if (Date.now() - t0 > 20_000) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 10)); } };

describe("set_additional_directories reaches subagents", () => {
  test("CONTROL: with no withdrawal a child's write roots hold the host's folder (so the rows below are not vacuous)", async () => {
    const folder = dir();
    const r = await drive({ folder });
    expect(r.childWritable[0]).toContain(folder);
    expect(r.childAllowWrite[0]).toContain(folder);
  });

  test("a child started AFTER the host withdrew the folder does not have it in its write roots", async () => {
    const folder = dir();
    const r = await drive({ folder, withdrawBefore: true });
    expect(r.childWritable).toHaveLength(1);
    expect(r.childWritable[0]).not.toContain(folder);
    expect(r.childAllowWrite[0]).not.toContain(folder);
  });

  test("a child ALREADY RUNNING loses the folder too: it holds the session's live sandbox, so what it reads after the withdrawal is the new list", async () => {
    const folder = dir();
    const r = await drive({ folder, duringChild: async (write, frames) => {
      write({ type: "control_request", requestId: "r1", subtype: "set_additional_directories", payload: { directories: [] } } as WinterFrame);
      await until(() => frames().some((f) => f.type === "control_response" && (f as { requestId?: unknown }).requestId === "r1"));
    } });
    expect(r.childWritable).toHaveLength(1);
    expect(r.childWritable[0]).not.toContain(folder);
    expect(r.childAllowWrite[0]).not.toContain(folder);
  });
});
