// "exec" -- the script tool (E1): the model writes a JavaScript script, and every tool call in it goes through the same
// door as a direct call of that tool. Offered only when the host turns it on (`RuntimeConfig.execTool`) AND a sandbox
// can hold the script's worker here: the engine derives `winter.exec` only then. With the option off, no session's
// tool list changes.
import { stub } from "./_shared.ts";
import type { ToolDescriptor } from "../registry.ts";
import { EXEC_INPUT_SCHEMA, execManual } from "../../exec/manual.ts";

export const EXEC_CANONICAL_NAME = "exec";
export const EXEC_CAPABILITY = "winter.exec";

const descriptor: ToolDescriptor = {
  canonicalName: EXEC_CANONICAL_NAME,
  advertisedName: EXEC_CANONICAL_NAME,
  source: "builtin",
  inputSchema: EXEC_INPUT_SCHEMA,
  description: execManual(),
  searchHint: "run a script that calls tools",
  exposure: "eager",
  // The script alone can do nothing: every call inside it is judged on its own at the door.
  permissionClass: "read",
  availability: {},
  capabilityRequirements: [EXEC_CAPABILITY],
  disposition: "implement-now",
};

stub(descriptor);
