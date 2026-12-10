// 0.0.109 (`hook_batch`): a run of consecutive host callbacks costs ONE host round trip, and nothing else
// changes. Each row runs the same callbacks twice -- through a host that answers `hook_batch` and through
// one that does not -- with the runtime's real runner/bridge and the SDK's real host handlers
// (hook-batch.test-support.ts), and compares everything a caller can observe: the composite, which
// callbacks ran and with what input, the audit records (outcome, decision, hook, a requestId and a
// duration), and the hook_started/hook_response frames.
import { describe, expect, test } from "bun:test";
import type { HookCallback, HookEvent, HookJSONOutput } from "@waifucave/clover-agent-sdk";
import { openSession, type HostHooks } from "./hook-batch.test-support.ts";
import type { RunHooksCallInfo, ToolInputValidator } from "./runner.ts";
import type { SourcedHookEntry } from "./registry.ts";

type Ran = { hook: string; input: unknown; aborted: boolean };
interface Row {
  name: string;
  event: HookEvent;
  /** Builds the host's hooks around a log of what ran; `turn` is the turn's abort a callback may pull. */
  hooks: (ran: Ran[], turn: AbortController) => HostHooks;
  call?: RunHooksCallInfo;
  validator?: ToolInputValidator;
  extraEntries?: SourcedHookEntry[];
  order?: string[];
  /** Expected round trips with the batch on, and the callbacks that ran (by name). */
  batchedTrips: { hook: number; hook_batch: number };
  ranNames: string[];
}

const COMMAND_HOOK: SourcedHookEntry = { id: "PreToolUse:user:0:0", event: "PreToolUse", source: "user", command: `printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"from the command"}}'` };
const READ: RunHooksCallInfo = { toolUseID: "call-1", toolName: "Read", input: { file_path: "/tmp/a" } };
const pre = (extra: Record<string, unknown> = {}): HookJSONOutput => ({ hookSpecificOutput: { hookEventName: "PreToolUse", ...extra } }) as HookJSONOutput;

/** A named callback that records its input and answers `answer` (a value, or a function of the signal). */
function cb(ran: Ran[], name: string, answer: HookJSONOutput | ((signal: AbortSignal) => Promise<HookJSONOutput>)): HookCallback {
  const fn: HookCallback = async (input, _id, { signal }) => {
    const entry: Ran = { hook: name, input: (input as { tool_input?: unknown }).tool_input, aborted: false };
    ran.push(entry);
    try {
      return typeof answer === "function" ? await answer(signal) : answer;
    } finally {
      entry.aborted = signal.aborted;
    }
  };
  Object.defineProperty(fn, "name", { value: name });
  return fn;
}
const never = (signal: AbortSignal): Promise<HookJSONOutput> => new Promise((resolve) => signal.addEventListener("abort", () => resolve({}), { once: true }));

