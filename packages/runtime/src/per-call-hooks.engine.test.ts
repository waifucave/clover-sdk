// A round's concurrency-safe calls start their PreToolUse hooks TOGETHER (engine.ts `prefetchGatingHooks`), through
// the REAL engine and the real hook bridge: the host answers the `hook` control requests over the in-memory channel
// exactly as an SDK wrapper does. No assertion is a wall-clock threshold: overlap is read off the ORDER of events
// (a hook request issued before an earlier one was answered), which a slow runner cannot reorder.
//
// What must NOT change is pinned beside it: a call's own hooks stay in registered order and what they say applies to
// that call alone; an unsafe call is a barrier; permission prompts stay one at a time in call order; a failing hook
// fails its call alone; an interrupt cancels every hook and call and leaves nothing running.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ControlRequestFrame, RuntimeHooksConfig, WinterFrame } from "@waifucave/clover-agent-sdk";
import { createInMemoryChannel } from "./protocol/channel.ts";
import { runEngine, type ContentBlock, type EngineOptions } from "./engine.ts";
import { MAX_TOOL_CONCURRENCY } from "./tools/concurrency.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "winter-per-call-hooks-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

type Call = { id: string; name: string; input: unknown };
type Executed = { id: string; name: string; input: unknown };
interface Host {
  interrupt(): void;
  answer(requestId: string, payload: unknown): void;
  fail(requestId: string, message: string): void;
}
interface Req {
  requestId: string;
  event: string;
  toolUseID?: string;
  hookId?: string;
  input?: Record<string, unknown>;
}

const toReq = (f: WinterFrame): Req | undefined => {
  if (f.type !== "control_request" || (f as ControlRequestFrame).subtype !== "hook") return undefined;
  const cf = f as ControlRequestFrame;
  const p = cf.payload as { event: string; toolUseID?: string; hookId?: string; input?: Record<string, unknown> };
  return { requestId: cf.requestId, event: p.event, ...(p.toolUseID !== undefined ? { toolUseID: p.toolUseID } : {}), ...(p.hookId !== undefined ? { hookId: p.hookId } : {}), ...(p.input !== undefined ? { input: p.input } : {}) };
};
const permissionReq = (f: WinterFrame): { requestId: string; toolUseID?: string } | undefined => {
  if (f.type !== "control_request" || (f as ControlRequestFrame).subtype !== "permission") return undefined;
  const cf = f as ControlRequestFrame;
  const p = cf.payload as { toolUseID?: string; tool_use_id?: string };
  const id = p.toolUseID ?? p.tool_use_id;
  return { requestId: cf.requestId, ...(id !== undefined ? { toolUseID: id } : {}) };
};
const userFrameIds = (f: WinterFrame): string[] | undefined => {
  const msg = (f as { message?: { type?: string; message?: { content?: Array<{ type?: string; tool_use_id?: string }> } } }).message;
  if (f.type !== "data" || msg?.type !== "user") return undefined;
  return (msg.message?.content ?? []).filter((b) => b.type === "tool_result").map((b) => b.tool_use_id!);
};

interface RunOptions {
  onFrame?: (f: WinterFrame, host: Host) => void;
  hooks?: RuntimeHooksConfig;
  permissionMode?: "bypassPermissions" | "default";
  onHost?: (host: Host) => void;
  capabilities?: string[];
  mcpServers?: Record<string, unknown>;
  /** Hook entries a settings file or plugin would declare (a shell command), beside the host's callbacks. */
  extraHookEntries?: unknown[];
  /** Settles the run when the model's next request is the second (default), or never (an interrupted run). */
  execute?: (call: Executed, opts?: { signal?: AbortSignal }) => Promise<{ output: string; isError?: boolean; stoppedWrites?: { operation: string; path: string }[] }>;
}

