// Where a mid-conversation `system` message stands ON THE WIRE, over a day that ends while a conversation goes on.
// The real engine drives the real provider (bridge, history renderer, adapter) and the real on-disk store against a
// loopback endpoint that answers as the vendor documents: a `system` message with content "must immediately follow a
// `user` turn" and "must then end `messages` or be immediately followed by an `assistant` turn", else a 400
// (https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages). The engine's clock is set,
// so midnight comes in every run and never by chance.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeConfig, WinterFrame } from "@waifucave/clover-agent-sdk";
import { createMemoryCredentialStore } from "@waifucave/clover-provider-runtime";
import { createInMemoryChannel } from "../protocol/channel.ts";
import { runEngine, type EngineOptions } from "../engine.ts";
import { resolveEngineSession } from "../store/dialect.ts";
import { buildSessionProvider, loadResumedChain } from "./session-provider.ts";
import { describeCatalogModel } from "../production-wiring.ts";
import { createSystemPromptAssembler } from "../context/assembler.ts";
import { registerMcpServerTools, replaceExecutor, unregisterMcpServerTools } from "../tools/registry.ts";
import { createFakeMcpServerStateSource } from "../mcp/state.ts";
import { fakeAnthropicCatalog, startAnthropicFake, type AnthropicFake, type FakeResponse } from "./anthropic-fake.test-support.ts";
import { checkBody } from "./history-check.test-support.ts";
import "../tools/impl/index.ts";

type Wire = { role: string; content: Array<Record<string, unknown>>; output_config?: { effort: string } };
type Step = { user: string; answers: FakeResponse[] } | { act: () => void } | { control: string; payload: unknown };

const MODEL = "anthropic/claude-opus-5-5";
const OTHER = "anthropic/claude-sonnet-5-5";
const SERVER = "wsplacement";
const TOOL = `mcp__${SERVER}__note`;
const LATE = `${SERVER}late`;
const EVENING = new Date(2027, 0, 1, 23, 59);
const MORNING = new Date(2027, 0, 2, 0, 1);
const NOTE = "Today's date is now 2027-01-02";

const says = (text: string): FakeResponse => ({ blocks: [{ type: "text", text }], stopReason: "end_turn" });
/** What a model with nothing to say answers: an empty text block. */
const quiet = says("");
const calls = (id: string): FakeResponse => ({ blocks: [{ type: "tool_use", id, name: TOOL, input: {} }], stopReason: "tool_use" });
const thinksOnly: FakeResponse = { blocks: [{ type: "thinking", thinking: "nothing to add", signature: "SIG" }], stopReason: "end_turn" };
const fails: FakeResponse = { status: 400, error: { type: "invalid_request_error", message: "scripted failure" } };

/** The documented 400 of a body, or undefined. Consecutive system messages "are judged together". */
function refusal(messages: Wire[]): string | undefined {
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]!.role !== "system") continue;
    let end = i;
    while (messages[end + 1]?.role === "system") end++;
    if (messages.slice(i, end + 1).some((m) => m.content.length > 0)) {
      if (messages[i - 1]?.role !== "user") return `messages.${i}: role 'system' must immediately follow a user turn`;
      if (messages[end + 1] !== undefined && messages[end + 1]!.role !== "assistant") return `messages.${end}: role 'system' must precede an assistant turn or end the array`;
    }
    i = end;
  }
  return undefined;
}

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

interface Day {
  fake: AnthropicFake;
  /** The engine's clock: a step (or a tool) moves it. */
  at: Date;
  answers: FakeResponse[];
  home: string;
  cwd: string;
}

async function newDay(): Promise<Day> {
  const day = { at: EVENING, answers: [] as FakeResponse[], home: mkdtempSync(join(tmpdir(), "winter-placement-home-")), cwd: mkdtempSync(join(tmpdir(), "winter-placement-cwd-")) } as Day;
  day.fake = await startAnthropicFake((request) => {
    const refused = refusal(request.body["messages"] as Wire[]);
    if (refused !== undefined) return { status: 400, error: { type: "invalid_request_error", message: refused } };
    return day.answers.shift() ?? says("unscripted");
  });
  registerMcpServerTools(SERVER, [{ name: "note", description: "Write a note.", inputSchema: { type: "object" } }], { deferredDefault: false });
  replaceExecutor(TOOL, { async execute() { return { output: "noted" }; } });
  cleanups.push(async () => {
    unregisterMcpServerTools(SERVER);
    unregisterMcpServerTools(LATE);
    await day.fake.close();
    rmSync(day.home, { recursive: true, force: true });
    rmSync(day.cwd, { recursive: true, force: true });
  });
  return day;
}

