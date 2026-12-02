// `Query.setAdditionalDirectories` (the `set_additional_directories` control request), against the REAL engine: the host's folders are replaced WHOLE, the sandbox's write roots follow
// in the same step, the next spawn's writable roots read the new list, a bad request changes nothing, and neither the host's config object nor the frozen default is written to.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ControlResponseFrame, RuntimeConfig, WinterFrame } from "@waifucave/clover-agent-sdk";
import { runEngine } from "./engine.ts";
import { createInMemoryChannel } from "./protocol/channel.ts";
import { scriptedProvider, stubExecutor } from "./provider/mock.ts";
import { DEFAULT_SANDBOX_SETTINGS } from "./sandbox/profile.ts";
import { computeWritableRoots } from "./tools/sandbox-run-inputs.ts";
import { registerTool, unregisterToolForTest } from "./tools/registry.ts";

const PROBE = "sad_roots_probe";
const dir = (): string => realpathSync(mkdtempSync(join(tmpdir(), "winter-sad-")));
const baseConfig = (o: Partial<RuntimeConfig> = {}): RuntimeConfig => ({ sessionId: "s", cwd: "/tmp/x", model: "winter-test/echo", permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true, ...o });
async function drain(source: AsyncIterable<WinterFrame>): Promise<WinterFrame[]> { const out: WinterFrame[] = []; for await (const f of source) out.push(f); return out; }

interface Seen { writable: string[]; bounded: string[]; allowWrite: string[] }
/** One session: the control requests are written before the prompt (the engine handles frames in order), then one probe call reads what a spawn would. */
async function session(config: RuntimeConfig, requests: unknown[]): Promise<{ seen: Seen; responses: ControlResponseFrame[] }> {
  let seen: Seen | undefined;
  registerTool({
    descriptor: { canonicalName: PROBE, advertisedName: PROBE, source: "builtin", inputSchema: { type: "object" }, description: "fixture: reads the roots a spawn would be given", exposure: "eager", permissionClass: "read", availability: {}, capabilityRequirements: [], disposition: "implement-now" },
    executor: {
      async execute(_input: unknown, ctx) {
        seen = { writable: computeWritableRoots(ctx), bounded: ctx.session.getBoundedRoots(), allowWrite: [...(ctx.sandboxSettings.filesystem?.allowWrite ?? [])] };
        return { output: "ok" };
      },
    },
  });
  try {
    const { host, runtime } = createInMemoryChannel();
    const provider = scriptedProvider([{ kind: "tool_use", calls: [{ id: "p1", name: PROBE, input: {} }] }, { kind: "text", text: "done" }]);
    const done = runEngine({ config, input: runtime.input, output: runtime.output, provider });
    requests.forEach((payload, i) => host.output.write({ type: "control_request", requestId: `r${i}`, subtype: "set_additional_directories", payload } as WinterFrame));
    host.output.write({ type: "user", text: "go" });
    host.output.write({ type: "control_request", requestId: "end", subtype: "end_input", payload: undefined });
    const frames = await drain(host.input);
    await done;
    expect(seen).toBeDefined(); // the probe ran: every assertion below is about what it read
    return { seen: seen!, responses: frames.filter((f): f is ControlResponseFrame => f.type === "control_response" && String((f as ControlResponseFrame).requestId).startsWith("r")) };
  } finally {
    unregisterToolForTest(PROBE);
  }
}

