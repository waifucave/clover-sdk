// Prints, on one line, what the runtime's probes answer for this machine's bubblewrap: its version, whether it has `--bind-fd`, whether a descriptor handed
// to `--bind-fd` stays out of the command, and the bind mode that follows (`linuxAllowBindMode`). `EXPECT_BIND_MODE` set: exits 1 when the mode differs.
// A CI aid (the bubblewrap jobs in ci.yml), never a host's.
import { spawnSync } from "node:child_process";
import { bwrapDescriptorBindsStayOut, bwrapHasBindFd, bwrapWorks, findBwrap, linuxAllowBindMode } from "../packages/runtime/src/sandbox/linux-bwrap.ts";

const bin = findBwrap();
if (bin === undefined) {
  console.log("bwrap-probe: no bubblewrap found");
  process.exit(1);
}
const version = `${spawnSync(bin, ["--version"], { encoding: "utf8" }).stdout ?? ""}`.trim();
// Whether this bubblewrap can make a sandbox here at all (a system that restricts unprivileged user namespaces refuses it): the second probe below runs one.
const works = bwrapWorks(bin);
const hasBindFd = bwrapHasBindFd(bin);
const stayOut = hasBindFd ? bwrapDescriptorBindsStayOut(bin) : "n/a";
const mode = linuxAllowBindMode(bin);
console.log(`bwrap-probe: bin=${bin} version=${JSON.stringify(version)} runs=${works} hasBindFd=${hasBindFd} descriptorsStayOut=${stayOut} mode=${mode}`);
const expected = process.env.EXPECT_BIND_MODE;
if (expected !== undefined && expected !== "" && expected !== mode) {
  console.log(`bwrap-probe: expected mode ${expected}`);
  process.exit(1);
}
