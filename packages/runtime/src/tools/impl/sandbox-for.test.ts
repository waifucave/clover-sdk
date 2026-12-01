// The host's per-command sandbox (`ctx.sandboxFor`, sandbox/launcher.ts `SandboxFor`): each shell spawn asks it; a refusal never falls back to the session's settings.
import { describe, test, expect } from "bun:test";
import { closeSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./bash.ts";
import { getRegisteredTool } from "../registry.ts";
import type { ToolExecutionContext } from "../registry.ts";
import { createSessionReadState } from "../read-state.ts";
import { perCommandSandbox, computeWritableRoots } from "../sandbox-run-inputs.ts";
import type { SandboxSettings } from "../../sandbox/profile.ts";
import type { SandboxFor } from "../../sandbox/launcher.ts";

const dir = (): string => realpathSync(mkdtempSync(join(tmpdir(), "clover-sbfor-")));
function fakeCtx(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  const cwd = overrides.cwd ?? dir();
  return {
    cwd, home: "/home/test", sessionId: "s1", toolUseId: "tu-1",
    readState: createSessionReadState({ cwd: process.cwd() }), emitFrame: () => {}, permissions: { probeReadAccess: () => "silent" },
    tempDir: dir(), sandboxSettings: {},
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
    expect(ctx.sandboxSettings).toEqual({});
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
});