/** One run of the session's engine over `steps`; answers whether each turn ended in an error. */
async function run(day: Day, steps: Step[], opts: { resume?: boolean; model?: string } = {}): Promise<boolean[]> {
  const catalog = fakeAnthropicCatalog(day.fake.url, [MODEL, OTHER]);
  const resolved = await resolveEngineSession({
    config: {
      sessionId: "placement",
      cwd: day.cwd,
      model: opts.model ?? MODEL,
      effort: "high",
      winterHome: day.home,
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      toolSearchEnabled: true,
      capabilities: ["winter.mcp"],
      provider: { providerId: "anthropic", authRef: { kind: "inline", value: "fixture" }, connection: { baseUrl: day.fake.url, local: true } },
      ...(opts.resume === true ? { resume: "placement" } : {}),
    } as unknown as RuntimeConfig,
    resolveWinterHome: () => day.home,
    env: {},
  });
  const chain = await loadResumedChain(resolved.store, resolved.initialMessages);
  const wiring = buildSessionProvider({ config: resolved.config, env: {}, catalog, credentials: createMemoryCredentialStore(), chain: () => chain });
  const identity = wiring.identity!;
  const { host, runtime } = createInMemoryChannel();
  const done = runEngine({
    config: resolved.config,
    input: runtime.input,
    output: runtime.output,
    provider: wiring.provider,
    providerIdentity: { providerId: identity.providerId, modelKey: identity.modelKey, family: "anthropic", ...(identity.continuationDomain !== undefined ? { continuationDomain: identity.continuationDomain } : {}) },
    describeModel: (model: string, providerId?: string) => describeCatalogModel(catalog, model, providerId),
    systemPromptAssembler: createSystemPromptAssembler({ home: day.home, settings: () => ({}) }),
    mcpServerStateSource: createFakeMcpServerStateSource([SERVER, LATE].map((name) => ({ name, state: "connected" as const, toolNames: [] }))),
    providerSupportsToolSearch: true,
    deferrableContextShare: 100,
    now: () => day.at,
    ...(resolved.store !== undefined ? { store: resolved.store } : {}),
    ...(resolved.initialMessages.length > 0 ? { initialMessages: resolved.initialMessages } : {}),
  } as EngineOptions);
  const frames: WinterFrame[] = [];
  const reader = (async () => {
    for await (const f of host.input) frames.push(f);
  })();
  const results = (): Array<{ is_error: boolean }> => frames.flatMap((f) => (f.type === "data" && (f as { message: { type: string } }).message.type === "result" ? [(f as unknown as { message: { is_error: boolean } }).message] : []));
  const until = async (ready: () => boolean): Promise<void> => {
    for (let n = 0; n < 3000 && !ready(); n++) await new Promise((r) => setTimeout(r, 2));
  };
  let users = 0;
  let controls = 0;
  for (const step of steps) {
    if ("act" in step) step.act();
    else if ("control" in step) {
      const requestId = `c${++controls}`;
      host.output.write({ type: "control_request", requestId, subtype: step.control, payload: step.payload });
      await until(() => frames.some((f) => f.type === "control_response" && (f as { requestId: string }).requestId === requestId));
    } else {
      day.answers = [...step.answers];
      host.output.write({ type: "user", text: step.user });
      users++;
      await until(() => results().length >= users);
    }
  }
  host.output.write({ type: "control_request", requestId: "end", subtype: "end_input", payload: undefined });
  await done;
  await reader;
  return results().map((r) => r.is_error);
}

