// Clover's Linux sandbox for a shell command (Bash, Monitor, background Bash): bubblewrap, beside the macOS Seatbelt
// profile (profile.ts), with the same policy. Lane A wrote it after lane C's bubblewrap fence (Clover's
// `fence/linux-bwrap.ts` and `fence/seccomp.ts`, lanes C-M2 and C-M3), which C reviews.
//
// THE POLICY, against the Seatbelt profile it mirrors (`buildSeatbeltProfile`):
//
//   macOS (sandbox-exec)                          Linux (bubblewrap)
//   --------------------------------------------  ----------------------------------------------------------------
//   (allow file-read*)                            `--ro-bind / /`: everything readable, nothing writable
//   (allow file-write* <cwd and writableRoots>)   `--bind r r` for each root that exists
//   (deny file-write* <denyWrite, the defaults,   an existing one is bound read-only again (`--ro-bind p p`); a missing
//    the control plane, the home floor…>)          one can't be: the nearest folder that exists inside a root becomes a
//                                                  "naming folder", read-only with its present children bound back
//                                                  writable, so nothing new appears there (it fails closed)
//   the ancestor-rename fence                     every folder between a root and a denied path is bound onto itself:
//                                                  a mount point, so renaming or removing it fails (EBUSY)
//   (deny file-read* <denyRead, run/, the         an existing folder gets an empty `--tmpfs`, a file `/dev/null`
//    provider-state files>)                        bound over it (both mount points, so they stay in place)
//   (deny network*)                               `--unshare-net`
//   (nothing)                                     a seccomp filter on every command, network or not: no
//                                                  `socket(AF_UNIX)` (a namespace doesn't cover the sockets the root
//                                                  still shows under /run, /var/run and /tmp) and no io_uring
//   (deny default) for processes                  its own pid, ipc, uts and cgroup namespaces, `--new-session` (no
//                                                  TIOCSTI), `--die-with-parent`, every capability dropped, and no
//                                                  user namespace inside (`--unshare-user --disable-userns`, bwrap
//                                                  0.8+; probed)
//   (nothing: macOS has no such paths)            /run/user (the session's sockets, D-Bus included), /media,
//                                                  /run/media and /mnt hidden; DBUS_SESSION_BUS_ADDRESS and
//                                                  XDG_RUNTIME_DIR unset
//
// WHAT A MOUNT CAN'T SAY (the residuals, as lane C's fence records them):
//  * A pattern (a glob-shaped denyWrite/denyRead, the control-plane and default-protection names at any depth, the
//    provider-state file names) is matched against what is on disk when the command starts (`expandPattern`,
//    bounded): a match made later by the command itself isn't covered. The direct literals (`<cwd>/.git/hooks`,
//    `<root>/<projectDir>/settings.json`…) are covered whether or not they exist, through the naming folders.
//  * A denied path that doesn't exist yet, directly in a writable root or in a `.git` folder, isn't held by the plan:
//    holding the root or `.git` read-only for new names would stop the command's own work (`unheld`). Everywhere else
//    the nearest existing folder is held. The spawn closes the gap (#74's review B1, spawn.ts): it makes the protected
//    folders before the run, and at the command's end moves aside what appeared at the rest (`quarantinePlanted`); a
//    protected file made during a run exists until the run ends.
//  * A denied path is matched by name, case-sensitively (Seatbelt ignores case; Linux file systems mostly don't).
//  * Every bind is by path, resolved by bubblewrap when it starts, a moment after the plan read the disk. A path whose
//    folder something else can write in that moment could be swapped for a link. An allowed path inside a read-denied
//    folder is the one where that would show a denied place, so it is opened when the plan is made (no-follow, and its
//    real place checked through the descriptor) and bubblewrap binds the descriptor (`--bind-fd`/`--ro-bind-fd`):
//    what is mounted is the folder the plan saw, whatever is at that path by then (`openAllowedNoFollow`). A
//    bubblewrap older than 0.10.0 has no descriptor bind, and one whose probe shows a descriptor reaching the command
//    isn't trusted with them (`bwrapDescriptorBindsStayOut`): there the path is bound and re-checked against the
//    descriptor right before the spawn (`recheckAllowed`), which leaves only the moment between that check and the
//    mount. The mode in force is said on the run's result (`allowReadBind`). Every
//    other bind (a writable root, the write side) is still by path: a writable root inside a read-denied folder, bound
//    back from the disk, has the same window unless it is also an allowed path (then the descriptor bind lands over it).
//
// Never silent: with no bubblewrap at a system path, a probe that fails, or an architecture the seccomp filter doesn't
// know, the command is refused (`SandboxUnavailableError`), as on a Mac without sandbox-exec.
import { currentHostWalkStops } from "./host-code-protection.ts";
import { heldPathOf, type HeldPath } from "./linux-runs.ts";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdtempSync, opendirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { basename, dirname, join } from "node:path";

/** Where bubblewrap is looked for: system paths only, never PATH (anything that can set PATH could plant one). */
export const BWRAP_SYSTEM_PATHS = ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"] as const;

/** Paths hidden from every command (an empty tmpfs over each that exists): the login session's sockets, D-Bus's
 *  included, and removable and mounted media. */
export const LINUX_HIDDEN_PATHS = ["/run/user", "/media", "/run/media", "/mnt"] as const;

/** Variables the command never gets: the user's session bus and runtime folder (hidden above). */
export const LINUX_UNSET_ENV = ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"] as const;

/** The child's fd the seccomp filter is read from (`--seccomp 3`). */
export const SECCOMP_FD = 3;
/** The child's fd of the first allowed path's descriptor (`BwrapPlanInput.openAllowed`); the next ones follow it. */
export const FIRST_ALLOW_FD = SECCOMP_FD + 1;

/**
 * Opens an allowed path for bubblewrap to bind by descriptor: no-follow on the last name (a link there is refused), only
 * a folder or a plain file, and its real place, read back through the descriptor (`/proc/self/fd`), must be `path`
 * itself (a link swapped in higher up is refused too). Undefined when any of that fails: the allow isn't bound, the
 * place stays masked (fails closed).
 */
export function openAllowedNoFollow(path: string): number | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY);
  } catch {
    return undefined;
  }
  try {
    const s = fstatSync(fd);
    if ((s.isDirectory() || s.isFile()) && readlinkSync(`/proc/self/fd/${fd}`) === path) return fd;
  } catch {
    // fall through: refused
  }
  closeSync(fd);
  return undefined;
}

/** A write root that changed between the moment the sandbox's lists were drawn for it and its bind (it is a symbolic link now, another folder, or gone):
 *  the command is refused, on every bubblewrap (by descriptor or by path, re-checked), never run without the sandbox. A transient refusal: the next command
 *  draws its lists again. One type for every path, exported for a host (`@waifucave/clover-agent-runtime/sandbox`). */
export class WriteRootChangedError extends Error {
  readonly roots: string[];
  constructor(roots: readonly string[]) {
    super(`sandbox: a write root changed before the sandbox started (it is a symbolic link now, another folder, or gone): ${roots.join(", ")}: the command was not run`);
    this.name = "WriteRootChangedError";
    this.roots = [...roots];
  }
}

/** Opens a write root for its bind by descriptor: no-follow, a folder only. `confirmed` when its real place, read back through the descriptor
 *  (`/proc/self/fd`), is the path itself; on a file system where that text differs (a WSL1 drive, some overlay or bind layouts) but the path is no link and
 *  names the same device and inode, the root is opened but unconfirmed: it is bound by path and re-checked by that identity right before the spawn.
 *  Undefined when it is a link, not a folder, or gone. */
export function openRootNoFollow(path: string): { fd: number; confirmed: boolean } | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_DIRECTORY);
  } catch {
    return undefined;
  }
  try {
    const s = fstatSync(fd);
    if (s.isDirectory()) {
      let text: string | undefined;
      try { text = readlinkSync(`/proc/self/fd/${fd}`); } catch { text = undefined; }
      if (text === path) return { fd, confirmed: true };
      const l = lstatSync(path);
      if (!l.isSymbolicLink() && l.dev === s.dev && l.ino === s.ino) return { fd, confirmed: false };
    }
  } catch {
    // fall through: refused
  }
  closeSync(fd);
  return undefined;
}

/** At most this many write roots are bound by a descriptor in one command (each one fd handed to bubblewrap); any further one is bound by path and re-checked
 *  right before the spawn (`recheckAllowed`), as on a bubblewrap without `--bind-fd`. */
export const ROOT_DESCRIPTORS_MAX = 64;

/** The first system path that holds bubblewrap, or undefined. */
export function findBwrap(exists: (p: string) => boolean = existsSync): string | undefined {
  return BWRAP_SYSTEM_PATHS.find((p) => exists(p));
}

