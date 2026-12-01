// The host's launchers for a Linux sandboxed command (`SandboxSettings.launcher`): programs the HOST names that run in
// front of bubblewrap (`outer`) or between bubblewrap and the shell (`inner`). The runtime adds nothing of its own
// between two stages and execs the first program; each stage execs the next after the `--` the runtime puts behind its
// argv. What a stage does is the host's (a mount made before the sandbox, a supervisor deciding socket calls): this
// module only chains, passes descriptors and checks that it can. Fail closed: a stage that isn't there refuses the run,
// never a plain bubblewrap.
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { SandboxConfigError } from "./profile.ts";

/** One program in a launcher chain. */
export interface SandboxLauncherStage {
  /** The program (an absolute path) and its arguments. `{fd:K}` is replaced by the child's number for `fds[K]`, and
   *  `{ready}` by the child's number for this stage's ready pipe (`ready: true`). The runtime puts `--` behind it. */
  argv: string[];
  /** Descriptors the HOST owns and closes: each is passed to the child at a number after the runtime's own, and stays
   *  open through the chain. THE STAGE'S DUTY, not the runtime's: the runtime does not mark them close-on-exec after the
   *  stage, and bubblewrap does not close them, so a descriptor a stage leaves inheritable is visible in `/proc/self/fd` of
   *  the COMMAND. A stage that doesn't want the command to hold one sets close-on-exec on it before it execs the next
   *  program (lane FS's mount launcher does for its link and token descriptors). The runtime guarantees only that it
   *  passes nothing but the runtime's own descriptors (the seccomp filter, the allowed paths') and the ones named here. */
  fds?: number[];
  /** The runtime opens a pipe and passes its write end ({ready}); the stage writes one byte just before its last exec.
   *  An exit code 125 with no byte from a ready stage means the SANDBOX could not start (the stage's first stderr line is
   *  the reason), and not the command's own exit 125. */
  ready?: boolean;
}

/** The host's launcher chain. Linux only; ignored elsewhere. */
export interface SandboxLauncher {
  /** Run in order before bubblewrap: `outer[0] … -- outer[1] … -- bwrap <its argv, unchanged>`. */
  outer?: SandboxLauncherStage[];
  /** Run in order inside bubblewrap, after its `--`: `bwrap <argv> -- inner[0] … -- inner[1] … -- /bin/bash -c <command>`. */
  inner?: SandboxLauncherStage[];
  /** The bubblewrap path the host expects (what its outer stage will exec: it grants that path, and only that path,
   *  the leave to make a user namespace). REQUIRED with an `outer` stage: the run is refused when the runtime's own bubblewrap
   *  (`findBwrap`: the first of /usr/bin/bwrap, /bin/bwrap, /usr/local/bin/bwrap that exists; never a PATH search, never a
   *  bundled one) is another path, and the host should have asked for it first, so a system whose bubblewrap is elsewhere
   *  (a Nix store path) gets no outer stage and keeps its older way. */
  bwrap?: string;
  /** `"host"`: the runtime's seccomp filter lets a stream or seqpacket Unix socket be made (a datagram socket is still
   *  refused) and an inner stage decides every `bind` and `connect`. Only with an `inner` stage. Said on the result. */
  unixSockets?: "host";
}

/** The bubblewrap path a run would use (a host that wants an outer stage reads it first and passes it as `launcher.bwrap`). */
export { findBwrap as launcherBwrapPath } from "./linux-bwrap.ts";

/** What a run reports of its launcher (`RunCommandResult.launcher`). */
export interface LauncherReport {
  outer: number;
  inner: number;
  /** `host`: an inner stage decides Unix sockets; `blanket`: no Unix socket can be made. */
  unixSockets: "host" | "blanket";
}

export interface ComposedLauncher {
  /** The program the runtime spawns, and its arguments. */
  file: string;
  args: string[];
  /** Extra stdio entries after the runtime's own: a host descriptor (number) or a ready pipe ("pipe"), in child fd order. */
  stdio: (number | "pipe")[];
  /** For each ready pipe: its index in `stdio`, and the stage it belongs to. */
  ready: { stdioIndex: number; stage: string }[];
  report: LauncherReport;
}

const TOKEN = /\{(fd:(\d+)|ready)\}/g;

