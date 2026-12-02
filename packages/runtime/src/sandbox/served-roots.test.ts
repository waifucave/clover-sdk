// A write root whose content a host serves from elsewhere (a live mount of another computer's files, named to the runtime as a walk stop): the runtime creates nothing in it
// and draws no hold, bind, mask or walk inside it; the root itself stays bound writable, and every other root keeps its holds. On real bubblewrap the mount is stood in for by
// an outer launcher stage that mounts an empty in-memory folder over the root in its own namespace, as a mount launcher does, then runs the runtime's bubblewrap.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHostCodeProtection } from "./host-code-protection.ts";
import { buildBwrapPlan, findBwrap } from "./linux-bwrap.ts";
import { linuxSandboxListsFor, type SandboxSettings, type SeatbeltProfileInput } from "./profile.ts";
import { linuxSandboxReady, runCommand, servedWriteRoots } from "./spawn.ts";

const TEMP: string[] = [];
afterAll(() => { for (const d of TEMP.splice(0)) rmSync(d, { recursive: true, force: true }); });
const temp = (l: string): string => { const d = realpathSync(mkdtempSync(join(tmpdir(), `clover-srv-${l}-`))); TEMP.push(d); return d; };
const bwrap = process.platform === "linux" && linuxSandboxReady();
// CLOVER_REQUIRE_SANDBOX=1 (CI's sandbox jobs): the bubblewrap rows run, and fail, on Linux where they would otherwise skip for want of the sandbox.
const required = process.env.CLOVER_REQUIRE_SANDBOX === "1";
const skipBwrap = !bwrap && !(required && process.platform === "linux");
test("bubblewrap is present for the rows below on Linux (its absence is said here; CLOVER_REQUIRE_SANDBOX=1 makes it a failure)", () => {
  if (process.platform === "linux" && !bwrap) console.warn("served-roots: NO bubblewrap on this machine: the real-sandbox rows below are SKIPPED");
  expect(bwrap || process.platform !== "linux" || !required).toBe(true);
});

/** A bot's home holding a mount point (`Computer`, the served root) and an ordinary write root beside it. */
function layout() {
  const home = temp("home"), cwd = temp("cwd"), plain = temp("plain");
  const point = join(home, "Computer");
  mkdirSync(point);
  return { home, cwd, plain, point };
}

describe("which roots are served from elsewhere", () => {
  test("servedWriteRoots: a root that is a stop or lies under one (by its spelling or through a link), never one that only holds a stop", () => {
    const x = layout();
    const sub = join(x.point, "sub");
    mkdirSync(sub);
    const via = join(x.cwd, "via");
    symlinkSync(x.point, via);
    const stops = new Set([x.point]);
    expect(servedWriteRoots([x.point, sub, via, x.home, x.plain], stops).sort()).toEqual([x.point, sub].sort());
    expect(servedWriteRoots([x.point], new Set())).toEqual([]);
  });
});

describe("the lists: nothing created, held, masked or walked in a served root", () => {
  test("no folder made, no hold, no mask and no walk at or under the served root; it stays a write root; the ordinary root keeps its project-folder hold", () => {
    const x = layout();
    const asked: string[] = [];
    const input = {
      allowNetwork: false, cwd: x.cwd, writableRoots: [x.point, x.plain], servedRoots: [x.point],
      denyWritePaths: [join(x.point, "keep")], denyReadPaths: [join(x.point, "secret")],
      denyReadRegexes: [`^${x.point.replace(/[.^$+{}()|\\[\]*?]/g, "\\$&")}/[^/]+/x(/|$)`],
    } as unknown as SeatbeltProfileInput;
    const l = linuxSandboxListsFor(input, ((p: string, rs: readonly RegExp[]) => { asked.push(p); return { found: rs.map(() => []), complete: true }; }) as never);
    const under = (p: string) => p === x.point || p.startsWith(`${x.point}/`);
    expect(asked.filter(under)).toEqual([]);
    expect(l.writableRoots).toContain(x.point);
    expect(l.ensureFolders.filter(under)).toEqual([]);
    expect(l.denyWrite.filter(under)).toEqual([]);
    expect(l.denyRead.filter(under)).toEqual([]);
    expect(l.ensureFolders).toContain(join(x.plain, ".winter"));
    expect(l.denyWrite.some((p) => p.startsWith(`${x.plain}/.winter/`))).toBe(true);
    // Without the field the same root gets its holds (what was asked before).
    const before = linuxSandboxListsFor({ ...input, servedRoots: undefined } as never, ((_p: string, rs: readonly RegExp[]) => ({ found: rs.map(() => []), complete: true })) as never);
    expect(before.ensureFolders).toContain(join(x.point, ".winter"));
  });
  test("the bubblewrap plan names the served root only to bind it writable", () => {
    const x = layout();
    const l = linuxSandboxListsFor({ allowNetwork: false, cwd: x.cwd, writableRoots: [x.point, x.plain], servedRoots: [x.point] } as unknown as SeatbeltProfileInput, ((_p: string, rs: readonly RegExp[]) => ({ found: rs.map(() => []), complete: true })) as never);
    const plan = buildBwrapPlan({ ...l, cwd: x.cwd, allowNetwork: false, disableUserns: false, seccomp: false });
    const mentions = plan.args.map((a, i) => [a, i] as const).filter(([a]) => a === x.point || a.startsWith(`${x.point}/`)).map(([, i]) => `${plan.args[i - 1]} ${plan.args[i]}`);
    expect([...new Set(mentions)]).toEqual([`--bind ${x.point}`, `${x.point} ${x.point}`]);
  });
});