describe("set_additional_directories", () => {
  test("replaces the folders whole: the old one leaves the bounded roots, the sandbox's write roots and the spawn's writable roots; the new one enters all three; a settings file's own entry stays", async () => {
    const [oldDir, newDir, other, cwd] = [dir(), dir(), dir(), dir()];
    try {
      const sandbox = { enabled: true, filesystem: { allowWrite: [other, oldDir] } };
      const before = await session(baseConfig({ cwd, additionalDirectories: [oldDir], sandbox }), []);
      expect(before.seen.bounded).toContain(oldDir);
      expect(before.seen.writable).toContain(oldDir);
      const after = await session(baseConfig({ cwd, additionalDirectories: [oldDir], sandbox }), [{ directories: [newDir] }]);
      expect(after.responses.map((r) => r.ok)).toEqual([true]);
      expect(after.seen.bounded).toContain(newDir);
      expect(after.seen.bounded).not.toContain(oldDir);
      expect(after.seen.writable).toContain(newDir);
      expect(after.seen.writable).toContain(other);
      expect(after.seen.writable).not.toContain(oldDir);
      expect(after.seen.allowWrite).toEqual([other, newDir]);
      // The host's own object is never written to: what it passed is what it still holds.
      expect(sandbox.filesystem.allowWrite).toEqual([other, oldDir]);
    } finally { for (const d of [oldDir, newDir, other, cwd]) rmSync(d, { recursive: true, force: true }); }
  });

  test("an empty list takes every host folder away; with no sandbox settings at all the frozen default is not written to", async () => {
    const [a, b, cwd] = [dir(), dir(), dir()];
    try {
      const none = await session(baseConfig({ cwd, additionalDirectories: [a] }), [{ directories: [] }]);
      expect(none.seen.bounded).not.toContain(a);
      expect(none.seen.writable).not.toContain(a);
      const fromNothing = await session(baseConfig({ cwd }), [{ directories: [b] }]);
      expect(fromNothing.seen.allowWrite).toEqual([b]);
      expect(fromNothing.seen.writable).toContain(b);
      expect(DEFAULT_SANDBOX_SETTINGS.filesystem).toBeUndefined();
      // A second session on the default is untouched by the first one's change.
      const fresh = await session(baseConfig({ cwd }), []);
      expect(fresh.seen.allowWrite).toEqual([]);
      expect(fresh.seen.writable).not.toContain(b);
    } finally { for (const d of [a, b, cwd]) rmSync(d, { recursive: true, force: true }); }
  });

  test("a request that is not a list of absolute paths is refused with invalid_directories and changes nothing; duplicates collapse", async () => {
    const [a, b, cwd] = [dir(), dir(), dir()];
    try {
      const bad = await session(baseConfig({ cwd, additionalDirectories: [a] }), [
        { directories: ["relative/dir"] }, { directories: [""] }, { directories: [`${a}\0x`] }, { directories: [42] }, { directories: "nope" }, {}, "bare",
        { directories: Array.from({ length: 257 }, (_, i) => `/tmp/d${i}`) },
      ]);
      expect(bad.responses.map((r) => [r.ok, (r as { error?: { code: string } }).error?.code])).toEqual(Array.from({ length: 8 }, () => [false, "invalid_directories"]));
      expect(bad.seen.bounded).toContain(a);
      expect(bad.seen.writable).toContain(a);
      const dup = await session(baseConfig({ cwd }), [{ directories: [b, b] }]);
      expect(dup.seen.allowWrite).toEqual([b]);
    } finally { for (const d of [a, b, cwd]) rmSync(d, { recursive: true, force: true }); }
  });

  test("the permission check reads the new folder at once: acceptEdits + an Edit inside it runs, with no card", async () => {
    const [folder, cwd] = [dir(), dir()];
    try {
      const { host, runtime } = createInMemoryChannel();
      const provider = scriptedProvider([{ kind: "tool_use", calls: [{ id: "e1", name: "Edit", input: { file_path: join(folder, "file.txt") } }] }, { kind: "text", text: "done" }]);
      let executed = false;
      const tools = { async execute() { executed = true; return { output: "ok" }; } };
      const done = runEngine({ config: baseConfig({ cwd, permissionMode: "acceptEdits", allowDangerouslySkipPermissions: false }), input: runtime.input, output: runtime.output, provider, tools: { ...stubExecutor, ...tools } });
      host.output.write({ type: "control_request", requestId: "r0", subtype: "set_additional_directories", payload: { directories: [folder] } } as WinterFrame);
      host.output.write({ type: "user", text: "go" });
      host.output.write({ type: "control_request", requestId: "end", subtype: "end_input", payload: undefined });
      await drain(host.input);
      await done;
      expect(executed).toBe(true);
    } finally { for (const d of [folder, cwd]) rmSync(d, { recursive: true, force: true }); }
  });
});