const ROWS: Row[] = [
  {
    name: "three plain answers: all run, one batch",
    event: "PreToolUse",
    hooks: (ran) => ({ PreToolUse: [{ hooks: [cb(ran, "a", {}), cb(ran, "b", pre({ permissionDecision: "allow" })), cb(ran, "c", pre({ additionalContext: "c says hi" }))] }] }),
    batchedTrips: { hook: 0, hook_batch: 1 },
    ranNames: ["a", "b", "c"],
  },
  {
    name: "an ask in the middle does not stop the run",
    event: "PreToolUse",
    hooks: (ran) => ({ PreToolUse: [{ hooks: [cb(ran, "a", {}), cb(ran, "b", pre({ permissionDecision: "ask", permissionDecisionReason: "check" })), cb(ran, "c", {})] }] }),
    batchedTrips: { hook: 0, hook_batch: 1 },
    ranNames: ["a", "b", "c"],
  },
  {
    name: "updatedInput: the next callback sees the rewritten input (the host stops; the rest is asked again)",
    event: "PreToolUse",
    hooks: (ran) => ({ PreToolUse: [{ hooks: [cb(ran, "a", {}), cb(ran, "b", pre({ updatedInput: { file_path: "/tmp/b" } })), cb(ran, "c", {}), cb(ran, "d", {})] }] }),
    batchedTrips: { hook: 0, hook_batch: 2 },
    ranNames: ["a", "b", "c", "d"],
  },
  {
    name: "a deny stops the run: later callbacks never run and are recorded skipped",
    event: "PreToolUse",
    hooks: (ran) => ({ PreToolUse: [{ hooks: [cb(ran, "a", {}), cb(ran, "b", pre({ permissionDecision: "deny", permissionDecisionReason: "no" })), cb(ran, "c", {})] }] }),
    batchedTrips: { hook: 0, hook_batch: 1 },
    ranNames: ["a", "b"],
  },
  {
    name: "a legacy top-level block denies the same way",
    event: "PreToolUse",
    hooks: (ran) => ({ PreToolUse: [{ hooks: [cb(ran, "a", { decision: "block", reason: "legacy" }), cb(ran, "b", {})] }] }),
    batchedTrips: { hook: 0, hook_batch: 1 },
    ranNames: ["a"],
  },
  {
    name: "continue:false and systemMessage ride along; the run goes on",
    event: "PreToolUse",
    hooks: (ran) => ({ PreToolUse: [{ hooks: [cb(ran, "a", { continue: false, stopReason: "halt", systemMessage: "note" }), cb(ran, "b", {}), cb(ran, "c", {})] }] }),
    batchedTrips: { hook: 0, hook_batch: 1 },
    ranNames: ["a", "b", "c"],
  },
  {
    name: "a throw is that hook's error and the run goes on",
    event: "PreToolUse",
    hooks: (ran) => ({ PreToolUse: [{ hooks: [cb(ran, "a", {}), cb(ran, "b", async () => { throw new Error("boom"); }), cb(ran, "c", {})] }] }),
    // The host stops after a throw (fail-closed is the runner's call); the lone rest is a plain `hook`.
    batchedTrips: { hook: 1, hook_batch: 1 },
    ranNames: ["a", "b", "c"],
  },
  {
    name: "a fail-closed throw denies and stops the run",
    event: "PreToolUse",
    hooks: (ran) => ({ PreToolUse: [{ hooks: [cb(ran, "a", {})] }, { failClosed: true, hooks: [cb(ran, "b", async () => { throw new Error("floor down"); })] }, { hooks: [cb(ran, "c", {})] }] }),
    batchedTrips: { hook: 0, hook_batch: 1 },
    ranNames: ["a", "b"],
  },
  {
    name: "a timeout is per callback: that hook times out (its signal aborts) and the run goes on",
    event: "PreToolUse",
    hooks: (ran) => ({ PreToolUse: [{ hooks: [cb(ran, "a", {})] }, { timeout: 0.05, hooks: [cb(ran, "b", never)] }, { hooks: [cb(ran, "c", {})] }] }),
    batchedTrips: { hook: 1, hook_batch: 1 },
    ranNames: ["a", "b", "c"],
  },
  {
    name: "a fail-closed timeout denies and stops the run",
    event: "PreToolUse",
    hooks: (ran) => ({ PreToolUse: [{ hooks: [cb(ran, "a", {})] }, { timeout: 0.05, failClosed: true, hooks: [cb(ran, "b", never)] }, { hooks: [cb(ran, "c", {})] }] }),
    batchedTrips: { hook: 0, hook_batch: 1 },
    ranNames: ["a", "b"],
  },
  {
    name: "the turn aborts mid-run: the hook in flight is cancelled, no later callback runs, earlier results stand",
    event: "PreToolUse",
    hooks: (ran, turn) => ({ PreToolUse: [{ hooks: [cb(ran, "a", pre({ additionalContext: "a ran" })), cb(ran, "b", (signal) => { turn.abort(); return never(signal); }), cb(ran, "c", {}), cb(ran, "d", {})] }] }),
    batchedTrips: { hook: 0, hook_batch: 1 },
    ranNames: ["a", "b"],
  },
  {
    name: "an invalid updatedInput is a deny (the runner's schema check); nothing after it runs",
    event: "PreToolUse",
    validator: { validate: (_tool, input) => (typeof input["file_path"] === "string" ? { valid: true } : { valid: false, reason: "file_path required" }) },
    hooks: (ran) => ({ PreToolUse: [{ hooks: [cb(ran, "a", pre({ updatedInput: { nope: 1 } })), cb(ran, "b", {})] }] }),
    batchedTrips: { hook: 0, hook_batch: 1 },
    ranNames: ["a"],
  },
  {
    name: "a toolResult answer stops the run where one-by-one does",
    event: "PreToolUse",
    hooks: (ran) => ({ PreToolUse: [{ hooks: [cb(ran, "a", {}), cb(ran, "b", pre({ toolResult: { content: "answered" } })), cb(ran, "c", {})] }] }),
    batchedTrips: { hook: 1, hook_batch: 1 },
    ranNames: ["a", "b", "c"],
  },
  {
    name: "PostToolUse: additionalContext, a block reason and an updated output, two callbacks, one batch",
    event: "PostToolUse",
    call: { ...READ, payload: { tool_response: "file text" } },
    hooks: (ran) => ({ PostToolUse: [{ hooks: [cb(ran, "p1", { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "p1 ctx" } } as HookJSONOutput), cb(ran, "p2", { decision: "block", reason: "p2 says", hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: "short" } } as HookJSONOutput)] }] }),
    batchedTrips: { hook: 0, hook_batch: 1 },
    ranNames: ["p1", "p2"],
  },
  {
    name: "PostToolUse: a throw and a timeout never stop an observational run",
    event: "PostToolUse",
    call: { ...READ, payload: { tool_response: "file text" } },
    hooks: (ran) => ({ PostToolUse: [{ hooks: [cb(ran, "p1", async () => { throw new Error("x"); })] }, { timeout: 0.05, hooks: [cb(ran, "p2", never)] }, { hooks: [cb(ran, "p3", {})] }] }),
    batchedTrips: { hook: 0, hook_batch: 1 },
    ranNames: ["p1", "p2", "p3"],
  },
  {
    name: "PermissionRequest: an allow with updatedInput stops the batch; the rest sees the new input",
    event: "PermissionRequest",
    hooks: (ran) => ({ PermissionRequest: [{ hooks: [cb(ran, "r1", { hookSpecificOutput: { hookEventName: "PermissionRequest" } } as HookJSONOutput), cb(ran, "r2", { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput: { file_path: "/tmp/r2" } } } } as HookJSONOutput), cb(ran, "r3", {})] }] }),
    batchedTrips: { hook: 1, hook_batch: 1 },
    ranNames: ["r1", "r2", "r3"],
  },
  {
    name: "a command hook placed between callbacks runs in its place and breaks the run: sdk, command, sdk, sdk",
    event: "PreToolUse",
    hooks: (ran) => ({ PreToolUse: [{ hooks: [cb(ran, "a", {})] }, { hooks: [cb(ran, "c", {}), cb(ran, "d", {})] }] }),
    extraEntries: [COMMAND_HOOK],
    order: ["PreToolUse:sdk:0:0", COMMAND_HOOK.id, "PreToolUse:sdk:1:0", "PreToolUse:sdk:1:1"],
    batchedTrips: { hook: 1, hook_batch: 1 },
    ranNames: ["a", "c", "d"],
  },
  {
    name: "a session with a settings command hook still batches its consecutive callbacks (the source ranking puts the command first)",
    event: "PreToolUse",
    hooks: (ran) => ({ PreToolUse: [{ hooks: [cb(ran, "a", {}), cb(ran, "c", {}), cb(ran, "d", {})] }] }),
    extraEntries: [COMMAND_HOOK],
    batchedTrips: { hook: 0, hook_batch: 1 },
    ranNames: ["a", "c", "d"],
  },
];

