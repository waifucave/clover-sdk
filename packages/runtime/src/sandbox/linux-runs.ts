import type { UnfinishedReadWalk, WriteNotReopenedCode } from "./profile.ts";
import { putAwayFolders, type FolderClaims, type MadeFolder } from "./folder-claims.ts";
// Linux (#74's review B1, check 2): the sandboxed runs alive in this realm, what each must check at its end, and the
// ends a run doesn't reach on its own.
//
// A run's protected paths the sandbox couldn't hold (`UnheldPath`) are checked when the command ends: what it made at
// one is moved aside (`quarantinePlanted`). A run that doesn't reach its end is covered twice over:
// * the realm's own sweep (`sweepLinuxRuns`): a SIGTERM or SIGINT to `winter` (main.ts) and an embedded session's
//   abort (embedded.ts) run it right after their process-group kill, synchronously, and leave the record for the next;
// * a record on disk (`<winter home>/sandbox-runs/<pid>-<n>.json`, 0600), written before the command starts and
//   removed at its end: a run whose process died without either (a crash, a SIGKILL) is finished by the next
//   sandboxed run on this computer (`recoverCrashedLinuxRuns`).
//
// A RECORD IS NOT TRUSTED (#74's review, check 3). The recovery runs unsandboxed, so it acts only on what it can
// recompute: `sandbox-runs/` and `quarantine/` are write-denied in every sandbox (`linuxSandboxListsFor`), a record
// that is a link, not the user's or not 0600 is skipped, the record's quarantine folder is ignored for the current
// one, and only entries that recompute as protected paths under the run's roots are acted on (`RecoveryCheck`). The
// quarantine folder must be a real folder (never a link), and nothing here ever deletes recursively.
// The protected folders made for a run before it started (`ensureProtectedFolders`) are put away at its end while they
// are still empty and no command holds them (`folder-claims.ts`); a write root that was made stays.
// A move aside happens only when the run is ALONE (`aloneNow`): a home (its quarantine folder) is
// there, no other run is live in this realm, and no record of another live process is; otherwise what would move is
// left where it is and said (`notMoved`: "another command still holds it").
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** An unheld protected path and its deepest ancestor that existed before the run (its anchor). */
export interface UnheldPath { path: string; anchor: string }

/** A held match that existed when the run started: its identity then (device, inode), its kind then, and its parent
 *  folder's identity. */
export interface HeldPath { path: string; dev: number; ino: number; kind: "file" | "dir" | "link" | "other"; parentDev: number; parentIno: number; target?: string }

/**
 * A held path as it is now, with its kind (a link's target too) and its parent's identity: what `swappedHeld` compares
 * at the end. No handle is kept on it (nothing a run holds open can starve the engine of descriptors), so an inode
 * NUMBER can be reused (ext4 hands a freed one straight to the next file): the identity is the number, the kind, and a
 * link's target. That is enough for what a command can do: a held FILE or FOLDER is mounted read-only onto itself, and
 * the folders above it are mount points, so the command can neither remove nor replace it (only the person can); a held
 * LINK has no mount, so `rm` then a new entry at its path is the command's own swap, and a new entry with the same
 * number differs in kind (a file, a folder) or, as another link, in its target. A link with the same number and the
 * same target points where the old one did: nothing changed.
 */
export function heldPathOf(path: string): HeldPath | undefined {
  try {
    const st = lstatSync(path);
    const parent = lstatSync(dirname(path));
    const kind = st.isSymbolicLink() ? "link" : st.isFile() ? "file" : st.isDirectory() ? "dir" : "other";
    let target: string | undefined;
    if (kind === "link") { try { target = readlinkSync(path); } catch { target = undefined; } }
    return { path, dev: st.dev, ino: st.ino, kind, parentDev: parent.dev, parentIno: parent.ino, ...(target !== undefined ? { target } : {}) };
  } catch {
    return undefined;
  }
}

