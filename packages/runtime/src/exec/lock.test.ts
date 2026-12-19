// The per-computer lock of the `exec` script (contract note 3.8): which key and side a call takes, and who waits.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { registerTool, unregisterToolForTest, type ToolDescriptor } from "../tools/registry.ts";
import { ExecLocks, LockWaitStopped, computerKeyFor, lockClaimFor } from "./lock.ts";

const mcpTool = (name: string, readOnly: boolean): ToolDescriptor => ({
  canonicalName: name,
  advertisedName: name,
  source: "mcp",
  inputSchema: { type: "object" },
  description: name,
  exposure: "eager",
  permissionClass: "mcp",
  availability: {},
  capabilityRequirements: [],
  disposition: "implement-now",
  ...(readOnly ? { annotations: { readOnlyHint: true } } : {}),
});

beforeAll(() => {
  registerTool({ descriptor: mcpTool("mcp__srv__change", false) });
  registerTool({ descriptor: mcpTool("mcp__srv__look", true) });
  registerTool({ descriptor: mcpTool("mcp__other__change", false) });
  registerTool({ descriptor: { ...mcpTool("mcp__srv__fwd", false), concurrentCall: (input: unknown) => typeof input === "object" && input !== null && (input as { ro?: unknown }).ro === true } });
});
afterAll(() => {
  for (const name of ["mcp__srv__change", "mcp__srv__look", "mcp__other__change", "mcp__srv__fwd"]) unregisterToolForTest(name);
});

/** Enters, and lets go of the gate turn at once (the call passed its checks), as the door does. */
async function running(locks: ExecLocks, tool: string, computer: string, server?: string) {
  const held = await locks.enter(lockClaimFor(tool, computer, server));
  held.gateDone();
  return held;
}

/** Whether `p` settled within a few turns of the event loop. */
async function settled(p: Promise<unknown>): Promise<boolean> {
  let done = false;
  void p.then(() => (done = true));
  for (let i = 0; i < 5; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
  return done;
}

describe("exec lock: who runs together", () => {
  test("two commands on one computer overlap", async () => {
    const locks = new ExecLocks();
    await running(locks, "Bash", "alpha");
    expect(await settled(running(locks, "Bash", "alpha"))).toBe(true);
  });

  test("a command and a read on one computer overlap", async () => {
    const locks = new ExecLocks();
    await running(locks, "Bash", "alpha");
    expect(await settled(running(locks, "Read", "alpha"))).toBe(true);
  });

  test("two patches on one computer don't: the second waits for the first", async () => {
    const locks = new ExecLocks();
    const first = await running(locks, "apply_patch", "alpha");
    const second = running(locks, "apply_patch", "alpha");
    expect(await settled(second)).toBe(false);
    first.done();
    expect(await settled(second)).toBe(true);
  });

  test("a write waits for the commands before it, and the call after it waits for the write", async () => {
    const locks = new ExecLocks();
    const command = await running(locks, "Bash", "alpha");
    const write = running(locks, "Write", "alpha");
    const read = running(locks, "Read", "alpha");
    expect(await settled(write)).toBe(false);
    expect(await settled(read)).toBe(false);
    command.done();
    expect(await settled(write)).toBe(true);
    expect(await settled(read)).toBe(false);
    (await write).done();
    expect(await settled(read)).toBe(true);
  });

  test("writes to one computer run in the order they were called", async () => {
    const locks = new ExecLocks();
    const order: string[] = [];
    const go = (name: string) => running(locks, "Edit", "alpha").then((held) => { order.push(name); held.done(); });
    await Promise.all([go("first"), go("second"), go("third")]);
    expect(order).toEqual(["first", "second", "third"]);
  });

  test("two patches on two computers overlap", async () => {
    const locks = new ExecLocks();
    await running(locks, "apply_patch", "alpha");
    expect(await settled(running(locks, "apply_patch", "beta"))).toBe(true);
  });

  test("an unmarked MCP tool waits only for its own server's calls", async () => {
    const locks = new ExecLocks();
    await running(locks, "Write", "alpha");
    expect(await settled(running(locks, "mcp__srv__change", "alpha", "srv"))).toBe(true);
    const sameServer = running(locks, "mcp__srv__change", "alpha", "srv");
    expect(await settled(sameServer)).toBe(false);
    expect(await settled(running(locks, "mcp__other__change", "alpha", "other"))).toBe(true);
  });

  test("an MCP tool its server marks read-only takes the computer's shared side", () => {
    expect(lockClaimFor("mcp__srv__look", "alpha", "srv")).toEqual({ key: "alpha", side: "shared" });
    expect(lockClaimFor("mcp__srv__change", "alpha", "srv")).toEqual({ key: "server:srv", side: "exclusive" });
  });

  test("a per-call concurrent MCP tool takes the shared side only for a call its answer allows", () => {
    expect(lockClaimFor("mcp__srv__fwd", "alpha", "srv", { ro: true })).toEqual({ key: "alpha", side: "shared" });
    expect(lockClaimFor("mcp__srv__fwd", "alpha", "srv", { ro: false })).toEqual({ key: "server:srv", side: "exclusive" });
    expect(lockClaimFor("mcp__srv__fwd", "alpha", "srv")).toEqual({ key: "server:srv", side: "exclusive" });
  });

  test("a call waiting for its gate turn holds no one else's lock", async () => {
    const locks = new ExecLocks();
    const gated = await locks.enter(lockClaimFor("Bash", "alpha", undefined)); // checks not done yet (a card)
    expect(await settled(running(locks, "Bash", "beta"))).toBe(true);
    gated.done();
  });
});

describe("exec lock: a stopped script's queued call", () => {
  test("a call queued behind a write is refused at once when its script stops, and the calls behind it are not held up", async () => {
    const locks = new ExecLocks();
    const first = await running(locks, "apply_patch", "alpha");
    const stop = new AbortController();
    const queued = locks.enter(lockClaimFor("apply_patch", "alpha", undefined), stop.signal);
    let refused: unknown;
    queued.catch((err) => (refused = err));
    const behind = running(locks, "Bash", "alpha");
    expect(await settled(queued.catch(() => undefined))).toBe(false);
    stop.abort();
    expect(await settled(queued.catch(() => undefined))).toBe(true);
    expect(refused).toBeInstanceOf(LockWaitStopped);
    first.done();
    expect(await settled(behind)).toBe(true);
  });

  test("a call whose script already stopped is refused without waiting", async () => {
    const locks = new ExecLocks();
    const stop = new AbortController();
    stop.abort();
    await expect(locks.enter(lockClaimFor("Bash", "alpha", undefined), stop.signal)).rejects.toBeInstanceOf(LockWaitStopped);
  });
});

describe("exec lock: the computer key", () => {
  test("`computer: \"Beta\"` and an attached \"beta\" share one key", () => {
    expect(computerKeyFor({ computer: "Beta" }, "alpha", "alpha")).toBe(computerKeyFor({}, "beta", "alpha"));
  });

  test("an explicit computer named like the local one shares the local key", () => {
    expect(computerKeyFor({ computer: "ALPHA" }, undefined, "Alpha")).toBe(computerKeyFor({}, undefined, "Alpha"));
  });

  test("with nothing set there is one key", () => {
    expect(computerKeyFor({}, undefined, undefined)).toBe("local");
    expect(computerKeyFor({ computer: "" }, undefined, undefined)).toBe("local");
  });
});