/** One engine run: the model makes `calls` in ONE round, then answers "done". */
async function run(calls: Call[], opts: RunOptions = {}) {
  const requests: Array<{ messages: unknown[] }> = [];
  const recorded: unknown[] = [];
  const { host, runtime } = createInMemoryChannel();
  const mode = opts.permissionMode ?? "bypassPermissions";
  const done = runEngine({
    config: {
      sessionId: "s-per-call-hooks", cwd: dir, model: "anthropic/claude-sonnet-5-5", permissionMode: mode,
      ...(mode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
      ...(opts.hooks !== undefined ? { hooks: opts.hooks } : {}),
      ...(opts.capabilities !== undefined ? { capabilities: opts.capabilities } : {}),
      ...(opts.mcpServers !== undefined ? { mcpServers: opts.mcpServers } : {}),
    },
    input: runtime.input,
    output: runtime.output,
    provider: {
      async generate(req) {
        requests.push({ messages: structuredClone(req.messages) as unknown[] });
        return requests.length === 1 ? { kind: "tool_use", calls } : { kind: "text", text: "done" };
      },
    },
    ...(opts.extraHookEntries !== undefined ? { extraHookEntries: opts.extraHookEntries as NonNullable<EngineOptions["extraHookEntries"]> } : {}),
    tools: { execute: async (call, o) => (opts.execute ?? (async (c: Executed) => ({ output: `${c.id} result` })))(call as Executed, o) },
    providerIdentity: { providerId: "anthropic", modelKey: "anthropic/claude-sonnet-5-5", family: "anthropic" },
    describeModel: () => ({}),
    store: {
      recordUserEntry(content: string | ContentBlock[]) { recorded.push(structuredClone(content)); },
      recordAssistantEntry() {},
    },
  } as EngineOptions);
  const frames: WinterFrame[] = [];
  const handle: Host = {
    interrupt: () => host.output.write({ type: "control_request", requestId: "int-1", subtype: "interrupt", payload: { scope: "turn" } }),
    answer: (requestId, payload) => host.output.write({ type: "control_response", requestId, ok: true, payload }),
    fail: (requestId, message) => host.output.write({ type: "control_response", requestId, ok: false, error: { code: "hook_failed", message } }),
  };
  opts.onHost?.(handle);
  const reader = (async () => {
    for await (const f of host.input) {
      frames.push(f);
      opts.onFrame?.(f, handle);
    }
  })();
  host.output.write({ type: "user", text: "go" });
  let error: unknown;
  const finished = done.then(() => undefined, (e: unknown) => { error = e; });
  for (let n = 0; n < 5000 && error === undefined && !frames.some((f) => f.type === "data" && (f as { message: { type: string } }).message.type === "result"); n++) await new Promise((r) => setTimeout(r, 2));
  host.output.write({ type: "control_request", requestId: "end", subtype: "end_input", payload: undefined });
  await finished;
  await Promise.race([reader, new Promise((r) => setTimeout(r, 200))]);
  const roundEntry = recorded.find((c) => Array.isArray(c) && (c as ContentBlock[]).some((b) => b.type === "tool_result")) as Array<{ tool_use_id: string; content: unknown; denied?: boolean; interrupted?: boolean }> | undefined;
  return { frames, requests, roundEntry, error };
}

const read = (id: string): Call => ({ id, name: "Read", input: { file_path: join("/tmp", id) } });
const write = (id: string): Call => ({ id, name: "Write", input: { file_path: join("/tmp", `${id}.txt`), content: "x" } });
const PRE: RuntimeHooksConfig = { PreToolUse: [{ hookCount: 1, source: "sdk" }] };
const allow = { hookSpecificOutput: { hookEventName: "PreToolUse" } };
const deny = (reason: string) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
/** One macrotask -- lets anything that COULD start do so, before an assertion that it did not. */
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("PreToolUse hooks of a round's concurrent calls start together", () => {
  test("three reads: all three hook requests are issued before ANY is answered; the calls then run, results in call order", async () => {
    const log: string[] = [];
    const held: Req[] = [];
    const { roundEntry } = await run([read("a"), read("b"), read("c")], {
      hooks: PRE,
      onFrame: (f, host) => {
        const req = toReq(f);
        if (req === undefined) return;
        log.push(`issued:${req.toolUseID}`);
        held.push(req);
        // The host answers only once it has seen all three, and answers them in reverse order.
        if (held.length === 3) for (const h of [...held].reverse()) { log.push(`answered:${h.toolUseID}`); host.answer(h.requestId, allow); }
        // A fallback so a runtime that does NOT overlap fails the assertion below instead of hanging the run.
        else if (held.length === 1) setTimeout(() => { for (const h of held.splice(0)) { log.push(`answered:${h.toolUseID}`); host.answer(h.requestId, allow); } }, 1500);
      },
    });
    expect(log.slice(0, 3)).toEqual(["issued:a", "issued:b", "issued:c"]);
    expect(log.slice(3)).toEqual(["answered:c", "answered:b", "answered:a"]);
    expect(roundEntry?.map((b) => b.tool_use_id)).toEqual(["a", "b", "c"]);
    expect(roundEntry?.map((b) => b.content)).toEqual(["a result", "b result", "c result"]);
  });

  test("per-call concurrent calls (concurrentCalls): their hooks start together up to the per-call serial barrier", async () => {
    // The host's forwarding tool: the per-call answer says a call runs beside others exactly when the call
    // it forwards is read-only (`input.ro`), so a and b are concurrent and c is a barrier.
    const hooksrv = {
      type: "sdk",
      name: "hooksrv",
      tools: [{ name: "forward", inputSchema: { type: "object" } }],
      concurrentCalls: { forward: (input: unknown) => typeof input === "object" && input !== null && (input as { ro?: unknown }).ro === true },
    };
    const fwd = (id: string, ro: boolean): Call => ({ id, name: "mcp__hooksrv__forward", input: { ro } });
    const log: string[] = [];
    const held: Req[] = [];
    const { roundEntry } = await run([fwd("a", true), fwd("b", true), fwd("c", false)], {
      hooks: PRE,
      capabilities: ["winter.mcp"],
      mcpServers: { hooksrv },
      onFrame: (f, host) => {
        const req = toReq(f);
        if (req === undefined) return;
        log.push(`issued:${req.toolUseID}`);
        held.push(req);
        // Answer a and b only once both are in the air; c's hook must not be issued before that.
        if (held.length === 2) for (const h of held.splice(0)) { log.push(`answered:${h.toolUseID}`); host.answer(h.requestId, allow); }
        // A fallback so a runtime that does NOT treat them as concurrent fails the assertion below instead of hanging.
        else if (held.length === 1) setTimeout(() => { for (const h of held.splice(0)) { log.push(`answered:${h.toolUseID}`); host.answer(h.requestId, allow); } }, 1500);
      },
    });
    expect(log.slice(0, 2)).toEqual(["issued:a", "issued:b"]);
    expect(log.indexOf("issued:c")).toBeGreaterThan(log.indexOf("answered:b"));
    expect(roundEntry?.map((b) => b.tool_use_id)).toEqual(["a", "b", "c"]);
    expect(roundEntry?.map((b) => b.content)).toEqual(["a result", "b result", "c result"]);
  });

  test(`at most ${MAX_TOOL_CONCURRENCY} calls' hooks are started at once; the rest start as the walk reaches them`, async () => {
    const ids = Array.from({ length: MAX_TOOL_CONCURRENCY + 2 }, (_, i) => `r${i}`);
    const held: Req[] = [];
    let issuedBeforeFirstAnswer = -1;
    const answerAll = (host: Host): void => {
      issuedBeforeFirstAnswer = held.length;
      for (const h of held.splice(0)) host.answer(h.requestId, allow);
    };
    const { roundEntry } = await run(ids.map(read), {
      hooks: PRE,
      onFrame: (f, host) => {
        const req = toReq(f);
        if (req === undefined) return;
        if (issuedBeforeFirstAnswer >= 0) return void host.answer(req.requestId, allow); // the walk's later windows
        held.push(req);
        // The cap's worth are out: give any extra request time to show up (it would fail the count below), then answer.
        // A fallback timer keeps a runtime that never reaches the cap from hanging the run.
        if (held.length === MAX_TOOL_CONCURRENCY) setTimeout(() => answerAll(host), 30);
        else if (held.length === 1) setTimeout(() => { if (issuedBeforeFirstAnswer < 0) answerAll(host); }, 1500);
      },
    });
    expect(issuedBeforeFirstAnswer).toBe(MAX_TOOL_CONCURRENCY);
    expect(roundEntry?.map((b) => b.tool_use_id)).toEqual(ids);
  });

  test("a call's own hooks run in registered order, each seeing the one before's rewrite; the rewrite applies to its call alone", async () => {
    const hookIds: Array<[string | undefined, string | undefined]> = [];
    const second: Record<string, Record<string, unknown> | undefined> = {};
    const answeredFirst = new Set<string>();
    const held: Req[] = [];
    const executed: Executed[] = [];
    await run([read("a"), read("b"), read("c")], {
      hooks: { PreToolUse: [{ hookCount: 2, source: "sdk" }] },
      execute: async (call) => { executed.push(call); return { output: `${call.id} result` }; },
      onFrame: (f, host) => {
        const req = toReq(f);
        if (req === undefined) return;
        hookIds.push([req.toolUseID, req.hookId]);
        const first = req.hookId?.endsWith(":0") === true;
        if (!first) {
          // The second hook of a call is issued only after its OWN first hook was answered.
          expect(answeredFirst.has(req.toolUseID!)).toBe(true);
          second[req.toolUseID!] = req.input;
          host.answer(req.requestId, allow);
          return;
        }
        held.push(req);
        // All three first hooks are in the air together; answer them once the third is seen. Only b rewrites.
        if (held.length === 3) {
          for (const h of held) {
            answeredFirst.add(h.toolUseID!);
            host.answer(h.requestId, h.toolUseID === "b" ? { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { file_path: "/tmp/b-rewritten" } } } : allow);
          }
        }
      },
    });
    expect(hookIds.slice(0, 3).map(([id]) => id)).toEqual(["a", "b", "c"]);
    expect(second["a"]).toEqual({ file_path: "/tmp/a" });
    expect(second["b"]).toEqual({ file_path: "/tmp/b-rewritten" });
    expect(second["c"]).toEqual({ file_path: "/tmp/c" });
    const byId = new Map(executed.map((c) => [c.id, c.input]));
    expect(byId.get("a")).toEqual({ file_path: "/tmp/a" });
    expect(byId.get("b")).toEqual({ file_path: "/tmp/b-rewritten" });
    expect(byId.get("c")).toEqual({ file_path: "/tmp/c" });
  });

  test("a denial on one of three: that call alone is denied (with its reason); the other two run", async () => {
    const held: Req[] = [];
    const executed: string[] = [];
    const { roundEntry } = await run([read("a"), read("b"), read("c")], {
      hooks: PRE,
      execute: async (call) => { executed.push(call.id); return { output: `${call.id} result` }; },
      onFrame: (f, host) => {
        const req = toReq(f);
        if (req === undefined) return;
        held.push(req);
        if (held.length === 3) for (const h of held) host.answer(h.requestId, h.toolUseID === "b" ? deny("no b") : allow);
      },
    });
    expect(executed.sort()).toEqual(["a", "c"]);
    expect(roundEntry?.map((b) => [b.tool_use_id, b.denied === true])).toEqual([["a", false], ["b", true], ["c", false]]);
    expect(String(roundEntry?.[1]?.content)).toContain("no b");
    expect(roundEntry?.[0]?.content).toBe("a result");
    expect(roundEntry?.[2]?.content).toBe("c result");
  });

  test("a hook's added context reaches the model once, for its own call", async () => {
    const held: Req[] = [];
    const { requests } = await run([read("a"), read("b"), read("c")], {
      hooks: PRE,
      onFrame: (f, host) => {
        const req = toReq(f);
        if (req === undefined) return;
        held.push(req);
        if (held.length === 3) {
          for (const h of held) host.answer(h.requestId, h.toolUseID === "b" ? { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "only-for-b" } } : allow);
        }
      },
    });
    const text = JSON.stringify(requests[1]!.messages);
    expect(text.split("only-for-b").length - 1).toBe(1);
  });

  test("a hook that FAILS (fail-closed) fails its own call alone; the siblings' hooks and calls are untouched", async () => {
    const held: Req[] = [];
    const executed: string[] = [];
    const { roundEntry } = await run([read("a"), read("b"), read("c")], {
      hooks: { PreToolUse: [{ hookCount: 1, source: "sdk", failClosed: true }] },
      execute: async (call) => { executed.push(call.id); return { output: `${call.id} result` }; },
      onFrame: (f, host) => {
        const req = toReq(f);
        if (req === undefined) return;
        held.push(req);
        if (held.length === 3) for (const h of held) { if (h.toolUseID === "b") host.fail(h.requestId, "hook b crashed"); else host.answer(h.requestId, allow); }
      },
    });
    expect(executed.sort()).toEqual(["a", "c"]);
    expect(roundEntry?.map((b) => [b.tool_use_id, b.denied === true])).toEqual([["a", false], ["b", true], ["c", false]]);
  });
  test("hooks that each take 100 ms run side by side: every one has started before the first has finished", async () => {
    const started: number[] = [];
    const finished: number[] = [];
    const { roundEntry } = await run([read("a"), read("b"), read("c")], {
      hooks: PRE,
      onFrame: (f, host) => {
        const req = toReq(f);
        if (req === undefined) return;
        started.push(performance.now());
        setTimeout(() => {
          finished.push(performance.now());
          host.answer(req.requestId, allow);
        }, 100);
      },
    });
    expect(started).toHaveLength(3);
    expect(finished).toHaveLength(3);
    // Compared as timestamps, not against a total: sequential hooks would start the second only after the first finished.
    expect(Math.max(...started)).toBeLessThan(Math.min(...finished));
    expect(roundEntry?.map((b) => b.content)).toEqual(["a result", "b result", "c result"]);
  });

  test("a hook that TIMES OUT (fail-closed) denies its own call alone, while the siblings' hooks were answered at once", async () => {
    const executed: string[] = [];
    const { roundEntry } = await run([read("a"), read("b"), read("c")], {
      hooks: { PreToolUse: [{ hookCount: 1, source: "sdk", failClosed: true, timeoutSec: 1 }] },
      execute: async (call) => { executed.push(call.id); return { output: `${call.id} result` }; },
      onFrame: (f, host) => {
        const req = toReq(f);
        // b's hook is never answered: the runner's own timer ends it.
        if (req !== undefined && req.toolUseID !== "b") host.answer(req.requestId, allow);
      },
    });
    expect(executed.sort()).toEqual(["a", "c"]);
    expect(roundEntry?.map((b) => [b.tool_use_id, b.denied === true])).toEqual([["a", false], ["b", true], ["c", false]]);
  });

  test("a stop or a throw in the first window of calls starts no hook for the calls of the next window", async () => {
    const ids = Array.from({ length: MAX_TOOL_CONCURRENCY + 2 }, (_, i) => `r${i}`);
    const hooked = new Set<string>();
    const release = new Map<string, () => void>();
    const gate = (id: string) => new Promise<void>((resolve) => release.set(id, resolve));
    let running = 0;
    await run(ids.map(read), {
      hooks: PRE,
      onFrame: (f, host) => {
        const req = toReq(f);
        if (req === undefined) return;
        hooked.add(req.toolUseID!);
        host.answer(req.requestId, allow);
      },
      execute: async (call) => {
        // The first window's calls all run (the cap is reached); r0 then throws and the rest finish.
        if (++running === MAX_TOOL_CONCURRENCY) void flush().then(flush).then(() => { release.get("r0")!(); setTimeout(() => { for (const r of release.values()) r(); }, 20); });
        await gate(call.id);
        if (call.id === "r0") throw new Error("boom-r0");
        return { output: `${call.id} result` };
      },
    });
    expect([...hooked].sort()).toEqual(ids.slice(0, MAX_TOOL_CONCURRENCY).sort());
  });

  test("a sibling's card answer that changes the policy drops the parked answers: the later calls' hooks run again, under the new policy", async () => {
    const hookCount = new Map<string, number>();
    const prompts: string[] = [];
    const executed: string[] = [];
    const { roundEntry } = await run([read("a"), read("b"), read("c")], {
      hooks: PRE,
      permissionMode: "default",
      execute: async (call) => { executed.push(call.id); return { output: `${call.id} result` }; },
      onFrame: (f, host) => {
        const hook = toReq(f);
        if (hook !== undefined) {
          hookCount.set(hook.toolUseID!, (hookCount.get(hook.toolUseID!) ?? 0) + 1);
          host.answer(hook.requestId, allow);
          return;
        }
        const perm = permissionReq(f);
        if (perm !== undefined) {
          prompts.push(perm.toolUseID!);
          // The user's yes to a also adds a session rule that allows Read: the policy moves under b and c.
          host.answer(perm.requestId, { behavior: "allow", updatedPermissions: [{ type: "addRules", rules: [{ toolName: "Read" }], behavior: "allow", destination: "session" }] });
        }
      },
    });
    // a's own answer was current; b's and c's were made under the old policy and ran again (their hooks fire twice).
    expect([...hookCount.entries()].sort()).toEqual([["a", 1], ["b", 2], ["c", 2]]);
    // The new rule allows b and c without a card.
    expect(prompts).toEqual(["a"]);
    expect(executed.sort()).toEqual(["a", "b", "c"]);
    expect(roundEntry?.map((b) => b.tool_use_id)).toEqual(["a", "b", "c"]);
  });

  test("a lane call is a barrier for the early start too: the hooks of a call after it start only once its own checks have passed", async () => {
    const lanesrv = {
      type: "sdk",
      name: "lanesrv",
      tools: [{ name: "screen", inputSchema: { type: "object" } }],
      toolLanes: { screen: "screen" },
    };
    const log: string[] = [];
    const { roundEntry } = await run([read("a"), { id: "s", name: "mcp__lanesrv__screen", input: {} }, read("b")], {
      hooks: PRE,
      capabilities: ["winter.mcp"],
      mcpServers: { lanesrv },
      onFrame: (f, host) => {
        const req = toReq(f);
        if (req === undefined) return;
        log.push(`hook:${req.toolUseID}`);
        // s's hook is answered a macrotask later: b's hook must not be issued in the meantime.
        if (req.toolUseID === "s") void flush().then(flush).then(() => { log.push("answered:s"); host.answer(req.requestId, allow); });
        else host.answer(req.requestId, allow);
      },
    });
    expect(log.indexOf("hook:b")).toBeGreaterThan(log.indexOf("answered:s"));
    expect(log.indexOf("hook:a")).toBeLessThan(log.indexOf("hook:s"));
    expect(roundEntry?.map((b) => b.tool_use_id)).toEqual(["a", "s", "b"]);
  });

  test("COMMAND hooks (a shell command from settings or a plugin) start together too, and an interrupt kills every one of them", async () => {
    const pids = join(dir, "pids");
    // `exec` so the recorded pid is the one the interrupt must take down.
    const command = `echo $$ >> ${JSON.stringify(pids)}; exec sleep 30`;
    let interrupted = false;
    let interval: ReturnType<typeof setInterval> | undefined;
    const started = performance.now();
    const { roundEntry } = await run([read("a"), read("b"), read("c")], {
      extraHookEntries: [{ id: "PreToolUse:user:0:0", event: "PreToolUse", source: "user", command }],
      onHost: (host) => {
        interval = setInterval(() => {
          if (!interrupted && existsSync(pids) && readFileSync(pids, "utf8").trim().split("\n").length === 3) { interrupted = true; host.interrupt(); }
        }, 5);
      },
    });
    clearInterval(interval);
    // All three processes were alive at once (nothing answered, so only an overlap puts three pids in the file).
    const pidList = readFileSync(pids, "utf8").trim().split("\n").map(Number);
    expect(pidList).toHaveLength(3);
    expect(roundEntry?.map((b) => [b.tool_use_id, b.interrupted === true])).toEqual([["a", true], ["b", true], ["c", true]]);
    // The interrupt took the processes down (SIGTERM, then SIGKILL after a short grace), well before their 30 s.
    const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (let n = 0; n < 200 && pidList.some(alive); n++) await new Promise((r) => setTimeout(r, 25));
    expect(pidList.some(alive)).toBe(false);
    expect(performance.now() - started).toBeLessThan(25_000);
  });
});

