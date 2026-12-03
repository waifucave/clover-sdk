// One side of `missing-roots.test.ts`'s race row: runs a command whose write root is missing, after waiting (right after its roots are recorded) until the
// other side has recorded too, so both find the root missing and both reach the make; and again after the make, so both commands start before either ends
// (with the home they share, as a host's sessions do). Prints one JSON line: the exit, the roots left out, whether it wrote.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { forceAllowBindModeForTest } from "./linux-bwrap.ts";
import { runCommand, setLinuxSpawnStepForTest } from "./spawn.ts";

const [cwd, root, barrier, me, other, winterHome] = process.argv.slice(2) as [string, string, string, string, string, string];
const forced = process.env.CLOVER_FORCE_BIND_MODE;
if (forced === "path-recheck" || forced === "descriptor") forceAllowBindModeForTest(forced);
const meet = (name: string): void => {
  writeFileSync(join(barrier, `${name}-${me}`), "");
  const until = Date.now() + 20_000;
  while (!existsSync(join(barrier, `${name}-${other}`)) && Date.now() < until) Bun.sleepSync(5);
};
setLinuxSpawnStepForTest((step) => { if (step === "recorded" || step === "made") meet(step); });
let out = "";
try {
  const res = await runCommand({ command: `echo ${me} > '${join(root, me)}' && echo WROTE; sleep 1`, cwd, winterHome, env: { ...process.env, TMPDIR: cwd }, timeoutMs: 30_000, settings: {}, writableRoots: [cwd, root], onStdout: (c: Buffer) => { out += c.toString(); }, onStderr: (c: Buffer) => { out += c.toString(); } } as never);
  console.log(JSON.stringify({ exit: res.exitCode, leftOut: res.writeRootsLeftOut ?? [], wrote: out.includes("WROTE") }));
} catch (err) {
  console.log(JSON.stringify({ error: String(err) }));
}
