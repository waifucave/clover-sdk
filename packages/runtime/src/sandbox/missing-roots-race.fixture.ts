// One side of `missing-roots.test.ts`'s race row: runs a command whose write root is missing, after waiting (right after its roots are recorded) until the
// other side has recorded too, so both find the root missing and both reach the make. Prints one JSON line: the exit, the roots left out, whether it wrote.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { forceAllowBindModeForTest } from "./linux-bwrap.ts";
import { runCommand, setLinuxSpawnStepForTest } from "./spawn.ts";

const [cwd, root, barrier, me, other] = process.argv.slice(2) as [string, string, string, string, string];
const forced = process.env.CLOVER_FORCE_BIND_MODE;
if (forced === "path-recheck" || forced === "descriptor") forceAllowBindModeForTest(forced);
setLinuxSpawnStepForTest((step) => {
  if (step !== "recorded") return;
  writeFileSync(join(barrier, me), "");
  const until = Date.now() + 20_000;
  while (!existsSync(join(barrier, other)) && Date.now() < until) Bun.sleepSync(5);
});
let out = "";
try {
  const res = await runCommand({ command: `echo ${me} > '${join(root, me)}' && echo WROTE`, cwd, env: { ...process.env, TMPDIR: cwd }, timeoutMs: 30_000, settings: {}, writableRoots: [cwd, root], onStdout: (c: Buffer) => { out += c.toString(); }, onStderr: (c: Buffer) => { out += c.toString(); } } as never);
  console.log(JSON.stringify({ exit: res.exitCode, leftOut: res.writeRootsLeftOut ?? [], wrote: out.includes("WROTE") }));
} catch (err) {
  console.log(JSON.stringify({ error: String(err) }));
}
