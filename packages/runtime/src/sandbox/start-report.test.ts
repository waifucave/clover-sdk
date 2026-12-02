// What the sandbox decided at a command's start (`RunCommandStartReport`: the write roots it could not hold, the folders it hid from reads) reaches `onSpawned` on every path:
// a local spawn, and a command run through the host Code broker (the host's report, carried on its start reply and kept only in the runtime's own shape). The broker runs
// commands under its Seatbelt floor, on macOS only, where a start report has nothing to say: so its side is the plumbing, and this row checks the runtime's side.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostCodeProcessStartReply } from "@waifucave/clover-agent-sdk";
import { installHostCodeProcessClient, type HostCodeProcessClient } from "./host-code-process.ts";
import type { SandboxSettings } from "./profile.ts";
import { runCommand, type RunCommandStartReport } from "./spawn.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });
const temp = (l: string): string => { const d = realpathSync(mkdtempSync(join(tmpdir(), `clover-srep-${l}-`))); cleanup.push(() => rmSync(d, { recursive: true, force: true })); return d; };

describe("through the host Code broker, the runtime side", () => {
  test("the host's start report reaches `onSpawned`, kept only in the runtime's shape (a wrong-typed field is dropped)", async () => {
    const dir = temp("client");
    const handle = { id: "h1", generationId: "generation", sessionId: "s", toolUseId: "t", pid: 4242 };
    const sent = {
      notWritable: ["/w/a", 7],
      unfinishedReadWalks: [
        { folder: "/w", patterns: ["^/w/(.*/)?\\.env(/.*)?$"], masked: ["/w/big", "/w/zz"], by: ["entries"], collapsed: ["/w/big"], extra: "kept out" },
        { folder: "/x", patterns: ["p"], masked: "not a list" },
        { folder: "/y", patterns: ["p"], masked: [], by: ["sometimes"] },
      ],
      other: "dropped",
    };
    const client: HostCodeProcessClient = {
      start: async () => ({ handle, posture: "sandboxed", startReport: sent }) as unknown as HostCodeProcessStartReply,
      poll: async () => ({ handle, events: [], exit: { code: 0, signal: null, timedOut: false, aborted: false, streamKilled: false } }),
      write: async () => {},
      signal: async () => {},
      release: async () => {},
    };
    cleanup.push(installHostCodeProcessClient({ generationId: "generation", client }));
    let got: RunCommandStartReport | undefined;
    await runCommand({ command: "true", cwd: dir, env: {}, timeoutMs: 5_000, settings: {} as SandboxSettings, hostCodeScope: { sessionId: "s", toolUseId: "t" },
      onSpawned: (i: { startReport?: RunCommandStartReport }) => { got = i.startReport; } } as never);
    expect(got).toEqual({ unfinishedReadWalks: [{ folder: "/w", patterns: ["^/w/(.*/)?\\.env(/.*)?$"], masked: ["/w/big", "/w/zz"], by: ["entries"], collapsed: ["/w/big"] }] });
  });
});
