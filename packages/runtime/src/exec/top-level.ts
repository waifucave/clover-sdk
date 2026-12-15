// The default mode's top level (E1c): which tools the model sees beside `exec`, and the names it sees them under.
// Everything else is nested only, called inside a script. Built only when the exec option is live; with it off nothing
// here runs and the tool list is today's.
//
// IDENTITY NEVER CHANGES. A wire name (`group__tool`) exists only between the engine and the provider: requests are
// renamed on the way out and a call is renamed back before anything reads it, so rules, cards, hooks, events and the
// transcript all see today's name.

import type { ContentBlock, ProviderMessage, ProviderRequest, ProviderToolSpec, ProviderTurn } from "../engine.ts";
import type { ProviderRawStreamEvent } from "../engine.ts";

/**
 * THE top-level list: today's tool -> its wire name. A tool is top level when it changes the turn, ends it, waits for
 * the person, or puts text into the conversation rather than into a result; everything else is nested only. The host
 * adds its own rows (`RuntimeConfig.topLevelNames`, MOSS's capability tools) on top of these.
 */
export const TOP_LEVEL_TOOLS: Readonly<Record<string, string>> = {
  exec: "functions__exec",
  // The blocking question to the person (a coding session's); a bot's question is the host's `request_user_input_async`.
  AskUserQuestion: "functions__request_user_input",
  TaskStop: "functions__stop_task",
  EnterPlanMode: "functions__enter_plan_mode",
  ExitPlanMode: "functions__exit_plan_mode",
  TodoWrite: "functions__update_plan",
  StructuredOutput: "functions__structured_output",
  Skill: "functions__skill",
  Agent: "collaboration__spawn_agent",
  SendMessage: "collaboration__send_message",
  ListAgents: "collaboration__list_agents",
  // Placed by the rule above:
  EndConversation: "functions__end_conversation",
  ScheduleWakeup: "functions__schedule_wakeup",
  ProposeGoal: "functions__propose_goal",
  ProposeSkills: "functions__propose_skills",
  EnterWorktree: "functions__enter_worktree",
  ExitWorktree: "functions__exit_worktree",
  TaskCreate: "functions__task_create",
  TaskUpdate: "functions__task_update",
  TaskList: "functions__task_list",
  TaskGet: "functions__task_get",
  ReadNotifications: "functions__read_notifications",
  Advisor: "functions__advisor",
};

/** Wire names kept for a tool the host provides (`list_agent_models`: the models and efforts a child may start on). */
export const RESERVED_WIRE_NAMES: readonly string[] = ["collaboration__list_agent_models"];

const WIRE_NAME = /^([a-z][a-z0-9_]*?)__([a-z][a-z0-9_]*)$/;

/** Why `wire` cannot be a wire name, or `undefined`: `group__tool`, lower-case letters, digits and `_`, no dot, at most 64. */
export function wireNameProblem(wire: string): string | undefined {
  if (wire.length > 64) return `"${wire}" is longer than 64 characters`;
  if (wire.includes(".")) return `"${wire}" has a dot; groups are carried as group__tool`;
  if (!WIRE_NAME.test(wire)) return `"${wire}" is not group__tool in lower-case letters, digits and _`;
  return undefined;
}

/** The group of a wire name (`functions__exec` -> `functions`). */
export function wireGroupOf(wire: string): string | undefined {
  return WIRE_NAME.exec(wire)?.[1];
}

/** One session's top level: today's name <-> wire name, for the tools offered at the top level. */
export interface WireTable {
  /** Whether a tool (by its canonical or advertised name) is top level. */
  isTopLevel(canonical: string, advertised: string): boolean;
  /** Today's (advertised) name -> wire name, for the tools this request offers. */
  toWire: ReadonlyMap<string, string>;
  /** Wire name -> today's name. */
  fromWire: ReadonlyMap<string, string>;
}

/**
 * The host's rows over the runtime's: a host row naming a tool the runtime lists replaces it. A row whose wire name is
 * malformed, or taken by another tool, is dropped with a line on stderr (the tool then keeps today's name).
 */