const MOUNTS = "=====served-roots mounts";
describe.skipIf(skipBwrap)("on real bubblewrap, with a stand-in mount over the root", () => {
  /** The stand-in mount launcher: an outer stage outside every write root that mounts an empty in-memory folder over the point in its own namespace, then runs the runtime's bubblewrap. */
  function standIn(): string {
    const dir = temp("stage");
    const p = join(dir, "stand-in-mount");
    writeFileSync(p, `#!/bin/sh\npoint="$1"; shift\n[ "$1" = "--" ] && shift\nexec ${findBwrap()} --dev-bind / / --tmpfs "$point" -- "$@"\n`);
    chmodSync(p, 0o755);
    return p;
  }
  async function run(x: ReturnType<typeof layout>, label: string, command: string, stops: string[]) {
    const lease = installHostCodeProtection({ revision: 1, denyReadPaths: [], denyWritePaths: [], walkStops: stops });
    let out = "", err = "";
    try {
      const settings = { launcher: { outer: [{ argv: [standIn(), x.point] }], bwrap: findBwrap() } } as unknown as SandboxSettings;
      const mounts = `; echo ${MOUNTS}; grep -F '${x.point}' /proc/self/mountinfo | awk '{for(i=7;i<=NF;i++) if($i=="-"){print $5" "$(i+1); break}}'`;
      const res = await runCommand({ command: `${command}${mounts}`, cwd: x.cwd, env: { ...process.env, TMPDIR: x.cwd }, timeoutMs: 20_000, settings, writableRoots: [x.point, x.plain],
        onStdout: (c: Buffer) => { out += c.toString(); }, onStderr: (c: Buffer) => { err += c.toString(); } } as never);
      const at = out.indexOf(MOUNTS);
      if (at >= 0) {
        console.log(`served-roots mounts [${label}]: ${out.slice(at + MOUNTS.length).trim().split("\n").map((l) => l.split(x.point).join("<point>")).join(" | ") || "NONE"}`);
        out = out.slice(0, at);
      }
      const said = `exit=${(res as { exitCode: number | null }).exitCode} launcherFailed=${JSON.stringify((res as { launcherFailed?: unknown }).launcherFailed ?? null)} stderr=${JSON.stringify(err.slice(0, 400).split(x.point).join("<point>").split(x.plain).join("<plain>").split(x.cwd).join("<cwd>"))}`;
      return { res: res as { exitCode: number | null }, out, err, said };
    } finally { lease.close(); }
  }
  test("the root named as a walk stop: the command starts and writes through the mount; nothing is created in the folder under it; the ordinary root keeps its project-folder hold", async () => {
    const x = layout();
    const r = await run(x, "served", `echo X > '${join(x.point, "w.txt")}' && echo POINTWROTE; echo X > '${join(x.plain, ".winter", "settings.json")}' 2>/dev/null && echo HOLDWROTE; echo X > '${join(x.plain, "ok.txt")}' && echo PLAINWROTE; echo end`, [x.point]);
    const created = existsSync(join(x.point, ".winter")), leaked = existsSync(join(x.point, "w.txt"));
    console.log(`served-roots [served]: started=${r.out.includes("end")} wrote through the mount=${r.out.includes("POINTWROTE")} created under the mount=${created} write reached the disk under it=${leaked} ordinary root hold wrote=${r.out.includes("HOLDWROTE")} ordinary root wrote=${r.out.includes("PLAINWROTE")} project folder held=${existsSync(join(x.plain, ".winter"))} ${r.said}`);
    expect([r.out.includes("end"), r.err.includes("Can't find source path")]).toEqual([true, false]);
    expect(r.out).toContain("POINTWROTE");
    expect(created).toBe(false);
    expect(leaked).toBe(false);
    expect(r.out).toContain("PLAINWROTE");
    expect(r.out).not.toContain("HOLDWROTE");
    expect(existsSync(join(x.plain, ".winter"))).toBe(true);
  }, 60_000);
});
