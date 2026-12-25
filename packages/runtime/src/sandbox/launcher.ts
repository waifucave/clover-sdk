// The host's launchers for a Linux sandboxed command (`SandboxSettings.launcher`): programs the HOST names that run in
// front of bubblewrap (`outer`) or between bubblewrap and the shell (`inner`). The runtime adds nothing of its own
// between two stages and execs the first program; each stage execs the next after the `--` the runtime puts behind its
// argv. What a stage does is the host's (a mount made before the sandbox, a supervisor deciding socket calls): this
// module only chains, passes descriptors and checks that it can. Fail closed: a stage that isn't there refuses the run,
// never a plain bubblewrap.
import { accessSync, closeSync, constants as fsConstants, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { SandboxConfigError } from "./profile.ts";

/** One program in a launcher chain. */
export interface SandboxLauncherStage {
  /** The program (an absolute path) and its arguments. `{fd:K}` is replaced, wherever it stands in an argument, by the child's
   *  number for `fds[K]`, and `{ready}` by the child's number for this stage's ready pipe (`ready: true`); these two tokens
   *  are always substituted (there is no escape: a host that needs the literal text passes it another way). The runtime
   *  puts `--` behind the argv, and a stage splits there: an argument that is exactly `--` is therefore REFUSED. The program
   *  must not be where the command could replace it, or others could (`launcherStageProblem`). */
  argv: string[];
  /** Descriptors the HOST owns and closes: each is passed to the child at a number after the runtime's own, and stays
   *  open through the chain. TWO LOCKS. (1) The stage's HARD DUTY: it closes, or sets close-on-exec on, its own descriptors
   *  and its ready descriptor before it execs the next program (lane FS's mount launcher does for its link and token). (2) The
   *  runtime's own: it knows every launcher descriptor number, and the shell that finally runs the command closes them all
   *  (`exec N>&- …`, first, in the same shell) before the command's first word, whatever the stages did, so the COMMAND never
   *  holds one. An inner stage that wants to hand a descriptor to the command must not name it in `fds`. */
  fds?: number[];
  /** The runtime opens a pipe and passes its write end ({ready}); the stage writes one byte just before its last exec.
   *  A run that ends with ANY exit code and no byte from a ready stage means the SANDBOX could not start (the stage's first
   *  stderr line is the reason): the stage writes its byte immediately before its last exec, so no byte is a stage that
   *  failed, a stage bubblewrap could not exec (an inner stage under a masked or read-denied folder exits 1 there) or one
   *  that was killed. A command's own exit code, 125 included, is never taken for it when the byte was seen. */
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
  /** The stage `fds` of THIS launcher belong to the runtime, which closes them in its own process once the child has them and on
   *  every failure before the spawn. Set by a per-command callback's result (`SandboxFor`), whose descriptors are fresh for
   *  that one command; a session-level launcher keeps them host-owned (the default: false). */
  fdsOwned?: boolean;
  /** Require every stage to be ROOT-OWNED: the program and every folder up its real path owned by root (off by default; a release build of a host sets it). "Owned by the user, outside THIS
   *  command's write roots" does not cover a folder ANOTHER session's command may write at the same moment. */
  requireRootOwnedStages?: boolean;
  /** `"host"`: the runtime's seccomp filter lets a stream or seqpacket Unix socket be made (a datagram socket is still
   *  refused) and an inner stage decides every `bind` and `connect`. Only with an `inner` stage. Said on the result.
   *  This TRUSTS THE HOST'S INNER STAGE COMPLETELY: the runtime cannot verify that it traps `bind` and `connect`, or that the command cannot control it (a stage inside the
   *  sandbox as the command's own user must protect itself from the command: not dumpable, no ptrace by the command). */
  unixSockets?: "host";
  /** `"joined"` (Linux): the host's OUTER stage puts the command in a private network namespace the host holds (one for a whole session,
   *  with loopback and no other interface), so a server one command starts is reached by the next command of that session. Bubblewrap
   *  then makes no network namespace of its own. Before the command's bash starts, `/bin/sh` checks that it is not in the engine's own
   *  network namespace and that `lo` is the only interface it sees; a run that fails the check ends with exit 125 and says why, so a stage
   *  that joined nothing never opens the computer's network. The command's whole environment but `HOME`, `LANG` and
   *  `TERM` is held back under other names for the stages, bubblewrap and the check (an ALLOW-list: nothing a program reads before the command's first
   *  word, `LD_*`, `GCONV_PATH`, `BASH_ENV` and the rest, reaches any of them), `PATH` is system folders for them, and everything is put back right before
   *  the command's bash starts: the stages see no other variable (a stage that needs one takes it as an argument), and the command sees the environment it was given.
   *  The command sees the person's OWN user and group id, as without the option: bubblewrap is told `--unshare-user --uid <the runtime process's real uid>
   *  --gid <its real gid>` (the process is not in the holder's namespace, so those are the person's); otherwise the command, bubblewrap's child inside the
   *  user namespace the stage joined, would see itself as user id 0.
   *  Refused: without an outer stage; with the network allowed (a host chooses loopback only or the whole network); with `hostFenced`.
   *  ORDER of stages: `outer` stages run in array order and each execs the next, so the namespace the command ends in is the one the LAST stage
   *  that changes it leaves; the check runs after all of them and judges that, wherever the network stage stands among a host's other stages
   *  (a mount stage before it or after it gives the same verdict). A host-code broker's commands go through the same path and so through the
   *  same check. A command run outside the sandbox on the person's approval has no launcher at all. Ignored on macOS and Windows. */
  networkNamespace?: "joined";
}

/** The bubblewrap path a run would use (a host that wants an outer stage reads it first and passes it as `launcher.bwrap`). */
export { findBwrap as launcherBwrapPath } from "./linux-bwrap.ts";

/** What a run reports of its launcher (`RunCommandResult.launcher`). */
export interface LauncherReport {
  outer: number;
  inner: number;
  /** `host`: an inner stage decides Unix sockets; `blanket`: no Unix socket can be made. */
  unixSockets: "host" | "blanket";
  /** `joined`: the command ran in the private network namespace the host's outer stage joined (`SandboxLauncher.networkNamespace`). */
  networkNamespace?: "joined";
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
  if (s.argv.slice(1).includes("--")) throw new SandboxConfigError(`sandbox.launcher.${where}: an argument is "--", where a stage splits: refused`);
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
  /** `/bin/bash -c <command>`: its command text gets the closing of every launcher descriptor put in front of it. */
  shell: string[];
  firstFd: number;
  /** The command's writable roots: no stage may be inside one (`launcherStageProblem`). */
  writableRoots?: readonly string[];
  canExec?: (path: string) => string | undefined;
}): ComposedLauncher {
  const { launcher } = input;
  const outer = launcher.outer ?? [], inner = launcher.inner ?? [];
  if (launcher.unixSockets !== undefined && launcher.unixSockets !== "host") throw new SandboxConfigError(`sandbox.launcher.unixSockets: only "host" is known`);
  if (launcher.networkNamespace !== undefined && launcher.networkNamespace !== "joined") throw new SandboxConfigError(`sandbox.launcher.networkNamespace: only "joined" is known`);
  if (launcher.networkNamespace === "joined" && outer.length === 0) throw new SandboxConfigError(`sandbox.launcher.networkNamespace "joined" needs an outer stage to join the namespace: refused, nothing ran`);
  if (launcher.unixSockets === "host" && inner.length === 0) throw new SandboxConfigError(`sandbox.launcher.unixSockets "host" needs an inner stage to decide the sockets: refused`);
  if (outer.length > 0) {
    if (launcher.bwrap === undefined) throw new SandboxConfigError(`sandbox.launcher.bwrap: an outer stage needs the bubblewrap path it will exec (the runtime found ${input.bwrap}): refused`);
    if (launcher.bwrap !== input.bwrap) throw new SandboxConfigError(`sandbox.launcher.bwrap: the host expects bubblewrap at ${launcher.bwrap} and the runtime found it at ${input.bwrap}: refused, nothing ran`);
  }
  const stdio: (number | "pipe")[] = [];
  const ready: ComposedLauncher["ready"] = [];
  let next = input.firstFd;
  const place = (stage: SandboxLauncherStage, where: string): string[] => {
    checkStage(stage, where);
    // The check resolves the name ONCE and the runtime execs exactly the path it checked.
    let exec = stage.argv[0]!;
    if (input.canExec !== undefined) {
      const problem = input.canExec(exec);
      if (problem !== undefined) throw new SandboxConfigError(`sandbox.launcher.${where}: ${exec} ${problem}: refused, nothing ran`);
      try { exec = realpathSync(exec); } catch { /* a stand-in path in a test */ }
    } else {
      const checked = launcherStageCheck(exec, input.writableRoots ?? [], { rootOwned: launcher.requireRootOwnedStages === true });
      if (checked.problem !== undefined) throw new SandboxConfigError(`sandbox.launcher.${where}: ${exec} ${checked.problem}: refused, nothing ran`);
      exec = checked.real;
    }
    const fdNumbers = (stage.fds ?? []).map((fd) => { stdio.push(fd); return next++; });
    let readyNumber: number | undefined;
    if (stage.ready === true) { readyNumber = next++; ready.push({ stdioIndex: stdio.length, stage: where }); stdio.push("pipe"); }
    // The CHECKED real path is what runs: a stage named through a link is checked at its target, so the target is what is exec'd (a link repointed after the check changes nothing).
    return [exec, ...stage.argv.slice(1)].map((a) => a.replace(TOKEN, (_m, whole: string, k: string | undefined) => {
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
  // The command never holds a launcher descriptor: the shell closes each one first (a closing redirection is a no-op on one that is already closed).
  const closing = stdio.map((_, i) => `${input.firstFd + i}>&-`);
  const shell = closing.length === 0 || input.shell.length < 3 ? input.shell : [...input.shell.slice(0, -1), `exec ${closing.join(" ")}\n${input.shell[input.shell.length - 1]}`];
  const bwrapArgv = [input.bwrap, ...input.bwrapArgsHead, "--", ...chain(innerArgv, shell)];
  const all = chain(outerArgv, bwrapArgv);
  return {
    file: all[0]!,
    args: all.slice(1),
    stdio,
    ready,
    report: { outer: outer.length, inner: inner.length, unixSockets: launcher.unixSockets === "host" ? "host" : "blanket", ...(launcher.networkNamespace === "joined" ? { networkNamespace: "joined" as const } : {}) },
  };
}

/** The first ready stage that never wrote its byte, when the run ended with an exit code: the SANDBOX did not start. */
export function launcherDidNotStart(exitCode: number | null, readyStages: readonly string[], seen: ReadonlySet<string>): string | undefined {
  if (exitCode === null) return undefined;
  return readyStages.find((s) => !seen.has(s));
}

/**
 * Why a program may not be a launcher stage, or undefined. A stage runs before the command's own sandbox (an outer one: with
 * the user's whole reach) or supervises it (an inner one), so the command must not be able to replace it, nor anyone else.
 * Checked: the file's REAL path (every link followed) is an executable regular file; it lies inside none of the command's
 * writable roots (a root inside the stage's folder chain too: the command could replace a folder above it); the file is not
 * writable by group or other, and neither is any folder in its real chain up to `/` (a sticky folder such as `/tmp` is the
 * one allowed exception: others can't rename what isn't theirs); and the file and each folder is owned by root or by the
 * user running this process. A development build run from the home gets none of this (its program is in a folder the home's
 * write roots hold), and the host says so plainly instead of running without; an AppImage's mounted program (read-only,
 * under `/tmp/.mount_*`, owned by the user) passes.
 */
export function launcherStageProblem(path: string, writableRoots: readonly string[]): string | undefined {
  return launcherStageCheck(path, writableRoots).problem;
}

/** The same check, returning the real path it checked: that path, and no other resolution of the name, is what the runtime execs (a link in a writable folder
 *  re-pointed between a check and a second resolution cannot get an unchecked program run). */
export function launcherStageCheck(path: string, writableRoots: readonly string[], opts: { rootOwned?: boolean } = {}): { real: string; problem?: undefined } | { real?: undefined; problem: string } {
  const problem = stageProblemOf(path, writableRoots, opts.rootOwned === true);
  return problem.problem !== undefined ? { problem: problem.problem } : { real: problem.real };
}

function stageProblemOf(path: string, writableRoots: readonly string[], rootOwned: boolean): { real: string; problem?: undefined } | { real?: undefined; problem: string } {
  let real: string;
  try {
    real = realpathSync(path);
    accessSync(real, fsConstants.X_OK);
    if (!statSync(real).isFile()) return { problem: "is not a regular file" };
  } catch { return { problem: "is not an executable file here" }; }
  const under = (p: string, root: string): boolean => p === root || p.startsWith(root.endsWith("/") ? root : `${root}/`);
  for (const w of writableRoots) {
    let rw = w;
    try { rw = realpathSync(w); } catch { /* a root that is not there holds nothing */ }
    if (under(real, rw) || under(rw, real)) return { problem: `is inside a folder the command can write (${rw})` };
  }
  const me = process.getuid?.() ?? -1;
  const bad = (p: string, isDir: boolean): string | undefined => {
    const st = statSync(p);
    if (rootOwned && st.uid !== 0) return `is not owned by root (${p}), and the host requires root-owned stages`;
    if (st.uid !== 0 && st.uid !== me) return `is owned by another user (${p})`;
    if ((st.mode & 0o022) !== 0 && !(isDir && (st.mode & 0o1000) !== 0)) return `can be written by group or other (${p})`;
    return undefined;
  };
  try {
    const own = bad(real, false);
    if (own !== undefined) return { problem: own };
    for (let d = dirname(real); ; d = dirname(d)) {
      const why = bad(d, true);
      if (why !== undefined) return { problem: why };
      if (d === "/" || dirname(d) === d) break;
    }
  } catch { return { problem: "could not be checked" }; }
  return { real };
}

/** What the runtime tells a per-command callback about the command it is about to spawn. */
export interface SandboxForCall {
  toolUseId?: string;
  command: string;
  cwd: string;
  /** A background command (the runtime's own Bash feature). */
  background: boolean;
  /** 0 for the first spawn of this tool call, then one more for each spawn of the same call (a retry). */
  attempt: number;
}

/**
 * UNTRUSTED INPUT: everything `sandboxFor` receives comes from the model or its provider: the command text, the cwd the model moves with `cd`,
 * `background`, `attempt`, and `toolUseId` (which the provider chooses). A host must never key authority on any of them (not on `toolUseId`
 * to find a pre-approved grant, not on a path in the command), only on its own state.
 *
 * The host's per-command sandbox (EMBEDDED runtimes only; a host-only function option, never in a settings file or the wire config):
 * called before each sandboxed spawn of a shell command (and of a command in a session whose settings say `enabled: false`: `openAnswerProblem`), foreground, background (Monitor too) or a retry, and returns `SandboxSettings` for that spawn
 * (fresh launcher descriptors, a per-command deny or grant, ...). The answer is MERGED with the session's floor, never used in place of the session's settings: every deny of the
 * person's settings files, of the permission rules and of the managed policy, and every tightening a file or policy set, stays, and where both speak the stricter side wins (`sandbox/person-floor.ts`
 * has the field-by-field table). An answer can add denies and narrow; it cannot drop one. A session that has no recorded floor (one not built by the production wiring) refuses every per-command answer.
 * The runtime applies its floors to the result: a result that turns the sandbox off (`enabled: false`, `hostFenced`,
 * `allowUnsandboxedCommands`, `excludedCommands`) is refused, an omitted `allowUnsandboxedCommands` is `false`, and a per-command run NEVER honours the model's
 * `dangerouslyDisableSandbox`. With a host Code process broker bound the command is refused too (the broker runs with its own settings; passing per-command
 * settings through it is a later piece). A callback that throws, or does not answer within `sandboxForTimeoutMs`
 * (default 10 s), refuses the command with the reason in the tool result: it never runs with the session's settings. The FILE TOOLS
 * and the permission evaluator keep the SESSION's settings: this callback cannot be used to widen what a Write or Edit may write.
 * The spawn's write roots are the session's LIVE folders (`Query.setAdditionalDirectories`), its temp and outputs folders, UNIONED with the answer's own `allowWrite`: a host cannot narrow a spawn below them.
 */
export type SandboxFor = (call: SandboxForCall) => Promise<import("./profile.ts").SandboxSettings>;

/** The settings that applied to a run, short enough for a host to log and to explain to the bot (`RunCommandResult.applied`). */
export interface SandboxApplied {
  /** `session`: the session's settings; `per-command`: a `SandboxFor` result. */
  source: "session" | "per-command";
  /** The launcher stages that ran. */
  stages: { outer: number; inner: number };
  /** `host`: an inner stage decided Unix sockets; `roots`: macOS path rule; `blanket`: no Unix socket can be made. */
  unixSockets: "host" | "roots" | "blanket";
}

/**
 * A session whose own settings say `enabled: false` has no sandbox, and its host may still put its outer stages in front of a command (a mount made for that one
 * command). Such a command is asked for too, and its answer keeps the session's word: `enabled: false`, with a `launcher` of outer stages or none (then the
 * command starts as any other of the session). Why an answer may not be used there, or undefined.
 */
export function openAnswerProblem(s: { enabled?: boolean; launcher?: SandboxLauncher }): string | undefined {
  if (s.enabled !== false) return "gives a sandbox to a command of a session that has none (it must say enabled: false)";
  const l = s.launcher;
  if (l !== undefined && ((l.inner ?? []).length > 0 || l.unixSockets !== undefined || l.networkNamespace !== undefined)) return "names more than outer launcher stages for a command with no sandbox";
  return undefined;
}

/** Bubblewrap's arguments for a command with no sandbox behind a host's outer stage: every path as it is, writable, devices included, and nothing unshared but the
 *  mount table. It is there because a stage hands on to bubblewrap and to nothing else; it ends with the stage. */
export function openBwrapArgs(cwd: string): string[] { return ["--dev-bind", "/", "/", "--die-with-parent", "--chdir", cwd]; }

/** Why a per-command result may not be used (it would turn the sandbox off), or undefined. */
export function perCommandFloorProblem(s: { enabled?: boolean; hostFenced?: boolean; allowUnsandboxedCommands?: boolean; excludedCommands?: string[] }): string | undefined {
  if (s.enabled === false) return "turns the sandbox off (enabled: false)";
  if (s.hostFenced === true) return "runs the command under the host's own sandbox as it is (hostFenced)";
  if (s.allowUnsandboxedCommands === true) return "allows commands outside the sandbox (allowUnsandboxedCommands)";
  if ((s.excludedCommands ?? []).length > 0) return "names commands to run outside the sandbox (excludedCommands)";
  return undefined;
}

// THE END OF A PER-COMMAND SPAWN. A host that answered `sandboxFor` learns when what it answered for is over (its grants,
// its descriptors, its bookkeeping): exactly once per answer, keyed by the settings object the host itself returned (never
// by anything the model gives: not the tool-use id, not the command). "Over" is the first of: the run that used it ended
// (`runCommandLocally`'s end, a background command's too), the answer was refused by the floors, it arrived after the
// timeout, or the caller returned before the spawn (`withPerCommandSandbox`'s release).
const endHooks = new WeakMap<object, () => void>();
const perCommandOrigin = new WeakMap<object, object>();

/** Calls `fn` once, when the spawn `settings` were given for is over (`perCommandEnded`). */
export function onPerCommandEnd(settings: object, fn: () => void): void {
  endHooks.set(settings, fn);
}

/** `derived` (the settings the runtime made from the host's, `allowUnsandboxedCommands: false` set) ends `original`'s spawn. */
export function derivePerCommand(derived: object, original: object): void {
  perCommandOrigin.set(derived, perCommandOrigin.get(original) ?? original);
}

/** `fn` with the host's end hook on each answer it gives: `ended(answer)` once that answer's spawn is over. */
export function withSandboxForEnded(fn: SandboxFor, ended?: (settings: import("./profile.ts").SandboxSettings) => void): SandboxFor {
  if (ended === undefined) return fn;
  // The end is keyed by the host's object, so each command needs its own: one object for two commands would end both on
  // the first one's end. A reused object is refused (the command is not run); its descriptors stay with the first command.
  const given = new WeakSet<object>();
  return async (call) => {
    const s = await fn(call);
    if (s !== null && typeof s === "object") {
      if (given.has(s)) throw new Error("the host returned the same settings object it gave another command; each command needs its own");
      given.add(s);
      onPerCommandEnd(s, () => ended(s));
    }
    return s;
  };
}

/** The spawn these settings were given for is over: its end hook runs, once (a second call does nothing). */
export function perCommandEnded(settings: object | undefined): void {
  if (settings === undefined || settings === null || typeof settings !== "object") return;
  const origin = perCommandOrigin.get(settings) ?? settings;
  const fn = endHooks.get(origin);
  if (fn === undefined) return;
  endHooks.delete(origin);
  try { fn(); } catch { /* a host's hook never fails the runtime's own path */ }
}

const closedLaunchers = new WeakSet<object>();
/** Closes the descriptors of a launcher the runtime owns (`fdsOwned`), ONCE: a second call (a failure path after the spawn path, or the other way round) closes nothing, so a number reused by something else is never closed by mistake. */
export function closeOwnedLauncherFds(l: SandboxLauncher | undefined): void {
  if (l === undefined || l.fdsOwned !== true || closedLaunchers.has(l)) return;
  closedLaunchers.add(l);
  for (const fd of ownedLauncherFds(l)) { try { closeSync(fd); } catch { /* already closed */ } }
}

/** The descriptors of a launcher the runtime owns (`fdsOwned`), or none. */
export function ownedLauncherFds(l: SandboxLauncher | undefined): number[] {
  if (l === undefined || l.fdsOwned !== true) return [];
  return [...new Set([...(l.outer ?? []), ...(l.inner ?? [])].flatMap((st) => st.fds ?? []))];
}