export function topLevelRows(hostRows: Readonly<Record<string, string>> | undefined): Map<string, string> {
  const rows = new Map<string, string>(Object.entries(TOP_LEVEL_TOOLS));
  for (const [tool, wire] of Object.entries(hostRows ?? {})) rows.set(tool, wire);
  const taken = new Map<string, string>();
  for (const [tool, wire] of [...rows]) {
    const problem = typeof wire === "string" ? wireNameProblem(wire) : "not a string";
    const owner = taken.get(wire);
    if (problem !== undefined || (owner !== undefined && owner !== tool)) {
      console.error(`clover: top-level name for ${tool} dropped: ${problem ?? `"${wire}" is already ${owner}'s`}`);
      rows.delete(tool);
      continue;
    }
    taken.set(wire, tool);
  }
  return rows;
}

/** The table for one request: `offered` are the top-level tools' (canonical, advertised) names. */
export function wireTableFor(rows: ReadonlyMap<string, string>, offered: ReadonlyArray<{ canonical: string; advertised: string }>): WireTable {
  const toWire = new Map<string, string>();
  const fromWire = new Map<string, string>();
  for (const { canonical, advertised } of offered) {
    const wire = rows.get(advertised) ?? rows.get(canonical);
    if (wire === undefined || fromWire.has(wire)) continue;
    toWire.set(advertised, wire);
    fromWire.set(wire, advertised);
  }
  return { isTopLevel: (canonical, advertised) => rows.has(canonical) || rows.has(advertised), toWire, fromWire };
}

// --- The provider boundary -------------------------------------------------------------------------------------------

const renameBlocks = (blocks: ContentBlock[], map: ReadonlyMap<string, string>): ContentBlock[] => {
  let changed = false;
  const out = blocks.map((block) => {
    if (block.type !== "tool_use") return block;
    const name = map.get(block.name);
    if (name === undefined) return block;
    changed = true;
    return { ...block, name };
  });
  return changed ? out : blocks;
};

/** A request in wire names: its tools (with their group), the history's tool calls, a forced choice, an allowed list. */
export function requestToWire(req: ProviderRequest, table: WireTable): ProviderRequest {
  if (table.toWire.size === 0) return req;
  const name = (n: string): string => table.toWire.get(n) ?? n;
  const tools = req.tools?.map((tool): ProviderToolSpec => {
    const wire = table.toWire.get(tool.name);
    if (wire === undefined) return tool;
    const group = wireGroupOf(wire);
    return { ...tool, name: wire, ...(group !== undefined ? { wireGroup: group } : {}) };
  });
  const messages = req.messages.map((m): ProviderMessage => (typeof m.content === "string" ? m : { ...m, content: renameBlocks(m.content, table.toWire) }));
  const choice = req.toolChoice;
  return {
    ...req,
    messages,
    ...(tools !== undefined ? { tools } : {}),
    ...(choice !== undefined && choice.type === "tool" ? { toolChoice: { ...choice, name: name(choice.name) } } : {}),
    ...(req.allowedTools !== undefined ? { allowedTools: req.allowedTools.map(name) } : {}),
  };
}

/** A provider's answer in today's names: its calls and its stream-order content. */
export function turnFromWire(turn: ProviderTurn, table: WireTable): ProviderTurn {
  if (table.fromWire.size === 0) return turn;
  const content = turn.content !== undefined ? { content: renameBlocks(turn.content, table.fromWire) } : {};
  if (turn.kind !== "tool_use") return { ...turn, ...content };
  return { ...turn, ...content, calls: turn.calls.map((call) => ({ ...call, name: table.fromWire.get(call.name) ?? call.name })) };
}

/** A raw stream event in today's names (a tool call's start names its tool). */
export function streamEventFromWire(event: ProviderRawStreamEvent, table: WireTable): ProviderRawStreamEvent {
  const block = (event as { content_block?: { type?: string; name?: string } }).content_block;
  if (block?.type !== "tool_use" || typeof block.name !== "string") return event;
  const name = table.fromWire.get(block.name);
  return name === undefined ? event : ({ ...event, content_block: { ...block, name } } as ProviderRawStreamEvent);
}
