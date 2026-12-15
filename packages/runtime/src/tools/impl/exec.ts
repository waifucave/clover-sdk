// The `exec` tool's executor: hands the script to exec/cell.ts with the engine's own door (`ctx.exec`). Without that
// context (a host that built its own executor deps) the tool refuses in one line rather than run calls any other way.
import { guestToolUnsupported } from "../../guest/file-session.ts";
import { replaceExecutor, type ToolExecutionContext, type ToolResultPayload } from "../registry.ts";
import "../descriptors/exec.ts"; // the "exec" stub must be registered before replaceExecutor runs
import { EXEC_CANONICAL_NAME } from "../descriptors/exec.ts";
import { runExecScript } from "../../exec/cell.ts";
import type { ToolResultBlock } from "../registry.ts";

async function execute(input: unknown, ctx: ToolExecutionContext): Promise<ToolResultPayload> {
  // A confined guest has no script worker of its own: the worker would start in the runtime's compartment, which is
  // the host's, so exec is refused there as Workflow is.
  const guestRefusal = guestToolUnsupported(ctx, "exec");
  if (guestRefusal) return guestRefusal;
  if (ctx.exec === undefined) return { output: "exec: this session's engine offers no script door", isError: true };
  if (ctx.toolUseId === undefined) return { output: "exec: the call has no tool_use id", isError: true };
  const result = await runExecScript(input, {
    execToolUseId: ctx.toolUseId,
    engine: ctx.exec,
    cwd: ctx.cwd,
    tempDir: ctx.tempDir,
    ...(ctx.winterHome !== undefined ? { winterHome: ctx.winterHome } : {}),
    ...(ctx.brand !== undefined ? { brand: ctx.brand } : {}),
    ...(ctx.agentId !== undefined ? { agentId: ctx.agentId } : {}),
    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
  });
  return {
    output: result.output,
    ...(result.blocks !== undefined ? { blocks: result.blocks as unknown as ToolResultBlock[] } : {}),
    ...(result.isError === true ? { isError: true } : {}),
  };
}

replaceExecutor(EXEC_CANONICAL_NAME, { execute });
