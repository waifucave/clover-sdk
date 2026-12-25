// The host's per-command sandbox (`ctx.sandboxFor`, sandbox/launcher.ts `SandboxFor`): each shell spawn asks it; a refusal never falls back to the session's settings.
import { describe, test, expect } from "bun:test";
import { closeSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./bash.ts";
import { attachPersonFloor } from "../../sandbox/person-floor.ts";
import { getRegisteredTool } from "../registry.ts";
import type { ToolExecutionContext } from "../registry.ts";
import { createSessionReadState } from "../read-state.ts";
import { perCommandSandbox, computeWritableRoots, withPerCommandSandbox } from "../sandbox-run-inputs.ts";
import { installHostCodeProcessClient, requireHostCodeProcessBroker, type HostCodeProcessClient } from "../../sandbox/host-code-process.ts";
import type { SandboxSettings } from "../../sandbox/profile.ts";
import type { SandboxFor } from "../../sandbox/launcher.ts";

const dir = (): string => realpathSync(mkdtempSync(join(tmpdir(), "clover-sbfor-")));
function fakeCtx(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  const cwd = overrides.cwd ?? dir();
  return {
    cwd, home: "/home/test", sessionId: "s1", toolUseId: "tu-1",
    readState: createSessionReadState({ cwd: process.cwd() }), emitFrame: () => {}, permissions: { probeReadAccess: () => "silent" },
    tempDir: dir(), sandboxSettings: attachPersonFloor({}, { denyRead: [], denyWrite: [] }),
    session: { setCwd() {}, addBoundedRoot() {}, removeBoundedRoot() {}, setPermissionMode() {}, getBoundedRoots: () => [], getPermissionMode: () => "default", getSessionRoot: () => cwd, setSessionRoot() {} },
    ...overrides,
  } as ToolExecutionContext;
}
const isOpen = (fd: number): boolean => { try { fstatSync(fd); return true; } catch { return false; } };

describe("perCommandSandbox: what the runtime does with the host's answer", () => {
  test("no callback: nothing (the session's inputs stand)", async () => {
    expect(await perCommandSandbox(fakeCtx(), { command: "true", background: false })).toBeUndefined();
  });
  test("an answer is the WHOLE settings for that spawn: its write roots reach the inputs; the session's own settings and the file tools' roots do not move", async () => {
    const extra = dir();
    const seen: unknown[] = [];
    const ctx = fakeCtx({ sandboxFor: async (c) => { seen.push(c); return { filesystem: { allowWrite: [extra] } } as SandboxSettings; } });
    const r = await perCommandSandbox(ctx, { command: "echo hi", background: true });
    expect(r?.ok).toBe(true);
    if (r?.ok) { expect(r.inputs.writableRoots).toContain(extra); expect(r.inputs.settings.filesystem?.allowWrite).toEqual([extra]); }
    expect(seen).toEqual([{ toolUseId: "tu-1", command: "echo hi", cwd: ctx.cwd, background: true, attempt: 0 }]);
    // The file tools and the permission evaluator read ctx.sandboxSettings: untouched, so the callback can't widen what a Write may write.
    expect(Object.keys(ctx.sandboxSettings)).toEqual([]);
    expect(computeWritableRoots(ctx)).not.toContain(extra);
    // Each spawn of the same call asks again, counting.
    await perCommandSandbox(ctx, { command: "echo hi", background: true });
    expect((seen[1] as { attempt: number }).attempt).toBe(1);
  });
  test("a throw, a timeout, nothing, or a result that turns the sandbox off REFUSES with the reason; the runtime closes the descriptors it owns, also for an answer that arrives late", async () => {
    const fdIn = (dirPath: string): number => openSync(join(dirPath, "f"), "w");
    const d = dir();
    const refused = async (sandboxFor: SandboxFor, ms?: number) => perCommandSandbox(fakeCtx({ sandboxFor, ...(ms !== undefined ? { sandboxForTimeoutMs: ms } : {}) }), { command: "x", background: false });
    const t = await refused(async () => { throw new Error("no mount here"); });
    expect(t).toEqual({ ok: false, reason: "the host's per-command sandbox failed (no mount here): the command was not run" });
    expect(await refused(async () => undefined as never)).toMatchObject({ ok: false });
    for (const [bad, why] of [[{ enabled: false }, /enabled: false/], [{ hostFenced: true }, /hostFenced/], [{ allowUnsandboxedCommands: true }, /allowUnsandboxedCommands/], [{ excludedCommands: ["git"] }, /excludedCommands/]] as const) {
      const fd = fdIn(d);
      const r = await refused(async () => ({ ...bad, launcher: { fdsOwned: true, inner: [{ argv: ["/x"], fds: [fd] }] } }) as SandboxSettings);
      expect(r).toMatchObject({ ok: false });
      expect((r as { reason: string }).reason).toMatch(why);
      expect(isOpen(fd)).toBe(false); // closed by the runtime: it owned them
    }
    const lateFd = fdIn(d);
    const slow = await refused(() => new Promise<SandboxSettings>((resolve) => setTimeout(() => resolve({ launcher: { fdsOwned: true, inner: [{ argv: ["/x"], fds: [lateFd] }] } } as SandboxSettings), 120)), 30);
    expect(slow).toMatchObject({ ok: false });
    expect((slow as { reason: string }).reason).toMatch(/did not answer/);
    await new Promise((r) => setTimeout(r, 250));
    expect(isOpen(lateFd)).toBe(false);
    // Host-owned descriptors (the default) are never closed by the runtime.
    const mine = fdIn(d);
    await refused(async () => ({ enabled: false, launcher: { inner: [{ argv: ["/x"], fds: [mine] }] } }) as SandboxSettings);
    expect(isOpen(mine)).toBe(true);
    closeSync(mine);
  });
});

describe("a per-command run never runs unsandboxed, and never behind the host Code broker", () => {
  test("the model's dangerouslyDisableSandbox is dropped and an omitted allowUnsandboxedCommands is false; an explicit true is refused", async () => {
    const ctx = fakeCtx({ sandboxSettings: attachPersonFloor({ allowUnsandboxedCommands: false }, { denyRead: [], denyWrite: [] }), sandboxFor: async () => ({ filesystem: { allowWrite: [] } }) as SandboxSettings });
    const r = await withPerCommandSandbox(ctx, { dangerouslyDisableSandbox: true, command: "x" }, { command: "x", background: false, dangerouslyDisableSandbox: true });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.perCommand).toBe(true);
      expect("dangerouslyDisableSandbox" in r.options).toBe(false);
      expect((r.options as unknown as { settings: SandboxSettings }).settings.allowUnsandboxedCommands).toBe(false);
    }
    const explicit = await withPerCommandSandbox({ ...ctx, sandboxFor: async () => ({ allowUnsandboxedCommands: true }) as SandboxSettings }, {}, { command: "x", background: false, dangerouslyDisableSandbox: true });
    expect(explicit.ok).toBe(false);
  });
  test("with a host Code broker bound or required the command is refused and the callback is never asked (no descriptors made)", async () => {
    let asked = 0;
    const ctx = fakeCtx({ sandboxFor: async () => { asked++; return {} as SandboxSettings; } });
    const restore = installHostCodeProcessClient({ client: {} as HostCodeProcessClient, generationId: "g" });
    try { expect(await perCommandSandbox(ctx, { command: "x", background: false })).toMatchObject({ ok: false }); } finally { restore(); }
    const release = requireHostCodeProcessBroker();
    try { expect((await perCommandSandbox(ctx, { command: "x", background: false }) as { reason: string }).reason).toMatch(/broker/); } finally { release(); }
    expect(asked).toBe(0);
  });
  test("a session with no sandbox: its host is asked too; the answer keeps the session's settings and adds only the outer stages, and the command still counts as one with no sandbox", async () => {
    const off = attachPersonFloor({ enabled: false } as SandboxSettings, { denyRead: [], denyWrite: [] });
    const seen: string[] = [], fd = openSync(join(dir(), "f"), "w");
    const launcher = { fdsOwned: true, bwrap: "/usr/bin/bwrap", outer: [{ argv: ["/x"], fds: [fd] }] };
    const withStage = await withPerCommandSandbox(fakeCtx({ sandboxSettings: off, sandboxFor: async (c) => { seen.push(c.command); return { enabled: false, launcher } as SandboxSettings; } }), { marker: 1 }, { command: "ls there", background: false });
    expect(withStage).toMatchObject({ ok: true, perCommand: false, settings: { enabled: false, launcher }, options: { marker: 1, sandboxApplied: "per-command", settings: { enabled: false, launcher } } });
    if (withStage.ok) withStage.release();
    expect(isOpen(fd)).toBe(false);
    // No stage for this command: it starts as any other of the session.
    const plain = await withPerCommandSandbox(fakeCtx({ sandboxSettings: off, sandboxFor: async (c) => { seen.push(c.command); return { enabled: false } as SandboxSettings; } }), {}, { command: "ls", background: true });
    expect(plain).toMatchObject({ ok: true, perCommand: false, settings: { enabled: false } });
    expect(plain.ok && "launcher" in plain.settings).toBe(false);
    expect(seen).toEqual(["ls there", "ls"]);
  });
  test("a session with no sandbox: an answer with a sandbox, or with more than outer stages, is refused and its descriptors are closed", async () => {
    const off = attachPersonFloor({ enabled: false } as SandboxSettings, { denyRead: [], denyWrite: [] });
    for (const [bad, why] of [[{}, /must say enabled: false/], [{ enabled: true }, /must say enabled: false/], [{ enabled: false, launcher: { inner: [{ argv: ["/x"] }] } }, /more than outer/], [{ enabled: false, launcher: { networkNamespace: "joined" } }, /more than outer/]] as const) {
      const fd = openSync(join(dir(), "f"), "w");
      const l = (bad as { launcher?: object }).launcher ?? {};
      const r = await withPerCommandSandbox(fakeCtx({ sandboxSettings: off, sandboxFor: async () => ({ ...bad, launcher: { ...l, fdsOwned: true, outer: [{ argv: ["/x"], fds: [fd] }] } }) as SandboxSettings }), {}, { command: "ls", background: false });
      expect(r.ok).toBe(false);
      expect((r as { reason: string }).reason).toMatch(why);
      expect(isOpen(fd)).toBe(false);
    }
  });
  test("release() closes the owned descriptors once, even when called twice", async () => {
    const d = dir();
    const fd = openSync(join(d, "f"), "w");
    const ctx = fakeCtx({ sandboxFor: async () => ({ launcher: { fdsOwned: true, inner: [{ argv: ["/x"], fds: [fd] }] } }) as SandboxSettings });
    const r = await withPerCommandSandbox(ctx, {}, { command: "x", background: true });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(isOpen(fd)).toBe(true);
    r.release();
    expect(isOpen(fd)).toBe(false);
    const again = openSync(join(d, "g"), "w"); // the same number may be reused: a second release must not close it
    r.release();
    expect(isOpen(again)).toBe(true);
    closeSync(again);
  });
});