/** A probe's cache key: the binary's path AND the file it names now (device, inode, size, change time), so a bubblewrap replaced at the same path (an update, a
 *  file put in its place) is probed again. Unreadable: undefined, and the probe's answer is not kept (probed again next time; the cache never grows). */
export function bwrapProbeKey(bin: string): string | undefined {
  try {
    const st = statSync(bin);
    return `${bin}\0${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  } catch {
    return undefined;
  }
}
const disableUsernsCache = new Map<string, boolean>();
/** Whether this bubblewrap has `--disable-userns` (0.8.0 and later), from its `--help`, once per binary. */
export function bwrapHasDisableUserns(bin: string): boolean {
  const key = bwrapProbeKey(bin);
  let known = key === undefined ? undefined : disableUsernsCache.get(key);
  if (known === undefined) {
    const r = spawnSync(bin, ["--help"], { encoding: "utf8", timeout: 5_000 });
    known = `${r.stdout ?? ""}${r.stderr ?? ""}`.includes("--disable-userns");
    if (key !== undefined) disableUsernsCache.set(key, known);
  }
  return known;
}

const jsonStatusCache = new Map<string, boolean>();
/** Whether this bubblewrap says how a run ended on a descriptor of its own (`--json-status-fd`, 0.4.0 and later), from its `--help`, once per binary. */
export function bwrapHasJsonStatus(bin: string): boolean {
  const key = bwrapProbeKey(bin);
  let known = key === undefined ? undefined : jsonStatusCache.get(key);
  if (known === undefined) {
    const r = spawnSync(bin, ["--help"], { encoding: "utf8", timeout: 5_000 });
    known = `${r.stdout ?? ""}${r.stderr ?? ""}`.includes("--json-status-fd");
    if (key !== undefined) jsonStatusCache.set(key, known);
  }
  return known;
}

const bindFdCache = new Map<string, boolean>();
/** Whether this bubblewrap binds a descriptor (`--bind-fd`/`--ro-bind-fd`, 0.10.0 and later), from its `--help`, once per
 *  binary. Without it an allowed path is bound by path and re-checked right before the spawn (`recheckAllowed`). */
export function bwrapHasBindFd(bin: string): boolean {
  const key = bwrapProbeKey(bin);
  let known = key === undefined ? undefined : bindFdCache.get(key);
  if (known === undefined) {
    const r = spawnSync(bin, ["--help"], { encoding: "utf8", timeout: 5_000 });
    const help = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    known = help.includes("--bind-fd") && help.includes("--ro-bind-fd");
    if (key !== undefined) bindFdCache.set(key, known);
  }
  return known;
}

const descriptorSafeCache = new Map<string, boolean>();
/** The child's fds the probe looks for (3 to 63, and bash's 255). */
const PROBE_FDS = [...Array.from({ length: 61 }, (_, i) => i + 3), 255];
/**
 * Whether a descriptor bound with `--ro-bind-fd` or `--bind-fd` stays out of the command on this bubblewrap: one
 * throwaway run, at first use per binary, binds a folder by each (the child's fds 3 and 4) and lists the command's own
 * open descriptors from a shell builtin. Any descriptor above 2 there, or a run that fails: false, and descriptor binds are never used on this
 * machine (`linuxAllowBindMode`). A descriptor that reached the command would let it open `..` from the real folder,
 * outside the mask.
 */
export function bwrapDescriptorBindsStayOut(bin: string): boolean {
  const key = bwrapProbeKey(bin);
  let known = key === undefined ? undefined : descriptorSafeCache.get(key);
  if (known === undefined) {
    known = false;
    const dirs: string[] = [];
    const fds: number[] = [];
    try {
      // One folder bound read-only (`--ro-bind-fd`, the child's fd 3) and one writable (`--bind-fd`, fd 4).
      for (let i = 0; i < 2; i++) {
        const d = mkdtempSync(join(tmpdir(), "clover-bindfd-probe-"));
        dirs.push(d);
        fds.push(openSync(d, constants.O_RDONLY | constants.O_NOFOLLOW));
      }
      const script = `for n in ${PROBE_FDS.join(" ")}; do if [ -e /proc/self/fd/$n ]; then echo "fd $n"; fi; done; echo probe-end`;
      const r = spawnSync(bin, ["--die-with-parent", "--unshare-pid", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--ro-bind-fd", "3", dirs[0]!, "--bind-fd", "4", dirs[1]!, "--", "/bin/sh", "-c", script], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe", fds[0]!, fds[1]!] });
      const out = `${r.stdout ?? ""}`;
      known = r.status === 0 && out.includes("probe-end") && !/^fd /m.test(out);
    } catch {
      known = false;
    } finally {
      for (const fd of fds) closeSync(fd);
      for (const d of dirs) try { rmdirSync(d); } catch { /* left: an empty folder in the temp dir */ }
    }
    if (key !== undefined) descriptorSafeCache.set(key, known);
  }
  return known;
}

/** How an allowed path inside a read-denied folder is bound on this machine: `descriptor` (`--bind-fd`, the bubblewrap
 *  has it and its probe showed no descriptor reaching the command) or `path-recheck` (bound by path, re-checked against
 *  the descriptor right before the spawn: open only to something that can write the allowed path's parent between that
 *  check and bubblewrap's mount). Said on every Linux run that binds an allow (`RunCommandResult.allowReadBind`). */
export type LinuxAllowBindMode = "descriptor" | "path-recheck";
export function linuxAllowBindMode(bin: string): LinuxAllowBindMode {
  const forced = forcedBindMode ?? stepBindMode;
  if (forced !== undefined) return forced;
  return bwrapHasBindFd(bin) && bwrapDescriptorBindsStayOut(bin) ? "descriptor" : "path-recheck";
}
let forcedBindMode: LinuxAllowBindMode | undefined;
let stepBindMode: LinuxAllowBindMode | undefined;
/** @internal Test seam, not for hosts: the mode `linuxAllowBindMode` answers, whatever the bubblewrap (undefined: the
 *  test run's own mode, `forceStepBindModeForTest`, else as probed). Not exported from the package's entry points. */
export function forceAllowBindModeForTest(mode: LinuxAllowBindMode | undefined): void {
  forcedBindMode = mode;
}
/** @internal Test seam, not for hosts: the mode a whole test run binds in (the test preload's, from a CI step), which a row's own
 *  `forceAllowBindModeForTest(undefined)` falls back to rather than clearing. */
export function forceStepBindModeForTest(mode: LinuxAllowBindMode | undefined): void {
  stepBindMode = mode;
}

/**
 * The re-check for a bubblewrap without `--bind-fd`, run right before the spawn: each allowed path bound by path must
 * still be the very folder or file the plan opened (not a link now, the same device and inode as its descriptor, its
 * real place still the path). False when any has changed: the command is refused. Narrows the window to the moment
 * between this check and bubblewrap's own mount; the descriptor bind closes it.
 */
export function recheckAllowed(entries: readonly { path: string; fd: number; identityOnly?: boolean }[]): boolean {
  for (const { path, fd, identityOnly } of entries) {
    try {
      const l = lstatSync(path);
      if (l.isSymbolicLink()) return false;
      const f = fstatSync(fd);
      // `identityOnly`: a root whose real place can't be read back as its path on this file system (`openRootNoFollow`): its device and inode decide.
      if (l.dev !== f.dev || l.ino !== f.ino || (identityOnly !== true && readlinkSync(`/proc/self/fd/${fd}`) !== path)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

const workingCache = new Map<string, boolean>();
/** Whether bubblewrap can start a sandbox here at all (user namespaces allowed, its AppArmor profile in place):
 *  a probe that runs `true` in the base shape, once per binary. */
export function bwrapWorks(bin: string): boolean {
  const key = bwrapProbeKey(bin);
  let known = key === undefined ? undefined : workingCache.get(key);
  if (known === undefined) {
    const r = spawnSync(bin, ["--die-with-parent", "--unshare-pid", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--", "/bin/true"], { timeout: 10_000, stdio: "ignore" });
    known = r.status === 0;
    if (key !== undefined) workingCache.set(key, known);
  }
  return known;
}

/** Test seam: forgets what the probes found. */
export function resetBwrapProbesForTest(): void {
  disableUsernsCache.clear();
  bindFdCache.clear();
  descriptorSafeCache.clear();
  workingCache.clear();
}

/**
 * The seccomp filter every command runs under (classic BPF, `struct sock_filter[]`), lane C's (`fence/seccomp.ts`):
 * `socket(AF_UNIX, …)` and `io_uring_setup` fail with EPERM, and so does every call of another architecture (a 32-bit
 * binary's) or with the x32 bit, so no Unix socket on the disk can be reached. `socketpair(AF_UNIX, …)` stays only for a
 * stream or a seqpacket pair (pipes between the command's own processes): an ALLOW-LIST of those two kinds, so a datagram
 * pair, and a raw one (the kernel turns SOCK_RAW on AF_UNIX into a datagram socket), get EPERM; a datagram socket can be sent
 * to any path with `sendto`, connected or not. Null where the architecture isn't x64 or arm64: the command is then refused.
 *
 * With `host` (`SandboxLauncher.unixSockets: "host"`, an inner stage decides every `bind` and `connect`): the same, except
 * `socket(AF_UNIX)` of a stream or a seqpacket kind is let through too. Datagram and raw sockets stay refused by both calls.
 */
export function unixSocketFilter(arch: string = process.arch, o: { host?: boolean } = {}): Buffer | null {
  const t = arch === "x64" ? { audit: 0xc000003e, socket: 41, socketpair: 53 } : arch === "arm64" ? { audit: 0xc00000b7, socket: 198, socketpair: 199 } : null;
  if (t === null) return null;
  const LD = 0x20, JEQ = 0x15, JGE = 0x35, RET = 0x06, AND = 0x54, ALLOW = 0x7fff0000, EPERM = 0x00050001, IO_URING_SETUP = 425, AF_UNIX = 1, X32 = 0x40000000;
  const SOCK_STREAM = 1, SOCK_SEQPACKET = 5, TYPE_MASK = 0xf; // the low nibble: SOCK_NONBLOCK and SOCK_CLOEXEC are above it
  const prog: [number, number, number, number][] = [];
  const at: Record<string, number> = {};
  const jumps: { i: number; jt: string | number; jf: string | number }[] = [];
  const emit = (code: number, jt: string | number, jf: string | number, k: number): void => { jumps.push({ i: prog.length, jt, jf }); prog.push([code, 0, 0, k]); };
  const label = (name: string): void => { at[name] = prog.length; };
  emit(LD, 0, 0, 4); //                      the architecture
  emit(JEQ, 0, "deny", t.audit); //          another one: EPERM
  emit(LD, 0, 0, 0); //                      the call
  emit(JGE, "deny", 0, X32); //              x32 numbers: EPERM
  emit(JEQ, "deny", 0, IO_URING_SETUP); //   EPERM
  emit(JEQ, 0, "pair", t.socket); //         not socket(): on to socketpair()
  emit(LD, 0, 0, 16); //                     socket(): the domain
  emit(JEQ, 0, "allow", AF_UNIX); //         not AF_UNIX: allow
  if (o.host === true) {
    emit(LD, 0, 0, 24); //                   the type, its low nibble
    emit(AND, 0, 0, TYPE_MASK);
    emit(JEQ, "allow", 0, SOCK_STREAM);
    emit(JEQ, "allow", "deny", SOCK_SEQPACKET); // a stream or a seqpacket socket; anything else EPERM
  } else {
    emit(JEQ, "deny", "deny", AF_UNIX); //   AF_UNIX: EPERM (a no-op test kept so both forms share their labels)
  }
  label("pair");
  emit(LD, 0, 0, 0); //                      the call again (the accumulator may hold an argument)
  emit(JEQ, 0, "allow", t.socketpair); //    not socketpair() either: allow
  emit(LD, 0, 0, 16); //                     socketpair(): the domain
  emit(JEQ, 0, "allow", AF_UNIX);
  emit(LD, 0, 0, 24); //                     the type, its low nibble
  emit(AND, 0, 0, TYPE_MASK);
  emit(JEQ, "allow", 0, SOCK_STREAM);
  emit(JEQ, "allow", "deny", SOCK_SEQPACKET); // a stream or a seqpacket pair; a datagram or raw one EPERM
  label("allow"); emit(RET, 0, 0, ALLOW);
  label("deny"); emit(RET, 0, 0, EPERM);
  for (const j of jumps) {
    const off = (x: string | number): number => (typeof x === "number" ? x : at[x]! - (j.i + 1));
    prog[j.i]![1] = off(j.jt);
    prog[j.i]![2] = off(j.jf);
  }
  const b = Buffer.alloc(prog.length * 8);
  prog.forEach(([code, jt, jf, k], i) => { b.writeUInt16LE(code, i * 8); b.writeUInt8(jt, i * 8 + 2); b.writeUInt8(jf, i * 8 + 3); b.writeUInt32LE(k >>> 0, i * 8 + 4); });
  return b;
}

/** The filter of a run whose Unix sockets a HOST stage decides: `unixSocketFilter` with `host`. */
export function hostUnixSocketFilter(arch: string = process.arch): Buffer | null {
  return unixSocketFilter(arch, { host: true });
}

/** The disk as the plan reads it (a test seam). */
export interface BwrapFs {
  kind(path: string): "dir" | "file" | "other" | null;
  /** The names in `dir`; with `max`, at most `max + 1` of them (one more than `max` says there are more: the rest is never read). */
  list(dir: string, max?: number): string[];
  /** The mount points the walks never enter (`HOST_MOUNT_FSTYPE`), read once per walk; none when absent. */
  mountStops?(): ReadonlySet<string>;
  /** A path's identity (device, inode, kind, its parent's), read in the same look that decides its read-only bind (`BwrapPlan.heldIds`). */
  held?(path: string): HeldPath | undefined;
}

/** The file-system type a host's own file server mounts as (FUSE's `subtype=host-mount`): another computer's files
 *  served live, whose every change the server's far end judges. The pattern walks never enter one: over a slow or
 *  stalled link a walk would run out its budget (dropping the root it sits in) or block in a read, and nothing in it is
 *  a local file a deny pattern holds. Matched by the mount table's own type, never by a name: a folder a command makes
 *  under the same path is an ordinary folder and is walked as any other. */
export const HOST_MOUNT_FSTYPE = "fuse.host-mount";

/** Whether `path` is a stop or lies under one (a literal compare). */
export function underWalkStop(path: string, stops: ReadonlySet<string>): boolean {
  for (const s of stops) if (path === s || path.startsWith(s.endsWith("/") ? s : `${s}/`)) return true;
  return false;
}

/** Whether a walk from `prefix` would start in a stop: by its spelling, and by its real path (a prefix reached through a
 *  link into a mount). The real path is asked only when the spelling isn't in one; resolving it may touch the mount's
 *  root through that link once, which the host's file server answers within its own deadline. */
export function startsInWalkStop(prefix: string, stops: ReadonlySet<string>): boolean {
  if (stops.size === 0) return false;
  if (underWalkStop(prefix, stops)) return true;
  try { return underWalkStop(realpathSync(prefix), stops); } catch { return false; }
}

/** The mount points of `HOST_MOUNT_FSTYPE` in this process's mount table (`/proc/self/mountinfo`: field 5 the mount
 *  point, octal-escaped, the type after the ` - `). Empty where there is none, or no table. */
export function hostMountStops(table?: string): Set<string> {
  let text = table;
  if (text === undefined) {
    try { text = readFileSync("/proc/self/mountinfo", "utf8"); } catch { return new Set(); }
  }
  const out = new Set<string>();
  for (const line of text.split("\n")) {
    const dash = line.indexOf(" - ");
    if (dash < 0) continue;
    const fields = line.slice(0, dash).split(" ");
    const type = line.slice(dash + 3).split(" ")[0];
    if (type !== HOST_MOUNT_FSTYPE || fields[4] === undefined) continue;
    out.add(fields[4].replace(/\\([0-7]{3})/g, (_m, o: string) => String.fromCharCode(parseInt(o, 8))));
  }
  return out;
}

/** Every mount point in this process's mount table, whatever its type (`/proc/self/mountinfo`'s field 5, octal-escaped).
 *  Empty where there is no table. */
export function mountTablePoints(table?: string): Set<string> {
  let text = table;
  if (text === undefined) {
    try { text = readFileSync("/proc/self/mountinfo", "utf8"); } catch { return new Set(); }
  }
  const out = new Set<string>();
  for (const line of text.split("\n")) {
    const fields = line.split(" ");
    if (fields[4] === undefined || line.indexOf(" - ") < 0) continue;
    out.add(fields[4].replace(/\\([0-7]{3})/g, (_m, o: string) => String.fromCharCode(parseInt(o, 8))));
  }
  return out;
}

/**
 * The stops the walks that DRAW DENIES honour (the start's pattern walk and the end-of-run sweep): every
 * `HOST_MOUNT_FSTYPE` mount, and a host-named stop (`walkStops`) ONLY where the mount table shows a mount at exactly that
 * path. A stop left behind after its mount went away, or named too broadly, is local disk and is walked as any other
 * folder, so every pattern-held path there (a `.git/hooks`, a settings file) is still drawn: skipping it would leave
 * those writable. (Glob and Grep honour every host stop as named: there skipping only hides results.) macOS draws its
 * denies as Seatbelt patterns and never walks for them, so this has no macOS counterpart. Read once per call.
 */
export function denyWalkStops(table?: string, hostStops: ReadonlySet<string> = currentHostWalkStops()): Set<string> {
  let text = table;
  if (text === undefined) {
    try { text = readFileSync("/proc/self/mountinfo", "utf8"); } catch { text = ""; }
  }
  const mounted = mountTablePoints(text);
  return new Set([...hostMountStops(text), ...[...hostStops].filter((s) => mounted.has(s))]);
}

export const realBwrapFs: BwrapFs = {
  held: heldPathOf,
  kind(path) {
    try {
      const s = lstatSync(path);
      return s.isDirectory() ? "dir" : s.isFile() ? "file" : "other";
    } catch {
      return null;
    }
  },
  list(dir, max) {
    if (max === undefined) {
      try {
        return readdirSync(dir);
      } catch {
        return [];
      }
    }
    // Read one entry at a time and stop past `max`: a folder of millions of names is never read whole.
    const out: string[] = [];
    let d: ReturnType<typeof opendirSync> | undefined;
    try {
      d = opendirSync(dir, { bufferSize: 256 });
      for (let e = d.readSync(); e !== null && out.length <= max; e = d.readSync()) out.push(e.name);
    } catch {
      return out;
    } finally {
      try { d?.closeSync(); } catch { /* closed */ }
    }
    return out;
  },
  mountStops: () => denyWalkStops(),
};

export interface BwrapPlanInput {
  /** The writable roots (the cwd first), canonical. */
  writableRoots: readonly string[];
  /** Paths no command may write (a folder: nothing under it), canonical; missing ones too. */
  denyWrite: readonly string[];
  /** Paths no command may read, canonical; missing ones need nothing. */
  denyRead: readonly string[];
  /** Reads re-permitted inside a read-denied folder (`SandboxFilesystemSettings.allowRead`), canonical, the ones that
   *  count only (profile.ts `linuxSandboxListsFor`): each bound back after its folder is masked. Omitted or empty: the
   *  plan is exactly as before. */
  allowRead?: readonly string[];
  /** The protected folders made before the run (profile.ts `linuxSandboxListsFor`'s `ensureFolders`). One inside a root that is not there when the plan looks
   *  (taken away since the make), and is no write deny itself, is checked at the end as a path missing at the start (`unheld`): the folder, whatever is in it. */
  ensureFolders?: readonly string[];
  /** Write roots re-opened inside a plain deny the host named (`allowWriteWithin`, profile.ts `writeReopens`), canonical: each bound writable again after the write side, with the denies nested in it mounted read-only once more. Its own folder entry stays fixed (its parents are read-only mounts). */
  reopened?: readonly string[];
  /** Opens an allowed path for a bind by descriptor (`openAllowedNoFollow`; the spawn always passes it). Each one opened
   *  is bound with `--bind-fd`/`--ro-bind-fd` at the child's fd `FIRST_ALLOW_FD + i` and returned in `fds` (in that
   *  order, the caller hands them to the child and closes them); one that can't be opened isn't bound. Omitted: bound
   *  by path (the plan's own tests). */
  openAllowed?: (path: string) => number | undefined;
  /** With `openAllowed`: false when this machine binds by path (`linuxAllowBindMode`: no `--bind-fd`, or a probe that
   *  showed a descriptor reaching the command). Each opened path is then
   *  bound by path and its descriptor returned in `recheck`, for `recheckAllowed` right before the spawn. Default true. */
  bindFd?: boolean;
  /** Opens a write root for its bind by descriptor (`openAllowedNoFollow`; the spawn passes it): each root bound so takes the next fd in `fds`, as an allow does, or
   *  goes to `recheck` with `bindFd` false. Omitted: roots bound by path (the plan's own tests). */
  openRoot?: (path: string) => { fd: number; confirmed: boolean } | undefined;
  /** Each write root's device and inode when the sandbox's lists were drawn for it (the spawn records them first): a root opened later that is another folder
   *  is a changed root (`WriteRootChangedError`). Omitted: not compared (the plan's own tests). */
  rootIds?: ReadonlyMap<string, { dev: number; ino: number }>;
  /** The write roots served from elsewhere (`servedWriteRoots`): bound by path, never by a descriptor opened now (what serves them may be mounted over the point only after
   *  this plan is drawn, by a launcher stage, and a descriptor opened now would bind the empty folder under it). */
  servedRoots?: readonly string[];
  allowNetwork: boolean;
  /** Where the command starts. */
  cwd: string;
  /** `--unshare-user --disable-userns` (bwrap 0.8+). */
  disableUserns: boolean;
  /** A joined network namespace run (`launcher.networkNamespace`): the command is bubblewrap's child inside the user namespace an outer stage joined, where its
   *  caller is that namespace's root, so without this it would see itself as user id 0 (no capabilities, but `tar`, `cp -a`, a database server and a package
   *  manager behave differently as root). `--unshare-user --uid U --gid G` (U and G the runtime process's own real ids, which are the person's: the process is
   *  not in the holder's namespace) shows the command the person's ids; the new user namespace maps them to what the caller is, which the host maps to the person. */
  showIds?: { uid: number; gid: number };
  /** Pass `--seccomp <SECCOMP_FD>`. */
  seccomp: boolean;
  fs?: BwrapFs;
  /** Paths hidden from the command (default `LINUX_HIDDEN_PATHS`). */
  hidden?: readonly string[];
}

/** A folder held read-only for new names, because a denied path in it isn't there yet. */
export interface HeldFolder {
  readonly folder: string;
  readonly because: string;
}

const inside = (p: string, root: string): boolean => p === root || p.startsWith(root === "/" ? "/" : `${root}/`);

/** Every `x` for which `inside(p, x)` holds: `p` itself, each prefix of it that ends right before a "/" (the empty one too), and "/" when `p` is absolute.
 *  So "is `p` inside one of a set" is a few set lookups (`insideOneOf`), and "is one of a set inside `c`" is one (`holdersOf`), not a scan of the set. */
function placesHolding(p: string): string[] {
  const out = [p];
  for (let i = p.indexOf("/"); i !== -1; i = p.indexOf("/", i + 1)) out.push(p.slice(0, i));
  if (p.startsWith("/")) out.push("/");
  return out;
}
/** `[...set].some((x) => inside(p, x))`. */
const insideOneOf = (set: ReadonlySet<string>, p: string): boolean => placesHolding(p).some((x) => set.has(x));
/** The `c` for which `paths.some((d) => inside(d, c))` holds. */
function holdersOf(paths: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const d of paths) for (const x of placesHolding(d)) out.add(x);
  return out;
}

/** bubblewrap's arguments up to (not including) the command, the folders held for missing denied paths, and the
 *  missing denied paths no folder could be held for (`unheld`: creatable, see the header's residuals). */
/** What `buildBwrapPlan` gives: bubblewrap's arguments; `fds`, the descriptors handed to the child in order (the child's fd `FIRST_ALLOW_FD + i`; one root's
 *  descriptor appears once per bind of that root, so a caller closes each distinct one once); `recheck`, what is bound by path and checked right before the
 *  spawn (`root` for a write root); `rootBind`, how the write roots were bound (absent when none was opened); `allowBinds`, how many allowed paths were bound
 *  or left out. */
export interface BwrapPlan { /** Every path bound read-only to hold it (a write deny that is there, a folder held for a denied name missing in it), and each
   *  existing write deny that gets no mount (a link), by its identity as the bind was decided: what the command's end compares (`swappedHeld`). */
  heldIds: HeldPath[];
  /** Each write root a write deny at or above it mounts read-only (a home floor's `<home>/plugins`, a host's deny on the root itself), with nothing binding it
   *  writable again after (`reopened`, a read deny's bind-back): bound, but read-only to the command. */
  readOnlyRoots: { path: string; deny: string }[]; args: string[]; held: HeldFolder[]; unheld: string[]; fds: number[]; recheck: { path: string; fd: number; root?: boolean; identityOnly?: boolean }[]; leftOut: string[]; rootBind?: "descriptor" | "path-recheck" | "mixed"; allowBinds: number }

/** bubblewrap's arguments up to (not including) the command (`BwrapPlan`). Every descriptor it opens is closed again when it throws. */
export function buildBwrapPlan(input: BwrapPlanInput): BwrapPlan {
  const opened = new Set<number>();
  try {
    return buildBwrapPlanWith(input, opened);
  } catch (error) {
    for (const fd of opened) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
    throw error;
  }
}

function buildBwrapPlanWith(input: BwrapPlanInput, opened: Set<number>): BwrapPlan {
  const fds: number[] = [];
  /** The allowed paths left out of the shell's mounts in the by-path mode (their parent is writable to the command). */
  const leftOut: string[] = [];
  const recheck: { path: string; fd: number; root?: boolean; identityOnly?: boolean }[] = [];
  let allowBinds = 0;
  const fs = input.fs ?? realBwrapFs;
  const held: HeldFolder[] = [];
  const roots = [...new Set(input.writableRoots)].filter((r) => fs.kind(r) === "dir");
  const rootSet = new Set(roots);
  const inRoot = (p: string): boolean => insideOneOf(rootSet, p);
  const a: string[] = [
    "--die-with-parent", "--new-session", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try",
    ...(input.disableUserns ? ["--unshare-user", "--disable-userns"] : input.showIds !== undefined ? ["--unshare-user"] : []),
    ...(input.showIds !== undefined ? ["--uid", String(input.showIds.uid), "--gid", String(input.showIds.gid)] : []),
    ...(input.allowNetwork ? [] : ["--unshare-net"]),
    "--cap-drop", "ALL",
    "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc",
  ];
  for (const h of input.hidden ?? LINUX_HIDDEN_PATHS) if (fs.kind(h) === "dir") a.push("--tmpfs", h);
  // Each write root (but a served one) is bound by a descriptor opened now without following a link (`openRoot`): what the lists were drawn for is what bubblewrap
  // mounts, never a link swapped in between (on an older bubblewrap, by path, re-checked against that descriptor right before the spawn). A root that can't be opened so
  // (it is a link now, or gone) refuses the run, once every descriptor is closed (below).
  // Each root is opened ONCE: a bind-back of the same root hands bubblewrap the same descriptor again (at its next child fd). It must still be the folder the
  // lists were drawn for (`rootIds`). A root whose real place can't be read back as its path (`openRootNoFollow`'s `confirmed`), any past
  // `ROOT_DESCRIPTORS_MAX`, and every root on a bubblewrap that can't bind a descriptor safely (`bindFd` false) is bound by path and re-checked.
  const served = new Set(input.servedRoots ?? []);
  const rootsChanged: string[] = [];
  // A root recorded as a folder (`rootIds`) that is no longer one now (a link, a file, or gone): a changed root, refused, never silently left unbound.
  for (const r of new Set(input.writableRoots)) if (!served.has(r) && input.rootIds?.has(r) === true && fs.kind(r) !== "dir") rootsChanged.push(r);
  const rootBinds = new Map<string, { fd?: number; mode: "descriptor" | "path-recheck" | "path" | "refused" }>();
  let descriptorRoots = 0;
  const bindRoot = (r: string): void => {
    let b = rootBinds.get(r);
    if (b === undefined) {
      const o = input.openRoot === undefined || served.has(r) ? undefined : input.openRoot(r);
      if (o !== undefined) opened.add(o.fd);
      const id = input.rootIds?.get(r);
      if (input.openRoot === undefined || served.has(r)) b = { mode: "path" };
      // With identities recorded (the spawn records every root's, before the lists or at its own make), a root with none, one that can't be opened so, or
      // another folder than the recorded one: refused, and never bound (no argument is added for it; the run is refused below, every descriptor closed).
      else if (o === undefined || (input.rootIds !== undefined && id === undefined) || (id !== undefined && (() => { const f = fstatSync(o.fd); return f.dev !== id.dev || f.ino !== id.ino; })())) { rootsChanged.push(r); b = { mode: "refused" }; }
      else if (input.bindFd === false || !o.confirmed || descriptorRoots >= ROOT_DESCRIPTORS_MAX) {
        recheck.push({ path: r, fd: o.fd, root: true, ...(o.confirmed ? {} : { identityOnly: true }) });
        b = { fd: o.fd, mode: "path-recheck" };
      } else {
        descriptorRoots++;
        b = { fd: o.fd, mode: "descriptor" };
      }
      rootBinds.set(r, b);
    }
    if (b.mode === "refused") return;
    if (b.mode === "descriptor") { a.push("--bind-fd", String(FIRST_ALLOW_FD + fds.length), r); fds.push(b.fd!); }
    else a.push("--bind", r, r);
  };
  // Shallowest first (roots at one depth keep the order they were given in): a root inside another is mounted after it, so its own (identity-checked) bind is
  // the one its path shows, never hidden under the outer root's view.
  const rootDepth = (x: string, y: string): number => x.split("/").length - y.split("/").length;
  for (const r of [...roots].sort(rootDepth)) bindRoot(r);

  // Only what is inside a writable root needs a deny: the rest is read-only already.
  const denyWrite = [...new Set(input.denyWrite)].filter(inRoot);
  const fenced = new Set(denyWrite);
  /** The places some write deny lies in or at (`holdersOf`). */
  const denyHolders = holdersOf(denyWrite);
  // A denied path that isn't there yet can't be bound: its nearest existing folder inside a root is held (read-only,
  // its present children bound back writable), so nothing new appears there. Never a root itself (the command
  // couldn't make a file in its own folder) nor a `.git` folder (git makes new names there on every commit): a missing
  // path whose nearest folder is one of those stays creatable, a residual the plan reports (`unheld`).
  const naming = new Set<string>();
  const unheld: string[] = [];
  const missingAtFirst = new Set<string>();
  for (const d of denyWrite) {
    if (fs.kind(d) !== null) continue;
    missingAtFirst.add(d);
    let p = dirname(d);
    while (fs.kind(p) === null && p !== dirname(p)) p = dirname(p);
    if (!inRoot(p) || rootSet.has(p) || basename(p) === ".git") {
      unheld.push(d);
      continue;
    }
    if (!naming.has(p)) held.push({ folder: p, because: d });
    naming.add(p);
  }
  // A protected folder made for the run that is gone when the plan looks: nothing can hold it, so the folder itself is checked at the end, first.
  const gonePlaces = [...new Set(input.ensureFolders ?? [])].filter((f) => inRoot(f) && !rootSet.has(f) && !fenced.has(f) && fs.kind(f) === null);
  unheld.splice(0, 0, ...gonePlaces.filter((f) => !unheld.includes(f)));
  // The ancestor-rename fence: every folder between a root and a denied path (written or read) is a mount point.
  const readDenied = [...new Set(input.denyRead)].filter((d) => fs.kind(d) !== null);
  const holders = new Set<string>();
  for (const d of [...denyWrite, ...readDenied]) {
    for (let p = dirname(d); p !== dirname(p); p = dirname(p)) {
      if (!inRoot(p) || rootSet.has(p)) break;
      if (!naming.has(p)) holders.add(p);
    }
  }
  // A path's depth (`split("/").length`), counted once per path.
  const depths = new Map<string, number>();
  const depthOf = (x: string): number => { let n = depths.get(x); if (n === undefined) { n = x.split("/").length; depths.set(x, n); } return n; };
  const byDepth = (x: string, y: string): number => depthOf(x) - depthOf(y) || (x < y ? -1 : x > y ? 1 : 0);
  /** The write side's mounts for the paths `keep` takes: the ancestor-rename holders, the held folders (their present
   *  children bound back), the write denies read-only. */
  // Each held path's identity, from the look that decides its bind (the first look wins when a path is mounted again under a re-opened root).
  const heldIds = new Map<string, HeldPath>();
  const holdLook = (p: string): "dir" | "file" | "other" | null => {
    if (fs.held === undefined) return fs.kind(p);
    const h = heldIds.get(p) ?? fs.held(p);
    if (h === undefined) return null;
    if (!heldIds.has(p)) heldIds.set(p, h);
    return h.kind === "link" ? "other" : h.kind;
  };
  const holdSide = (keep: (p: string) => boolean): void => {
    for (const h of [...holders].filter(keep).sort(byDepth)) if (fs.kind(h) === "dir") a.push("--bind", h, h);
    for (const n of [...naming].filter(keep).sort(byDepth)) {
      if (holdLook(n) !== "dir") continue;
      a.push("--ro-bind", n, n);
      for (const name of fs.list(n).sort()) {
        const c = join(n, name);
        if (fenced.has(c) || naming.has(c) || denyHolders.has(c)) continue;
        const k = fs.kind(c);
        if (k === "dir" || k === "file") a.push("--bind", c, c);
      }
    }
  };
  const writeSide = (keep: (p: string) => boolean): void => {
    holdSide(keep);
    // A write root inside a held folder (a project in a larger root, a denied name missing in a folder between the two) was covered by that folder's read-only
    // bind: it is bound writable again, shallowest first, and what is held inside it mounted again after it. The held folder itself stays read-only for new names.
    for (const r of [...roots].sort(rootDepth)) {
      if (!placesHolding(dirname(r)).some((n) => naming.has(n) && keep(n)) || insideOneOf(fenced, r)) continue;
      bindRoot(r);
      holdSide((p) => keep(p) && p !== r && inside(p, r));
    }
    for (const d of [...denyWrite].filter(keep).sort(byDepth)) {
      const k = holdLook(d);
      if (k === "dir" || k === "file") a.push("--ro-bind", d, d);
      // Gone since the plan first looked: no mount can hold it now, so it is checked at the end as a path missing at the start.
      else if (k === null && fs.kind(d) === null && !missingAtFirst.has(d) && !unheld.includes(d)) unheld.push(d);
    }
  };
  writeSide(() => true);
  // `allowWriteWithin`: a root inside a denied folder is bound writable again over the read-only deny, deepest last, and the plain denies nested in it are mounted read-only once more.
  for (const r of [...new Set(input.reopened ?? [])].filter((x) => fs.kind(x) === "dir").sort(byDepth)) {
    bindRoot(r);
    writeSide((p) => p !== r && inside(p, r));
  }
  // Read denies last: nothing above may show them again. A writable root inside one is bound back after it (it is
  // writable; Seatbelt's write re-permit does the same), and a bind-back mounts the root's real tree over everything
  // mounted inside it before: so the write side inside that root, and the read denies inside it, are mounted again
  // AFTER it (a held entry in a root under a read-denied folder stays read-only, a secret in it stays unread).
  // Each masked folder is an empty in-memory folder; it is made read-only once everything inside it is mounted (`--remount-ro`, last), so a write there
  // FAILS rather than landing in memory and vanishing at the end (that mount only: what is bound back inside it keeps its own).
  const masked = new Set<string>();
  const readDeny = (d: string): void => {
    const k = fs.kind(d);
    if (k === "dir") { a.push("--tmpfs", d); masked.add(d); }
    else a.push("--ro-bind", "/dev/null", d);
  };
  for (const d of [...readDenied].sort(byDepth)) {
    readDeny(d);
    for (const r of roots) {
      if (r === d || !inside(r, d)) continue;
      bindRoot(r);
      writeSide((p) => p !== r && inside(p, r));
      for (const e of [...readDenied].sort(byDepth)) if (e !== r && inside(e, r)) readDeny(e);
    }
  }
  // Reads re-permitted inside a masked folder (`allowRead`), shallowest first, after every read deny: each existing one
  // is bound back from the real disk (writable when it lies in a writable root under no write deny, read-only otherwise), which mounts its
  // real tree over whatever was mounted inside it before. So what lies inside it is mounted again AFTER it, as for a
  // writable root above: the write side, any writable root (bound back writable), and every read deny at or inside it,
  // with the roots a deny there hides bound back (the deepest rule wins). A deeper allow comes later in the order and
  // does the same inside itself. The folder around an allowed one stays masked as the command starts: a sibling made
  // there afterwards is on the real disk only, never in the masked folder. An allowed folder that doesn't exist yet
  // stays unseen for this command (nothing to bind).
  // The descriptors opened below are the caller's only once the plan returns: a throw on the way closes them (`buildBwrapPlan`).
  {
    for (const al of [...new Set(input.allowRead ?? [])].sort(byDepth)) {
      const k = fs.kind(al);
      if (k !== "dir" && k !== "file") continue;
      // Writable only in a writable root and under no write deny (a folder both read- and write-denied stays read-only).
      const writable = inRoot(al) && !insideOneOf(fenced, al);
      // Bound by path (no descriptor bind here): an allowed path with ANY ancestor the command may write (in a write
      // root, under no write deny) could be swapped for a link between the re-check and the mount: its parent directly,
      // or a writable grandparent renamed aside and the path rebuilt with a link (Linux renames a folder that holds mount
      // points; the ancestor-rename fence is Seatbelt's). Left out of this shell's mounts (it stays masked) and named on
      // the result; the file tools and the source reads keep it (each of their reads is checked when it happens).
      if (input.openAllowed !== undefined && input.bindFd === false) {
        let writableAncestor = false;
        for (let a = dirname(al); ; a = dirname(a)) {
          if (inRoot(a) && !insideOneOf(fenced, a)) { writableAncestor = true; break; }
          if (dirname(a) === a) break;
        }
        if (writableAncestor) {
          leftOut.push(al);
          allowBinds++;
          continue;
        }
      }
      if (input.openAllowed !== undefined) {
        // By the descriptor opened now: bubblewrap mounts what is here now, never a link swapped in before it starts.
        const fd = input.openAllowed(al);
        if (fd === undefined) continue;
        opened.add(fd);
        allowBinds++;
        if (input.bindFd === false) {
          // An older bubblewrap: by path, re-checked against this descriptor right before the spawn.
          a.push(writable ? "--bind" : "--ro-bind", al, al);
          recheck.push({ path: al, fd });
        } else {
          a.push(writable ? "--bind-fd" : "--ro-bind-fd", String(FIRST_ALLOW_FD + fds.length), al);
          fds.push(fd);
        }
      } else {
        a.push(writable ? "--bind" : "--ro-bind", al, al);
      }
      writeSide((p) => p !== al && inside(p, al));
      for (const r of roots) {
        if (r === al || !inside(r, al)) continue;
        bindRoot(r);
        writeSide((p) => p !== r && inside(p, r));
      }
      for (const d of [...readDenied].sort(byDepth)) {
        if (!inside(d, al)) continue;
        readDeny(d);
        for (const r of roots) {
          if (r === d || !inside(r, d)) continue;
          bindRoot(r);
          writeSide((p) => p !== r && inside(p, r));
          for (const e of [...readDenied].sort(byDepth)) if (e !== r && inside(e, r)) readDeny(e);
        }
      }
    }
  }
  if (rootsChanged.length > 0) throw new WriteRootChangedError(rootsChanged);
  for (const d of masked) a.push("--remount-ro", d);
  for (const v of LINUX_UNSET_ENV) a.push("--unsetenv", v);
  a.push("--chdir", input.cwd);
  if (input.seccomp) a.push("--seccomp", String(SECCOMP_FD));
  const modes = new Set([...rootBinds.values()].map((b) => b.mode).filter((m) => m !== "path" && m !== "refused"));
  const rootBind = modes.size === 0 ? undefined : modes.size > 1 ? "mixed" as const : [...modes][0] as "descriptor" | "path-recheck";
  const reopenedRoots = new Set((input.reopened ?? []).filter((x) => fs.kind(x) === "dir"));
  const readOnlyRoots: { path: string; deny: string }[] = [];
  for (const r of roots) {
    if (served.has(r) || reopenedRoots.has(r) || readDenied.some((d) => r !== d && inside(r, d))) continue;
    // The write denies at or above the root (each a different length: the longest is the deepest).
    const covering = placesHolding(r).filter((d) => fenced.has(d) && (fs.kind(d) === "dir" || (d === r && fs.kind(d) === "file")));
    if (covering.length > 0) readOnlyRoots.push({ path: r, deny: covering.reduce((x, y) => (y.length > x.length ? y : x)) });
  }
  return { heldIds: [...heldIds.values()], readOnlyRoots, args: a, held, unheld, fds, recheck, leftOut, ...(rootBind !== undefined ? { rootBind } : {}), allowBinds };
}

/** The note a command gets on stderr when it failed to write into a held folder (lane C's `heldFolderNote`). */
export function heldFolderNote(held: readonly HeldFolder[]): string {
  if (held.length === 0) return "";
  return `\n[sandbox] read-only here, so nothing new can be made in it (a protected path in it doesn't exist yet): ${held.map((h) => `${h.folder} (for ${h.because})`).join(", ")}\n`;
}

/** For each of `regexes`, the existing paths under `prefix` it matches: one walk, at most `maxVisited` entries and
 *  `maxDepth` levels down, skipping `node_modules`; a matched folder isn't walked into (the deny covers it). What a
 *  mount can bind of a pattern-shaped deny (see the header's residuals). */
export function expandPatterns(prefix: string, regexes: readonly RegExp[], o: { fs?: BwrapFs; maxVisited?: number; maxDepth?: number; skip?: ReadonlySet<string>; maxSkippedVisited?: number } = {}): string[][] {
  return expandPatternsChecked(prefix, regexes, o).found;
}

/** What one command's walks may read in all, over every prefix together (`perCommandExpander`): a home handed over as
 *  many top folders must not cost a walk per folder at its full budget on every command. 3 s at most, every command
 *  pays it: the time cap is what binds on a real disk (about 30,000 entries a second on a laptop's), the entries cap
 *  only on a fast one. A host checking a root before handing it over uses the same cap or less. */
export const PATTERN_WALK_PER_COMMAND = { maxVisited: 400_000, maxMs: 3_000 } as const;
let walkBudgetForTest: { maxVisited: number; maxMs: number } | undefined;
/** @internal Test seam, not for hosts: the allowance `perCommandExpander` uses when its caller passes none (undefined: `PATTERN_WALK_PER_COMMAND`), so a test
 *  can make a real command's walk run out without filling a disk. Not exported from the package's entry points. */
export function setPatternWalkBudgetForTest(budget: { maxVisited: number; maxMs: number } | undefined): void {
  walkBudgetForTest = budget;
}

/** How many entries each prefix's last walk read, in this process (`perCommandExpander` writes it, the callers order the
 *  next command's prefixes by it, smallest first). A walk that didn't finish keeps a lower bound. At most
 *  `WALK_SIZES_MAX` prefixes; the oldest go first. */
export const walkSizes = new Map<string, number>();
const WALK_SIZES_MAX = 4_096;

/** Where a prefix stands in the command's order: the working folder's walk first (it gets the command's whole budget),
 *  and how many prefixes are left counting this one (one with no remembered size gets a fair share of what's left). */
export interface WalkHint { first?: boolean; remaining?: number; /** Walk only this many levels below the prefix (`expandPatternsChecked`'s `levels`). */ levels?: number }

/** Why a walk left part of its prefix unwalked (`WalkResult.short`): `entries` (its entry allowance, or node_modules' own, ran out), `depth` (a folder past the depth a walk goes:
 *  16 levels, 64 inside node_modules), `time` (the clock: a backstop only; on a disk that answers slowly it can bind before the entries do, and the result then says so). */
export type WalkShortfall = "entries" | "depth" | "time";

/** One prefix's walk. When it is not `complete`, `unwalked` names every folder under the prefix it did not enter (the prefix itself when it entered nothing), so a caller can
 *  fail closed on exactly the part the walk did not reach. */
export interface WalkResult {
  found: string[][];
  complete: boolean;
  visited: number;
  /** The folders the walk did not enter, at most `UNWALKED_MASKS_PER_WALK` of them (past it, the nearest common parents: `collapsed`). Absent when complete; empty when what the
   *  walk had not reached when it stopped held no folder. */
  unwalked?: string[];
  /** Why (`WalkShortfall`), each reason once. Absent when complete. */
  short?: WalkShortfall[];
  /** The folders among `unwalked` put in place of their unwalked children because there were too many to name one by one (each one hides what the walk did read inside it). */
  collapsed?: string[];
  /** How many entries were classified by an lstat each, apart from the entries walked (`UNWALKED_CLASSIFY_PER_WALK`, `UNWALKED_CLASSIFY_PER_COMMAND`). */
  classified?: number;
}

/** At most this many folders a walk did not enter are named (and masked) one by one; past it the nearest common parents are (`collapseUnwalked`). Each is one mount in the
 *  command's bubblewrap (two with `--remount-ro`), passed on its argument list. */
export const UNWALKED_MASKS_PER_WALK = 512;
/** At most this many such folders for all the walks of one command together (`linuxSandboxListsFor`): about 180 bytes of bubblewrap arguments each, so a command with
 *  many unfinished walks still starts. Past it, a walk's folders are put under their nearest common parents, at the least its own folder whole. */
export const UNWALKED_MASKS_PER_COMMAND = 1_024;
/** At most this many entries of the folders whose listing a walk did not finish are classified (a match, a folder, a file) by one lstat each, in one walk
 *  (`expandPatternsChecked`'s default) and in one command's walks together (`perCommandExpander`); past it such a folder is left unwalked whole. A prefix reached with the
 *  command's allowance spent is classified the same way, its own top level only, within `UNWALKED_FLOOR_PER_COMMAND` for all such prefixes. A folder with more names than a
 *  walk may still read and classify is never listed past that (`BwrapFs.list`'s `max`): it is left unwalked whole. */
export const UNWALKED_CLASSIFY_PER_WALK = 4_096;
export const UNWALKED_CLASSIFY_PER_COMMAND = 4_096;
export const UNWALKED_FLOOR_PER_COMMAND = 4_096;

/** An expander for one command: each prefix walked with its own limits (`expandPatternsChecked`) but never past what
 *  the command has left of `PATTERN_WALK_PER_COMMAND`. A prefix reached with nothing left is incomplete, so the roots it
 *  covers fail closed; its own top level is still listed and classified (within `UNWALKED_FLOOR_PER_COMMAND`, the clock not asked), so
 *  what is left unwalked is each folder in it, not the prefix whole. The working folder's walk, and a prefix whose remembered size fits what's left, may use all of
 *  it; a prefix of unknown size gets a fair share (what's left divided by the prefixes left, in entries and in time), so
 *  one giant folder early in the order can't starve the small ones after it: the giant is what drops. */
export function perCommandExpander(o: { fs?: BwrapFs; budget?: { maxVisited: number; maxMs: number }; now?: () => number; sizes?: Map<string, number>; /** Further folders no walk enters (a write root served from elsewhere, `servedWriteRoots`). */ extraStops?: ReadonlySet<string> } = {}): (prefix: string, regexes: readonly RegExp[], hint?: WalkHint) => WalkResult {
  const b = o.budget ?? walkBudgetForTest ?? PATTERN_WALK_PER_COMMAND;
  // The walk stops, read once for the whole command (the mount table, the host's stops), not once per prefix.
  let stops: ReadonlySet<string> | undefined;
  const now = o.now ?? Date.now;
  const sizes = o.sizes ?? walkSizes;
  // The clock starts at the first walk, not when the expander is made: what the caller does before walking (gathering
  // the patterns) is never taken out of the walk's own time (the probe saw a minute of it leave every prefix unwalked).
  let until: number | undefined;
  let left = b.maxVisited;
  let floorLeft = UNWALKED_FLOOR_PER_COMMAND;
  // The entries classified from the listings the walks did not finish (one lstat each), for the whole command, apart from the entries walked: a fair share of the walk
  // never pays for another prefix's classifying.
  let classifyLeft = UNWALKED_CLASSIFY_PER_COMMAND;
  return (prefix, regexes, hint = {}) => {
    until ??= now() + b.maxMs;
    const ms = until - now();
    stops ??= new Set([...((o.fs ?? realBwrapFs).mountStops?.() ?? []), ...(o.extraStops ?? [])]);
    if (left <= 0 || ms <= 0) {
      const why: WalkShortfall = left <= 0 ? "entries" : "time";
      if (floorLeft <= 0) return { found: regexes.map(() => []), complete: false, visited: 0, unwalked: [prefix], short: [why] };
      // The floor: the prefix's own top level, classified, nothing entered (no entry counted, the clock not asked).
      const r = expandPatternsChecked(prefix, regexes, { ...(o.fs ? { fs: o.fs } : {}), stops, now, maxVisited: 0, maxMs: Number.POSITIVE_INFINITY, maxClassify: floorLeft, ...(hint.levels !== undefined ? { levels: hint.levels } : {}) });
      floorLeft -= r.classified ?? 0;
      return { ...r, visited: 0, ...(r.complete ? {} : { short: [why] }) };
    }
    const known = sizes.get(prefix);
    const whole = hint.first === true || (known !== undefined && known <= left);
    const share = whole ? 1 : Math.max(1, hint.remaining ?? 1);
    const perPrefix = Math.min(200_000, Math.ceil(left / share));
    const r = expandPatternsChecked(prefix, regexes, { ...(o.fs ? { fs: o.fs } : {}), stops, now, maxVisited: perPrefix, maxSkippedVisited: perPrefix, maxMs: Math.min(10_000, ms / share), maxClassify: classifyLeft, ...(hint.levels !== undefined ? { levels: hint.levels } : {}) });
    left -= r.visited;
    classifyLeft -= r.classified ?? 0;
    sizes.delete(prefix);
    sizes.set(prefix, r.complete ? r.visited : Math.max(r.visited + 1, known ?? 0));
    while (sizes.size > WALK_SIZES_MAX) sizes.delete(sizes.keys().next().value!);
    return r;
  };
}

/** The folders under `prefix` a walk did not enter, at most `cap` of them: one inside another is dropped; then, while there are too many, the parents with the most unwalked
 *  children are put in their place, deepest first, and when no parent holds two, the deepest are lifted to their parents. Never above `prefix`. `collapsed`: the parents put in
 *  place (each hides what the walk did read inside it). */
export function collapseUnwalked(prefix: string, dirs: readonly string[], cap: number = UNWALKED_MASKS_PER_WALK): { unwalked: string[]; collapsed: string[] } {
  const depth = (p: string): number => p.split("/").length;
  let set = new Set(dirs);
  const collapsed = new Set<string>();
  /** Drops each folder that lies inside another one of the set. */
  const nest = (): void => {
    const keep = new Set<string>();
    for (const p of set) {
      let inside = false;
      for (let a = dirname(p); a.length >= prefix.length && a !== p; a = dirname(a)) {
        if (set.has(a)) { inside = true; break; }
        if (a === dirname(a)) break;
      }
      if (!inside) keep.add(p);
    }
    set = keep;
  };
  nest();
  while (set.size > cap && !set.has(prefix)) {
    const groups = new Map<string, number>();
    for (const p of set) { const parent = dirname(p); groups.set(parent, (groups.get(parent) ?? 0) + 1); }
    const dense = [...groups].filter(([, n]) => n > 1).sort((x, y) => depth(y[0]) - depth(x[0]) || y[1] - x[1] || (x[0] < y[0] ? -1 : 1));
    const lift = new Set<string>();
    if (dense.length > 0) {
      let size = set.size;
      for (const [parent, n] of dense) {
        if (size <= cap) break;
        lift.add(parent);
        size -= n - 1;
      }
    } else {
      let deepest = 0;
      for (const p of set) deepest = Math.max(deepest, depth(p));
      for (const p of set) if (depth(p) === deepest) lift.add(dirname(p));
    }
    const next = new Set<string>();
    for (const p of set) next.add(lift.has(dirname(p)) ? dirname(p) : p);
    for (const parent of lift) collapsed.add(parent);
    set = next;
    nest();
  }
  return { unwalked: [...set].sort(), collapsed: [...collapsed].filter((c) => set.has(c)).sort() };
}

/** `expandPatterns`, and whether its walk reached everything under `prefix` (`complete`). The walk goes level by level,
 *  each folder's names in order, so what it reaches is decided by the entries it may read (and the clock, a backstop only):
 *  when it stops, every folder it did not enter is named (`unwalked`), a folder whose listing it did not finish has the rest of its
 *  names classified from that listing (a match is found as any match, a folder is unwalked, a file needs nothing), and a folder past
 *  the depth a walk goes is unwalked while the walk goes on elsewhere. A caller fails closed on what it names (`linuxSandboxListsFor`
 *  leaves a root it covers out of the writable ones and masks those folders for reads). The skipped folders (`node_modules`) are walked
 *  too, for the patterns only and within a budget of their own (`maxSkippedVisited`; past it the rest of them is unwalked and the walk
 *  goes on elsewhere): a package installed from git keeps its `.git` there. */
export function expandPatternsChecked(prefix: string, regexes: readonly RegExp[], o: { fs?: BwrapFs; stops?: ReadonlySet<string>; maxVisited?: number; maxDepth?: number; skip?: ReadonlySet<string>; maxSkippedVisited?: number; maxSkippedDepth?: number; maxMs?: number; now?: () => number; levels?: number; maxClassify?: number; maxUnwalked?: number } = {}): WalkResult {
  const fs = o.fs ?? realBwrapFs;
  // 200,000 entries per prefix (a home's top folder, as MOSS hands them; most fit), with a time cap: a walk past either
  // fails closed. A host that checks a root before handing it (MOSS's `linuxHoldProblem`) uses the same numbers or
  // smaller, never larger.
  const maxVisited = o.maxVisited ?? 200_000, maxDepth = o.maxDepth ?? 16, skip = o.skip ?? new Set(["node_modules"]);
  const maxSkipped = o.maxSkippedVisited ?? 200_000;
  const maxMs = o.maxMs ?? 10_000;
  const now = o.now ?? Date.now;
  const started = now();
  const out: string[][] = regexes.map(() => []);
  let visited = 0;
  let skippedVisited = 0;
  // A host's live mount of another computer's files is never entered (`HOST_MOUNT_FSTYPE`, the host's `walkStops`);
  // checked by path before anything under it is read, so a stalled server never holds the walk. A mount point whose own
  // name would match a pattern is skipped before the match too: nothing of a mount is in the lists (its far end judges
  // every change there).
  const stops = o.stops ?? fs.mountStops?.() ?? new Set<string>();
  // Inside a skipped folder (node_modules) the depth is counted on its own, from that folder (pnpm's `.pnpm/<pkg>/
  // node_modules/<dep>` trees nest far past 16): a deep package tree never drops the project around it, and past this
  // limit the folder is unwalked as anywhere.
  const maxSkippedDepth = o.maxSkippedDepth ?? 64;
  // `levels`: the patterns' first matches lie at most this many levels below `prefix` (profile.ts `regexMatchDepth`, exact): a folder at that level is not
  // entered, and that cut is not an unfinished walk (nothing below it can be a first match).
  const levels = o.levels;
  const unwalked: string[] = [];
  const short = new Set<WalkShortfall>();
  let classifyLeft = o.maxClassify ?? UNWALKED_CLASSIFY_PER_WALK;
  let classified = 0;
  // The main allowance or the clock ran out: nothing more is read. node_modules' own allowance ran out: none of it more is read.
  let stopped = false;
  let skippedOut = false;
  const test = (p: string): boolean => {
    let matched = false;
    regexes.forEach((re, i) => {
      if (re.test(p)) {
        out[i]!.push(p);
        matched = true;
      }
    });
    return matched;
  };
  const deeper = (level: number): boolean => levels === undefined || level + 1 < levels;
  // The names of `dir` from `from` on, which the walk listed but did not reach: each tested (a match is found as any match), each folder among the rest unwalked, a file left as
  // it is (a path no pattern matches, under no match, holds nothing denied). Past the classify allowance, `dir` itself is unwalked whole.
  const rest = (dir: string, names: readonly string[], from: number, level: number): void => {
    const todo = names.slice(from).filter((name) => !stops.has(join(dir, name)));
    if (todo.length > classifyLeft) { unwalked.push(dir); return; }
    classifyLeft -= todo.length;
    classified += todo.length;
    for (const name of todo) {
      const p = join(dir, name);
      if (test(p)) continue;
      if (deeper(level) && fs.kind(p) === "dir") unwalked.push(p);
    }
  };
  type Item = { dir: string; depth: number; skippedDepth: number | undefined; level: number };
  // A walk that would START in a mount (a write root handed out inside one, or reached through a link into one): none.
  if (startsInWalkStop(prefix, stops)) return { found: out, complete: true, visited: 0 };
  const queue: Item[] = fs.kind(prefix) === "dir" ? [{ dir: prefix, depth: 0, skippedDepth: undefined, level: 0 }] : [];
  for (let head = 0; head < queue.length; head++) {
    const it = queue[head]!;
    const inSkipped = it.skippedDepth !== undefined;
    if (stopped || (inSkipped && skippedOut)) { unwalked.push(it.dir); continue; }
    if (inSkipped ? it.skippedDepth! > maxSkippedDepth : it.depth > maxDepth) { unwalked.push(it.dir); short.add("depth"); continue; }
    // The time cap at each folder read too (the review's nit): one slow read is never followed by a thousand more.
    if (now() - started > maxMs) { stopped = true; short.add("time"); unwalked.push(it.dir); continue; }
    // At most what this walk may still read here plus what it may still classify: a folder with more names than that could never be finished or classified, so it is
    // left unwalked whole and the walk stops (the names past that are never read, nor sorted).
    const cap = Math.max(0, inSkipped ? maxSkipped - skippedVisited : maxVisited - visited) + classifyLeft;
    const listed = fs.list(it.dir, cap);
    if (listed.length > cap) {
      if (inSkipped) { skippedOut = true; skippedVisited = maxSkipped; } else { stopped = true; visited = Math.max(visited, maxVisited); }
      short.add("entries");
      unwalked.push(it.dir);
      continue;
    }
    const names = listed.sort();
    // The clock after the listing too: a slow read of one folder is not followed by its names' reads.
    if (now() - started > maxMs) {
      stopped = true;
      short.add("time");
      rest(it.dir, names, 0, it.level);
      continue;
    }
    for (let i = 0; i < names.length; i++) {
      if (inSkipped ? ++skippedVisited > maxSkipped : ++visited > maxVisited) {
        if (inSkipped) skippedOut = true;
        else stopped = true;
        short.add("entries");
        rest(it.dir, names, i, it.level);
        break;
      }
      if (((visited + skippedVisited) & 1023) === 0 && now() - started > maxMs) {
        stopped = true;
        short.add("time");
        rest(it.dir, names, i, it.level);
        break;
      }
      const name = names[i]!;
      const p = join(it.dir, name);
      // A mount point is skipped before any match (nothing of a mount is in the lists, and a match would stat it).
      if (stops.has(p)) continue;
      // A matched folder isn't entered (the deny covers it).
      if (test(p)) continue;
      if (deeper(it.level) && fs.kind(p) === "dir") {
        if (inSkipped) queue.push({ dir: p, depth: it.depth, skippedDepth: it.skippedDepth! + 1, level: it.level + 1 });
        else if (skip.has(name)) queue.push({ dir: p, depth: it.depth, skippedDepth: 0, level: it.level + 1 });
        else queue.push({ dir: p, depth: it.depth + 1, skippedDepth: undefined, level: it.level + 1 });
      }
    }
  }
  const total = visited + skippedVisited;
  // Any limit met leaves the walk incomplete, even when what it had not reached held no folder (its names were classified): the write side's rule is unchanged (a root it
  // covers is not writable). The read side masks only `unwalked`, which may then be empty.
  if (short.size === 0) return { found: out, complete: true, visited: total };
  const c = collapseUnwalked(prefix, unwalked, o.maxUnwalked ?? UNWALKED_MASKS_PER_WALK);
  return { found: out, complete: false, visited: total, unwalked: c.unwalked, short: [...short], ...(c.collapsed.length > 0 ? { collapsed: c.collapsed } : {}), ...(classified > 0 ? { classified } : {}) };
}
