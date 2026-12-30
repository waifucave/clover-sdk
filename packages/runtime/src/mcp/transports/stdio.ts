// Phase 4 Task 4 (Lane A), WS-09 §1.1/§1.2 — RULING P4-H (fix round 1, MAJOR M1): Winter owns the
// stdio spawn. This file used to wrap the pinned @modelcontextprotocol/sdk's own
// `StdioClientTransport`; that transport's own env-isolation claim was FALSE at the pinned
// dependency (verified directly against the installed 1.30.0 source,
// `dist/esm/client/stdio.js:60-75`):
//
//   env: { ...getDefaultEnvironment(), ...this._serverParams.env }
//
// The six-name default environment (HOME, LOGNAME, PATH, SHELL, TERM, USER on non-Windows) is
// merged UNCONDITIONALLY underneath whatever `env` a caller supplies -- passing `env: {}` (this
// file's own original code) defeated NOTHING; those six names always reached the child regardless.
// `detached` is also never set on that transport, so no process-GROUP kill is possible -- only the
// direct child dies on close/timeout, leaving any grandchild (a shell wrapper, a forked helper)
// orphaned and reparented to init. Both facts were caught by review, not by this lane's own
// (insufficiently adversarial) test suite -- see the report's own Deviations for the full
// disclosure.
//
// `WinterStdioTransport` below is a from-scratch implementation of the SDK's own `Transport`
// interface over `node:child_process.spawn`, reusing the SDK's own wire framing (`ReadBuffer`/
// `serializeMessage`) so the actual JSON-RPC-over-newlines protocol stays byte-identical to the
// reference implementation; only the PROCESS LIFECYCLE (env, detachment, kill semantics) is Winter's
// own.
//
// WS-23 (MCP TS SDK v2): the framing and the `Transport`/`JSONRPCMessage` types now come from the
// ROOT of `@modelcontextprotocol/client` 2.x (2.4.0 at this writing), which still exports `ReadBuffer`/`serializeMessage`
// (v1's `./shared/stdio.js` subpath is gone). v2's own `StdioClientTransport` was re-checked before
// keeping this file: it still spawns through `cross-spawn` with the same unconditional
// default-environment merge and no process-group kill, so the two findings above still stand and
// Winter's transport stays. One v2 consequence to know about: the v2 client probes a CUSTOM stdio
// transport like this one IN PLACE when `versionNegotiation` is `'auto'` (it can run its sibling-
// process probe only for its own class), which is why stdio defaults to `'legacy'`
// (mcp/client.ts's `resolveVersionNegotiation`, which also records what WS-24 made of the opt-in).
// `cross-spawn` (the reference's own dependency, for Windows shell resolution) is not used: on Windows
// this transport finds the command and runs a batch shim through cmd.exe itself, with the argument
// quoting of Rust's standard library after CVE-2024-24576 (windows-launch.ts).
import { spawn, type ChildProcess } from "node:child_process";
import { prepareHostChildLaunch } from "../../sandbox/host-child-floor.ts";
import { windowsLaunch, type WindowsLaunch } from "./windows-launch.ts";
import { ReadBuffer, serializeMessage, type JSONRPCMessage, type Transport } from "@modelcontextprotocol/client";
import type { McpStdioServerConfig } from "@waifucave/clover-agent-sdk";
import { trackProcessGroup } from "../../process-groups.ts";

// The upstream PARITY BASELINE, named explicitly rather than silently duplicated: this is the exact
// non-Windows `DEFAULT_INHERITED_ENV_VARS` list the MCP TS SDK itself ships (v1's
// `dist/esm/client/stdio.js`, unchanged in v2's `@modelcontextprotocol/client/stdio`, "list inspired
// by the default env inheritance of sudo") -- Winter
// matches the SAME six names so a server author's own expectations ("stdio servers can assume a
// normal-looking minimal env") are not broken by this transport's replacement, but Winter builds
// this list EXPLICITLY and OWNS the merge order, rather than inheriting it unconditionally
// underneath a caller's own `env` the way the reference implementation does.
export const STDIO_BASE_ENV_NAMES = ["HOME", "LOGNAME", "PATH", "SHELL", "TERM", "USER"] as const;

