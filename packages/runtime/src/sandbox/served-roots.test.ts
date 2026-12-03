// A write root whose content a host serves from elsewhere (a live mount of another computer's files, named to the runtime as a walk stop): the runtime creates nothing in it
// and draws no hold, bind, mask or walk inside it; the root itself stays bound writable, and every other root keeps its holds. On real bubblewrap the mount is stood in for by
// an outer launcher stage that mounts an empty in-memory folder over the root in its own namespace, as a mount launcher does, then runs the runtime's bubblewrap.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHostCodeProtection } from "./host-code-protection.ts";
import { WriteRootChangedError, buildBwrapPlan, forceAllowBindModeForTest, findBwrap, linuxAllowBindMode, perCommandExpander, setPatternWalkBudgetForTest } from "./linux-bwrap.ts";
import { computeDenyPaths } from "../tools/sandbox-run-inputs.ts";
import { linuxSandboxListsFor, type SandboxSettings, type SeatbeltProfileInput } from "./profile.ts";
import { linuxSandboxReady, runCommand, servedWriteRoots, servedWriteRootsChecked, setMountTableForTest } from "./spawn.ts";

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

/** A bot's home (a write root) too large for a small walk allowance: 1,500 folders, a secret, and the mount point `Computer` holding 400 folders and `z/f.txt`
 *  (`filled`; else empty, as a point a launcher mounts over is on the host). */
function mountHome(filled = true) {
  const x = layout();
  for (let i = 0; i < 1500; i++) mkdirSync(join(x.home, "big", `d${String(i).padStart(4, "0")}`), { recursive: true });
  writeFileSync(join(x.home, ".env"), "SECRET-home");
  if (!filled) return x;
  for (let i = 0; i < 400; i++) mkdirSync(join(x.point, `m${String(i).padStart(4, "0")}`));
  mkdirSync(join(x.point, "z"));
  writeFileSync(join(x.point, "z", "f.txt"), "SERVED-FILE");
  return x;
}

/** A mount table (`/proc/self/mountinfo`'s shape) listing `points` as `fuse.host-mount` mounts. */
const tableOf = (...points: string[]): string => points.map((p, i) => `${40 + i} 35 0:${45 + i} / ${p} rw,nosuid,nodev - fuse.host-mount host-mount rw`).join("\n");

