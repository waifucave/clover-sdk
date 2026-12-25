// THE ONE BUILDER of the sandbox inputs every shell-running tool hands `runCommand` (sandbox/spawn.ts),
// which turns them into the seatbelt profile. Bash (foreground and background) and Monitor's command half
// used to build these separately -- "a small, deliberate duplication" -- and drifted: Monitor never
// passed `storeHome`, so under run homes (the daemon's normal setup, store home != winter home) its
// profile denied neither `<store>/file-history` nor `<store>/image-prep` and did not fence the store home
// against a rename, and a Monitor-sandboxed command could plant a link where `sips` writes. Every field
// the profile reads from the session comes from HERE now, so a new one reaches every tool at once
// (`sandbox-run-inputs.test.ts` pins that Bash and Monitor build identical inputs).
//
// Side-effect free (no tool registration), so both `impl/*` executors import it without registering
// each other's tools (impl-isolation.test.ts).
import type { ToolExecutionContext } from "./registry.ts";
import { splitDenyPathsByGlobShape, globDenyEntriesOf, type GlobDenyEntry } from "../permissions/file-rules.ts";
import type { SandboxBrand } from "../sandbox/profile.ts";
import { closeOwnedLauncherFds, derivePerCommand, openAnswerProblem, perCommandEnded, perCommandFloorProblem } from "../sandbox/launcher.ts";
import { resolveExecutionPath } from "../sandbox/spawn.ts";
import { placeKey } from "../sandbox/profile.ts";
import { mergeAnswerWithFloor, personFloorOf } from "../sandbox/person-floor.ts";
import { currentHostCodeProcessClient, hostCodeProcessBrokerRequired } from "../sandbox/host-code-process.ts";
import { envName } from "@waifucave/clover-agent-sdk";

/** Everything about the SESSION the seatbelt profile needs, for any tool that runs a shell command. */
export interface SandboxRunInputs {
  hostCodeScope?: { sessionId: string; toolUseId: string; agentId?: string; parentToolUseId?: string };
  cwd: string;
  env: NodeJS.ProcessEnv;
  settings: ToolExecutionContext["sandboxSettings"];
  writableRoots: string[];
  denyWritePaths?: string[];
  denyReadPaths?: string[];
  /** Fix round 11: glob-shaped denyWrite/denyRead entries, pre-converted to SBPL regex source -- see `splitDenyPathsByGlobShape`'s own header. */
  denyWriteRegexes?: string[];
  denyReadRegexes?: string[];
  /** Fix round 12: each glob-shaped denyWrite/denyRead entry's own canonicalized fixed-prefix directory -- feeds the ancestor-rename-bypass fix. */
  denyWriteGlobFixedPrefixes?: string[];
  denyReadGlobFixedPrefixes?: string[];
  /** Fix round 13: each glob-shaped denyRead entry, its regex PAIRED with its own fixed prefix -- feeds the read-deny-keep-in-place fix. */
  denyReadGlobEntries?: GlobDenyEntry[];
  home: string;
  /** Phase 5 fix wave, I1: the resolved winter root, distinct from the OS home above. */
  winterHome?: string;
  /** WS-21 fix round 1, item 4: the shared store home -- see `ToolExecutionContext.storeHome`. */
  storeHome?: string;
  /** P7a (D19): the session's brand -- the dot-dir names the seatbelt fences. */
  brand?: SandboxBrand;
  /** Fix round 16, item 2: `sandbox.filesystem.allowGitConfig` -- see `SandboxFilesystemSettings.allowGitConfig`'s own header. */
  allowGitConfigWrites?: boolean;
  /** macOS: the host's process holder (`<PREFIX>PROCESS_HOLDER`, read at each call) -- see `RunCommandOptions.processHolder`. */
  processHolder?: string;
}

/** The host's process holder, named by the session brand's `<PREFIX>PROCESS_HOLDER` in this process's environment. */
export function processHolderOf(ctx: Pick<ToolExecutionContext, "brand">): string | undefined {
  if (ctx.brand === undefined) return undefined;
  const value = process.env[envName(ctx.brand, "PROCESS_HOLDER")];
  return value !== undefined && value !== "" ? value : undefined;
}