/**
 * The held paths swapped during the command: an entry at a held path that is another entry than at the start is moved
 * aside, but for ONE case: the entry at the start was a regular FILE, and its parent is the same folder. That is a
 * person's own change made while a command ran (an editor's atomic save of `.envrc` or `.mcp.json`, `git config`
 * rewriting `.git/config`), never the command's, which can't make it: a held regular file is bound read-only onto
 * itself (linux-bwrap.ts `buildBwrapPlan`: `a.push("--ro-bind", d, d)` for each existing deny path whose kind is a file
 * or a folder), so a rename over it or an unlink of it fails with EBUSY, and the folders between a root and it are mount
 * points (the ancestor-rename fence). A held LINK gets no mount (its kind is neither), so the command can replace it
 * (`rm ~/.zshrc; echo … > ~/.zshrc` with a stow link there): a link at the start is never spared, nor is a folder, nor
 * anything under a new parent (the rename). Each one moved comes back as an unheld path anchored at its parent, so
 * `quarantinePlanted` moves it aside (its parent's identity checked as for any plant). A held path that is gone now has
 * nothing to move.
 */
export function swappedHeld(held: readonly HeldPath[], gone?: string[]): UnheldPath[] {
  const out: UnheldPath[] = [];
  for (const h of held) {
    const now = heldPathOf(h.path);
    // The same entry: its device, inode number and kind, and a link's target (`heldPathOf`). One that is gone now was
    // held for the command and is not there at its end: said (`gone`), nothing to move.
    if (now === undefined) { gone?.push(h.path); continue; }
    // A link whose target couldn't be read (at the start or now) can't be told apart: moved aside (fails closed).
    const unsure = h.kind === "link" && (h.target === undefined || now.target === undefined);
    if (!unsure && now.dev === h.dev && now.ino === h.ino && now.kind === h.kind && now.target === h.target) continue;
    const sameParent = now.parentDev === h.parentDev && now.parentIno === h.parentIno;
    if (h.kind === "file" && sameParent) continue;
    out.push({ path: h.path, anchor: dirname(h.path) });
  }
  return out;
}

/** A write root left out of a command's sandbox (Linux): `missing`, not there and the runtime couldn't make it (a parent it can't write, a link on the way);
 *  `appeared`, not there when the lists were drawn and there at the make without this spawn having made it; `not-a-folder`, a file or a link in its place. */
/** `too-many-mounts`: left out so the command's sandbox fits its limit (Linux: bubblewrap's arguments, `BWRAP_MAX_ARGS`; macOS: the profile's path filters, `SEATBELT_PATH_FILTERS_BUDGET`), the roots with the most first. */
export interface WriteRootLeftOut { path: string; reason: "missing" | "appeared" | "not-a-folder" | "too-many-mounts" }
/** A write root a write deny at or above it keeps read-only (`deny`: the deepest such deny, the runtime's own home floor or the host's), with nothing re-opening it. */
export interface WriteRootReadOnly { path: string; deny: string }

/** What a run's end couldn't do, said as data and in plain lines outside the command's own output (`protectedPathsNote`). */
export interface RunReport {
  /** A path that should have been moved aside and wasn't, and why (left where it is: never deleted). */
  notMoved: { path: string; why: string }[];
  /** The paths held for the command (a protected file or folder bound read-only) that were not there at its end. */
  heldGone?: string[];
  /** A swept root the end-of-run sweep couldn't read through, and why: a new match there may have stayed. */
  unswept: { root: string; why: string }[];
  /** The write roots this command's sandbox didn't hold writable (their walk couldn't finish). */
  notWritable?: string[];
  /** `allowWriteWithin`: the write roots named inside a plain deny that were not re-opened, each with why (both OSes). */
  writeNotReopened?: { path: string; reason: string; code: WriteNotReopenedCode }[];
  /** Linux: the caller's read deny patterns walked under the writable roots only (`linuxSandboxListsFor`): one anchored at `/` (`/**` + `/.env`), an unbounded one whose
   *  own folder holds a writable root (`~/**` + `/.env`), and an entry paired with `/` or with a folder that holds a writable root (`RunCommandResult`'s field says more). */
  denyPatternsNotWalkedEverywhere?: string[];
  /** The write roots left out of this command's sandbox (`RunCommandResult.writeRootsLeftOut`). */
  writeRootsLeftOut?: WriteRootLeftOut[];
  /** The write roots bound but read-only to the command, each with the write deny that covers it (`RunCommandResult.writeRootsReadOnly`). */
  writeRootsReadOnly?: WriteRootReadOnly[];
  /** The write roots that named a stop but were not served (`RunCommandResult.servedRootsRefused`). */
  servedRootsRefused?: { root: string; stop: string; why: "stop-is-a-link" | "stop-through-a-link" | "stop-not-empty" | "stop-not-a-folder" | "stop-is-another-mount" | "stop-holds-a-home" | "real-path-outside-the-stop" }[];
  /** The caller's own denies inside a served root, not applied there (`RunCommandResult.deniesInServedRoots`). */
  deniesInServedRoots?: { read: string[]; write: string[] };
  /** The folders masked whole for reads because a read pattern's walk there could not finish (`RunCommandResult.unfinishedReadWalks`). */
  unfinishedReadWalks?: UnfinishedReadWalk[];
  /** How the allowed paths were bound (`LinuxAllowBindMode`), when any was. */
  allowReadBind?: "descriptor" | "path-recheck";
  /** How the write roots were bound (`RunCommandResult.writeRootBind`). */
  writeRootBind?: "descriptor" | "path-recheck" | "mixed";
  /** The allowed paths left out of the shell's mounts in `path-recheck` (their parent writable to the command). */
  allowReadLeftOut?: string[];
  /** Run once after the end's moves (the sweep puts back the modes of the folders it opened). Not data. */
  afterMoves?: () => void;
}