describe("which roots are served from elsewhere", () => {
  test("an empty stop that is its own real path serves the root at it, by its spelling or through a link to it; a root that only holds a stop is not served", () => {
    const x = layout();
    const via = join(x.cwd, "via");
    symlinkSync(x.point, via);
    expect(servedWriteRootsChecked([x.point, via, x.home, x.plain], new Set([x.point]), { table: "" })).toEqual({ served: [x.point], refused: [] });
    expect(servedWriteRoots([x.point], new Set(), { table: "" })).toEqual([]);
  });
  test("a stop the mount table lists as a host's own mount (`fuse.host-mount`) serves without any check (its content, a missing path, a root under it)", () => {
    const x = layout();
    const sub = join(x.point, "sub");
    mkdirSync(sub);
    writeFileSync(join(x.point, "f.txt"), "x");
    expect(servedWriteRoots([x.point, sub], new Set([x.point]), { table: tableOf(x.point) }).sort()).toEqual([x.point, sub].sort());
    const missing = join(x.cwd, "never-made", "Computer");
    expect(servedWriteRoots([join(missing, "a")], new Set([missing]), { table: tableOf(missing) })).toEqual([join(missing, "a")]);
  });
  test("a named stop the mount table lists with any other type (a separate `/home`, tmpfs, a network share) serves nothing, and nothing of it is looked at", () => {
    const x = layout();
    // Missing on disk: a stat would say `stop-not-a-folder`; the table's type decides first.
    const other = join(x.cwd, "never-made", "home");
    const table = `36 35 98:0 / ${other} rw,relatime - ext4 /dev/sda3 rw\n${tableOf(x.point).replace(/^40 /, "41 ")}`;
    expect(servedWriteRootsChecked([join(other, "u", "proj"), x.point], new Set([other, x.point]), { table })).toEqual({ served: [x.point], refused: [{ root: join(other, "u", "proj"), stop: other, why: "stop-is-another-mount" }] });
    const checks = new Map<string, string>();
    servedWriteRootsChecked([join(other, "u")], new Set([other]), { table: `36 35 0:50 / ${other} rw - tmpfs tmpfs rw`, checks: checks as never });
    expect([...checks]).toEqual([]);
  });
  test("THE LINKED PARENT: a stop whose folder above is a link to an ancestor of an ordinary root serves nothing; the root's lists are those of a session with no stop; the refusal is named", () => {
    const victim = temp("victim");
    const proj = join(victim, "home", "u", "proj");
    mkdirSync(proj, { recursive: true });
    writeFileSync(join(victim, "home", "u", ".bashrc"), "# rc\n");
    const a = temp("a");
    symlinkSync(victim, join(a, "X"));
    const stop = join(a, "X", "home");
    // The working folder given again as a write root (as a session does) is named once.
    const r = servedWriteRootsChecked([proj, join(victim, "home", "u"), proj], new Set([stop]), { table: "" });
    expect(r.served).toEqual([]);
    expect(r.refused).toEqual([{ root: proj, stop, why: "stop-through-a-link" }, { root: join(victim, "home", "u"), stop, why: "stop-through-a-link" }]);
    const none = (_p: string, rs: readonly RegExp[]) => ({ found: rs.map(() => []), complete: true });
    const base = { allowNetwork: false, cwd: proj, writableRoots: [proj], denyReadPaths: [join(proj, "secret")] } as unknown as SeatbeltProfileInput;
    const withStop = linuxSandboxListsFor({ ...base, ...(r.served.length > 0 ? { servedRoots: r.served } : {}) } as SeatbeltProfileInput, none as never);
    expect(withStop).toEqual(linuxSandboxListsFor(base, none as never));
  });
  test("a stop named through a link that leads to the SAME place is refused too; a non-empty stop and a missing one serve nothing", () => {
    const x = layout();
    const homeLink = join(x.cwd, "home-link");
    symlinkSync(x.home, homeLink);
    const linkedStop = join(homeLink, "Computer");
    expect(servedWriteRootsChecked([x.point, join(homeLink, "Computer")], new Set([linkedStop]), { table: "" })).toEqual({ served: [], refused: [
      { root: x.point, stop: linkedStop, why: "stop-through-a-link" }, { root: join(homeLink, "Computer"), stop: linkedStop, why: "stop-through-a-link" }] });
    writeFileSync(join(x.point, "f.txt"), "x");
    expect(servedWriteRootsChecked([x.point], new Set([x.point]), { table: "" })).toEqual({ served: [], refused: [{ root: x.point, stop: x.point, why: "stop-not-empty" }] });
    const gone = join(x.cwd, "gone", "Computer");
    expect(servedWriteRootsChecked([x.point, gone], new Set([gone]), { table: "" })).toEqual({ served: [], refused: [{ root: gone, stop: gone, why: "stop-not-a-folder" }] });
  });
  test("each stop is looked at once per spawn (the verdicts are kept in the map a spawn passes)", () => {
    const x = layout();
    const checks = new Map<string, string>();
    servedWriteRootsChecked([x.point], new Set([x.point]), { table: "", checks: checks as never });
    expect([...checks]).toEqual([[x.point, "ok"]]);
    writeFileSync(join(x.point, "f.txt"), "x");
    // Within the same spawn the first verdict stands (the end's sweep sees what the start saw).
    expect(servedWriteRoots([x.point], new Set([x.point]), { table: "", checks: checks as never })).toEqual([x.point]);
  });
});

describe("stops that cannot be a mount point, and stops under one", () => {
  test("a stop at or above a home (the person's, the runtime's own) serves nothing and is not looked at; one below it is judged as any other", () => {
    const x = layout();
    const missing = join(x.cwd, "nowhere");
    const homeUnder = join(missing, "person");
    expect(servedWriteRootsChecked([join(homeUnder, "p")], new Set([missing]), { table: "", homes: [homeUnder] })).toEqual({ served: [], refused: [{ root: join(homeUnder, "p"), stop: missing, why: "stop-holds-a-home" }] });
    const checks = new Map<string, string>();
    servedWriteRootsChecked([x.home], new Set([x.home]), { table: tableOf(x.home), homes: [x.home], checks: checks as never });
    expect([...checks]).toEqual([]);
    expect(servedWriteRoots([x.point], new Set([x.point]), { table: "", homes: [x.home] })).toEqual([x.point]);
  });
  test("a stop that lies UNDER a host's own mount serves without any check", () => {
    const x = layout();
    const under = join(x.point, "never-made", "deeper");
    const checks = new Map<string, string>();
    expect(servedWriteRoots([join(under, "r")], new Set([under]), { table: tableOf(x.point), checks: checks as never })).toEqual([join(under, "r")]);
    expect([...checks]).toEqual([]);
  });
});

