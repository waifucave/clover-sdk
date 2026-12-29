// What is wrong with the options a session is started with, in one sentence that names the option and what it takes.
// Asked twice: by query() before it starts anything, and by the runtime for a config that did not come from one.
import type { RuntimeConfig } from "./protocol/config.ts";

const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const THINKING = ["adaptive", "enabled", "disabled"];

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** A value as a sentence can show it. */
function shown(v: unknown): string {
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "object" && v !== null) return Array.isArray(v) ? "an array" : "an object";
  return typeof v === "function" ? "a function" : String(v);
}
const oneOf = (values: readonly string[]): string => values.map((v) => JSON.stringify(v)).join(", ");

/** The first problem, or `undefined`. An option left out or null is not set, except `maxTurns`, whose null would mean 0. */
export function configProblem(config: RuntimeConfig): string | undefined {
  // Read as it came: a host without types can hand over anything.
  const c = config as unknown as Record<string, unknown>;
  const maxTurns = c["maxTurns"];
  if (maxTurns !== undefined && !(typeof maxTurns === "number" && Number.isInteger(maxTurns) && maxTurns >= 0)) return `maxTurns must be a whole number, 0 or more (left out, there is no limit); it is ${shown(maxTurns)}`;
  const effort = c["effort"] ?? undefined;
  if (effort !== undefined && !EFFORTS.includes(effort as string)) return `effort must be one of ${oneOf(EFFORTS)}; it is ${shown(effort)}`;
  const thinking = c["thinking"] ?? undefined;
  if (thinking !== undefined && !(isObject(thinking) && THINKING.includes(thinking["type"] as string))) return `thinking must be an object whose type is one of ${oneOf(THINKING)}; ${isObject(thinking) ? `its type is ${shown(thinking["type"])}` : `it is ${shown(thinking)}`}`;
  const format = c["outputFormat"] ?? undefined;
  if (format !== undefined && !(isObject(format) && format["type"] === "json_schema" && isObject(format["schema"]))) return `outputFormat must be { type: "json_schema", schema } with a JSON schema object; ${isObject(format) ? (format["type"] === "json_schema" ? `its schema is ${shown(format["schema"])}` : `its type is ${shown(format["type"])}`) : `it is ${shown(format)}`}`;
  if ((c["resumeSessionAt"] ?? undefined) !== undefined && (c["resume"] ?? undefined) === undefined && c["continue"] !== true) return "resumeSessionAt needs resume or continue: it names a message of the session that is resumed";
  const directory = isObject(c["autoMemory"]) ? (c["autoMemory"]["directory"] ?? undefined) : undefined;
  if (directory !== undefined && typeof directory !== "string") return `autoMemory.directory must be a path; it is ${shown(directory)}`;
  const agents = c["agents"] ?? undefined;
  if (agents !== undefined && !isObject(agents)) return `agents must be an object of definitions by name; it is ${shown(agents)}`;
  for (const [name, definition] of Object.entries(agents ?? {})) {
    if (!isObject(definition)) return `agents: the definition of ${JSON.stringify(name)} must be an object with a description and a prompt; it is ${shown(definition)}`;
    for (const field of ["description", "prompt"]) {
      if (typeof definition[field] !== "string") return `agents: the definition of ${JSON.stringify(name)} needs a ${field} (a string); it is ${shown(definition[field])}`;
    }
  }
  return undefined;
}