export function lexists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function realDir(p: string): boolean {
  try {
    const st = lstatSync(p);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/** The deepest ancestor of `path` that exists now (by `lstat`, links not followed). */
export function anchorOf(path: string): string {
  let a = dirname(path);
  while (a !== dirname(a) && !lexists(a)) a = dirname(a);
  return a;
}

/** The quarantine folder, made if missing, when it (and the folder holding it) is a real folder and never a link. */
function quarantineFolder(quarantineRoot: string | undefined): string | undefined {
  if (quarantineRoot === undefined) return undefined;
  try {
    mkdirSync(quarantineRoot, { recursive: true, mode: 0o700 });
  } catch { /* checked below */ }
  return realDir(quarantineRoot) && realDir(dirname(quarantineRoot)) ? quarantineRoot : undefined;
}

/**
 * Moves aside whatever the command made at an unheld protected path (lane C's `quarantinePlanted`). It walks from the
 * path's anchor down, never through a link: the first link it meets (one the command made) is what moves, else the
 * path itself. It goes into the home's `quarantine/` folder when that is a real folder and the caller is alone
 * (`alone`); otherwise it stays where it is and is reported (`kept`, `notMoved`, with why). Nothing is ever deleted.
 */
/** `renameat(parentfd, name, …)` as Node can say it on Linux: the parent opened as a folder (`O_DIRECTORY |
 *  O_NOFOLLOW`), its identity (device, inode) checked against `walked`, the identity the walk recorded for it, and the
 *  move made through `/proc/self/fd/<fd>/<name>`, which names the entry in that opened folder whatever its path has
 *  become. `O_NOFOLLOW` covers only the last component; Node has no `openat` to open the path one component at a time,
 *  so a folder higher up swapped for a link between the walk and the open would reach some other folder. That other
 *  folder has another identity, so nothing moves: the window is closed by the identity check, not by the open. A
 *  parent swapped for another folder moves nothing for the same reason. Elsewhere (no `/proc`): the move by path, after
 *  the same check. */
export function renameFromParent(parentReal: string, walked: { dev: number; ino: number }, name: string, to: string): void {
  if (name === "" || name === "." || name === ".." || name.includes("/")) throw new Error(`not one name: ${name}`);
  const fd = openSync(parentReal, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
  try {
    const got = fstatSync(fd);
    if (!got.isDirectory() || got.dev !== walked.dev || got.ino !== walked.ino) throw new Error(`${parentReal} isn't the folder the walk found`);
    const viaFd = `/proc/self/fd/${fd}`;
    renameSync(existsSync(viaFd) ? join(viaFd, name) : join(parentReal, name), to);
  } finally {
    closeSync(fd);
  }
}

/** A quarantined entry's name: its path with `_` for `/` and a random tail, cut (keeping the tail) so it stays a valid
 *  name (255 bytes) however deep the path was. */
export function quarantineName(target: string): string {
  const tail = `.quarantined-${Math.random().toString(16).slice(2, 10)}`;
  let base = target.split("/").filter(Boolean).join("_");
  while (Buffer.byteLength(base + tail) > 240) base = base.slice(Math.max(1, Math.floor(base.length / 8)));
  return base + tail;
}

export function quarantinePlanted(unheld: readonly UnheldPath[], quarantineRoot: string | undefined, o: { kept?: string[]; notMoved?: { path: string; why: string }[]; alone?: boolean } = {}): string[] {
  const planted: string[] = [];
  const folder = quarantineFolder(quarantineRoot);
  for (const { path, anchor } of unheld) {
    const rest = path.slice(anchor.length).split("/").filter(Boolean);
    let at = anchor;
    let target: string | undefined;
    // The parent's identity as the walk found it (device, inode): the move compares the folder it opens against this,
    // never against a look taken just before the open.
    let parentId: { dev: number; ino: number } | undefined;
    try { const a = lstatSync(anchor); if (a.isDirectory() && !a.isSymbolicLink()) parentId = { dev: a.dev, ino: a.ino }; } catch { /* below */ }
    for (const [i, part] of rest.entries()) {
      at = join(at, part);
      let st;
      try {
        st = lstatSync(at);
      } catch {
        break; // still missing
      }
      if (st.isSymbolicLink() || i === rest.length - 1) {
        target = at;
        break;
      }
      parentId = st.isDirectory() ? { dev: st.dev, ino: st.ino } : undefined;
    }
    if (target === undefined || planted.includes(target)) continue;
    // 0.0.77: the folder above the target as the walk found it (no link from the anchor down). A command still
    // running (a leftover child) could swap a folder for a link after the walk: the move checks it again first,
    // and the folder it opens against the walk's identity. Nothing is ever deleted: what can't be moved stays.
    let parentReal: string;
    try {
      parentReal = realpathSync(dirname(target));
    } catch {
      continue;
    }
    const parentStill = (): boolean => {
      try {
        return realpathSync(dirname(target!)) === parentReal;
      } catch {
        return false;
      }
    };
    let gone = false;
    let why = folder === undefined ? "there is no quarantine folder to move it to" : "it couldn't be moved";
    // Only a caller alone (`alone`) moves anything.
    const held = o.alone === false;
    if (folder !== undefined && held) why = "another command still holds it";
    if (folder !== undefined && !held && !parentStill()) why = "the folder holding it changed while it was checked";
    if (folder !== undefined && !held && parentStill() && parentId !== undefined) {
      try {
        renameFromParent(parentReal, parentId, basename(target), join(folder, quarantineName(target)));
        gone = true;
      } catch (err) { why = `it couldn't be moved (${(err as NodeJS.ErrnoException).code ?? "error"})`; }
    }
    if (!gone) {
      // Never deleted, wherever it came from (a literal path missing at the start, a swap, a sweep's find, a recovery:
      // any of them may be the person's own): it stays where it is, and the reason is said.
      o.kept?.push(target);
      o.notMoved?.push({ path: target, why });
      continue;
    }
    planted.push(target);
  }
  return planted;
}

/** What a run's protected paths are computed from: its own roots (the homes and the brand are the recovering run's). */
export interface LinuxRunRoots {
  cwd: string;
  writableRoots: string[];
  allowGitConfigWrites?: boolean;
}

/** One live run. */
export interface LinuxRun {
  unheld: UnheldPath[];
  /** The held matches inside the write roots, by their identity at the start (`swappedHeld` at the end). */
  held?: HeldPath[];
  /** The matches the command made itself, found by sweeping the roots the caller named at the end (in memory, never
   *  recorded); it says in `report.unswept` what it couldn't read through. */
  rescan?: () => UnheldPath[];
  /** Where the end says what it couldn't do (in memory, never recorded). */
  report?: RunReport;
  quarantineRoot: string | undefined;
  /** The folders made for it before it started, top first. */
  made: string[];
  /** Of those, the protected ones in the write roots (and the levels above them there): put away at its end while still empty (`folder-claims.ts`). A write root
   *  that was made stays. */
  folders?: MadeFolder[];
  /** Its claims on the empty folders it holds, let go at its end (in memory, never recorded). */
  claims?: FolderClaims;
  /** What another run's note of folders is checked against (in memory, never recorded). */
  check?: (roots: LinuxRunRoots) => RecoveryCheck | undefined;
  /** Its roots, so a recovery can recompute its protected paths. */
  roots?: LinuxRunRoots;
}

/** What a recovery may act on for a record's roots: the protected paths (deny and folder literals) and the roots. */
export interface RecoveryCheck {
  protectedPaths: ReadonlySet<string>;
  folders: ReadonlySet<string>;
  roots: readonly string[];
}

const live = new Map<number, LinuxRun & { record?: string }>();
let nextRun = 0;

function runsDirOf(quarantineRoot: string | undefined): string | undefined {
  return quarantineRoot === undefined ? undefined : join(dirname(quarantineRoot), "sandbox-runs");
}

/** A process's start time (Linux: `/proc/<pid>/stat`'s field 22), so a reused pid isn't the record's process. */
function startTimeOf(pid: number): string | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch {
    return undefined;
  }
}
const ownStart = startTimeOf(process.pid);

function pidAlive(pid: number, start?: string): boolean {
  try {
    process.kill(pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  if (start === undefined) return true;
  const now = startTimeOf(pid);
  return now === undefined || now === start;
}

/** A record file as the user's own 0600 file, never a link; its parsed contents, or undefined. */
function readRecord(path: string): (LinuxRun & { pid?: number; start?: string }) | undefined {
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.isSymbolicLink()) return undefined;
    if (process.getuid !== undefined && st.uid !== process.getuid()) return undefined;
    if ((st.mode & 0o777) !== 0o600) return undefined;
    const run = JSON.parse(readFileSync(path, "utf8")) as LinuxRun & { pid?: number; start?: string };
    return run !== null && typeof run === "object" ? run : undefined;
  } catch {
    return undefined;
  }
}

/** Other runs' records whose process is alive (this realm's own excluded). */
function otherLiveRecords(dir: string | undefined, own: ReadonlySet<string>): number {
  if (dir === undefined) return 0;
  let n = 0;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of names) {
    const path = join(dir, name);
    if (own.has(path)) continue;
    const pid = Number(name.split("-")[0]);
    const start = readRecord(path)?.start;
    if (Number.isSafeInteger(pid) && pidAlive(pid, typeof start === "string" ? start : undefined)) n++;
  }
  return n;
}

/** Whether a run ending now may move anything aside: a home's quarantine folder is there, no other run is live in this realm (this Worker or process),
 *  and no other live process has a record (`own`: this realm's records, the ending run's included). */
function aloneNow(quarantineRoot: string | undefined, own: ReadonlySet<string>): boolean {
  return quarantineRoot !== undefined && live.size === 0 && otherLiveRecords(runsDirOf(quarantineRoot), own) === 0;
}

/** Registers a run before its command starts (and writes its record); the returned end runs at the command's end. */
export function beginLinuxRun(run: LinuxRun): () => string[] {
  const id = nextRun++;
  const dir = runsDirOf(run.quarantineRoot);
  let record: string | undefined;
  if (dir !== undefined) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (!realDir(dir)) throw new Error("not a real folder");
      record = join(dir, `${process.pid}-${id}-${Math.random().toString(16).slice(2, 10)}.json`);
      // The held identities stay in memory: a recovery recomputes only what the lists name and trusts no record's
      // identities (a crashed run's swapped entry is the known gap the mounts still cover).
      const { held: _held, rescan: _rescan, report: _report, claims: _claims, check: _check, ...recorded } = run;
      writeFileSync(record, JSON.stringify({ ...recorded, pid: process.pid, ...(ownStart !== undefined ? { start: ownStart } : {}) }), { mode: 0o600, flag: "wx" });
    } catch {
      record = undefined;
    }
  }
  live.set(id, { ...run, ...(record !== undefined ? { record } : {}) });
  let ended = false;
  return () => {
    if (ended) return [];
    ended = true;
    const entry = live.get(id);
    live.delete(id);
    if (entry === undefined) return []; // swept already
    return finishRun(entry);
  };
}

