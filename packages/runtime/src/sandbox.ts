// The runtime's command sandbox, as a public subpath: `@waifucave/clover-agent-runtime/sandbox`.
//
// WHY. A host that runs a command for someone other than a session (MOSS runs another computer's Bash on this one)
// should run it under the SAME sandbox a session's Bash gets, not a second implementation that drifts from it. On
// Linux that is the part a host can't easily rebuild: the deny patterns walked under every write root on one budget
// per command, failing closed past it (a root the walk can't finish isn't writable that run); the protected folders
// made before the run so a mount holds them; what the command made at a protected path moved aside at its end, its
// parent checked against the walk's identity (`quarantinePlanted`); and every held match's identity taken at the start,
// so an entry swapped in at a held path (the rename) is moved aside at the end whatever the mounts held (`swappedHeld`).
// A host that hands a command one folder can also ask for that folder to be SWEPT at the end (`sweepRoots`): every new
// match of the deny patterns there moved aside whole, never deleted, and what couldn't be read through or moved said
// as data (`unswept`, `notMoved`) for the host to tell its caller (`movedAsideNote` words it; `notePath` escapes a path).
//
// WHAT. `runCommand` here is the HOST's run: it never hands the command to a host Code broker bound in the calling
// thread (a session realm's door; the host is the trusted parent), and it always runs as `requireSandboxed` (refused,
// before anything starts, when the settings would run it plain: disabled, excluded, an override). The inputs come from
// the host's own `SandboxSettings` (`buildHostSandboxRunInputs`: the write roots it names, the deny lists split into
// paths and glob regexes the way Bash's own are). No network unless the settings allow it (`network` undefined: none).
// `sweepLinuxRuns` is for the host's exit, as `winter` and the embedded host call it.
//
// LIGHT ON PURPOSE, like `./mcp-client`: this entry reaches the sandbox modules and the deny-path splitter only --
// never the engine, the tool registry or anything else with session state -- so a host can import it on its main
// thread.
import { runCommandLocally, type RunCommandOptions, type RunCommandResult } from "./sandbox/spawn.ts";
import { findBwrap, linuxAllowBindMode, type LinuxAllowBindMode } from "./sandbox/linux-bwrap.ts";

/** The host's command under the sandbox: always local (never a bound broker), always required to be sandboxed. */
export function runCommand(opts: Omit<RunCommandOptions, "requireSandboxed" | "dangerouslyDisableSandbox">): Promise<RunCommandResult> {
  return runCommandLocally({ ...opts, requireSandboxed: true });
}

export {
  linuxSandboxReady,
  commandSandboxAvailable,
  isSandboxAvailable,
  sandboxUnavailableMessage,
  sweepLinuxRuns,
  movedAsideNote,
  notePath,
  notWritableLine,
  maskedForReadsLine,
  SandboxUnavailableError,
  type RunCommandOptions,
  type RunCommandResult,
  type RunCommandStartReport,
} from "./sandbox/spawn.ts";
export { linuxAllowBindMode, WriteRootChangedError, type LinuxAllowBindMode, type WalkShortfall } from "./sandbox/linux-bwrap.ts";
export type { WriteRootLeftOut } from "./sandbox/linux-runs.ts";
/** How this machine binds an allowed path inside a read-denied folder (`LinuxAllowBindMode`), with the bubblewrap the
 *  sandbox would use; undefined off Linux or with none. A host decides from it which allows to send (in `path-recheck`
 *  an allow whose parent folder a command can write is open to a swap between the check and the mount). */
export function linuxAllowBindModeHere(): LinuxAllowBindMode | undefined {
  if (process.platform !== "linux") return undefined;
  const bin = findBwrap();
  return bin === undefined ? undefined : linuxAllowBindMode(bin);
}
export { buildHostSandboxRunInputs, computeDenyPaths, type HostSandboxRunInputs, type SandboxRunInputs } from "./tools/sandbox-run-inputs.ts";
export { splitDenyPathsByGlobShape, globDenyEntriesOf, type GlobDenyEntry } from "./permissions/file-rules.ts";
export type { SandboxSettings, SandboxBrand, SandboxConfigErrorCode, DenyPatternWalkDetail, UnfinishedReadWalk } from "./sandbox/profile.ts";
export { SandboxConfigError } from "./sandbox/profile.ts";
// The permission rules' paths as the sandbox takes them (`Edit` allow/deny, `Read` deny), with the runtime's anchoring: for a host that runs its own sandbox over a session's rules.
export { ruleSandboxPathsFor, type RuleForSandbox, type RuleSandboxPaths } from "./permissions/rule-sandbox-paths.ts";

// The host's launcher chain around bubblewrap (`SandboxSettings.launcher`), by name for a host that builds it.
export type { SandboxLauncher, SandboxLauncherStage, LauncherReport } from "./sandbox/launcher.ts";
export { launcherBwrapPath, launcherStageProblem } from "./sandbox/launcher.ts";