// WS-09 §1.2: "a stdio server's env is an explicit allowlist the host builds; Winter never leaks
// its own process environment wholesale into a server child." Only the six baseline names are ever
// copied from this process's OWN `process.env` (and only when actually present there) -- nothing
// else from the host environment can reach the child through this function, by construction (no
// `...process.env` spread anywhere in this file). `cfgEnv` (the per-server config's own explicit
// `env` field) is applied ON TOP: config wins, for both overriding a baseline name and adding a
// name outside the baseline the host explicitly opted into. On Windows a variable's name is one whatever its case (`Path` and `PATH` are
// the same variable): a config name replaces a baseline one of any case, so the child gets each variable once, with the config's value.
export function buildStdioEnv(cfgEnv: Record<string, string> | undefined, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of STDIO_BASE_ENV_NAMES) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  if (platform === "win32") {
    for (const [k, v] of Object.entries(cfgEnv ?? {})) {
      for (const existing of Object.keys(env)) if (existing.toLowerCase() === k.toLowerCase()) delete env[existing];
      env[k] = v;
    }
    return env;
  }
  return { ...env, ...(cfgEnv ?? {}) };
}

export interface WinterStdioTransportOptions {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /**
   * WS-23: the SESSION's cwd, REQUIRED. A spawned `winter` child used to be started in the session
   * cwd, so an unstated spawn cwd inherited it; an embedded session runs in a Worker, which cannot
   * have a cwd of its own (`process.cwd()` there is the host daemon's -- `/` under launchd), so a
   * server with relative `args` (`node ./mcp/server.js`) would start in the wrong tree. Required
   * rather than defaulted so no caller can silently fall back to the process cwd.
   */
  cwd: string;
}

// Implements the SDK's own `Transport` interface directly (verified structurally compatible: the
// real `Client.connect()` only ever calls `start()`/`send()`/`close()` and assigns
// `onclose`/`onerror`/`onmessage` -- `sessionId`/`setProtocolVersion` are optional and this
// transport, like the reference stdio implementation, declares neither).
// Whole-branch review N3: the diagnostic tail's hard ceiling. Small on purpose -- enough for a
// stack trace or a "command not found"-shaped message, far too small to be mistaken for a log sink.
const STDERR_TAIL_MAX_CHARS = 4096;
// How much of a stdout line that is not a protocol message is kept for the same purpose.
const STDOUT_NOISE_SAMPLE_CHARS = 200;

export class WinterStdioTransport implements Transport {
  private readonly opts: WinterStdioTransportOptions;
  private child: ChildProcess | undefined;
  private readonly readBuffer = new ReadBuffer();
  // Whole-branch review N3: bounded stderr tail (see the `stderr` listener in start() for why it is
  // retained at all, and why it stays this small).
  private stderrTailBuffer = "";
  // Lines the child wrote to stdout that cannot be protocol messages (see `stdoutNoise`): how many, the
  // first one (bounded), and the start of the line still being received.
  private stdoutNoiseLines = 0;
  private stdoutNoiseFirst = "";
  private stdoutLineStart = "";
  private stdoutLineOpen = false;
  // WS-24: the child ended WITHOUT this side asking (see `exitedOnItsOwn`).
  private exitedOnItsOwnFlag = false;

  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  constructor(opts: WinterStdioTransportOptions) {
    this.opts = opts;
  }

  // Only available once `start()` has spawned the child -- mirrors the reference transport's own
  // `pid` getter exactly (both name and "null until started/after exit" semantics), since
  // mcp/client.ts's own pid-based bookkeeping was written against that contract.
  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  /**
   * WS-24: the running child's stderr stream (`null` before `start()` and after exit) -- the shape of
   * the SDK's own `StdioClientTransport.stderr`. Declared for one reason: the v2 client decides how to
   * read a `server/discover` probe by DUCK TYPING (`"stderr" in transport && "pid" in transport` ->
   * "stdio"), and only as stdio does an unanswered probe settle the LEGACY era on the same pipe (a
   * server that ignores unknown methods keeps its one process); read as "http", the silence is an outage
   * and `connectMcpServer`'s legacy retry has to respawn the server. `client.test.ts` pins the single
   * spawn, so a future client that stops recognising this transport fails there, not silently. Nothing
   * reads from the stream through this getter: the tail below stays the one reader.
   */
  get stderr(): NodeJS.ReadableStream | null {
    return this.child?.stderr ?? null;
  }

  /**
   * WS-24: the server exited BY ITSELF -- its process closed while this transport still held it, never
   * through `close()` (which lets go of the child before killing it). This is how `connectMcpServer`
   * tells a server that died under the attempt (`transport_closed`: e.g. one that exits on the
   * `server/discover` probe) from one the client tore down after a failed attempt of its own.
   */
  get exitedOnItsOwn(): boolean {
    return this.exitedOnItsOwnFlag;
  }