function finishRun(entry: LinuxRun & { record?: string }, keepRecord = false): string[] {
  let made: UnheldPath[] = [];
  try { made = entry.rescan?.() ?? []; } catch (err) {
    // Never swallowed: a sweep that threw checked nothing, and says so.
    entry.report?.unswept.push({ root: "(the sweep)", why: `it failed: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}` });
  }
  // The literal paths missing at the start, what was swapped, and what was made new: moved aside, never deleted when
  // they can't be (any may be the person's own), each failure said.
  const own = new Set([...live.values(), entry].flatMap((r) => (r.record !== undefined ? [r.record] : [])));
  const alone = aloneNow(entry.quarantineRoot, own);
  const notMoved = { ...(entry.report ? { notMoved: entry.report.notMoved } : {}), alone };
  const quarantined = quarantinePlanted(entry.unheld, entry.quarantineRoot, notMoved);
  const gone: string[] = [];
  const swapped = swappedHeld(entry.held ?? [], gone);
  if (gone.length > 0 && entry.report !== undefined) entry.report.heldGone = gone;
  const more = quarantinePlanted([...swapped, ...made].filter((u) => !quarantined.includes(u.path)), entry.quarantineRoot, notMoved);
  quarantined.push(...more);
  // The sweep's opened folders get their old modes back, now that the moves out of them are done.
  try { entry.report?.afterMoves?.(); } catch { /* a folder gone meanwhile */ }
  entry.claims?.release();
  putAwayOrNote(entry.folders ?? [], entry.quarantineRoot, entry.roots);
  if (entry.check !== undefined) putAwayNoted(entry.quarantineRoot, entry.check);
  if (keepRecord) return quarantined;
  if (entry.record !== undefined) rmSync(entry.record, { force: true });
  return quarantined;
}

