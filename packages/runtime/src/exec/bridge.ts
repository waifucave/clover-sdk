// The NDJSON bridge between an `exec` script's worker and the engine. Same framing as the workflow bridge
// (workflows/bridge.ts): the worker runs the script and asks; the engine decides and acts. Every tool call, every
// `store`, every picture goes through the engine; the worker can read no file, open no socket and start no process.

/** The init line's discriminator: a workflow worker started with this line runs an `exec` script instead. */
export const EXEC_WORKER_KIND = "exec";

export interface ExecWorkerInit {
  kind: typeof EXEC_WORKER_KIND;
  /** Kept so a workflow worker's own init check (`source` is a string) holds for this line too. */
  source: string;
  /** Texts beside the code, read-only in the script as `texts.<name>`. */
  texts: Record<string, string>;
  /** `ALL_TOOLS`: the script's callable list, by nested name. */
  tools: Array<{ name: string; description: string }>;
}

/** Worker -> engine. `callId` frames wait for an `ExecBridgeResponse`; the rest are one-way. */
export type ExecBridgeRequest =
  | { op: "call"; callId: number; name: string; input: unknown }
  | { op: "describe"; callId: number; name: string }
  | { op: "image"; callId: number; ref: { handle: string } | { path: string } }
  | { op: "audio"; callId: number; path: string }
  | { op: "store"; callId: number; key: string; json: string }
  | { op: "load"; callId: number; key: string }
  | { op: "text"; text: string }
  | { op: "notify"; text: string }
  /** The script ended. `value` is the rendered last value or returned value, when there was one. */
  /** `open`: the requests the script ended without an answer to; `notAwaited`: those whose answer it never waited for, answered or not. */
  | { op: "done"; value?: string; open?: number[]; notAwaited?: number[] }
  /** The script ended on an uncaught throw. */
  | { op: "error"; message: string };

export type ExecBridgeResponse = { callId: number; ok: true; value?: unknown } | { callId: number; ok: false; error: string };
