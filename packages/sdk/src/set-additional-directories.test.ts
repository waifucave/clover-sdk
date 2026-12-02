// `Query.setAdditionalDirectories()` through the WRAPPER, against the REAL engine over the in-memory process: the `set_additional_directories` control request reaches the engine,
// a list of absolute paths resolves, and anything else rejects with `invalid_directories` (the `setEffort()` test's own pattern).
import { expect, test } from "bun:test";
import { query } from "./query.ts";
import { WinterRpcError } from "./errors.ts";
import { inMemoryProcess } from "@waifucave/clover-agent-runtime/testing";
import type { Provider } from "@waifucave/clover-agent-runtime";

test("setAdditionalDirectories(): resolves on the engine's ack; a relative path rejects with `invalid_directories`", async () => {
  const provider: Provider = { async generate() { return { kind: "text", text: "ok" }; } };
  let releaseEnd!: () => void;
  const endGate = new Promise<void>((resolve) => (releaseEnd = resolve));
  async function* prompt() { yield "one"; await endGate; }
  const gen = query({ prompt: prompt(), options: { model: "winter-test/echo", spawnClaudeCodeProcess: (opts) => inMemoryProcess(opts.args, provider) } });
  expect(typeof gen.setAdditionalDirectories).toBe("function");
  let valid: Promise<void> | undefined;
  let invalidError: unknown;
  let invalid: Promise<void> | undefined;
  for await (const msg of gen) {
    if (msg.type !== "result") continue;
    // Fired, NOT awaited: the ack is delivered by this same read loop (set-effort.test.ts says why).
    valid = gen.setAdditionalDirectories!(["/tmp/a", "/tmp/b"]);
    invalid = gen.setAdditionalDirectories!(["relative"]).catch((e: unknown) => { invalidError = e; });
    releaseEnd();
  }
  await valid;
  await invalid;
  expect(invalidError).toBeInstanceOf(WinterRpcError);
  expect((invalidError as WinterRpcError).code).toBe("invalid_directories");
});