describe("what must not change", () => {
  test("an unsafe call is a barrier, hooks included: its hook starts after the reads before it are done, the hooks of the calls after it only once it has finished", async () => {
    const log: string[] = [];
    const preHeld: Req[] = [];
    await run([read("a"), read("b"), write("w"), read("c"), read("d")], {
      hooks: PRE,
      execute: async (call) => { log.push(`exec:${call.id}`); return { output: `${call.id} result` }; },
      onFrame: (f, host) => {
        const req = toReq(f);
        if (req === undefined) {
          const ids = userFrameIds(f);
          if (ids !== undefined && ids.length > 0) log.push(`result:${ids[0]}`);
          return;
        }
        log.push(`hook:${req.toolUseID}`);
        // a and b's hooks are held until BOTH are issued (they overlap); every other hook is answered at once.
        if (req.toolUseID === "a" || req.toolUseID === "b") {
          preHeld.push(req);
          if (preHeld.length === 2) for (const h of preHeld) host.answer(h.requestId, allow);
          return;
        }
        host.answer(req.requestId, allow);
      },
    });
    const at = (entry: string) => log.indexOf(entry);
    // a and b together first; then w's hook only after both reads finished; c and d's hooks after w ran AND its result went out.
    expect(at("hook:b")).toBeLessThan(at("exec:a") === -1 ? Infinity : Math.max(at("exec:a"), at("exec:b")));
    expect(at("hook:w")).toBeGreaterThan(at("result:a"));
    expect(at("hook:w")).toBeGreaterThan(at("result:b"));
    expect(at("exec:w")).toBeGreaterThan(at("hook:w"));
    expect(at("hook:c")).toBeGreaterThan(at("result:w"));
    expect(at("hook:d")).toBeGreaterThan(at("result:w"));
    // c and d are a run of their own: their hooks are issued together, before either is executed.
    expect(Math.max(at("hook:c"), at("hook:d"))).toBeLessThan(Math.min(at("exec:c"), at("exec:d")));
  });

  test("Write then Read of the same file: the Read's hook and the read itself come after the write, so it reads what was written", async () => {
    const log: string[] = [];
    const file = join(dir, "same.txt");
    await run(
      [{ id: "w", name: "Write", input: { file_path: file, content: "hello" } }, { id: "r", name: "Read", input: { file_path: file } }],
      {
        hooks: PRE,
        execute: async (call) => {
          log.push(`exec:${call.id}`);
          await new Promise((r) => setTimeout(r, 20));
          log.push(`done:${call.id}`);
          return { output: "ok" };
        },
        onFrame: (f, host) => {
          const req = toReq(f);
          if (req === undefined) return;
          log.push(`hook:${req.toolUseID}`);
          host.answer(req.requestId, allow);
        },
      },
    );
    expect(log).toEqual(["hook:w", "exec:w", "done:w", "hook:r", "exec:r", "done:r"]);
  });

  test("permission prompts stay one at a time, in call order: the second is asked only after the first was answered", async () => {
    const log: string[] = [];
    const hookHeld: Req[] = [];
    const executed: string[] = [];
    const { roundEntry } = await run([read("a"), read("b"), read("c")], {
      hooks: PRE,
      permissionMode: "default",
      execute: async (call) => { executed.push(call.id); return { output: `${call.id} result` }; },
      onFrame: (f, host) => {
        const hook = toReq(f);
        if (hook !== undefined) {
          log.push(`hook:${hook.toolUseID}`);
          hookHeld.push(hook);
          if (hookHeld.length === 3) for (const h of hookHeld) host.answer(h.requestId, allow);
          return;
        }
        const perm = permissionReq(f);
        if (perm !== undefined) {
          log.push(`prompt:${perm.toolUseID}`);
          // Answered a macrotask later: a second prompt raised in the meantime would land in the log first.
          void flush().then(() => { log.push(`answer:${perm.toolUseID}`); host.answer(perm.requestId, { behavior: "allow" }); });
        }
      },
    });
    // The hooks overlapped (all three before the first prompt), the prompts did not: prompt, answer, prompt, answer, ...
    expect(log.slice(0, 3)).toEqual(["hook:a", "hook:b", "hook:c"]);
    expect(log.slice(3)).toEqual(["prompt:a", "answer:a", "prompt:b", "answer:b", "prompt:c", "answer:c"]);
    expect(executed.sort()).toEqual(["a", "b", "c"]);
    expect(roundEntry?.map((b) => b.tool_use_id)).toEqual(["a", "b", "c"]);
  });

  test("PostToolUse of a call is issued after that call ran, never before; PreToolUse of its siblings is already done", async () => {
    const log: string[] = [];
    const preHeld: Req[] = [];
    await run([read("a"), read("b")], {
      hooks: { ...PRE, PostToolUse: [{ hookCount: 1, source: "sdk" }] },
      execute: async (call) => { log.push(`exec:${call.id}`); return { output: `${call.id} result` }; },
      onFrame: (f, host) => {
        const req = toReq(f);
        if (req === undefined) return;
        log.push(`${req.event}:${req.toolUseID}`);
        if (req.event === "PreToolUse") {
          preHeld.push(req);
          if (preHeld.length === 2) for (const h of preHeld) host.answer(h.requestId, allow);
          return;
        }
        host.answer(req.requestId, {});
      },
    });
    expect(log.slice(0, 2)).toEqual(["PreToolUse:a", "PreToolUse:b"]);
    for (const id of ["a", "b"]) expect(log.indexOf(`PostToolUse:${id}`)).toBeGreaterThan(log.indexOf(`exec:${id}`));
  });

  test("an interrupt while the hooks are out cancels every one of them; no call runs and every call is answered [interrupted]", async () => {
    const issued: Req[] = [];
    const cancelled: string[] = [];
    const executed: string[] = [];
    const { roundEntry } = await run([read("a"), read("b"), read("c")], {
      hooks: PRE,
      execute: async (call) => { executed.push(call.id); return { output: "should not run" }; },
      onFrame: (f, host) => {
        if (f.type === "control_cancel_request") cancelled.push((f as unknown as { requestId: string }).requestId);
        const req = toReq(f);
        if (req === undefined) return;
        issued.push(req);
        // Every hook is in the air, none answered: now the user interrupts.
        if (issued.length === 3) host.interrupt();
      },
    });
    expect(executed).toEqual([]);
    expect(cancelled.sort()).toEqual(issued.map((r) => r.requestId).sort());
    expect(roundEntry?.map((b) => [b.tool_use_id, b.interrupted === true])).toEqual([["a", true], ["b", true], ["c", true]]);
  });
});