const bodies = (day: Day): Wire[][] => day.fake.requests.filter((r) => r.path === "/v1/messages").map((r) => r.body["messages"] as Wire[]);
const bare = (value: unknown): string => JSON.stringify(value, (key, v) => (key === "cache_control" ? undefined : v));
const count = (messages: Wire[], text: string): number => bare(messages).split(text).length - 1;
const roleOf = (messages: Wire[], text: string): string | undefined => messages.find((m) => bare(m.content).includes(text))?.role;

/** An effort change alone between two user turns. The vendor takes it ("can follow any turn"); our own, stricter reader asks for every pair of user turns to be merged. */
const effortBetweenUserTurns = (messages: Wire[]): boolean => messages.some((m, i) => m.role === "system" && m.content.length === 0 && messages[i - 1]?.role === "user" && messages[i + 1]?.role === "user");

/** Every request is one the vendor takes, and each later one begins with all of the one before it from `from` on. `unread`: how many hold the shape above, which the reader doesn't know. */
function expectGood(day: Day, from: number, unread = 0): Wire[][] {
  const wire = bodies(day);
  const read = day.fake.requests.filter((r) => r.path === "/v1/messages" && !effortBetweenUserTurns(r.body["messages"] as Wire[]));
  expect(wire.length - read.length).toBe(unread);
  for (const r of read) checkBody("messages", r.body);
  for (const messages of wire) expect(refusal(messages)).toBeUndefined();
  for (let i = from; i + 1 < wire.length; i++) expect(bare(wire[i + 1]!.slice(0, wire[i]!.length))).toBe(bare(wire[i]));
  return wire;
}

const midnight = (day: Day): Step => ({ act: () => { day.at = MORNING; } });

describe("a conversation goes on after midnight", () => {
  test("with a spoken reply: the date note is a system message and stays where it is", async () => {
    const day = await newDay();
    expect(await run(day, [
      { user: "one", answers: [says("r1")] },
      midnight(day),
      { user: "two", answers: [says("r2")] },
      { user: "three", answers: [says("r3")] },
      { user: "four", answers: [says("r4")] },
    ])).toEqual([false, false, false, false]);
    const wire = expectGood(day, 0);
    expect(wire).toHaveLength(4);
    expect(wire.slice(1).map((m) => [count(m, NOTE), roleOf(m, NOTE)])).toEqual([[1, "system"], [1, "system"], [1, "system"]]);
  });

  test("when the first reply of the day is empty: later turns are answered, and the model still knows the date", async () => {
    const day = await newDay();
    expect(await run(day, [
      { user: "one", answers: [says("r1")] },
      midnight(day),
      { user: "two", answers: [quiet] },
      { user: "three", answers: [says("r3")] },
      { user: "four", answers: [says("r4")] },
    ])).toEqual([false, false, false, false]);
    const wire = expectGood(day, 2);
    expect(wire).toHaveLength(4);
    expect(roleOf(wire[1]!, NOTE)).toBe("system");
    expect(wire.slice(2).map((m) => [count(m, NOTE), roleOf(m, NOTE)])).toEqual([[1, "user"], [1, "user"]]);
    // What stood before the empty turn is sent as it was.
    const before = wire[1]!.findIndex((m) => bare(m).includes("two"));
    expect(bare(wire[2]!.slice(0, before))).toBe(bare(wire[1]!.slice(0, before)));
  });

  test("when midnight comes during a tool call and the turn then ends with an empty reply", async () => {
    const day = await newDay();
    replaceExecutor(TOOL, { async execute() { day.at = MORNING; return { output: "noted" }; } });
    expect(await run(day, [
      { user: "one", answers: [calls("t1"), quiet] },
      { user: "two", answers: [says("r2")] },
      { user: "three", answers: [says("r3")] },
    ])).toEqual([false, false, false]);
    const wire = expectGood(day, 2);
    expect(wire).toHaveLength(4);
    expect(wire.slice(1).map((m) => count(m, NOTE))).toEqual([1, 1, 1]);
  });

  test("when several turns after the empty reply went unanswered: the conversation works again, also after a resume", async () => {
    const day = await newDay();
    expect(await run(day, [
      { user: "one", answers: [says("r1")] },
      midnight(day),
      { user: "two", answers: [quiet] },
      { user: "three", answers: [fails] },
      { user: "four", answers: [fails] },
    ])).toEqual([false, false, true, true]);
    expect(await run(day, [
      { user: "five", answers: [says("r5")] },
      { user: "six", answers: [says("r6")] },
    ], { resume: true })).toEqual([false, false]);
    const wire = expectGood(day, 5);
    expect(wire.at(-1)!.filter((m) => m.role === "assistant").map((m) => bare(m.content))).toEqual(["r1", "r5"].map((text) => bare([{ type: "text", text }])));
    for (const said of ["three", "four", "five"]) expect(count(wire.at(-1)!, said)).toBe(1);
  });

  test("when the first reply was reasoning alone and the next turn is another model's", async () => {
    const day = await newDay();
    expect(await run(day, [
      { user: "one", answers: [says("r1")] },
      midnight(day),
      { user: "two", answers: [thinksOnly] },
      { user: "three", answers: [says("r3")] },
    ])).toEqual([false, false, false]);
    // Its own reasoning is a reply to the model that wrote it: nothing moves there.
    expect(roleOf(bodies(day)[2]!, NOTE)).toBe("system");
    expect(await run(day, [{ user: "four", answers: [says("r4")] }], { resume: true, model: OTHER })).toEqual([false]);
    expectGood(day, 3);
    expect(count(bodies(day).at(-1)!, NOTE)).toBe(1);
  });

  test("when the effort changes after the empty reply", async () => {
    const day = await newDay();
    expect(await run(day, [
      { user: "one", answers: [says("r1")] },
      midnight(day),
      { user: "two", answers: [quiet] },
      { control: "set_effort", payload: { effort: "low" } },
      { user: "three", answers: [says("r3")] },
      { user: "four", answers: [says("r4")] },
    ])).toEqual([false, false, false, false]);
    const wire = expectGood(day, 2, 2);
    expect(wire[3]!.filter((m) => m.output_config?.effort === "low")).toHaveLength(1);
  });
});