describe("a link at or below a stop serves nothing", () => {
  test("a stop that is itself a symbolic link serves nothing: neither the link nor its target is served, and both are named", () => {
    const x = layout();
    const target = temp("target");
    const stop = join(x.home, "Linked");
    symlinkSync(target, stop);
    expect(servedWriteRootsChecked([stop], new Set([stop]), { table: "" })).toEqual({ served: [], refused: [{ root: stop, stop, why: "stop-is-a-link" }] });
    expect(servedWriteRootsChecked([target], new Set([stop]), { table: "" })).toEqual({ served: [], refused: [{ root: target, stop, why: "stop-is-a-link" }] });
  });
  test("a root under a mount-table stop whose real path leaves it (a link below the stop) is not served; one that stays inside is", () => {
    const x = layout();
    const elsewhere = temp("elsewhere");
    symlinkSync(elsewhere, join(x.point, "out"));
    mkdirSync(join(x.point, "in"));
    const r = servedWriteRootsChecked([join(x.point, "out"), join(x.point, "in")], new Set([x.point]), { table: tableOf(x.point) });
    expect(r.served).toEqual([join(x.point, "in")]);
    expect(r.refused).toEqual([{ root: join(x.point, "out"), stop: x.point, why: "real-path-outside-the-stop" }]);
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
  test("a served root inside a write root whose read walk can't finish: the walk does not enter it, and nothing in it is masked or named as masked", () => {
    const x = mountHome();
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: ["/**/.env"] } } } as never);
    const l = linuxSandboxListsFor({ allowNetwork: false, cwd: x.home, writableRoots: [x.home, x.point], servedRoots: [x.point], ...d } as unknown as SeatbeltProfileInput,
      perCommandExpander({ budget: { maxVisited: 300, maxMs: 60_000 }, sizes: new Map(), extraStops: new Set([x.point]) }) as never);
    const under = (p: string) => p === x.point || p.startsWith(`${x.point}/`);
    const walk = (l.unfinishedReadWalks ?? []).find((u) => u.folder === x.home);
    expect(walk !== undefined && walk.masked.length > 0).toBe(true);
    expect(walk!.masked.filter(under)).toEqual([]);
    expect(l.denyRead.filter(under)).toEqual([]);
    expect(l.writableRoots).toContain(x.point);
  });
  test("the caller's own denies at or inside a served root are named (plain paths and patterns there), never the runtime's own", () => {
    const x = layout();
    const rx = `^${x.point.replace(/[.^$+{}()|\\[\]*?]/g, "\\$&")}/[^/]+/x(/|$)`;
    const l = linuxSandboxListsFor({ allowNetwork: false, cwd: x.cwd, writableRoots: [x.point, x.plain], servedRoots: [x.point],
      denyReadPaths: [join(x.point, "secret"), join(x.plain, "kept")], denyWritePaths: [join(x.point, "keep")], denyReadRegexes: [rx] } as unknown as SeatbeltProfileInput,
      ((_p: string, rs: readonly RegExp[]) => ({ found: rs.map(() => []), complete: true })) as never);
    expect(l.deniesInServedRoots).toEqual({ read: [join(x.point, "secret"), rx], write: [join(x.point, "keep")] });
    const none = linuxSandboxListsFor({ allowNetwork: false, cwd: x.cwd, writableRoots: [x.point], servedRoots: [x.point] } as unknown as SeatbeltProfileInput, ((_p: string, rs: readonly RegExp[]) => ({ found: rs.map(() => []), complete: true })) as never);
    expect(none.deniesInServedRoots).toBeUndefined();
  });
  test("the bubblewrap plan binds each ordinary root by a descriptor opened ONCE without following links (a bind-back hands the same one again); a served root by path; on a bubblewrap that can't (`bindFd` false) or a root whose place can't be read back, by path and re-checked; a changed root refuses the plan, every descriptor closed", () => {
    const x = layout();
    const opened: string[] = [];
    const base = { cwd: x.cwd, allowNetwork: false, disableUserns: false, seccomp: false, denyWrite: [], ensureFolders: [] };
    const open = (log: string[], first: number) => (p: string) => { log.push(p); return { fd: first + log.length, confirmed: true }; };
    const plan = buildBwrapPlan({ ...base, writableRoots: [x.plain, x.point], denyRead: [], servedRoots: [x.point], openRoot: open(opened, 50) } as never);
    expect(opened).toEqual([x.plain]);
    expect([plan.fds, plan.rootBind, plan.allowBinds]).toEqual([[51], "descriptor", 0]);
    const s = plan.args.join(" ");
    expect(s).toContain(`--bind-fd 4 ${x.plain}`);
    expect(s).toContain(`--bind ${x.point} ${x.point}`);
    expect(s).not.toContain(`--bind ${x.plain} ${x.plain}`);
    // A bubblewrap that can't bind a descriptor safely (the mode the spawn probes): no root by descriptor, each by path and re-checked.
    const old = buildBwrapPlan({ ...base, writableRoots: [x.plain, x.cwd], denyRead: [], openRoot: (p: string) => ({ fd: p === x.plain ? 60 : 61, confirmed: true }), bindFd: false } as never);
    expect(old.args.join(" ")).not.toContain("--bind-fd");
    expect([old.recheck, old.fds, old.rootBind]).toEqual([[{ path: x.plain, fd: 60, root: true }, { path: x.cwd, fd: 61, root: true }], [], "path-recheck"]);
    // A root whose real place can't be read back as its path: by path, re-checked by its identity.
    const unconfirmed = buildBwrapPlan({ ...base, writableRoots: [x.plain], denyRead: [], openRoot: () => ({ fd: 62, confirmed: false }) } as never);
    expect([unconfirmed.recheck, unconfirmed.rootBind]).toEqual([[{ path: x.plain, fd: 62, root: true, identityOnly: true }], "path-recheck"]);
    // A bind-back inside a masked folder: the root opened once, its descriptor handed again.
    const inner = join(x.home, "inner");
    mkdirSync(inner);
    const back: string[] = [];
    const masked = buildBwrapPlan({ ...base, writableRoots: [inner], denyRead: [x.home], openRoot: open(back, 70) } as never);
    expect(back).toEqual([inner]);
    expect(masked.fds).toEqual([71, 71]);
    expect(masked.args.join(" ")).toContain(`--bind-fd 5 ${inner}`);
    // With identities recorded, a root that has none (not there, or not a folder, when the lists were drawn): refused, never bound unchecked.
    {
      const fd = openSync(x.plain, "r");
      expect(() => buildBwrapPlan({ ...base, writableRoots: [x.plain], denyRead: [], openRoot: () => ({ fd, confirmed: true }), rootIds: new Map() } as never)).toThrow(WriteRootChangedError);
      let closed = false;
      try { fstatSync(fd); } catch { closed = true; }
      expect(closed).toBe(true);
    }
    // A root gone, or another folder than the lists were drawn for: refused with the one type, every descriptor this plan opened closed.
    for (const shape of ["gone", "another folder"] as const) {
      const fd = openSync(x.plain, "r");
      const ids = new Map([[inner, { dev: -1, ino: -1 }]]);
      expect(() => buildBwrapPlan({ ...base, writableRoots: [x.plain, inner], denyRead: [], openRoot: (p: string) => (p === inner ? (shape === "gone" ? undefined : { fd: openSync(inner, "r"), confirmed: true }) : { fd, confirmed: true }), ...(shape === "another folder" ? { rootIds: ids } : {}) } as never)).toThrow(WriteRootChangedError);
      let closed = false;
      try { fstatSync(fd); } catch { closed = true; }
      expect([shape, closed]).toEqual([shape, true]);
    }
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
/** Whether this machine lets a bubblewrap run inside another one (a user namespace inside a user namespace): Ubuntu's AppArmor refuses it to a process inside bubblewrap. */
const nests = bwrap && Bun.spawnSync([findBwrap()!, "--dev-bind", "/", "/", "--", findBwrap()!, "--dev-bind", "/", "/", "--", "/bin/true"]).exitCode === 0;
describe.skipIf(skipBwrap)("on real bubblewrap, with a launcher stage in front of it", () => {
  /** An outer stage outside every write root. `record`: it writes what is under the point when the launcher runs to a log outside every root, removes the runtime's
   *  project folder there (what a mount over the point shows: the other computer's own home, not that folder), then runs the runtime's bubblewrap. `tmpfs`: it mounts
   *  an empty in-memory folder over the point in its own namespace, as a mount launcher does (where bubblewrap may run inside bubblewrap). */
  function stage(kind: "record" | "tmpfs" | "fill", log: string): string {
    const dir = temp("stage");
    const p = join(dir, "stand-in-mount");
    // `fill`: the other computer's files appearing at the point once the launcher runs (400 folders and `z/f.txt`), as a mount over it shows them.
    const body = kind === "record"
      ? `ls -A "$point" > '${log}'\nrm -rf "$point/.winter"\nexec "$@"`
      : kind === "fill"
        ? `ls -A "$point" > '${log}'\nmkdir -p "$point/z" && echo SERVED-FILE > "$point/z/f.txt"\ni=0; while [ $i -lt 400 ]; do mkdir "$point/m$i"; i=$((i+1)); done\nexec "$@"`
        : `exec ${findBwrap()} --dev-bind / / --tmpfs "$point" -- "$@"`;
    writeFileSync(p, `#!/bin/sh\npoint="$1"; shift\n[ "$1" = "--" ] && shift\n${body}\n`);
    chmodSync(p, 0o755);
    return p;
  }
  async function run(x: ReturnType<typeof layout>, kind: "record" | "tmpfs", command: string, stops: string[]) {
    const log = join(temp("log"), "under-the-point");
    const lease = installHostCodeProtection({ revision: 1, denyReadPaths: [], denyWritePaths: [], walkStops: stops });
    let out = "", err = "";
    try {
      const settings = { launcher: { outer: [{ argv: [stage(kind, log), x.point] }], bwrap: findBwrap() } } as unknown as SandboxSettings;
      const mounts = `; echo ${MOUNTS}; grep -F '${x.point}' /proc/self/mountinfo | awk '{for(i=7;i<=NF;i++) if($i=="-"){print $5" "$(i+1); break}}'`;
      const res = await runCommand({ command: `${command}${mounts}`, cwd: x.cwd, env: { ...process.env, TMPDIR: x.cwd }, timeoutMs: 20_000, settings, writableRoots: [x.point, x.plain],
        onStdout: (c: Buffer) => { out += c.toString(); }, onStderr: (c: Buffer) => { err += c.toString(); } } as never);
      const at = out.indexOf(MOUNTS);
      if (at >= 0) {
        console.log(`served-roots mounts [${kind}]: ${out.slice(at + MOUNTS.length).trim().split("\n").map((l) => l.split(x.point).join("<point>")).join(" | ") || "NONE"}`);
        out = out.slice(0, at);
      }
      const said = `exit=${(res as { exitCode: number | null }).exitCode} stderr=${JSON.stringify(err.slice(0, 300).split(x.point).join("<point>").split(x.plain).join("<plain>").split(x.cwd).join("<cwd>"))}`;
      const underThePoint = existsSync(log) ? readFileSync(log, "utf8").trim() : undefined;
      return { out, err, said, underThePoint };
    } finally { lease.close(); }
  }
  const command = (x: ReturnType<typeof layout>) => `echo X > '${join(x.point, "w.txt")}' && echo POINTWROTE; echo X > '${join(x.plain, ".winter", "settings.json")}' 2>/dev/null && echo HOLDWROTE; echo X > '${join(x.plain, "ok.txt")}' && echo PLAINWROTE; echo end`;
  test("the root named as a walk stop: nothing is made under the point before the launcher runs, the command starts and writes through the root, the ordinary root keeps its project-folder hold", async () => {
    const x = layout();
    const r = await run(x, "record", command(x), [x.point]);
    console.log(`served-roots [record]: under the point when the launcher ran=${JSON.stringify(r.underThePoint)} started=${r.out.includes("end")} wrote through the root=${r.out.includes("POINTWROTE")} ordinary root hold wrote=${r.out.includes("HOLDWROTE")} ordinary root wrote=${r.out.includes("PLAINWROTE")} ${r.said}`);
    expect(r.underThePoint).toBe("");
    expect([r.out.includes("end"), r.err.includes("Can't find source path")]).toEqual([true, false]);
    expect(r.out).toContain("POINTWROTE");
    expect(r.out).toContain("PLAINWROTE");
    // The ordinary root's project folder is held (made before the run, read-only to it; the runtime removes it again at the end when it is empty).
    expect(r.out).not.toContain("HOLDWROTE");
    expect(r.err).toContain(`${join(x.plain, ".winter", "settings.json")}: Read-only file system`);
  }, 60_000);
  test.skipIf(!nests)("where bubblewrap may run inside bubblewrap: an in-memory mount over the root; the command starts and writes through the mount; nothing is created in the folder under it", async () => {
    const x = layout();
    const r = await run(x, "tmpfs", command(x), [x.point]);
    const created = existsSync(join(x.point, ".winter")), leaked = existsSync(join(x.point, "w.txt"));
    console.log(`served-roots [tmpfs]: started=${r.out.includes("end")} wrote through the mount=${r.out.includes("POINTWROTE")} created under the mount=${created} write reached the disk under it=${leaked} ordinary root hold wrote=${r.out.includes("HOLDWROTE")} ${r.said}`);
    expect(r.out).toContain("end");
    expect(r.out).toContain("POINTWROTE");
    expect([created, leaked]).toEqual([false, false]);
    expect(r.out).not.toContain("HOLDWROTE");
  }, 60_000);
  test("a served root inside a bot's home whose read walk can't finish: the command reads and writes in the served root; the home's unreached folders are hidden; nothing in the served root is masked", async () => {
    // The point is empty on the host when the plan is drawn; the launcher stage then shows the other computer's files there.
    const x = mountHome(false);
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: ["/**/.env"] } } } as never);
    const lease = installHostCodeProtection({ revision: 1, denyReadPaths: [], denyWritePaths: [], walkStops: [x.point] });
    setPatternWalkBudgetForTest({ maxVisited: 300, maxMs: 60_000 });
    let out = "";
    try {
      const res = await runCommand({ command: `cat '${join(x.point, "z", "f.txt")}'; echo X > '${join(x.point, "w.txt")}' && echo POINTWROTE; cat '${join(x.home, ".env")}' 2>/dev/null; ls '${join(x.home, "big")}' 2>/dev/null | wc -l; echo end`, cwd: x.home, env: { ...process.env, TMPDIR: x.cwd }, timeoutMs: 30_000,
        settings: { launcher: { outer: [{ argv: [stage("fill", join(temp("log"), "under-the-point")), x.point] }], bwrap: findBwrap() } } as unknown as SandboxSettings, writableRoots: [x.home, x.point], ...d, onStdout: (c: Buffer) => { out += c.toString(); }, onStderr: () => {} } as never) as { unfinishedReadWalks?: { folder: string; masked: string[] }[] };
      const masked = (res.unfinishedReadWalks ?? []).flatMap((u) => u.masked);
      const inPoint = masked.filter((m) => m === x.point || m.startsWith(`${x.point}/`));
      console.log(`served-roots [unfinished home walk]: served file read=${out.includes("SERVED-FILE")} wrote through the served root=${out.includes("POINTWROTE")} home secret read=${out.includes("SECRET-home")} masked in the served root=${inPoint.length} masked elsewhere=${masked.length - inPoint.length} end=${out.includes("end")}`);
      expect(out).toContain("end");
      expect(out).toContain("SERVED-FILE");
      expect(out).toContain("POINTWROTE");
      expect(out).not.toContain("SECRET-home");
      expect(inPoint).toEqual([]);
      expect(masked.length).toBeGreaterThan(0);
    } finally { setPatternWalkBudgetForTest(undefined); lease.close(); }
  }, 60_000);
  test("a walk skips a served root: a home whose read walk runs out around a host's mount (its point full of files, seen as one in the mount table) masks nothing in it, and the served files read", async () => {
    const x = mountHome(true);
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: ["/**/.env"] } } } as never);
    const lease = installHostCodeProtection({ revision: 1, denyReadPaths: [], denyWritePaths: [], walkStops: [x.point] });
    setPatternWalkBudgetForTest({ maxVisited: 300, maxMs: 60_000 });
    setMountTableForTest(tableOf(x.point));
    let out = "";
    try {
      const res = await runCommand({ command: `cat '${join(x.point, "z", "f.txt")}'; ls '${x.point}' | wc -l; echo X > '${join(x.point, "w.txt")}' && echo POINTWROTE; cat '${join(x.home, ".env")}' 2>/dev/null; echo end`, cwd: x.home, env: { ...process.env, TMPDIR: x.cwd }, timeoutMs: 30_000,
        settings: {} as SandboxSettings, writableRoots: [x.home, x.point], ...d, onStdout: (c: Buffer) => { out += c.toString(); }, onStderr: () => {} } as never) as { unfinishedReadWalks?: { folder: string; masked: string[] }[]; notWritable?: string[] };
      const masked = (res.unfinishedReadWalks ?? []).flatMap((u) => u.masked);
      const inPoint = masked.filter((m) => m === x.point || m.startsWith(`${x.point}/`));
      console.log(`served-roots [walk skips a served root]: served file read=${out.includes("SERVED-FILE")} wrote through the served root=${out.includes("POINTWROTE")} home secret read=${out.includes("SECRET-home")} masked in the served root=${inPoint.length} masked elsewhere=${masked.length - inPoint.length} served root writable=${!(res.notWritable ?? []).includes(x.point)} end=${out.includes("end")}`);
      expect(out).toContain("end");
      expect(out).toContain("SERVED-FILE");
      expect(out).toContain("POINTWROTE");
      expect(out).not.toContain("SECRET-home");
      expect(inPoint).toEqual([]);
      expect(masked.length).toBeGreaterThan(0);
    } finally { setPatternWalkBudgetForTest(undefined); setMountTableForTest(undefined); lease.close(); }
  }, 60_000);
  test("this runner's bubblewrap: the mode its write roots are bound in, unforced and with no read allow, is the probed one", async () => {
    const x = layout();
    const { linuxAllowBindMode, bwrapHasBindFd } = require("./linux-bwrap.ts");
    let out = "";
    const res = await runCommand({ command: `echo X > '${join(x.plain, "w.txt")}' && echo WROTE; echo end`, cwd: x.cwd, env: { ...process.env, TMPDIR: x.cwd }, timeoutMs: 30_000,
      settings: {} as SandboxSettings, writableRoots: [x.plain], onStdout: (c: Buffer) => { out += c.toString(); }, onStderr: () => {} } as never) as { writeRootBind?: string };
    const probed = linuxAllowBindMode(findBwrap()!);
    console.log(`served-roots [roots, unforced]: --bind-fd=${bwrapHasBindFd(findBwrap()!)} probed=${probed} writeRootBind=${res.writeRootBind} wrote=${out.includes("WROTE")}`);
    expect([res.writeRootBind, out.includes("WROTE")]).toEqual([probed, true]);
  }, 60_000);
  test("the bind mode forced to by-path (a bubblewrap without a safe `--bind-fd`), NO read allow: every root bound by path and re-checked, the command writes its roots", async () => {
    const x = layout();
    forceAllowBindModeForTest("path-recheck");
    let out = "";
    try {
      const res = await runCommand({ command: `echo X > '${join(x.plain, "w.txt")}' && echo PLAINWROTE; echo X > '${join(x.cwd, "c.txt")}' && echo CWDWROTE; echo end`, cwd: x.cwd, env: { ...process.env, TMPDIR: x.cwd }, timeoutMs: 30_000,
        settings: {} as SandboxSettings, writableRoots: [x.plain], onStdout: (c: Buffer) => { out += c.toString(); }, onStderr: () => {} } as never) as { writeRootBind?: string; allowReadBind?: string };
      console.log(`served-roots [roots by path]: writeRootBind=${res.writeRootBind} allowReadBind=${res.allowReadBind} plain wrote=${out.includes("PLAINWROTE")} cwd wrote=${out.includes("CWDWROTE")} end=${out.includes("end")}`);
      expect([res.writeRootBind, res.allowReadBind, out.includes("PLAINWROTE"), out.includes("CWDWROTE")]).toEqual(["path-recheck", undefined, true, true]);
    } finally { forceAllowBindModeForTest(undefined); }
  }, 60_000);
  test("the bind mode a CI step forces for the whole run (`CLOVER_FORCE_BIND_MODE`) is the one in force again after the row above forced its own and let go", () => {
    const step = process.env.CLOVER_FORCE_BIND_MODE;
    const answered = linuxAllowBindMode(findBwrap()!);
    console.log(`served-roots [step mode]: forced=${step ?? "none"} answered=${answered}`);
    if (step === "path-recheck" || step === "descriptor") expect(answered).toBe(step);
  });
  /** A command under a lease naming `stops`, with the given roots; what it printed and the result. */
  async function plainRun(cwd: string, roots: string[], stops: string[], command: string) {
    const lease = installHostCodeProtection({ revision: 1, denyReadPaths: [], denyWritePaths: [], walkStops: stops });
    let out = "", err = "";
    try {
      const res = await runCommand({ command, cwd, env: { ...process.env, TMPDIR: cwd }, timeoutMs: 30_000, settings: {} as SandboxSettings, writableRoots: roots,
        onStdout: (c: Buffer) => { out += c.toString(); }, onStderr: (c: Buffer) => { err += c.toString(); } } as never) as { servedRootsRefused?: { root: string; why: string }[] };
      return { out, err, refused: res.servedRootsRefused ?? [], writeRootBind: (res as { writeRootBind?: string }).writeRootBind };
    } finally { lease.close(); }
  }
  test("THE LINKED PARENT on real bubblewrap: a stop named through a link to an ancestor of an ordinary root serves nothing: the root keeps its project-folder hold, its `.bashrc` protection and a read deny inside it; the refusal is named", async () => {
    const victim = temp("victim");
    const u = join(victim, "home", "u");
    mkdirSync(u, { recursive: true });
    writeFileSync(join(u, ".bashrc"), "# rc\n");
    mkdirSync(join(u, "secret"));
    writeFileSync(join(u, "secret", "key"), "SECRET-KEY");
    const a = temp("a");
    symlinkSync(victim, join(a, "X"));
    const stop = join(a, "X", "home");
    const lease = installHostCodeProtection({ revision: 1, denyReadPaths: [], denyWritePaths: [], walkStops: [stop] });
    let out = "";
    try {
      const res = await runCommand({ command: `echo X > '${join(u, ".winter", "settings.json")}' 2>/dev/null && echo HOLDWROTE; echo X >> '${join(u, ".bashrc")}' 2>/dev/null && echo RCWROTE; cat '${join(u, "secret", "key")}' 2>/dev/null; echo X > '${join(u, "ok.txt")}' && echo OKWROTE; echo end`,
        cwd: u, env: { ...process.env, TMPDIR: u }, timeoutMs: 30_000, settings: {} as SandboxSettings, writableRoots: [u], denyReadPaths: [join(u, "secret")],
        onStdout: (c: Buffer) => { out += c.toString(); }, onStderr: () => {} } as never) as { servedRootsRefused?: { root: string; why: string }[] };
      const refused = (res.servedRootsRefused ?? []).map((f) => f.why);
      console.log(`served-roots [linked parent]: hold wrote=${out.includes("HOLDWROTE")} .bashrc wrote=${out.includes("RCWROTE")} secret read=${out.includes("SECRET-KEY")} root wrote=${out.includes("OKWROTE")} refused=${JSON.stringify(refused)}`);
      expect(out).toContain("end");
      expect(out).toContain("OKWROTE");
      expect(out).not.toContain("HOLDWROTE");
      expect(out).not.toContain("RCWROTE");
      expect(out).not.toContain("SECRET-KEY");
      expect(refused).toEqual(["stop-through-a-link"]);
    } finally { lease.close(); }
  }, 60_000);
  test("a link at the stop does not serve its target: the target keeps its project-folder hold, and the result names the refused root", async () => {
    const x = layout();
    const target = temp("target");
    const stop = join(x.home, "Linked");
    symlinkSync(target, stop);
    const r = await plainRun(x.cwd, [stop], [stop], `echo X > '${join(target, ".winter", "settings.json")}' 2>/dev/null && echo HOLDWROTE; echo X > '${join(target, "ok.txt")}' && echo TARGETWROTE; echo end`);
    console.log(`served-roots [link at the stop]: target hold wrote=${r.out.includes("HOLDWROTE")} target wrote=${r.out.includes("TARGETWROTE")} refused=${JSON.stringify(r.refused.map((f) => f.why))} writeRootBind=${r.writeRootBind}`);
    expect(r.out).toContain("end");
    expect(r.out).toContain("TARGETWROTE");
    expect(r.out).not.toContain("HOLDWROTE");
    expect(r.refused.map((f) => f.why)).toEqual(["stop-is-a-link"]);
  }, 60_000);
  test("a root that only HOLDS a stop keeps its project-folder hold and the default protections outside the stop", async () => {
    const x = layout();
    writeFileSync(join(x.home, ".bashrc"), "# rc\n");
    const r = await plainRun(x.home, [x.home], [x.point], `echo X > '${join(x.home, ".winter", "settings.json")}' 2>/dev/null && echo HOLDWROTE; echo X >> '${join(x.home, ".bashrc")}' 2>/dev/null && echo RCWROTE; echo X > '${join(x.home, "ok.txt")}' && echo HOMEWROTE; echo end`);
    console.log(`served-roots [root holding a stop]: hold wrote=${r.out.includes("HOLDWROTE")} .bashrc wrote=${r.out.includes("RCWROTE")} home wrote=${r.out.includes("HOMEWROTE")} writeRootBind=${r.writeRootBind}`);
    expect(r.out).toContain("end");
    expect(r.out).toContain("HOMEWROTE");
    expect(r.out).not.toContain("HOLDWROTE");
    expect(r.out).not.toContain("RCWROTE");
  }, 60_000);
  test("this machine's answer on nesting is said (the in-memory mount row runs only where it is allowed)", () => {
    console.log(`served-roots: bubblewrap inside bubblewrap here=${nests}`);
  });
});