describe("what the sandbox stopped reaches the post-tool hooks as data", () => {
  test("a command that ended well and one that failed: `sandbox_stopped_writes` beside the result; a call without any has no such field; the model's result never carries it", async () => {
    const stopped = [{ operation: "file-write-create", path: "/elsewhere/a  b.txt" }];
    const seen: Array<{ event: string; id: string | undefined; payload: unknown }> = [];
    const { roundEntry } = await run([write("well"), write("failed"), write("plain")], {
      hooks: { PostToolUse: [{ hookCount: 1, source: "sdk" }], PostToolUseFailure: [{ hookCount: 1, source: "sdk" }] },
      execute: async (c) => ({ output: `${c.id} result`, ...(c.id === "failed" ? { isError: true } : {}), ...(c.id === "plain" ? {} : { stoppedWrites: stopped }) }),
      onFrame: (f, host) => {
        const req = toReq(f);
        if (req === undefined) return;
        seen.push({ event: req.event, id: req.toolUseID, payload: ((f as ControlRequestFrame).payload as { payload?: unknown }).payload });
        host.answer(req.requestId, {});
      },
    });
    expect(seen).toEqual([
      { event: "PostToolUse", id: "well", payload: { tool_response: "well result", sandbox_stopped_writes: stopped } },
      { event: "PostToolUseFailure", id: "failed", payload: { error: "failed result", sandbox_stopped_writes: stopped } },
      { event: "PostToolUse", id: "plain", payload: { tool_response: "plain result" } },
    ]);
    expect(JSON.stringify(roundEntry)).not.toContain("/elsewhere");
  });
});
