// The shell command hooks run in: the host names it (`hookShellPath`), `/bin/sh` when it names none, and on Windows (no shell to assume) each command hook
// fails with one sentence that the session is told once. Runs on every system; the Windows rows run on the Windows runner (`ci.yml`'s windows job).
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ControlRequestFrame, RuntimeConfig, WinterFrame, ProtocolSdkMessage as SdkMessage } from "@waifucave/clover-agent-sdk";
import { commandHookShell, createCommandHookInvoker, CommandHookError, HOOK_SHELL_MISSING_MESSAGE } from "./command-invoker.ts";
import type { HookInvocationRequest, HookInvoker } from "./runner.ts";
import type { SourcedHookEntry } from "./registry.ts";
import { createInMemoryChannel } from "../protocol/channel.ts";
import { runEngine, type ContentBlock, type Provider, type ProviderMessage, type ProviderTurn, type ToolExecutor } from "../engine.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function fixtureDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hook-shell-"));
  dirs.push(dir);
  return dir;
}

const windows = process.platform === "win32";
const githubHosted = process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted";
/** The shell a host would name: `/bin/sh`, or on Windows Git for Windows' bash (found by THIS TEST: the runtime looks nowhere). */
const GIT_BASH = "C:\\Program Files\\Git\\bin\\bash.exe";
const namedShell: string | undefined = windows ? (existsSync(GIT_BASH) ? GIT_BASH : undefined) : "/bin/sh";

const BLOCKING_HOOK = "echo 'not this tool' >&2; exit 2";

describe("which shell a command hook runs in", () => {
  test("the host's shell when it names one; `/bin/sh` when it names none; none at all on Windows", () => {
    expect(commandHookShell("/opt/sh", "linux")).toBe("/opt/sh");
    expect(commandHookShell(undefined, "linux")).toBe("/bin/sh");
    expect(commandHookShell(undefined, "darwin")).toBe("/bin/sh");
    expect(commandHookShell(undefined, "win32")).toBeUndefined();
    expect(commandHookShell(GIT_BASH, "win32")).toBe(GIT_BASH);
  });

  test("Windows with no shell named: the command hook fails with the one sentence (code `hook_shell_missing`) and runs nothing", async () => {
    const dir = fixtureDir();
    const marker = join(dir, "ran");
    const entry: SourcedHookEntry = { id: "PreToolUse:user:0:0", event: "PreToolUse", source: "user", command: `echo x > ${JSON.stringify(marker)}` };
    const next: HookInvoker = { invoke: async () => ({}) };
    const invoker = createCommandHookInvoker([entry], { next, cwd: dir, platform: "win32" });
    const request: HookInvocationRequest = { hookId: entry.id, event: "PreToolUse", toolName: "t", input: {}, sessionId: "s" } as unknown as HookInvocationRequest;
    const err = await invoker.invoke(request, { signal: new AbortController().signal }).then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(CommandHookError);
    expect((err as CommandHookError).message).toBe(HOOK_SHELL_MISSING_MESSAGE);
    expect((err as CommandHookError).code).toBe("hook_shell_missing");
    expect(existsSync(marker)).toBe(false);
  });

  test("a hook that is stopped: its invocation ends within 15 s; elsewhere than Windows every process it started ends with it (its process group)", async () => {
    if (namedShell === undefined) {
      expect(githubHosted).toBe(false);
      return;
    }
    const dir = fixtureDir();
    const pidFile = join(dir, "pid").replace(/\\/g, "/");
    // The grandchild's own process id as this system knows it (Git for Windows' bash keeps its own numbering; `/proc/<n>/winpid` is the Windows one).
    const command = windows ? `sleep 60 & cat /proc/$!/winpid > '${pidFile}'; sleep 60` : `sleep 60 & echo $! > '${pidFile}'; sleep 60`;
    const entry: SourcedHookEntry = { id: "PreToolUse:user:0:0", event: "PreToolUse", source: "user", command };
    const next: HookInvoker = { invoke: async () => ({}) };
    const invoker = createCommandHookInvoker([entry], { next, cwd: dir, shellPath: namedShell, killGraceMs: 500 });
    const request: HookInvocationRequest = { hookId: entry.id, event: "PreToolUse", toolName: "t", input: {}, sessionId: "s" } as unknown as HookInvocationRequest;
    const abort = new AbortController();
    const settled = invoker.invoke(request, { signal: abort.signal }).then(() => "answered", () => "failed");
    const until = Date.now() + 20_000;
    while (!(existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "") && Date.now() < until) await Bun.sleep(20);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    const alive = (): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const before = alive();
    abort.abort();
    const ended = await Promise.race([settled, Bun.sleep(15_000).then(() => "still waiting")]);
    const gone = Date.now() + 10_000;
    while (alive() && Date.now() < gone) await Bun.sleep(50);
    console.log(`hook-shell: stopped hook: pid read=${Number.isSafeInteger(pid) && pid > 0} grandchild alive before=${before} after=${alive()} invocation=${ended}`);
    // Ended within the bound, its shell gone (the invocation settles only once the shell has exited).
    expect(ended).toBe("failed");
    if (!windows) expect([before, alive()]).toEqual([true, false]);
  }, 40_000);
});

function textOf(content: string | ContentBlock[]): string {
  if (typeof content === "string") return content;
  return content.map((b) => (b.type === "text" ? b.text : b.type === "tool_result" ? textOf(b.content) : "")).join("\n");
}

