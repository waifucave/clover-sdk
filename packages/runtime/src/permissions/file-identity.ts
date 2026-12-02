// A file with several names (a hard link) is one file to the kernel and several paths to a rule. The permission evaluator's literal
// deny rules (`Edit(/home/u/.env)`) and its protected FILES (`.bashrc`, `package.json`, the lockfiles) are matched by NAME, so a
// hard link to one of them in the working folder (`ln ~/.bashrc ./x`) was an ordinary file to both. These helpers compare by
// device and inode. They answer only for a target that has more than one name (`nlink > 1`): an ordinary single-name file costs one
// `stat` and no cache read. The cache of the named files' identities is this module's own (2 s, per path), apart from the one in
// `sandbox/host-code-protection.ts`: the two answer different questions and expire on their own.
import { statSync } from "node:fs";

export interface FileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

const CACHE_MS = 2000;
const MAX_CACHE = 512;
const named = new Map<string, { at: number; id: FileIdentity | null }>();

function identityOfFile(path: string): { id: FileIdentity; nlink: bigint } | undefined {
  try {
    const st = statSync(path, { bigint: true });
    if (!st.isFile()) return undefined;
    return { id: { dev: st.dev, ino: st.ino }, nlink: st.nlink };
  } catch { return undefined; }
}

/** The target's identity when it is an existing regular file with more than one name; otherwise undefined (nothing to compare). */
export function multiNamedIdentity(path: string): FileIdentity | undefined {
  const found = identityOfFile(path);
  return found !== undefined && found.nlink > 1n ? found.id : undefined;
}

/** The identity of a named file (a deny rule's literal path, a protected file's place), cached for 2 s. Undefined: it does not exist or is not a regular file. */
export function namedFileIdentity(path: string, now: number = Date.now()): FileIdentity | undefined {
  const hit = named.get(path);
  if (hit !== undefined && now - hit.at < CACHE_MS) return hit.id ?? undefined;
  const found = identityOfFile(path);
  if (named.size >= MAX_CACHE) named.clear();
  named.set(path, { at: now, id: found?.id ?? null });
  return found?.id;
}

export function sameFile(a: FileIdentity, b: FileIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/** The first of `candidates` (existing named files) that is the very file `target` is, by device and inode; the target only counts when it has more than one name. */
export function firstSameFile(target: string, candidates: Iterable<string>): string | undefined {
  const mine = multiNamedIdentity(target);
  if (mine === undefined) return undefined;
  for (const c of candidates) {
    const id = namedFileIdentity(c);
    if (id !== undefined && sameFile(mine, id)) return c;
  }
  return undefined;
}

export function clearFileIdentityCache(): void { named.clear(); }