/** A note of folders another command still held at the end of the one that made them: `<winter home>/sandbox-runs/folders-<pid>-<n>.json`. Its name says no process's
 *  number first, so it never counts as a live run (`otherLiveRecords`). */
const FOLDERS_NOTE = "folders-";

/** Puts the folders a start made away; what a command still holds is noted in the home, for a later end or start. Without a home it stays. */
export function putAwayOrNote(folders: readonly MadeFolder[], quarantineRoot: string | undefined, roots: LinuxRunRoots | undefined): void {
  const held = folders.length === 0 ? [] : putAwayFolders(folders);
  const dir = runsDirOf(quarantineRoot);
  if (held.length === 0 || dir === undefined || roots === undefined) return;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!realDir(dir)) return;
    const note = join(dir, `${FOLDERS_NOTE}${process.pid}-${Math.random().toString(16).slice(2, 10)}.json`);
    writeFileSync(note, JSON.stringify({ folders: held, roots }), { mode: 0o600, flag: "wx" });
    // The holder may have ended between the look and the note, and read no note then.
    if (putAwayFolders(held).length === 0) rmSync(note, { force: true });
  } catch { /* they stay, empty */ }
}

/** The folders a record names that its roots' protected folders are, or lie in; never a root itself. */
function foldersOf(run: { folders?: unknown }, facts: RecoveryCheck): MadeFolder[] {
  return (Array.isArray(run.folders) ? run.folders : []).filter((f): f is MadeFolder =>
    f !== null && typeof f === "object" && typeof f.path === "string" && typeof f.dev === "number" && typeof f.ino === "number"
    && !facts.roots.includes(f.path) && facts.roots.some((r) => within(f.path, r)) && [...facts.folders].some((x) => within(x, f.path)));
}