/**
 * Where a spawn may write: the session scratch dir, the session's bounded roots (the cwd among them),
 * the outputs dir when configured, and `filesystem.allowWrite` (WS-12 §12 Q5: additive, never a
 * replacement).
 */
export function computeWritableRoots(ctx: Pick<ToolExecutionContext, "tempDir" | "session" | "outDir" | "sandboxSettings">): string[] {
  return [ctx.tempDir, ...ctx.session.getBoundedRoots(), ...(ctx.outDir !== undefined ? [ctx.outDir] : []), ...(ctx.sandboxSettings.filesystem?.allowWrite ?? [])];
}

/** The child's environment: this process's, with `TMPDIR` (and `OUTDIR` when configured) pointed at the session's own dirs. */
export function buildSandboxChildEnv(ctx: ToolExecutionContext): NodeJS.ProcessEnv {
  return { ...process.env, TMPDIR: ctx.tempDir, ...(ctx.outDir !== undefined ? { OUTDIR: ctx.outDir } : {}) };
}

/** `filesystem.denyWrite`/`denyRead`, split into plain paths and glob-shaped regexes (C1 / fix rounds 11-13). */
export function computeDenyPaths(ctx: Pick<ToolExecutionContext,"sandboxSettings">): Pick<SandboxRunInputs, "denyWritePaths" | "denyReadPaths" | "denyWriteRegexes" | "denyReadRegexes" | "denyWriteGlobFixedPrefixes" | "denyReadGlobFixedPrefixes" | "denyReadGlobEntries"> {
  const fs = ctx.sandboxSettings.filesystem;
  const write = splitDenyPathsByGlobShape(fs?.denyWrite ?? []);
  const read = splitDenyPathsByGlobShape(fs?.denyRead ?? []);
  const readGlobEntries = globDenyEntriesOf(fs?.denyRead ?? []);
  return {
    ...(write.paths.length > 0 ? { denyWritePaths: write.paths } : {}),
    ...(read.paths.length > 0 ? { denyReadPaths: read.paths } : {}),
    ...(write.regexes.length > 0 ? { denyWriteRegexes: write.regexes } : {}),
    ...(read.regexes.length > 0 ? { denyReadRegexes: read.regexes } : {}),
    ...(write.globFixedPrefixes.length > 0 ? { denyWriteGlobFixedPrefixes: write.globFixedPrefixes } : {}),
    ...(read.globFixedPrefixes.length > 0 ? { denyReadGlobFixedPrefixes: read.globFixedPrefixes } : {}),
    ...(readGlobEntries.length > 0 ? { denyReadGlobEntries: readGlobEntries } : {}),
  };
}

/** Host supplies these from current authenticated session state, never from a command RPC. */
export type HostSandboxRunInputs = Pick<SandboxRunInputs,"cwd"|"env"|"settings"|"writableRoots"|"home"|"winterHome"|"storeHome"|"brand"|"allowGitConfigWrites">;
export function buildHostSandboxRunInputs(input:HostSandboxRunInputs): SandboxRunInputs {
  return {...input,...computeDenyPaths({sandboxSettings:input.settings})};
}

/** The session's sandbox inputs, identical for every tool that runs a shell command. */
export function sandboxRunInputs(ctx: ToolExecutionContext): SandboxRunInputs {
  const holder = processHolderOf(ctx);
  return {
    ...(holder !== undefined ? { processHolder: holder } : {}),
    ...(ctx.toolUseId !== undefined ? { hostCodeScope: { sessionId: ctx.sessionId, toolUseId: ctx.toolUseId, ...(ctx.agentId !== undefined ? { agentId: ctx.agentId } : {}), ...(ctx.parentToolUseId !== undefined ? { parentToolUseId: ctx.parentToolUseId } : {}) } } : {}),
    ...buildHostSandboxRunInputs({
      cwd:ctx.cwd,env:buildSandboxChildEnv(ctx),settings:ctx.sandboxSettings,writableRoots:computeWritableRoots(ctx),home:ctx.home,
      ...(ctx.winterHome !== undefined ? {winterHome:ctx.winterHome}:{}),
      ...(ctx.storeHome !== undefined ? {storeHome:ctx.storeHome}:{}),
      ...(ctx.brand !== undefined ? {brand:ctx.brand}:{}),
      ...(ctx.sandboxSettings.filesystem?.allowGitConfig !== undefined ? {allowGitConfigWrites:ctx.sandboxSettings.filesystem.allowGitConfig}:{}),
    }),
  };
}