  async start(): Promise<void> {
    if (this.child) {
      throw new Error("WinterStdioTransport already started");
    }
    return new Promise<void>((resolve, reject) => {
      const env = buildStdioEnv(this.opts.env);
      // Windows: the command found as the system finds it, and a batch shim (`npx`, `pnpm`, `yarn`) run through cmd.exe with its arguments passed
      // literally, or the start refused (windows-launch.ts). Elsewhere nothing changes.
      let win: WindowsLaunch | undefined;
      if (process.platform === "win32") {
        try { win = windowsLaunch(this.opts.command, this.opts.args ?? [], env, { cwd: this.opts.cwd }); } catch (error) { reject(error); return; }
      }
      const launch = win !== undefined ? { command: win.file, args: win.args } : prepareHostChildLaunch(this.opts.command, this.opts.args ?? [], { cwd: this.opts.cwd, env });
      const child = spawn(launch.command, launch.args, {
        ...(win?.verbatim === true ? { windowsVerbatimArguments: true } : {}),
        cwd: this.opts.cwd,
        env,
        // stderr is ALWAYS piped, never inherited -- WS-04 owns exactly two stdio streams already
        // (this process's own stdin/stdout frame pipe, and the host's stderr diagnostics callback
        // for THIS process); a daemon process must never let a connected server's stderr fall
        // through to a TTY or fd it does not own. Piped, drained, and TAIL-RETAINED below (see the
        // "data" listener) so a chatty server's own stderr writes can never block on a full, unread
        // pipe -- and so a server that dies during startup still leaves a bounded diagnostic
        // (whole-branch review N3).
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        // RULING P4-H: `detached: true` makes this child its own session/process-group leader
        // (POSIX setsid semantics under Node) -- the load-bearing flag the reference transport never
        // sets, and the reason a negative-pid signal below can reap the ENTIRE group (this process
        // plus any grandchild it forks, e.g. a shell wrapper) rather than only the direct child.
        detached: true,
      });
      this.child = child;
      // WS-24: the server's group is mirrored to an embedded session's host while it lives, so a
      // Worker that dies without reaching `close()` below does not orphan it (process-groups.ts).
      // Released when the child is gone, however it went (its own exit, `close()`, a spawn error).
      const releaseGroup = child.pid !== undefined ? trackProcessGroup(child.pid, "mcp_stdio") : () => {};

      child.on("error", (error) => {
        releaseGroup();
        // N3: whatever the child managed to say before dying is the only evidence a caller will ever
        // get for a spawn failure -- attached here rather than at the caller, which has no access to
        // the pipe at all.
        reject(this.withStderrTail(error));
        this.onerror?.(error);
      });
      child.on("spawn", () => resolve());
      child.on("close", () => {
        releaseGroup();
        if (this.child === child) this.exitedOnItsOwnFlag = true; // close() lets go of the child first
        this.child = undefined;
        this.onclose?.();
      });
      child.stdin?.on("error", (error) => this.onerror?.(error));
      child.stdout?.on("data", (chunk: Buffer) => {
        this.noteStdoutNoise(chunk);
        try {
          this.readBuffer.append(chunk);
          this.processReadBuffer();
        } catch (error) {
          this.onerror?.(error as Error);
          // Mirrors the reference implementation exactly (dist/esm/client/stdio.js): a buffer
          // overflow (ReadBuffer's own max-size guard) is fatal to the connection, not merely
          // reported -- closing here, not just surfacing onerror, is what actually stops further
          // reads/writes to a transport whose framing state is no longer trustworthy.
          this.close().catch(() => {});
        }
      });
      child.stdout?.on("error", (error) => this.onerror?.(error));
      // Whole-branch review N3 (fix wave): stderr is drained -- an unread pipe eventually applies
      // backpressure to the child's own stderr writes -- and a BOUNDED TAIL is retained so a server
      // that dies during startup leaves a diagnostic somewhere. Before this, a crashing stdio
      // server produced `spawn_failed`/`handshake_failed` with nothing whatsoever to debug from
      // (WS-04 §6's stderr channel exists for exactly this).
      //
      // Bounded on purpose, and small: this is a DIAGNOSTIC TAIL, not a log sink. A chatty server
      // (progress bars, per-request logging) must never grow this process's memory, and the tail is
      // only ever read on a failure path. It is a per-transport field, never a global, and it is
      // never written to disk or logged on its own -- only appended to an error a caller already
      // decided to raise.
      child.stderr?.on("data", (chunk: Buffer) => {
        this.stderrTailBuffer = (this.stderrTailBuffer + chunk.toString("utf8")).slice(-STDERR_TAIL_MAX_CHARS);
      });
    });
  }