/** The facts of a record's roots, recomputed; nothing of the record is taken as it is. */
function factsOf(run: { roots?: LinuxRunRoots }, check: (roots: LinuxRunRoots) => RecoveryCheck | undefined): RecoveryCheck | undefined {
  const roots = run.roots;
  const ok = roots !== undefined && roots !== null && typeof roots.cwd === "string" && roots.cwd.startsWith("/") && Array.isArray(roots.writableRoots) && roots.writableRoots.every((r) => typeof r === "string" && r.startsWith("/"));
  return ok ? check({ cwd: roots.cwd, writableRoots: [...roots.writableRoots], ...(roots.allowGitConfigWrites === true ? { allowGitConfigWrites: true } : {}) }) : undefined;
}

/** Puts away what the notes in this home name; a note goes once no command holds any of it. */
function putAwayNoted(quarantineRoot: string | undefined, check: (roots: LinuxRunRoots) => RecoveryCheck | undefined): void {
  const dir = runsDirOf(quarantineRoot);
  let names: string[];
  try { names = dir === undefined || !realDir(dir) ? [] : readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (!name.startsWith(FOLDERS_NOTE) || !name.endsWith(".json")) continue;
    const path = join(dir!, name), run = readRecord(path);
    if (run === undefined) continue;
    const facts = factsOf(run, check);
    if (facts === undefined || putAwayFolders(foldersOf(run, facts)).length === 0) rmSync(path, { force: true });
  }
}