function checkStage(s: SandboxLauncherStage, where: string): void {
  if (typeof s !== "object" || s === null || !Array.isArray(s.argv) || s.argv.length === 0) throw new SandboxConfigError(`sandbox.launcher.${where}: argv must be a non-empty array`);
  for (const a of s.argv) if (typeof a !== "string" || a.includes("\0")) throw new SandboxConfigError(`sandbox.launcher.${where}: argv has a non-string or a NUL`);
  if (!isAbsolute(s.argv[0]!)) throw new SandboxConfigError(`sandbox.launcher.${where}: the program must be an absolute path (${s.argv[0]})`);
  for (const fd of s.fds ?? []) if (!Number.isInteger(fd) || fd < 0) throw new SandboxConfigError(`sandbox.launcher.${where}: fds holds a bad descriptor`);
}

/**
 * Chains the stages around the runtime's own program (`file`, `args`) and (inner) the shell command. `bwrapArgsHead` is
 * bubblewrap's argv up to, not including, its `--`; `shell` is what runs last (`/bin/bash -c <command>`). `firstFd` is the
 * child's first free descriptor number after the runtime's own. `canExec` is a test seam.
 */
export function composeLauncher(input: {
  launcher: SandboxLauncher;
  bwrap: string;
  bwrapArgsHead: string[];
  shell: string[];
  firstFd: number;
  canExec?: (path: string) => boolean;
}): ComposedLauncher {
  const { launcher } = input;
  const outer = launcher.outer ?? [], inner = launcher.inner ?? [];
  if (launcher.unixSockets !== undefined && launcher.unixSockets !== "host") throw new SandboxConfigError(`sandbox.launcher.unixSockets: only "host" is known`);
  if (launcher.unixSockets === "host" && inner.length === 0) throw new SandboxConfigError(`sandbox.launcher.unixSockets "host" needs an inner stage to decide the sockets: refused`);
  if (outer.length > 0) {
    if (launcher.bwrap === undefined) throw new SandboxConfigError(`sandbox.launcher.bwrap: an outer stage needs the bubblewrap path it will exec (the runtime found ${input.bwrap}): refused`);
    if (launcher.bwrap !== input.bwrap) throw new SandboxConfigError(`sandbox.launcher.bwrap: the host expects bubblewrap at ${launcher.bwrap} and the runtime found it at ${input.bwrap}: refused, nothing ran`);
  }
  const canExec = input.canExec ?? ((p: string) => { try { accessSync(p, fsConstants.X_OK); return statSync(p).isFile(); } catch { return false; } });
  const stdio: (number | "pipe")[] = [];
  const ready: ComposedLauncher["ready"] = [];
  let next = input.firstFd;
  const place = (stage: SandboxLauncherStage, where: string): string[] => {
    checkStage(stage, where);
    if (!canExec(stage.argv[0]!)) throw new SandboxConfigError(`sandbox.launcher.${where}: ${stage.argv[0]} is not an executable file here: refused, nothing ran`);
    const fdNumbers = (stage.fds ?? []).map((fd) => { stdio.push(fd); return next++; });
    let readyNumber: number | undefined;
    if (stage.ready === true) { readyNumber = next++; ready.push({ stdioIndex: stdio.length, stage: where }); stdio.push("pipe"); }
    return stage.argv.map((a) => a.replace(TOKEN, (_m, whole: string, k: string | undefined) => {
      if (whole === "ready") {
        if (readyNumber === undefined) throw new SandboxConfigError(`sandbox.launcher.${where}: {ready} without ready: true`);
        return String(readyNumber);
      }
      const n = fdNumbers[Number(k)];
      if (n === undefined) throw new SandboxConfigError(`sandbox.launcher.${where}: {fd:${k}} names a descriptor the stage doesn't have`);
      return String(n);
    }));
  };
  const outerArgv = outer.map((s, i) => place(s, `outer[${i}]`));
  const innerArgv = inner.map((s, i) => place(s, `inner[${i}]`));
  const chain = (list: string[][], tail: string[]): string[] => [...list.flatMap((a) => [...a, "--"]), ...tail];
  const bwrapArgv = [input.bwrap, ...input.bwrapArgsHead, "--", ...chain(innerArgv, input.shell)];
  const all = chain(outerArgv, bwrapArgv);
  return {
    file: all[0]!,
    args: all.slice(1),
    stdio,
    ready,
    report: { outer: outer.length, inner: inner.length, unixSockets: launcher.unixSockets === "host" ? "host" : "blanket" },
  };
}

/** Whether a failed run is the SANDBOX not starting: exit 125 and a ready stage that never wrote its byte. */
export function launcherDidNotStart(exitCode: number | null, readyStages: readonly string[], seen: ReadonlySet<string>): string | undefined {
  if (exitCode !== 125) return undefined;
  return readyStages.find((s) => !seen.has(s));
}
