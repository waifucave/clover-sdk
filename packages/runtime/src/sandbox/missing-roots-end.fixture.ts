// One side of `missing-roots.test.ts`'s rows on two commands that share a write root or a project: run as a process (the arguments, one JSON string) or as a
// Worker (the same object posted to it), each with its own module graph. Side A runs `plant` (if any), says it is up and holds its command until `A-go`. Side B
// starts once A is up (unless `alone`), may stop in its start (`hold`: right after the make until `A-ended`, or once the plan is drawn until `removed`), says it
// is up, holds its command until `B-go`, then writes into the root, tries a new name in `probe` and writes `file`. Says one JSON object: the exit, the roots left
// out, what its end moved aside, left (and why) or found gone, which of its writes worked, or the error.
import { isMainThread } from "node:worker_threads";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { forceAllowBindModeForTest } from "./linux-bwrap.ts";
import { runCommand, setHeldFromDeniesOnlyForTest, setLinuxSpawnStepForTest } from "./spawn.ts";

export interface EndSide {
  side: "A" | "B"; cwd: string; root: string; barrier: string; forced?: string; winterHome?: string;
  /** B: stop in the start until the test says (`made`: after the make, until `A-ended`; `planned`: once the plan is drawn, until `removed`). */
  hold?: "made" | "planned";
  /** B: start without waiting for A. */
  alone?: boolean;
  /** A: a file it writes before it says it is up. */
  plant?: string;
  /** B: a folder it tries to make (`mkdir -p`). */
  probe?: string;
  /** B: a file it tries to write. */
  file?: string;
  /** The mutation check: held identities taken only from the write denies that are there (`setHeldFromDeniesOnlyForTest`). */
  heldFromDeniesOnly?: boolean;
}
export interface EndSaid { exit?: number | null; leftOut?: unknown[]; wrote?: boolean; probed?: boolean; filed?: boolean; quarantined?: string[]; notMoved?: { path: string; why: string }[]; heldGone?: string[]; error?: string }

const waitFor = (path: string): void => {
  const until = Date.now() + 30_000;
  while (!existsSync(path) && Date.now() < until) Bun.sleepSync(5);
};

async function side(a: EndSide): Promise<EndSaid> {
  if (a.forced === "path-recheck" || a.forced === "descriptor") forceAllowBindModeForTest(a.forced);
  setHeldFromDeniesOnlyForTest(a.heldFromDeniesOnly === true);
  const mark = (name: string): void => writeFileSync(join(a.barrier, name), "");
  const q = (p: string): string => `'${p.replace(/'/g, "'\\''")}'`;
  const hold = (name: string): string => `while [ ! -e ${q(join(a.barrier, name))} ]; do sleep 0.05; done`;
  let command: string;
  if (a.side === "A") command = `${a.plant !== undefined ? `echo '{}' > ${q(a.plant)}; ` : ""}echo UP; ${hold("A-go")}; echo end`;
  else {
    if (a.alone !== true) waitFor(join(a.barrier, "A-up"));
    if (a.hold === "made") setLinuxSpawnStepForTest((step) => { if (step === "made") { mark("B-made"); waitFor(join(a.barrier, "A-ended")); } });
    if (a.hold === "planned") setLinuxSpawnStepForTest((step) => { if (step === "planned") { mark("B-planned"); waitFor(join(a.barrier, "removed")); } });
    command = [
      `echo UP; ${hold("B-go")}`,
      `echo B > ${q(join(a.root, "B"))} && echo WROTE`,
      ...(a.probe !== undefined ? [`mkdir -p ${q(a.probe)} 2>/dev/null && echo PROBED`] : []),
      ...(a.file !== undefined ? [`echo changed > ${q(a.file)} 2>/dev/null && echo FILED`] : []),
      "echo end",
    ].join("; ");
  }
  let out = "";
  try {
    const res = await runCommand({ command, cwd: a.cwd, env: { ...process.env, TMPDIR: a.cwd }, timeoutMs: 60_000, settings: {}, writableRoots: [a.cwd, a.root],
      ...(a.winterHome !== undefined ? { winterHome: a.winterHome } : {}),
      onStdout: (c: Buffer) => { out += c.toString(); if (out.includes("UP\n") && !existsSync(join(a.barrier, `${a.side}-up`))) mark(`${a.side}-up`); },
      onStderr: (c: Buffer) => { out += c.toString(); } } as never) as { exitCode: number | null; writeRootsLeftOut?: unknown[]; quarantined?: string[]; notMoved?: { path: string; why: string }[]; heldGone?: string[] };
    return { exit: res.exitCode, leftOut: res.writeRootsLeftOut ?? [], wrote: out.includes("WROTE"), probed: out.includes("PROBED"), filed: out.includes("FILED"), quarantined: res.quarantined ?? [], notMoved: res.notMoved ?? [], heldGone: res.heldGone ?? [] };
  } catch (err) {
    return { error: String(err) };
  } finally {
    setLinuxSpawnStepForTest(undefined);
  }
}

declare const self: { onmessage: ((event: MessageEvent<EndSide>) => void) | null };
if (isMainThread) {
  if (process.argv[2] !== undefined) console.log(JSON.stringify(await side(JSON.parse(process.argv[2]) as EndSide)));
} else {
  self.onmessage = (e: MessageEvent<EndSide>) => { void side(e.data).then((said) => postMessage(said)); };
}