/** The realm's sweep (a SIGTERM, SIGINT or an embedded abort): every live run's plants moved aside now,
 *  synchronously. The records stay: a command still dying after the sweep is checked again by the next start. */
export function sweepLinuxRuns(): string[] {
  const out: string[] = [];
  for (const [id, entry] of [...live]) {
    live.delete(id);
    try {
      out.push(...finishRun(entry, true));
    } catch { /* a sweep never throws */ }
  }
  return out;
}

const rejectedSaid = new Set<string>();
function rejectRecord(dir: string, name: string, log: ((line: string) => void) | undefined): void {
  const rejected = join(dir, "rejected");
  try {
    mkdirSync(rejected, { recursive: true, mode: 0o700 });
    if (!realDir(rejected)) throw new Error("not a real folder");
    renameSync(join(dir, name), join(rejected, `${name}.${Math.random().toString(16).slice(2, 10)}`));
    log?.(`sandbox: a run record that isn't this user's own 0600 file was set aside, unread: ${name}`);
  } catch {
    if (rejectedSaid.has(name)) return;
    rejectedSaid.add(name);
    log?.(`sandbox: a run record that isn't this user's own 0600 file is skipped, unread: ${name}`);
  }
}

const within = (p: string, root: string): boolean => p === root || p.startsWith(root.endsWith("/") ? root : `${root}/`);

/**
 * Finishes the runs whose process died without reaching their end (their record is still on disk), trusting nothing
 * the record says: `check(roots)` recomputes the run's protected paths from its roots, and only an unheld entry that
 * is one of them, anchored at or under a root, or a made folder that is one of them or on the way to one, is acted on.
 * The quarantine folder is always `quarantineRoot` (the current one).
 */
export function recoverCrashedLinuxRuns(quarantineRoot: string | undefined, check: (roots: LinuxRunRoots) => RecoveryCheck | undefined, log?: (line: string) => void): string[] {
  const dir = runsDirOf(quarantineRoot);
  if (dir === undefined || !realDir(dir)) return [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: string[] = [];
  putAwayNoted(quarantineRoot, check);
  // A crashed run's entries move only when nothing else is live (this realm's runs, another live process's record).
  const alone = live.size === 0 && otherLiveRecords(dir, new Set()) === 0;
  for (const name of names) {
    if (!name.endsWith(".json") || name.startsWith(FOLDERS_NOTE)) continue; // `rejected/`; the notes: above
    const path = join(dir, name);
    const pid = Number(name.split("-")[0]);
    const run = readRecord(path);
    if (run === undefined) {
      // A link, not the user's, not 0600, or unreadable: never acted on, and moved aside once into `rejected/` (the
      // link itself, never what it points at) so no later start reads it again; when it can't be moved, said once.
      rejectRecord(dir, name, log);
      continue;
    }
    if (!Number.isSafeInteger(pid) || pidAlive(pid, typeof run.start === "string" ? run.start : undefined)) continue;
    const facts = factsOf(run, check);
    // The folders made for it go whoever else is live: a folder a command holds is claimed, and is noted then.
    const held = facts === undefined ? [] : putAwayFolders(foldersOf(run, facts));
    // Another run is live: the crashed run's record waits for a start that is alone, and that is said.
    if (!alone) { log?.(`sandbox: a crashed run's protected paths are checked by a later start (another command is live): ${name}`); continue; }
    if (facts !== undefined) {
      const unheld = (Array.isArray(run.unheld) ? run.unheld : []).filter((u): u is UnheldPath =>
        u !== null && typeof u === "object" && typeof u.path === "string" && typeof u.anchor === "string"
        && facts.protectedPaths.has(u.path) && u.anchor !== u.path && within(u.path, u.anchor)
        && facts.roots.some((r) => within(u.anchor, r)));
      const kept: string[] = [];
      out.push(...quarantinePlanted(unheld, quarantineRoot, { kept }));
      if (kept.length > 0) log?.(`sandbox: a crashed run's protected paths stay where they are (the quarantine folder can't be used): ${kept.join(", ")}`);
    }
    if (held.length > 0) putAwayOrNote(held, quarantineRoot, run.roots);
    rmSync(path, { force: true });
  }
  return out;
}

/** Test seam: forgets the live runs. */
export function resetLinuxRunsForTest(): void {
  live.clear();
}
