// What a stdio MCP server does on a bad day, against a real spawned process (the hand-written
// transports/__fixtures__/mishap-server.mjs), through the lifecycle a session uses.
import { describe, test, expect } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRegisteredTool, type ToolExecutionContext, type ToolResultPayload } from "../tools/registry.ts";
import { createElicitationAsker } from "./elicitation.ts";
import { createMcpLifecycle, type McpLifecycle } from "./lifecycle.ts";
import type { McpEnvConfig } from "./env.ts";
import { mishapFixtureCommand } from "./test-fixtures.ts";

const CONNECT_MS = 15_000;
const TEST_MS = 30_000;
const ENV: McpEnvConfig = { enableToolSearch: "unset", connectionNonblocking: true, connectTimeoutMs: CONNECT_MS, timeoutMs: CONNECT_MS, discoveryCache: false, maxOutputTokens: 25000, toolTimeoutMs: 2000 };

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(done: () => boolean, withinMs = 5000): Promise<void> {
  for (const started = Date.now(); !done() && Date.now() - started < withinMs; ) await new Promise((resolve) => setTimeout(resolve, 20));
}

/** One server named `name` in `mode`, started and settled; `pid()` is the server process's pid. */
async function withServer<T>(name: string, mode: string, fn: (use: { lifecycle: McpLifecycle; pid: () => number; call: (tool: string) => Promise<ToolResultPayload> }) => Promise<T>, envOverrides: Partial<McpEnvConfig> = {}): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "mcp-mishap-"));
  const pidFile = join(dir, "pid");
  const { command, args } = mishapFixtureCommand(mode, { pidFile });
  const lifecycle = createMcpLifecycle({ cwd: process.cwd(), servers: [{ name, origin: "explicit", config: { command, args, env: {} } }], envConfig: { ...ENV, ...envOverrides }, elicitationAsk: createElicitationAsker(undefined) });
  try {
    void lifecycle.start();
    await lifecycle.stateSource.waitForPending(undefined, CONNECT_MS);
    return await fn({
      lifecycle,
      pid: () => Number(readFileSync(pidFile, "utf8")),
      call: (tool) => getRegisteredTool(`mcp__${name}__${tool}`)!.executor!.execute({}, {} as ToolExecutionContext),
    });
  } finally {
    await lifecycle.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("a stdio MCP server on a bad day", () => {
  test("a server whose tool list cannot be read is failed and its process is ended", async () => {
    await withServer("badlist", "bad-tool-list", async ({ lifecycle, pid }) => {
      expect(lifecycle.stateSource.snapshot()[0]!.state).toBe("failed");
      await until(() => !isRunning(pid()));
      expect(isRunning(pid())).toBe(false);
    });
  }, TEST_MS);

  test("a server that dies during a call is reported as failed, with what it last said, and its tools are withdrawn", async () => {
    await withServer("dies", "ok", async ({ lifecycle, call }) => {
      expect((await call("echo")).output).toBe("hi");
      const result = await call("die");
      expect(result.isError).toBe(true);
      expect(result.output).toContain("the server's process exited");
      expect(result.output).toContain("panic: the example database went away");
      const state = lifecycle.stateSource.snapshot()[0]!;
      expect(state.state).toBe("failed");
      expect(state.errorCode).toBe("transport_closed");
      expect(state.error).toContain("panic: the example database went away");
      expect(getRegisteredTool("mcp__dies__echo")).toBeUndefined();
      // The host's reconnect starts it again.
      await lifecycle.controlSeam.reconnect("dies");
      expect(lifecycle.stateSource.snapshot()[0]!.state).toBe("connected");
      expect((await call("echo")).output).toBe("hi");
    });
  }, TEST_MS);

  test("a result that carries only structured content reaches the model as that content", async () => {
    await withServer("structured", "ok", async ({ call }) => {
      expect((await call("structured")).output).toBe('{"answer":42}');
    });
  }, TEST_MS);

  test("a server that prints its log lines on stdout and never answers is failed with that line named", async () => {
    await withServer("noisy", "stdout-noise", async ({ lifecycle }) => {
      const state = lifecycle.stateSource.snapshot()[0]!;
      expect(state.state).toBe("failed");
      expect(state.errorCode).toBe("timeout");
      expect(state.error).toContain("wrote 1 line to stdout that is not an MCP message");
      expect(state.error).toContain("Starting example server on stdio...");
    }, { timeoutMs: 1500 });
  }, TEST_MS);
});