  // Whole-branch review N3: the last bytes the child wrote to stderr, for failure diagnostics only.
  // Public (readonly by convention) so mcp/client.ts can append it to a HANDSHAKE failure it raises
  // itself -- a hung server that never speaks MCP produces no `error` event here at all, so the
  // spawn-path attachment below cannot cover that case.
  get stderrTail(): string {
    return this.stderrTailBuffer;
  }

  /**
   * What the child wrote to stdout that is not the protocol: a server that prints its log lines there (the
   * framing reader skips such lines without a word). For failure diagnostics only, like `stderrTail`.
   */
  get stdoutNoise(): { lines: number; first: string } | undefined {
    return this.stdoutNoiseLines > 0 ? { lines: this.stdoutNoiseLines, first: this.stdoutNoiseFirst } : undefined;
  }

  // A protocol message is one line holding a JSON object, so a non-blank line that does not start with `{`
  // is not one. Only the first `STDOUT_NOISE_SAMPLE_CHARS` of a line are ever kept.
  private noteStdoutNoise(chunk: Buffer): void {
    let from = 0;
    for (;;) {
      const newline = chunk.indexOf(0x0a, from);
      const end = newline === -1 ? chunk.length : newline;
      if (this.stdoutLineStart.length < STDOUT_NOISE_SAMPLE_CHARS && end > from) {
        this.stdoutLineStart += chunk.toString("utf8", from, Math.min(end, from + STDOUT_NOISE_SAMPLE_CHARS - this.stdoutLineStart.length));
      }
      if (end > from) this.stdoutLineOpen = true;
      if (newline === -1) return;
      const line = this.stdoutLineStart.trim();
      if (this.stdoutLineOpen && line !== "" && !line.startsWith("{")) {
        this.stdoutNoiseLines++;
        if (this.stdoutNoiseFirst === "") this.stdoutNoiseFirst = line;
      }
      this.stdoutLineStart = "";
      this.stdoutLineOpen = false;
      from = newline + 1;
    }
  }

  private withStderrTail(error: Error): Error {
    const tail = this.stderrTailBuffer.trim();
    if (tail === "") return error;
    return new Error(`${error.message}\n--- server stderr (last ${tail.length} chars) ---\n${tail}`, { cause: error });
  }

  private processReadBuffer(): void {
    for (;;) {
      let message: JSONRPCMessage | null;
      try {
        message = this.readBuffer.readMessage();
      } catch (error) {
        this.onerror?.(error as Error);
        return;
      }
      if (message === null) return;
      this.onmessage?.(message);
    }
  }

  async send(message: JSONRPCMessage): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (!this.child?.stdin) {
        reject(new Error("WinterStdioTransport: not connected"));
        return;
      }
      const json = serializeMessage(message);
      if (this.child.stdin.write(json)) resolve();
      else this.child.stdin.once("drain", resolve);
    });
  }

  // RULING P4-H: unconditional process-GROUP kill, on every close path (an ordinary close, a
  // failed/timed-out connect calling this from mcp/client.ts's own catch block, or
  // mcp/lifecycle.ts's dispose()) -- there is exactly ONE place in this whole lane that kills a
  // stdio child now, and every caller reaches it through this same method. Mirrors
  // `packages/runtime/src/sandbox/spawn.ts`'s own `killGroup` closure pattern (`detached: true` +
  // `process.kill(-pid, "SIGKILL")`) rather than importing it: that module's own `runCommand` is a
  // foreground-shell-command abstraction (timeouts, streamed-output caps, sandbox profiles) with a
  // very different lifecycle and options surface than an MCP transport's `Transport.close()`
  // contract -- duplicating these two lines is cheaper and clearer than adapting either shape to
  // the other, and the ruling's own wording ("mirror... rather than inventing one") permits
  // mirroring the PATTERN without importing the module.
  async close(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    if (!child || child.pid === undefined) {
      this.readBuffer.clear();
      return;
    }
    const pid = child.pid;
    const exited = new Promise<void>((resolve) => {
      child.once("close", () => resolve());
    });
    try {
      child.stdin?.end();
    } catch {
      /* stdin may already be gone */
    }
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      /* group already gone */
    }
    // Bounded, not indefinite: a signal-killed process is normally reaped almost immediately, but
    // this must never let a single stuck close() hang whatever awaits it (mirrors the reference
    // transport's own 2s bound on each of its two wait phases).
    await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 2000).unref?.())]);
    this.readBuffer.clear();
  }
}

export function buildStdioTransport(cfg: McpStdioServerConfig, cwd: string): WinterStdioTransport {
  return new WinterStdioTransport({
    command: cfg.command,
    cwd,
    ...(cfg.args !== undefined ? { args: cfg.args } : {}),
    ...(cfg.env !== undefined ? { env: cfg.env } : {}),
  });
}
