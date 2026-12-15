// `write_stdin` -- send input to a RUNNING BACKGROUND command and read what it printed in answer.
// NESTED-ONLY, like `apply_patch`: an opt-in built-in, advertised only when the host's `tools` list names it; the
// `exec` script tool calls it as `tools.write_stdin`. Argument names follow Codex's (`chars`, `yield_time_ms`); the
// handle is our own background task id (`task_id`), since we have no `session_id`.
import { stub } from "./_shared.ts";

stub({
  canonicalName: "write_stdin",
  advertisedName: "write_stdin",
  source: "builtin",
  inputSchema: {
    type: "object",
    properties: {
      task_id: { type: "string", description: "The id of a running background command started as interactive." },
      chars: { type: "string", description: "What to write to its input. Empty: write nothing and just read what it printed." },
      eof: { type: "boolean", description: "After writing chars, end the command's input (it reads end-of-file). Later writes are refused." },
      yield_time_ms: { type: "number", description: "How long to wait for its answer, at most. Default 1000, at most 10000. It returns sooner once the output goes quiet." },
    },
    required: ["task_id"],
  },
  description:
    "Writes characters to the input of a running background command (one started with run_in_background and interactive) and returns what it printed after the write, with whether it is still running. A finished command, an unknown id, or a command that is not interactive is refused.",
  exposure: "eager",
  permissionClass: "execute",
  availability: { optIn: true },
  capabilityRequirements: [],
  disposition: "implement-now",
});
