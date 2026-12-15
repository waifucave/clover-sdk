// The `exec` script tool's bounds, all in one place. Nothing else in the runtime restates these numbers.

/** A script's time limit when the call names none. The clock does not run while a card waits for the person. */
export const EXEC_DEFAULT_TIMEOUT_MS = 2 * 60 * 1000;
/** The most a call may raise its time limit to. */
export const EXEC_MAX_TIMEOUT_MS = 15 * 60 * 1000;
/** The printed output a script returns inline, in characters (the shell tool's own inline cap). Over it, the whole output goes to a file. */
export const EXEC_DEFAULT_MAX_OUTPUT_CHARS = 30_000;
/** The most a call may raise its output cap to. */
export const EXEC_MAX_OUTPUT_CHARS = 200_000;
/** Head and tail shown beside the file path when the output is over the cap. */
export const EXEC_OUTPUT_EXCERPT_CHARS = 2_000;
/** Output a script may print before it is written to its output file as it arrives instead of held in memory. */
export const EXEC_OUTPUT_MEMORY_CHARS = 4 * 200_000;
/** The most nested tool calls one script may make. */
export const EXEC_MAX_CALLS_PER_SCRIPT = 500;
/** The most scripts running at once in one session (a session and its subagents together). */
export const EXEC_MAX_LIVE_SCRIPTS_PER_SESSION = 8;
/** The input size cap: the code and every text beside it together, in characters. */
export const EXEC_MAX_INPUT_CHARS = 1_000_000;
/** The most texts beside the code. */
export const EXEC_MAX_TEXTS = 64;
/** `store`: the most one value may take, serialised (bytes). */
export const EXEC_STORE_MAX_VALUE_BYTES = 1024 * 1024;
/** `store`: the most one session may hold, serialised (bytes). */
export const EXEC_STORE_MAX_SESSION_BYTES = 8 * 1024 * 1024;
/** The manual's size budget, in the runtime's tool-declaration token estimate (chars / 4). */
export const EXEC_MANUAL_TOKEN_BUDGET = 6_000;