describe("the other messages that ride between turns, when the reply after them is empty", () => {
  test("plan mode on, then off", async () => {
    const day = await newDay();
    expect(await run(day, [
      { user: "one", answers: [says("r1")] },
      { control: "set_permission_mode", payload: "plan" },
      { user: "two", answers: [quiet] },
      { user: "three", answers: [says("r3")] },
      { control: "set_permission_mode", payload: "default" },
      { user: "four", answers: [quiet] },
      { user: "five", answers: [says("r5")] },
    ])).toEqual([false, false, false, false, false]);
    expect(expectGood(day, 4)).toHaveLength(5);
  });

  test("a tool that comes, and one that goes: told once, before the next reply", async () => {
    const day = await newDay();
    const name = `mcp__${LATE}__look`;
    expect(await run(day, [
      { user: "one", answers: [says("r1")] },
      { act: () => { registerMcpServerTools(LATE, [{ name: "look", description: "Look.", inputSchema: { type: "object" } }], { deferredDefault: false }); replaceExecutor(name, { async execute() { return { output: "seen" }; } }); } },
      { user: "two", answers: [quiet] },
      { user: "three", answers: [says("r3")] },
      { act: () => unregisterMcpServerTools(LATE) },
      { user: "four", answers: [quiet] },
      { user: "five", answers: [says("r5")] },
    ])).toEqual([false, false, false, false, false]);
    const wire = expectGood(day, 4);
    expect(wire).toHaveLength(5);
    const changes = wire[4]!.flatMap((m, at) => (m.role === "system" ? m.content.map((b) => `${String(b["type"])} after ${wire[4]![at - 1]!.role}, before ${wire[4]![at + 1]?.role ?? "the end"}`) : []));
    expect(changes).toEqual(["tool_addition after user, before assistant", "tool_removal after user, before the end"]);
    // `tools` is the one it began with: no change was taken back into it.
    const tools = day.fake.requests.filter((r) => r.path === "/v1/messages").map((r) => JSON.stringify(r.body["tools"]));
    expect(new Set(tools).size).toBe(1);
  });
});