function normalise(s: ReturnType<typeof openSession>, composite: unknown) {
  for (const r of s.audit) {
    if (r.outcome !== "skipped") {
      expect(typeof r.requestId).toBe("string");
      expect(typeof r.durationMs).toBe("number");
    }
  }
  return {
    composite,
    audit: s.audit.map(({ uuid: _u, requestId: _r, durationMs: _d, ...rest }) => rest),
    lifecycle: s.lifecycle,
  };
}

async function runOnce(row: Row, batch: boolean) {
  const ran: Ran[] = [];
  const turn = new AbortController();
  const s = openSession({ hooks: row.hooks(ran, turn), batch, ...(row.extraEntries !== undefined ? { extraEntries: row.extraEntries } : {}), ...(row.order !== undefined ? { order: row.order } : {}) });
  try {
    const composite = await s.run(row.event, row.call ?? READ, { signal: turn.signal, ...(row.validator !== undefined ? { validator: row.validator } : {}) });
    // Let a callback the runner stopped waiting for settle, so `aborted` is read after its signal fired.
    await new Promise((r) => setTimeout(r, 120));
    return { seen: normalise(s, composite), ran, counts: { ...s.counts }, requests: s.requests };
  } finally {
    s.close();
  }
}

describe("hook_batch: the same results as one request per callback", () => {
  for (const row of ROWS) {
    test(row.name, async () => {
      const one = await runOnce(row, false);
      const batched = await runOnce(row, true);
      expect(batched.seen).toEqual(one.seen);
      expect(batched.ran).toEqual(one.ran);
      expect(one.ran.map((r) => r.hook)).toEqual(row.ranNames);
      // One by one: a `hook` request per callback that ran, never a batch.
      expect(one.counts).toEqual({ hook: row.ranNames.length, hook_batch: 0 });
      expect(batched.counts).toEqual(row.batchedTrips);
    });
  }
});

