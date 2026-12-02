// What the PERSON and the policy set on a session's sandbox that a host's per-command answer (`sandboxFor`) can narrow but never drop.
//
// A session's sandbox settings are a MERGE: the host's own `config.sandbox`, every settings file tier (user, project, local), the managed policy and the denies derived from permission rules. A `sandboxFor`
// answer is the host's alone, and the host's callback knows only the host's own settings. Taken whole (0.0.98 to 0.0.100) it REPLACED the merge for that command, so every deny the person or the policy
// set was gone for it. The session now keeps the part that did not come from the host as its FLOOR (read once, in the production wiring, from every non-host tier and the rule-derived paths), and each
// answer is merged with it here: the floor's denies are added to the answer's, and where both speak the stricter one wins.
//
// FIELD BY FIELD (`SandboxSettings`; the answer's means the host's per-command settings):
//   enabled                        floor `true` wins; an answer's `false` is refused before this (`perCommandFloorProblem`).
//   autoAllowBashIfSandboxed       a floor `false` wins (an answer can't make the shell ask less).
//   allowUnsandboxedCommands       forced `false` for a per-command run, whatever either side says.
//   excludedCommands               an answer that names any is refused before this; the floor's cannot be undone by it.
//   denyLaunchServices             a floor `true` wins.
//   hostFenced                     an answer's `true` is refused before this; never from a file.
//   filesystem.denyWrite/denyRead  UNION: the floor's entries stay beside the answer's; a deny is never removed.
//   filesystem.allowWrite          the answer's (host only; a file can't set one). A write deny always beats an allow inside it, in both sandboxes.
//   filesystem.allowRead           the answer's; it counts only inside a deny the HOST named in `allowReadWithin`.
//   filesystem.allowReadWithin     the answer's MINUS every entry that is also a floor deny (by canonical place): a deny the person set is theirs, so no allow counts inside it.
//   filesystem.allowWriteWithin    the same rule as `allowReadWithin`.
//   filesystem.allowGitConfig      a floor `false` wins.
//   filesystem.enforceWriteRootsInFileTools   a floor `true` wins.
//   filesystem.allowHardLinkWrites the answer's (host only).
//   network.deniedDomains          UNION. network.allowedDomains: when the floor names an allow list, the answer's is cut to it (none: the floor's); a floor's list can't be widened.
//   launcher, unixSocketRoots, unixSocketRootsAllowMovesIn   the answer's (host only; no file or policy can set them).
import { insideOrEqualAny, placeKey } from "./profile.ts";
import type { SandboxSettings } from "./profile.ts";

export const PERSON_FLOOR: unique symbol = Symbol.for("clover.sandbox.personFloor") as never;

export interface PersonFloor {
  denyRead: string[];
  denyWrite: string[];
  enabled?: true;
  autoAllowBashIfSandboxed?: false;
  denyLaunchServices?: true;
  allowGitConfig?: false;
  enforceWriteRootsInFileTools?: true;
  network?: { deniedDomains?: string[]; allowedDomains?: string[] };
}

type WithFloor = SandboxSettings & { [PERSON_FLOOR]?: PersonFloor };

/** The settings with `floor` attached (a hidden key a shallow copy keeps). An EMPTY floor is attached too: "the session has none" is a fact the runtime records, so a floor that is absent means it was lost, and a per-command answer is then refused (`perCommandSandbox`), never taken whole. */
export function attachPersonFloor<T extends SandboxSettings>(settings: T, floor: PersonFloor): T {
  return { ...settings, [PERSON_FLOOR]: floor };
}

export function personFloorOf(settings: SandboxSettings | undefined): PersonFloor | undefined {
  return (settings as WithFloor | undefined)?.[PERSON_FLOOR];
}

const union = (a: readonly string[] | undefined, b: readonly string[] | undefined): string[] => [...new Set([...(a ?? []), ...(b ?? [])])];