// The spawn count of ONE tool call, kept on that call's own execution context (the registry builds a fresh context per call):
// it lives exactly as long as the call's context, is never shared by two calls, two sessions or two engines in one process,
// and a provider-chosen `toolUseId` (repeated across turns or sessions) never moves it. Before 0.0.99 it was a process-wide
// map keyed by `toolUseId`, so a reused id started a new call at another call's count.
const attempts = new WeakMap<object, number>();
const DEFAULT_SANDBOX_FOR_TIMEOUT_MS = 10_000;

/** What `ctx.sandboxFor` gives a spawn: the whole run inputs for that command (from its settings), or why it is refused. */
export type PerCommandSandbox = { ok: true; inputs: SandboxRunInputs; settings: ToolExecutionContext["sandboxSettings"]; applied: "per-command" } | { ok: false; reason: string };

/**
 * The host's per-command sandbox for one spawn (`SandboxFor`): undefined when the session has none (the session's inputs stand).
 * A throw, a timeout or a result the floors refuse is a REFUSAL with its reason (the command never runs with the session's
 * settings), and a refused result's descriptors, which the runtime owns, are closed here. The file tools and the permission
 * evaluator never see the result.
 */
export async function perCommandSandbox(ctx: ToolExecutionContext, call: { command: string; background: boolean }, open = false): Promise<PerCommandSandbox | undefined> {
  const fn = ctx.sandboxFor;
  if (fn === undefined) return undefined;
  // (A session with no sandbox runs its commands through the broker as it always did.)
  if (open && (Boolean(currentHostCodeProcessClient()) || hostCodeProcessBrokerRequired())) return undefined;
  const attempt = attempts.get(ctx) ?? 0;
  attempts.set(ctx, attempt + 1);
  const closeOwned = closeOwnedLauncherFds;
  // With a host Code broker bound (or required) the command would run with the BROKER's own settings and never see this result: refused, before the callback makes descriptors.
  if (Boolean(currentHostCodeProcessClient()) || hostCodeProcessBrokerRequired()) return { ok: false, reason: "the host's per-command sandbox cannot be used while a host Code process broker runs the commands (it has its own settings): the command was not run" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let late = false;
  try {
    const answered = Promise.resolve(fn({ ...(ctx.toolUseId !== undefined ? { toolUseId: ctx.toolUseId } : {}), command: call.command, cwd: ctx.cwd, background: call.background, attempt }));
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => { late = true; reject(new Error(`the host's per-command sandbox did not answer in ${(ctx.sandboxForTimeoutMs ?? DEFAULT_SANDBOX_FOR_TIMEOUT_MS) / 1000} s`)); }, ctx.sandboxForTimeoutMs ?? DEFAULT_SANDBOX_FOR_TIMEOUT_MS); });
    const settings = await Promise.race([answered, timeout]).catch((err: unknown) => {
      // An answer that comes after the timeout still owns descriptors: close them when it arrives.
      if (late) void answered.then((s) => { closeOwned(s?.launcher); perCommandEnded(s); }, () => {});
      throw err;
    });
    if (settings === undefined || typeof settings !== "object") return { ok: false, reason: "the host's per-command sandbox returned nothing" };
    const floor = open ? openAnswerProblem(settings) : perCommandFloorProblem(settings);
    if (floor !== undefined) { closeOwned(settings.launcher); perCommandEnded(settings); return { ok: false, reason: `the host's per-command sandbox ${floor}: refused` }; }
    if (open) {
      // The session's own settings stand; only the stages in front of the command are the answer's.
      const effective = { ...ctx.sandboxSettings, launcher: settings.launcher } as typeof settings;
      if (settings.launcher === undefined) delete effective.launcher;
      derivePerCommand(effective, settings);
      return { ok: true, inputs: sandboxRunInputs({ ...ctx, sandboxSettings: effective }), settings: effective, applied: "per-command" };
    }
    // A per-command run never honours the model's `dangerouslyDisableSandbox` (the caller drops it) and an omitted `allowUnsandboxedCommands` is false.
    // The person's and the policy's denies (and tightenings) of the session stay: the answer can narrow them, never drop them (`mergeAnswerWithFloor`).
    // `allowWriteWithin` names plain denies of THIS answer: one that names a path the answer does not itself deny is a mistake the host is told about (the command is not run).
    const within = settings.filesystem?.allowWriteWithin ?? [];
    if (within.length > 0) {
      const fold = process.platform === "darwin";
      const own = new Set((settings.filesystem?.denyWrite ?? []).map((d) => placeKey(d, fold)));
      const stray = within.filter((w) => !own.has(placeKey(w, fold)));
      if (stray.length > 0) { closeOwned(settings.launcher); perCommandEnded(settings); return { ok: false, reason: `the host's per-command sandbox names allowWriteWithin ${stray.join(", ")}, which its own filesystem.denyWrite does not contain: refused` }; }
    }
    const person = personFloorOf(ctx.sandboxSettings);
    if (person === undefined) { closeOwned(settings.launcher); perCommandEnded(settings); return { ok: false, reason: "the session carries no record of the person's and the policy's sandbox settings, so the host's per-command sandbox can't be merged with them: the command was not run" }; }
    const effective = mergeAnswerWithFloor({ ...settings, allowUnsandboxedCommands: false } as typeof settings, person);
    derivePerCommand(effective, settings);
    try {
      return { ok: true, inputs: sandboxRunInputs({ ...ctx, sandboxSettings: effective }), settings: effective, applied: "per-command" };
    } catch (err) {
      // Its inputs couldn't be drawn: refused, its descriptors closed and its spawn over.
      closeOwned(settings.launcher);
      perCommandEnded(settings);
      throw err;
    }
  } catch (err) {
    return { ok: false, reason: `the host's per-command sandbox failed (${err instanceof Error ? err.message : String(err)}): the command was not run` };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * The run options for one shell spawn, with the host's per-command sandbox applied when the session has one and this command runs sandboxed
 * (`ctx.sandboxFor`): `base` with that command's settings and the inputs derived from them, `sandboxApplied: "per-command"`, and NO
 * `dangerouslyDisableSandbox` (a per-command run never honours the model's override). A command that would run outside the sandbox (an honoured
 * override, an allowed excluded command) never calls it, but for a session with no sandbox at all (`enabled: false`): its host may put outer stages in front of
 * the command (`openAnswerProblem`), which then still runs with no sandbox (`perCommand` stays false). A refusal comes back as `{ ok: false, reason }`. `release()` closes the descriptors the
 * runtime owns in the result, once: a caller that returns before `runCommand` must call it (a run that reaches `runCommand` closes them itself).
 * `settings` are the settings that apply to the spawn (for a pre-flight): the per-command ones, or the session's.
 */
export async function withPerCommandSandbox<T extends object>(ctx: ToolExecutionContext, base: T, call: { command: string; background: boolean; dangerouslyDisableSandbox?: boolean }): Promise<{ ok: true; options: T; settings: ToolExecutionContext["sandboxSettings"]; perCommand: boolean; release: () => void } | { ok: false; reason: string }> {
  const session = { ok: true as const, options: base, settings: ctx.sandboxSettings, perCommand: false, release: () => {} };
  if (ctx.sandboxFor === undefined) return session;
  const posture = resolveExecutionPath({ settings: ctx.sandboxSettings, command: call.command, ...(call.dangerouslyDisableSandbox !== undefined ? { dangerouslyDisableSandbox: call.dangerouslyDisableSandbox } : {}) }).posture;
  const open = posture === "config-disabled";
  if (posture !== "sandboxed" && !open) return session;
  const per = await perCommandSandbox(ctx, call, open);
  if (per === undefined) return session;
  if (!per.ok) return { ok: false, reason: per.reason };
  const { dangerouslyDisableSandbox: _override, ...rest } = base as T & { dangerouslyDisableSandbox?: boolean };
  // A start the sandbox lost before the command ran (`runCommandLocally`, Linux) asks for its own answer: `attempt` counts it.
  const startAgain = async () => { const again = await perCommandSandbox(ctx, call, open); return again?.ok === true ? again.inputs : undefined; };
  return { ok: true, options: { ...rest, ...per.inputs, sandboxApplied: "per-command", startAgain } as unknown as T, settings: per.settings, perCommand: !open, release: () => { closeOwnedLauncherFds(per.settings.launcher); perCommandEnded(per.settings); } };
}