describe("hook_batch: negotiation and wire", () => {
  test("a host that did not say it answers hook_batch gets the one-by-one wire unchanged: one `hook` request per callback, the request shape of before", async () => {
    const ran: Ran[] = [];
    const s = openSession({ hooks: { PreToolUse: [{ hooks: [cb(ran, "a", {}), cb(ran, "b", {}), cb(ran, "c", {})] }] }, batch: false });
    await s.run("PreToolUse", READ);
    s.close();
    expect(s.requests.map((r) => r.subtype)).toEqual(["hook", "hook", "hook"]);
    for (const [i, r] of s.requests.entries()) {
      expect(Object.keys(r.payload as object).sort()).toEqual(["event", "hookId", "input", "policyVersion", "requestId", "sessionId", "toolName", "toolUseID"]);
      expect((r.payload as { hookId: string }).hookId).toBe(`PreToolUse:sdk:0:${i}`);
      expect(r.requestId).toBe((r.payload as { requestId: string }).requestId);
    }
  });

  test("a lone callback is still one `hook` request, even with the batch on", async () => {
    const ran: Ran[] = [];
    const s = openSession({ hooks: { PreToolUse: [{ hooks: [cb(ran, "a", {})] }] }, batch: true });
    await s.run("PreToolUse", READ);
    s.close();
    expect(s.requests.map((r) => r.subtype)).toEqual(["hook"]);
  });

  test("the batch carries each callback's own requestId, hookId and timeout, and the input once per callback", async () => {
    const ran: Ran[] = [];
    const s = openSession({ hooks: { PreToolUse: [{ hooks: [cb(ran, "a", {})] }, { timeout: 7, hooks: [cb(ran, "b", {})] }] }, batch: true });
    await s.run("PreToolUse", READ, { timeouts: { gatingTimeoutMs: 60_000 } });
    s.close();
    expect(s.requests.map((r) => r.subtype)).toEqual(["hook_batch"]);
    const reqs = (s.requests[0]!.payload as { requests: Array<{ hookId: string; requestId: string; timeoutMs: number; input: unknown }> }).requests;
    expect(reqs.map((r) => [r.hookId, r.timeoutMs])).toEqual([["PreToolUse:sdk:0:0", 60_000], ["PreToolUse:sdk:1:0", 7_000]]);
    expect(new Set(reqs.map((r) => r.requestId)).size).toBe(2);
    expect(s.audit.map((r) => r.requestId)).toEqual(reqs.map((r) => r.requestId));
    expect(reqs.every((r) => JSON.stringify(r.input) === JSON.stringify(READ.input))).toBe(true);
  });

  test("three PreToolUse and two PostToolUse callbacks: five round trips one by one, two batched", async () => {
    for (const batch of [false, true]) {
      const ran: Ran[] = [];
      const s = openSession({ hooks: { PreToolUse: [{ hooks: [cb(ran, "a", {}), cb(ran, "b", {}), cb(ran, "c", {})] }], PostToolUse: [{ hooks: [cb(ran, "p", {}), cb(ran, "q", {})] }] }, batch });
      await s.run("PreToolUse", READ);
      await s.run("PostToolUse", { ...READ, payload: { tool_response: "x" } });
      s.close();
      expect(s.counts.hook + s.counts.hook_batch).toBe(batch ? 2 : 5);
    }
  });
});

