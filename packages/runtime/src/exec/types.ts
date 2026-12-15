// The seam between the engine and the `exec` script: what the engine hands the `exec` tool through its tool context.
// Types only, so the tool registry can name them without importing the script runtime.

import type { CallableTool } from "./names.ts";

/** A content block as the engine records a tool's result (engine.ts's `ContentBlock`, the parts read here). */
export interface NestedResultBlock {
  type: string;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
  error?: boolean;
  denied?: boolean;
  deferred?: boolean;
}

/** What a tool's executor returned, as far as a script reads it. */
export interface NestedExecution {
  output: string;
  blocks?: ReadonlyArray<{ type: string; [k: string]: unknown }>;
  isError?: boolean;
  /** A tool's structured value for a script: the shell's `{exit_code, output}`, a patch's `{changed}`. */
  structured?: unknown;
}

/** Where the door puts one nested call's outcome. */
export interface NestedSink {
  /** The call's result block (a denial, a refusal, an executed result), as a direct call would have recorded it. */
  record(block: NestedResultBlock): void;
  /** The block recorded so far (a PostToolUse output replacement rewrites it). */
  read(): NestedResultBlock | undefined;
  /** What the executor returned, before any block is made of it. */
  onExecution(result: NestedExecution): void;
  /** The executor threw: the call failed with this text (it never ends the round from inside a script). */
  onThrow(text: string): void;
  /** The call passed its checks and is about to run. */
  ready(): void;
}

export interface NestedCall {
  id: string;
  name: string;
  input: unknown;
}

/** Given to the `exec` tool by the engine that runs it (one per engine: a subagent's calls stay under its own policy). */
export interface ExecEngineContext {
  sessionId: string;
  /** Runs one call through the SAME per-call pipeline a direct call of that tool goes through. */
  door(call: NestedCall, sink: NestedSink): Promise<void>;
  /** The session's tools a script may call (registered name, description, input schema). */
  callableTools(): CallableTool[];
  /** The MCP server (or host tool server) a registered tool belongs to, when it has one. */
  serverOf(tool: string): string | undefined;
  /** Writes a frame to the host (nested tool_use / tool_result frames, `exec_notify`). */
  write(message: Record<string, unknown>): void;
  /** An in-process host's own lock key for a call; wins over the computer rule when set. */
  lockKeyFor?: (call: { name: string; input: unknown }) => string;
  /** This computer's name (`RuntimeConfig.localComputerName`); absent: "local". */
  localName?: string;
  /** Whether the live model takes pictures. */
  modelReadsImages(): boolean;
  /**
   * The paths of a call that touches several (apply_patch), each judged as the Write or Edit that would touch it alone:
   * the session's rules, mode, folder fences and read rules, but not the PreToolUse hooks (the call they saw holds
   * every path). A path a rule refuses refuses the call with that text. Paths that would each ask raise ONE card for
   * the call, naming them, whose "always allow" saves each path's own Write/Edit rule. Resolves with the refusal text,
   * or `undefined` when allowed.
   */
  authorizeTouches(touches: ReadonlyArray<{ path: string; as: "Write" | "Edit" }>, toolUseId: string | undefined): Promise<string | undefined>;
}
