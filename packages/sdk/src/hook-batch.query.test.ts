// hook_batch through the WHOLE stack: `query()` with `Options.hooks`, the real engine over the in-memory process, the
// wrapper's own dispatcher (its ANSWERED_AFTER_CANCEL rule included) and the engine's negotiation (`hookBatch` read off
// the config). The runtime's stdout is teed to read the control requests the host was sent. Each row runs twice: as
// the wrapper sends the config, and with `hookBatch` taken out of it (an older host), and the hook frames and the
// callbacks that ran must be the same.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query, type Query } from "./query.ts";
import { inMemoryProcess } from "@waifucave/clover-agent-runtime/testing";
import type { Provider } from "@waifucave/clover-agent-runtime";
import type { HookCallback, HookJSONOutput } from "./permissions/types.ts";
import type { SpawnRuntimeOptions, SpawnedRuntimeProcess } from "./transport.ts";

type HookFrame = { subtype: string; hook_id: string; outcome?: string };

async function oneReadTurn(opts: { batch: boolean; hooks: (ran: string[], q: () => Query) => HookCallback[] }) {
  const dir = mkdtempSync(join(tmpdir(), "winter-hook-batch-query-"));
  try {
    writeFileSync(join(dir, "a.txt"), "hello\n");
    let generations = 0;
    const provider: Provider = {
      async generate() {
        return generations++ === 0 ? { kind: "tool_use", calls: [{ id: "read-1", name: "Read", input: { file_path: join(dir, "a.txt") } }] } : { kind: "text", text: "done" };
      },
    };
    const subtypes: string[] = [];
    const spawn = (o: SpawnRuntimeOptions): SpawnedRuntimeProcess => {
      const idx = o.args.indexOf("--config-json");
      const config = JSON.parse(o.args[idx + 1] as string) as Record<string, unknown>;
      expect(config["hookBatch"]).toBe(true); // the wrapper always offers it beside hooks
      if (!opts.batch) delete config["hookBatch"]; // an older host never said so
      const proc = inMemoryProcess([...o.args.slice(0, idx + 1), JSON.stringify(config), ...o.args.slice(idx + 2)], provider);
      const stdout = proc.stdout;
      return {
        stdin: proc.stdin,
        ...(proc.stderr !== undefined ? { stderr: proc.stderr } : {}),
        kill: (s?: string) => proc.kill(s),
        exited: proc.exited,
        pid: proc.pid,
        stdout: (async function* () {
          for await (const chunk of stdout) {
            for (const line of chunk.split("\n")) {
              if (!line.includes('"control_request"')) continue;
              try {
                const f = JSON.parse(line) as { type?: string; subtype?: string };
                if (f.type === "control_request" && (f.subtype === "hook" || f.subtype === "hook_batch")) subtypes.push(f.subtype);
              } catch { /* a partial line: the counts below would show it */ }
            }
            yield chunk;
          }
        })(),
      };
    };
    const ran: string[] = [];
    let q!: Query;
    q = query({
      prompt: "read it",
      options: {
        model: "winter-test/echo",
        cwd: dir,
        allowedTools: ["Read"],
        includeHookEvents: true,
        hooks: { PreToolUse: [{ hooks: opts.hooks(ran, () => q) }] },
        spawnClaudeCodeProcess: spawn,
      },
    });
    const hookFrames: HookFrame[] = [];
    for await (const msg of q) {
      const m = msg as { type: string; subtype?: string; hook_id?: string; outcome?: string };
      if (m.type === "system" && (m.subtype === "hook_started" || m.subtype === "hook_response")) hookFrames.push({ subtype: m.subtype, hook_id: m.hook_id!, ...(m.outcome !== undefined ? { outcome: m.outcome } : {}) });
    }
    return { ran, subtypes, hookFrames };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const named = (ran: string[], name: string, answer: (signal: AbortSignal) => Promise<HookJSONOutput>): HookCallback => async (_input, _id, { signal }) => {
  ran.push(name);
  return answer(signal);
};

test("hook_batch end to end: three PreToolUse callbacks of a Read are ONE hook_batch request; an older host gets three hook requests; the same callbacks and frames", async () => {
  const hooks = (ran: string[]) => [named(ran, "a", async () => ({})), named(ran, "b", async () => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } })), named(ran, "c", async () => ({}))];
  const batched = await oneReadTurn({ batch: true, hooks });
  const old = await oneReadTurn({ batch: false, hooks });
  expect(batched.subtypes).toEqual(["hook_batch"]);
  expect(old.subtypes).toEqual(["hook", "hook", "hook"]);
  expect(batched.ran).toEqual(["a", "b", "c"]);
  expect(old.ran).toEqual(["a", "b", "c"]);
  expect(batched.hookFrames).toEqual(old.hookFrames);
}, 30_000);

test("hook_batch end to end: an interrupt while the second callback runs keeps the first one's result, cancels the second and never runs the third -- as one by one", async () => {
  const hooks = (ran: string[], q: () => Query) => [
    named(ran, "a", async () => ({})),
    named(ran, "b", (signal) => {
      void q().interrupt();
      return new Promise<HookJSONOutput>((resolve) => signal.addEventListener("abort", () => resolve({}), { once: true }));
    }),
    named(ran, "c", async () => ({})),
  ];
  const batched = await oneReadTurn({ batch: true, hooks });
  const old = await oneReadTurn({ batch: false, hooks });
  expect(batched.ran).toEqual(["a", "b"]);
  expect(old.ran).toEqual(["a", "b"]);
  expect(batched.subtypes).toEqual(["hook_batch"]);
  expect(batched.hookFrames).toEqual(old.hookFrames);
  expect(batched.hookFrames.filter((f) => f.subtype === "hook_response").slice(0, 2).map((f) => f.outcome)).toEqual(["success", "error"]);
}, 30_000);