describe("hook_batch: a host that never answers", () => {
  test("the runner's backstop ends the wait once: every callback of the batch is a timeout, as each is one by one", async () => {
    const { createRpcBridge } = await import("../rpc/bridge.ts");
    const { createBridgeHookInvoker } = await import("./bridge-invoker.ts");
    const { buildHookRegistry } = await import("./registry.ts");
    const { runHooks } = await import("./runner.ts");
    const outcomes: Record<string, string[]> = {};
    for (const batch of [false, true]) {
      const subtypes: string[] = [];
      const bridge = createRpcBridge({ write: (f) => void (f.type === "control_request" && subtypes.push((f as { subtype: string }).subtype)), end() {} });
      const entries: SourcedHookEntry[] = [0, 1, 2].map((i) => ({ id: `PreToolUse:sdk:0:${i}`, event: "PreToolUse", source: "sdk", timeoutMs: 50 }));
      const audit: string[] = [];
      const t0 = Date.now();
      await runHooks("PreToolUse", READ, {
        registry: buildHookRegistry(entries, { trustedWorkspace: true }),
        invoker: createBridgeHookInvoker(bridge, { batch }),
        audit: { record: (r) => void audit.push(r.outcome) },
        sessionId: "s",
        policyVersion: 1,
        mcpProvenance: () => undefined,
      });
      outcomes[batch ? "batched" : "one-by-one"] = audit;
      expect(subtypes).toEqual(batch ? ["hook_batch"] : ["hook", "hook", "hook"]);
      // One backstop (3 x 50 ms + slack + the cancel grace), never one per callback.
      if (batch) expect(Date.now() - t0).toBeLessThan(6_000);
    }
    expect(outcomes["batched"]).toEqual(outcomes["one-by-one"]!);
    expect(outcomes["one-by-one"]).toEqual(["timeout", "timeout", "timeout"]);
  }, 15_000);
});

describe("hook_batch: a session that refuses the subtype", () => {
  test("a host without the handler answers unhandled_subtype: nothing ran, the run goes one by one, and later runs never try again", async () => {
    const results: Record<string, unknown> = {};
    for (const variant of ["one-by-one", "refused"] as const) {
      const ran: Ran[] = [];
      const s = openSession({ hooks: { PreToolUse: [{ hooks: [cb(ran, "a", {}), cb(ran, "b", pre({ additionalContext: "b" })), cb(ran, "c", {})] }] }, batch: variant === "refused", hostAnswersBatch: false });
      const first = await s.run("PreToolUse", READ);
      const second = await s.run("PreToolUse", READ);
      s.close();
      results[variant] = { first, second, ran, seen: normalise(s, null) };
      if (variant === "refused") expect(s.requests.map((r) => r.subtype)).toEqual(["hook_batch", "hook", "hook", "hook", "hook", "hook", "hook"]);
    }
    expect(results["refused"]).toEqual(results["one-by-one"]);
  });
});
