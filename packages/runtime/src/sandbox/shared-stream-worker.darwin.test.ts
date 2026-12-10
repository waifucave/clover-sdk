// An embedded session (one Worker, exactly as a host starts one) whose sandboxed Bash used the realm's shared violations
// stream: the stream is real (its denial is in the command's block), and a clean close lists no process group, because the
// Worker stops the stream before it reports its exit. Real `sandbox-exec` and `log stream`; the denied write goes to a
// temp folder this file made. Skipped (visibly) where there is no Seatbelt or `log stream` is refused.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query, type SdkMessage } from "@waifucave/clover-agent-sdk";
import { spawnEmbeddedWorker } from "../embedded-host.ts";
import { isSandboxAvailable } from "./spawn.ts";

const logStreamWorks =
  isSandboxAvailable() &&
  spawnSync("/usr/bin/log", ["stream", "--timeout", "1", "--style", "ndjson", "--predicate", 'eventMessage == "winter-sbx-availability-probe"'], { timeout: 120_000 }).status === 0;

const WORKER_ENTRY = join(import.meta.dir, "..", "embedded-worker.ts");
const TEMP: string[] = [];
afterAll(() => {
  for (const d of TEMP.splice(0)) rmSync(d, { recursive: true, force: true });
});
const temp = (label: string): string => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), `clover-shared-stream-${label}-`)));
  TEMP.push(d);
  return d;
};

test.skipIf(!logStreamWorks)(
  "a Worker session's Bash, its approval answered yes: Seatbelt still refuses the write, the block reports it, the Worker exits cleanly, and no process group is listed",
  async () => {
    const outside = temp("outside");
    const target = join(outside, "x.txt");
    let proc: ReturnType<typeof spawnEmbeddedWorker> | undefined;
    let approvals = 0;
    const messages: SdkMessage[] = [];
    for await (const m of query({
      prompt: `CALL Bash ${JSON.stringify({ command: `echo hi > ${target}` })}`,
      options: {
        model: "winter-test/calls",
        cwd: temp("cwd"),
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", WINTER_HOME: temp("home"), WINTER_DISABLE_GIT_INSTRUCTIONS: "1" },
        allowedTools: ["Bash"],
        // The approval is answered yes; the Seatbelt still refuses the write.
        canUseTool: async (_tool: string, input: Record<string, unknown>) => {
          approvals++;
          return { behavior: "allow" as const, updatedInput: input };
        },
        spawnClaudeCodeProcess: (spawn) => (proc = spawnEmbeddedWorker({ workerEntry: WORKER_ENTRY, spawn, killGraceMs: 10_000 })),
      } as Parameters<typeof query>[0]["options"],
    })) messages.push(m);
    const result = messages.find((m) => (m as { type?: string }).type === "result") as { result?: string } | undefined;
    const parsed = JSON.parse(result?.result ?? "[]") as Array<{ content: string }>;
    expect(approvals).toBeGreaterThanOrEqual(1); // the card was asked and answered
    expect(existsSync(target)).toBe(false);
    expect(parsed[0]?.content ?? "", JSON.stringify(parsed)).toContain(`bash deny(1) file-write-create ${target}`);
    expect(await proc!.exited).toEqual({ code: 0, signal: null });
    expect(proc!.processGroups()).toEqual([]);
  },
  60_000,
);
