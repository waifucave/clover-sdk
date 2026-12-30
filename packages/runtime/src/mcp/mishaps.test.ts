// What a stdio MCP server does on a bad day, against a real spawned process (the hand-written
// transports/__fixtures__/mishap-server.mjs), through the lifecycle a session uses.
import { describe, test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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

  test("a server that is switched off stays disabled when its process exits, and starts again when switched on", async () => {
    await withServer("switchedoff", "ok", async ({ lifecycle, pid, call }) => {
      await lifecycle.controlSeam.toggle("switchedoff", false);
      const first = pid();
      const states: string[] = [];
      lifecycle.stateSource.subscribe(([state]) => void states.push(state!.state));
      process.kill(first, "SIGKILL");
      await until(() => !isRunning(first));
      await new Promise((resolve) => setTimeout(resolve, 300)); // time for the exit to be noticed
      expect(lifecycle.stateSource.snapshot()[0]).toMatchObject({ state: "disabled", toolNames: expect.arrayContaining(["echo"]) });
      expect(lifecycle.stateSource.snapshot()[0]!.error).toBeUndefined();
      expect(states).toEqual([]);
      await lifecycle.controlSeam.toggle("switchedoff", true);
      expect(lifecycle.stateSource.snapshot()[0]!.state).toBe("connected");
      expect(pid()).not.toBe(first);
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

describe("a stdio MCP server that does not answer", () => {
  test("a call that gets no answer fails after the tool timeout, saying how long it waited", async () => {
    await withServer("silent", "ok", async ({ lifecycle, call }) => {
      const result = await call("silent");
      expect(result.isError).toBe(true);
      expect(result.output).toContain("the server did not answer within 2 seconds");
      // The server is still there for the next call.
      expect(lifecycle.stateSource.snapshot()[0]!.state).toBe("connected");
      expect((await call("echo")).output).toBe("hi");
    });
  }, TEST_MS);
});

describe("a stdio MCP server that cannot be started", () => {
  async function failureOf(config: { command: string; args?: string[] }, cwd: string): Promise<string> {
    const lifecycle = createMcpLifecycle({ cwd, servers: [{ name: "unstartable", origin: "explicit", config: { ...config, env: {} } }], envConfig: ENV, elicitationAsk: createElicitationAsker(undefined) });
    try {
      void lifecycle.start();
      const [state] = await lifecycle.stateSource.waitForPending(undefined, CONNECT_MS);
      expect(state!.state).toBe("failed");
      expect(state!.errorCode).toBe("spawn_failed");
      return state!.error ?? "";
    } finally {
      await lifecycle.dispose();
    }
  }

  test("a command written with its arguments in one string is failed with where the arguments go", async () => {
    const hint = 'put the program in "command" and its arguments in "args"';
    expect(await failureOf({ command: "example-mcp-server --stdio" }, process.cwd())).toContain(hint);
    expect(await failureOf({ command: "/bin/sh ./server.sh" }, process.cwd())).toContain(hint);
    expect(await failureOf({ command: "sh ./server.sh" }, process.cwd())).toContain(hint);
  }, TEST_MS);

  test("a missing program whose path has a space in it is failed with that path, and nothing about arguments", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp mishap "));
    try {
      mkdirSync(join(dir, "My Servers"));
      for (const command of [join(dir, "example-server"), "/no-such-folder/My Servers/example-server", "My Servers/example-server"]) {
        const failure = await failureOf({ command }, dir);
        expect(failure).toContain(`No program was found at ${command}`);
        expect(failure).not.toContain("arguments");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, TEST_MS);

  test("a server whose starting folder is gone is failed with that folder named", async () => {
    const gone = join(tmpdir(), "mcp-mishap-no-such-folder");
    expect(await failureOf(mishapFixtureCommand("ok"), gone)).toContain(`The folder the server is started in does not exist: ${gone}`);
  }, TEST_MS);
});

// --- Streamable HTTP ---------------------------------------------------------------------------------
//
// A hand-written HTTP MCP server on loopback: `initialize`, one `echo` tool, and `onCall` deciding what
// each `tools/call` gets (given how many calls came before, and the request).
interface HttpMishap {
  /** The answer to the n-th `tools/call` (1-based); `undefined` answers normally. */
  onCall?: (n: number, id: unknown) => Response | undefined;
  /** Called on every request after `initialize` with its session header; a `Response` is sent instead of the normal answer. */
  onRequest?: (sessionId: string | null, id: unknown) => Response | undefined;
  /** The session id each `initialize` hands out; `null` hands out none. */
  sessionId?: () => string | null;
  /** The answer to the n-th `tools/list` (1-based); `undefined` answers normally. */
  onList?: (n: number, id: unknown) => Response | undefined;
}

const json = (body: unknown, init: ResponseInit = {}): Response => new Response(JSON.stringify(body), { ...init, headers: { "content-type": "application/json", ...(init.headers as Record<string, string> | undefined) } });

async function withHttpServer<T>(name: string, mishap: HttpMishap, fn: (use: { lifecycle: McpLifecycle; call: () => Promise<ToolResultPayload>; initializes: () => number }) => Promise<T>): Promise<T> {
  let calls = 0;
  let initializes = 0;
  let lists = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const message = (await req.json()) as { id?: unknown; method: string };
      const { id, method } = message;
      if (method === "initialize") {
        initializes++;
        const sessionId = mishap.sessionId === undefined ? "session-1" : mishap.sessionId();
        return json({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-11-25", capabilities: { tools: { listChanged: true } }, serverInfo: { name: "http-mishap", version: "1.0.0" } } }, sessionId === null ? {} : { headers: { "mcp-session-id": sessionId } });
      }
      if (id === undefined) return new Response(null, { status: 202 });
      const early = mishap.onRequest?.(req.headers.get("mcp-session-id"), id);
      if (early !== undefined) return early;
      if (method === "tools/list") return mishap.onList?.(++lists, id) ?? json({ jsonrpc: "2.0", id, result: { tools: [{ name: "echo", inputSchema: { type: "object", properties: {} } }] } });
      if (method === "tools/call") return mishap.onCall?.(++calls, id) ?? json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "hi" }] } });
      return json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
    },
  });
  const lifecycle = createMcpLifecycle({ cwd: process.cwd(), servers: [{ name, origin: "explicit", config: { type: "http", url: `http://127.0.0.1:${server.port}/mcp` } }], envConfig: ENV, elicitationAsk: createElicitationAsker(undefined) });
  try {
    void lifecycle.start();
    await lifecycle.stateSource.waitForPending(undefined, CONNECT_MS);
    return await fn({ lifecycle, call: () => getRegisteredTool(`mcp__${name}__echo`)!.executor!.execute({}, {} as ToolExecutionContext), initializes: () => initializes });
  } finally {
    await lifecycle.dispose();
    await server.stop(true);
  }
}

describe("an HTTP MCP server on a bad day", () => {
  test("a failed call whose error text is very long reaches the model cut to a bounded length", async () => {
    const page = `<html>${"E".repeat(500_000)}</html>`;
    await withHttpServer("longerror", { onCall: () => new Response(page, { status: 502, headers: { "content-type": "text/html" } }) }, async ({ call }) => {
      const result = await call();
      expect(result.isError).toBe(true);
      expect(result.output.length).toBeLessThan(12_000);
      expect(result.output).toContain("[error text cut: the first 10000 of ");
    });
  }, TEST_MS);

  test("a server that forgot its session gets a new one and the call is answered", async () => {
    let current = "session-1";
    const mishap: HttpMishap = {
      sessionId: () => current,
      onRequest: (sessionId, id) => (sessionId === current ? undefined : json({ jsonrpc: "2.0", id, error: { code: -32001, message: "Session not found" } }, { status: 404 })),
    };
    await withHttpServer("restarted", mishap, async ({ lifecycle, call, initializes }) => {
      expect((await call()).output).toBe("hi");
      current = "session-2"; // the server restarted: it knows nothing of session-1
      const [first, second] = await Promise.all([call(), call()]);
      expect(first).toEqual({ output: "hi" });
      expect(second).toEqual({ output: "hi" });
      expect(initializes()).toBe(2);
      expect(lifecycle.stateSource.snapshot()[0]!.state).toBe("connected");
    });
  }, TEST_MS);

  test("a tool refresh on a server that forgot its session gets a new one", async () => {
    let current = "session-1";
    const mishap: HttpMishap = {
      sessionId: () => current,
      onRequest: (sessionId, id) => (sessionId === current ? undefined : json({ jsonrpc: "2.0", id, error: { code: -32001, message: "Session not found" } }, { status: 404 })),
    };
    await withHttpServer("refreshed", mishap, async ({ lifecycle, initializes }) => {
      current = "session-2";
      expect(await lifecycle.refreshServerTools("refreshed")).toEqual({ ok: true, toolNames: ["echo"] });
      expect(initializes()).toBe(2);
    });
  }, TEST_MS);

  test("a tool list change announced while the new session is being opened is applied", async () => {
    let current = "session-1";
    const tool = (name: string) => ({ name, inputSchema: { type: "object", properties: {} } });
    const mishap: HttpMishap = {
      sessionId: () => current,
      onRequest: (sessionId, id) => (sessionId === current ? undefined : json({ jsonrpc: "2.0", id, error: { code: -32001, message: "Session not found" } }, { status: 404 })),
      // The new session's first list: the change is announced, and the list from before it is answered
      // once the client has taken the announcement in (it waits 300 ms for more of them).
      onList: (n, id) => {
        if (n === 1) return undefined;
        if (n > 2) return json({ jsonrpc: "2.0", id, result: { tools: [tool("echo"), tool("added")] } });
        const event = (message: unknown): string => `event: message\ndata: ${JSON.stringify(message)}\n\n`;
        const body = new ReadableStream({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode(event({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })));
            await new Promise((resolve) => setTimeout(resolve, 800));
            controller.enqueue(new TextEncoder().encode(event({ jsonrpc: "2.0", id, result: { tools: [tool("echo")] } })));
            controller.close();
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      },
    };
    await withHttpServer("changed", mishap, async ({ lifecycle, call }) => {
      current = "session-2";
      expect((await call()).output).toBe("hi");
      await until(() => lifecycle.stateSource.snapshot()[0]!.toolNames.length === 2);
      expect(lifecycle.stateSource.snapshot()[0]!.toolNames).toEqual(["echo", "added"]);
      expect(getRegisteredTool("mcp__changed__added")).toBeDefined();
    });
  }, TEST_MS);

  test("a server that keeps refusing the session fails the call once, saying so", async () => {
    await withHttpServer("forgetful", { onCall: (_n, id) => json({ jsonrpc: "2.0", id, error: { code: -32001, message: "Session not found" } }, { status: 404 }) }, async ({ call, initializes }) => {
      const result = await call();
      expect(result.isError).toBe(true);
      expect(result.output).toContain("the server no longer knows this session (HTTP 404)");
      expect(result.output).toContain("Session not found");
      expect(initializes()).toBe(2);
    });
  }, TEST_MS);

  test("a call answered 404 by a server that gave no session id is that call's error, with the server's text", async () => {
    let calls = 0;
    await withHttpServer("plain404", { sessionId: () => null, onCall: (n) => (calls = n) === 1 ? new Response("no route for this tool", { status: 404 }) : undefined }, async ({ lifecycle, call, initializes }) => {
      const result = await call();
      expect(result.isError).toBe(true);
      expect(result.output).toContain("no route for this tool");
      expect(result.output).not.toContain("session");
      expect(calls).toBe(1);
      expect(initializes()).toBe(1);
      expect(lifecycle.stateSource.snapshot()[0]!.state).toBe("connected");
      expect((await call()).output).toBe("hi");
    });
  }, TEST_MS);

  test("a call refused with a very long JSON-RPC error message is cut the same way", async () => {
    await withHttpServer("longrpc", { onCall: (_n, id) => json({ jsonrpc: "2.0", id, error: { code: -32000, message: "M".repeat(500_000) } }) }, async ({ call }) => {
      const result = await call();
      expect(result.isError).toBe(true);
      expect(result.output.length).toBeLessThan(12_000);
    });
  }, TEST_MS);
});