/** One turn with two calls of tool `t`, a PreToolUse command hook on every call; returns the data messages, the calls that ran and the provider requests. */
async function runWithHook(config: Partial<RuntimeConfig>, command: string): Promise<{ messages: SdkMessage[]; ran: string[]; requests: ProviderMessage[][] }> {
  const dir = fixtureDir();
  const { host, runtime } = createInMemoryChannel();
  const requests: ProviderMessage[][] = [];
  const turns: ProviderTurn[] = [{ kind: "tool_use", calls: [{ id: "c1", name: "t", input: { n: 1 } }, { id: "c2", name: "t", input: { n: 2 } }] }, { kind: "text", text: "done" }];
  let i = 0;
  const provider: Provider = {
    async generate(input) {
      requests.push(input.messages.map((m) => ({ ...m })));
      return turns[Math.min(i++, turns.length - 1)]!;
    },
  };
  const ran: string[] = [];
  const tools: ToolExecutor = {
    async execute({ name, input }) {
      ran.push(`${name}:${JSON.stringify(input)}`);
      return { output: "ok" };
    },
  };
  const done = runEngine({
    config: { sessionId: "s-hook-shell", cwd: dir, model: "winter-test/echo", allowedTools: ["t"], persistSession: false, settingSources: [], ...config },
    input: runtime.input,
    output: runtime.output,
    provider,
    tools,
    extraHookEntries: [{ id: "PreToolUse:user:0:0", event: "PreToolUse", source: "user", command }],
  });
  host.output.write({ type: "user", text: "go" });
  host.output.write({ type: "control_request", requestId: "end", subtype: "end_input", payload: undefined });
  const frames: WinterFrame[] = [];
  for await (const f of host.input) {
    frames.push(f);
    if (f.type === "control_request") host.output.write({ type: "control_response", requestId: (f as ControlRequestFrame).requestId, ok: true, payload: {} });
  }
  await done;
  return { messages: frames.filter((f) => f.type === "data").map((f) => (f as { message: SdkMessage }).message), ran, requests };
}

const notices = (messages: SdkMessage[]): string[] =>
  messages.filter((m) => (m as { subtype?: string }).subtype === "informational").map((m) => String((m as { content?: unknown }).content));

describe("the engine: the host's hook shell", () => {
  test("a PreToolUse command hook that exits 2 blocks the call through the shell the host names", async () => {
    if (namedShell === undefined) {
      // Git for Windows is on every GitHub-hosted Windows runner: there its absence is a failure, not a skip.
      expect(githubHosted).toBe(false);
      return;
    }
    const { messages, ran, requests } = await runWithHook({ hookShellPath: namedShell }, BLOCKING_HOOK);
    expect(ran).toEqual([]);
    expect(requests[1]!.map((m) => textOf(m.content)).join("\n")).toContain("not this tool");
    expect(notices(messages)).not.toContain(HOOK_SHELL_MISSING_MESSAGE);
    console.log(`hook-shell: named shell=${JSON.stringify(namedShell)} calls run=${ran.length} blocked with its reason=true`);
  }, 30_000);

  test(windows ? "Windows, no shell named: the session is told once, each command hook fails, and the calls proceed as a failing hook's do" : "no shell named: `/bin/sh`, as before (the exit-2 hook blocks; nothing is said)", async () => {
    const { messages, ran } = await runWithHook({}, BLOCKING_HOOK);
    if (windows) {
      expect(notices(messages).filter((n) => n === HOOK_SHELL_MISSING_MESSAGE)).toHaveLength(1);
      // A non-fail-closed hook's error contributes nothing (the failure matrix, unchanged): both calls run.
      expect(ran).toHaveLength(2);
      console.log(`hook-shell: no shell named: notices with the sentence=${notices(messages).filter((n) => n === HOOK_SHELL_MISSING_MESSAGE).length} calls run=${ran.length}`);
    } else {
      expect(ran).toEqual([]);
      expect(notices(messages)).not.toContain(HOOK_SHELL_MISSING_MESSAGE);
    }
  }, 30_000);

  test("a hook shell that is not an absolute path is refused when the session starts", async () => {
    const { host, runtime } = createInMemoryChannel();
    host.output.write({ type: "control_request", requestId: "end", subtype: "end_input", payload: undefined });
    const draining = (async () => { for await (const _ of host.input) { /* nothing to answer */ } })();
    const started = runEngine({
      config: { sessionId: "s-hook-shell-rel", cwd: fixtureDir(), model: "winter-test/echo", persistSession: false, settingSources: [], hookShellPath: "bin/bash" },
      input: runtime.input,
      output: runtime.output,
      provider: { async generate() { return { kind: "text", text: "x" }; } },
      tools: { async execute() { return { output: "" }; } },
      extraHookEntries: [{ id: "PreToolUse:user:0:0", event: "PreToolUse", source: "user", command: "exit 0" }],
    });
    await expect(started).rejects.toThrow("hookShellPath must be the absolute path of a shell");
    void draining;
  });

  test("a hook shell named by an absolute path where no file is is refused when the session starts", async () => {
    const { host, runtime } = createInMemoryChannel();
    host.output.write({ type: "control_request", requestId: "end", subtype: "end_input", payload: undefined });
    const draining = (async () => { for await (const _ of host.input) { /* nothing to answer */ } })();
    const missing = join(fixtureDir(), "no-such-shell");
    const started = runEngine({
      config: { sessionId: "s-hook-shell-missing", cwd: fixtureDir(), model: "winter-test/echo", persistSession: false, settingSources: [], hookShellPath: missing },
      input: runtime.input,
      output: runtime.output,
      provider: { async generate() { return { kind: "text", text: "x" }; } },
      tools: { async execute() { return { output: "" }; } },
      extraHookEntries: [{ id: "PreToolUse:user:0:0", event: "PreToolUse", source: "user", command: "exit 0" }],
    });
    await expect(started).rejects.toThrow("hookShellPath names no file: the shell is not there");
    void draining;
  });
});