/** The answer merged with the session's floor. The result carries the floor too (a copy keeps it). */
export function mergeAnswerWithFloor<T extends SandboxSettings>(answer: T, floor: PersonFloor): T {
  const fold = process.platform === "darwin";
  const floorDenies = new Set([...floor.denyRead, ...floor.denyWrite].map((d) => placeKey(d, fold)));
  const notFloor = (list: readonly string[] | undefined): string[] | undefined => list === undefined ? undefined : list.filter((p) => !floorDenies.has(placeKey(p, fold)));
  const fs = answer.filesystem ?? {};
  const denyRead = union(fs.denyRead, floor.denyRead), denyWrite = union(fs.denyWrite, floor.denyWrite);
  const allowReadWithin = notFloor(fs.allowReadWithin);
  // A write `within` entry that is inside or equal to ANY floor deny (read or write) is dropped: a person's deny, or one inside it, is not the host's to re-open.
  const allowWriteWithin = (fs as { allowWriteWithin?: string[] }).allowWriteWithin?.filter((p) => !insideOrEqualAny(p, [...floor.denyWrite, ...floor.denyRead], fold));
  const filesystem = {
    ...fs,
    ...(denyRead.length > 0 ? { denyRead } : {}),
    ...(denyWrite.length > 0 ? { denyWrite } : {}),
    ...(allowReadWithin !== undefined ? { allowReadWithin } : {}),
    ...(allowWriteWithin !== undefined ? { allowWriteWithin } : {}),
    ...(floor.allowGitConfig === false ? { allowGitConfig: false } : {}),
    ...(floor.enforceWriteRootsInFileTools === true ? { enforceWriteRootsInFileTools: true } : {}),
  };
  let network = answer.network;
  if (floor.network !== undefined) {
    const denied = union(network?.deniedDomains, floor.network.deniedDomains);
    const floorAllowed = floor.network.allowedDomains;
    const allowed = floorAllowed === undefined ? network?.allowedDomains : network?.allowedDomains === undefined ? floorAllowed : network.allowedDomains.filter((d) => floorAllowed.includes(d));
    network = { ...(network ?? {}), ...(denied.length > 0 ? { deniedDomains: denied } : {}), ...(allowed !== undefined ? { allowedDomains: allowed } : {}) };
  }
  return {
    ...answer,
    filesystem,
    ...(network !== undefined ? { network } : {}),
    ...(floor.enabled === true ? { enabled: true } : {}),
    ...(floor.autoAllowBashIfSandboxed === false ? { autoAllowBashIfSandboxed: false } : {}),
    ...(floor.denyLaunchServices === true ? { denyLaunchServices: true } : {}),
    [PERSON_FLOOR]: floor,
  } as T;
}

// ONE TABLE for the fields. Every `SandboxSettings` and `SandboxFilesystemSettings` field is placed here (a new field fails the type check until it is), and the test compares the "floor" entries with what a settings
// file may keep (`tightenOnlySandbox`), so the floor and the file rule cannot drift apart. "floor": a file or policy may set it and an answer cannot drop it; "answer": the host's alone.
export type FieldPolicy = "floor" | "answer" | "refused";
export const SANDBOX_FIELD_POLICY: { [K in keyof SandboxSettings]-?: FieldPolicy } = {
  enabled: "floor", autoAllowBashIfSandboxed: "floor", excludedCommands: "refused", allowUnsandboxedCommands: "refused", filesystem: "floor", network: "floor",
  denyLaunchServices: "floor", hostFenced: "refused", launcher: "answer", unixSocketRoots: "answer", unixSocketRootsAllowMovesIn: "answer",
};
export const SANDBOX_FILESYSTEM_FIELD_POLICY: { [K in keyof NonNullable<SandboxSettings["filesystem"]>]-?: FieldPolicy } = {
  allowWrite: "answer", denyWrite: "floor", allowRead: "answer", allowReadWithin: "answer", allowWriteWithin: "answer", denyRead: "floor", allowGitConfig: "floor", enforceWriteRootsInFileTools: "floor", allowHardLinkWrites: "answer",
};
