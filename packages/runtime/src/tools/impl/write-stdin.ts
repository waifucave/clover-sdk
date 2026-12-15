import { guestToolUnsupported } from "../../guest/file-session.ts";
import "../descriptors/index.ts"; // side-effect only: guarantees the "write_stdin" stub exists first.
import { replaceExecutor, type ToolExecutionContext, type ToolExecutor, type ToolResultPayload } from "../registry.ts";
import { answerWriteStdin } from "./write-stdin-core.ts";

// `write_stdin({task_id, chars?, eof?, yield_time_ms?})`: input for a RUNNING BACKGROUND command, and what it printed in
// answer (the work is write-stdin-core.ts, shared with the shell kit). Nested-only (opt-in descriptor).

export const writeStdinExecutor: ToolExecutor = {
  async execute(rawInput: unknown, ctx: ToolExecutionContext): Promise<ToolResultPayload> {
    const guestRefusal = guestToolUnsupported(ctx, "write_stdin");
    if (guestRefusal !== undefined) return guestRefusal;
    return answerWriteStdin(rawInput, { sessionId: ctx.sessionId });
  },
};

replaceExecutor("write_stdin", writeStdinExecutor);
