// Linux: the empty folders a command's sandbox holds in the person's project, and putting away the ones a start made there.
//
// A mount needs a place to be mounted on, and the project is the person's own folder bound writable: bubblewrap can hold a protected folder that isn't there
// (`.vscode`, `.claude/agents`…) only once it exists, in the project itself. So a start makes the missing ones, and the command's end takes away what that start
// made and what is still empty.
//
// Taking one away must never touch another command's protection: `rmdir` of a folder that is a mount point in ANOTHER mount namespace succeeds and drops the mount
// there. So every command holds a CLAIM on each empty folder it holds, from before its mounts are drawn until its end: a shared kernel lock (`flock`) on the folder
// itself. It counts across threads, processes and homes, and the kernel lets go of it when the process dies.
//   * a start: opens the folder, takes the shared lock, THEN looks whether its path still names it. If not (an end took it away just then), the start is drawn anew.
//   * an end: lets go of its own claims, then takes the exclusive lock without waiting. Refused: a command holds the folder, so it stays (a note in the home's run
//     folder has a later end or start take it away). Got it: the folder goes when it is the very one made (device, inode), is empty, and is mounted nowhere.
// The look at the mounts is for a holder that has no claim: an older runtime, or a command just killed whose sandbox is still ending. Where the lock isn't to be had
// (no libc, a file system without it) nothing is taken away.
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, opendirSync, openSync, readdirSync, readFileSync, readlinkSync, rmdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { mountTablePoints } from "./linux-bwrap.ts";

/** A folder a start made, by its identity then. */
export interface MadeFolder { path: string; dev: number; ino: number }

const LOCK_SH = 1, LOCK_EX = 2, LOCK_NB = 4;
const LIBC = process.platform === "darwin" ? ["/usr/lib/libSystem.B.dylib"] : ["libc.so.6", "libc.musl-x86_64.so.1", "libc.musl-aarch64.so.1", "libc.so"];
let flock: ((fd: number, op: number) => number) | null | undefined;
/** Whether the lock was taken (never waited for). */
function lock(fd: number, op: number): boolean {
  if (flock === undefined) {
    flock = null;
    try {
      const { dlopen } = require("bun:ffi") as typeof import("bun:ffi");
      for (const name of LIBC) {
        try { flock = dlopen(name, { flock: { args: ["i32", "i32"], returns: "i32" } }).symbols.flock; break; } catch { /* the next name */ }
      }
    } catch { /* no ffi here */ }
  }
  return flock !== null && flock(fd, op | LOCK_NB) === 0;
}

/** The file systems (by device) that have no such lock: not waited for again. */
const lockless = new Set<number>();

const openFolder = (path: string): number => openSync(path, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
/** The folder at `path` (never a link), by its identity. */
export function folderId(path: string): { dev: number; ino: number } | undefined {
  try {
    const st = lstatSync(path);
    return st.isDirectory() ? { dev: st.dev, ino: st.ino } : undefined;
  } catch {
    return undefined;
  }
}
function isEmpty(path: string): boolean {
  const d = opendirSync(path, { bufferSize: 1 });
  try { return d.readSync() === null; } finally { d.closeSync(); }
}

/** At most this many claims in one command (each one descriptor held for its life). Any further empty folder is guarded by the look at the mounts alone. */
const CLAIMS_MAX = 64;

/** The claims of one command. */
export interface FolderClaims {
  /** False: a folder that was there is gone or another one now. The sandbox is drawn anew. */
  steady: boolean;
  release(): void;
}

/** Claims every empty folder of `paths`; one that isn't there, isn't a folder or holds something (which `rmdir` never takes) needs none. `expected`: the paths that
 *  were there a moment ago. */
export function claimFolders(paths: Iterable<string>, expected: ReadonlySet<string>): FolderClaims {
  const fds: number[] = [];
  const release = (): void => { for (const fd of fds.splice(0)) { try { closeSync(fd); } catch { /* closed */ } } };
  let steady = true;
  for (const path of new Set(paths)) {
    if (fds.length >= CLAIMS_MAX) break;
    let fd: number | undefined;
    try {
      if (folderId(path) === undefined) { if (expected.has(path) && !existsSync(path)) steady = false; continue; }
      if (!isEmpty(path)) continue;
      fd = openFolder(path);
      // An end that is just looking holds the exclusive lock for a moment; one that never comes free is a file system without this lock.
      const here = fstatSync(fd);
      let claimed = lock(fd, LOCK_SH);
      for (let i = 0; !claimed && !lockless.has(here.dev) && i < 5; i++) { Bun.sleepSync(2); claimed = lock(fd, LOCK_SH); }
      const now = folderId(path);
      if (now?.dev !== here.dev || now.ino !== here.ino) { steady = false; closeSync(fd); continue; }
      if (!claimed) { lockless.add(here.dev); closeSync(fd); continue; }
      fds.push(fd);
    } catch {
      if (fd !== undefined) closeSync(fd);
      if (expected.has(path) && !existsSync(path)) steady = false;
    }
  }
  return { steady, release };
}

/** Every mount point of the other mount namespaces this user's processes run in (Linux; empty elsewhere). */
function mountedElsewhere(): Set<string> {
  const out = new Set<string>();
  let pids: string[];
  try { pids = readdirSync("/proc").filter((n) => /^\d+$/.test(n)); } catch { return out; }
  const seen = new Set<string>();
  try { seen.add(readlinkSync("/proc/self/ns/mnt")); } catch { return out; }
  for (const pid of pids) {
    try {
      const ns = readlinkSync(`/proc/${pid}/ns/mnt`);
      if (seen.has(ns)) continue;
      const table = readFileSync(`/proc/${pid}/mountinfo`, "utf8");
      seen.add(ns); // only once its table was read: a process may end between the two
      for (const p of mountTablePoints(table)) out.add(p);
    } catch { /* another user's, or gone */ }
  }
  return out;
}

/** Takes away what is still the folder that was made, empty and held by no command, the deepest first. Returns the ones a command still holds. */
export function putAwayFolders(folders: readonly MadeFolder[]): MadeFolder[] {
  const held: MadeFolder[] = [];
  let mounted: Set<string> | undefined;
  for (const f of [...folders].sort((x, y) => y.path.split("/").length - x.path.split("/").length)) {
    let fd: number | undefined, parent: number | undefined;
    try {
      fd = openFolder(f.path);
      const st = fstatSync(fd);
      if (st.dev !== f.dev || st.ino !== f.ino) continue;
      if (!isEmpty(f.path)) {
        // Something is in it: the person's now, unless it is only a folder of ours that is still held.
        if (held.some((h) => h.path.startsWith(`${f.path}/`))) held.push(f);
        continue;
      }
      if (!lock(fd, LOCK_EX) || (mounted ??= mountedElsewhere()).has(f.path)) { held.push(f); continue; }
      // By its opened parent, so nothing above it that changed meanwhile leads to another folder.
      parent = openFolder(dirname(f.path));
      const via = `/proc/self/fd/${parent}`, at = join(existsSync(via) ? via : dirname(f.path), basename(f.path));
      const now = folderId(at);
      if (now?.dev === f.dev && now.ino === f.ino) rmdirSync(at);
    } catch { /* gone, a link now, or something was put in it: not ours to take */ } finally {
      for (const d of [fd, parent]) if (d !== undefined) closeSync(d);
    }
  }
  return held;
}