const t = test.skipIf(process.platform !== "darwin");
describe("the Bash tool with a per-command sandbox (macOS seatbelt; Linux's rows are launcher.linux.test.ts)", () => {
  const bash = (input: unknown, ctx: ToolExecutionContext) => getRegisteredTool("Bash")!.executor!.execute(input, ctx);
  t("foreground and background spawns use the host's settings for that spawn only, and a refusal never runs the command", async () => {
    const granted = dir(), ungranted = dir();
    const asked: string[] = [];
    const ctx = fakeCtx({ sandboxFor: async (c) => { asked.push(`${c.background ? "bg" : "fg"}:${c.attempt}`); return { filesystem: { allowWrite: [granted] } } as SandboxSettings; } });
    const ok = await bash({ command: `touch ${granted}/a`, description: "x" }, ctx);
    expect(ok.isError).not.toBe(true);
    expect(existsSync(join(granted, "a"))).toBe(true);
    await bash({ command: `touch ${ungranted}/b`, description: "x" }, ctx);
    expect(existsSync(join(ungranted, "b"))).toBe(false);
    expect(asked.length).toBe(2);
    const refusing = fakeCtx({ sandboxFor: async () => { throw new Error("no"); } });
    const r = await bash({ command: `touch ${granted}/never`, description: "x" }, refusing);
    expect(r.isError).toBe(true);
    expect(String(r.output)).toContain("the command was not run");
    expect(existsSync(join(granted, "never"))).toBe(false);
    mkdirSync(join(granted, "keep"), { recursive: true });
  });
  t("the model's override never turns a per-command run unsandboxed, whether the host's result omits allowUnsandboxedCommands or not", async () => {
    const granted = dir(), outside = dir();
    // (A session that allows the override decides it itself, before the host is asked: only a session that forbids it reaches the callback.)
    for (const session of [{ allowUnsandboxedCommands: false }] as SandboxSettings[]) {
      const ctx = fakeCtx({ sandboxSettings: session, sandboxFor: async () => ({ filesystem: { allowWrite: [granted] } }) as SandboxSettings });
      await bash({ command: `touch ${outside}/escaped`, description: "x", dangerouslyDisableSandbox: true }, ctx);
      expect(existsSync(join(outside, "escaped"))).toBe(false);
    }
  });
});
