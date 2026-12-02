// A write root whose content a host serves from elsewhere (a live mount of another computer's files, named to the runtime as a walk stop): the runtime creates nothing in it
// and draws no hold, bind, mask or walk inside it; the root itself stays bound writable, and every other root keeps its holds. On real bubblewrap the mount is stood in for by
// an outer launcher stage that mounts an empty in-memory folder over the root in its own namespace, as a mount launcher does, then runs the runtime's bubblewrap.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHostCodeProtection } from "./host-code-protection.ts";
import { buildBwrapPlan, findBwrap, perCommandExpander, setPatternWalkBudgetForTest } from "./linux-bwrap.ts";
import { computeDenyPaths } from "../tools/sandbox-run-inputs.ts";
import { linuxSandboxListsFor, type SandboxSettings, type SeatbeltProfileInput } from "./profile.ts";
import { linuxSandboxReady, runCommand, servedWriteRoots, servedWriteRootsChecked } from "./spawn.ts";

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

/** A bot's home (a write root) too large for a small walk allowance: 1,500 folders, a secret, and the mount point `Computer` holding 400 folders and `z/f.txt`. */
function mountHome() {
  const x = layout();
  for (let i = 0; i < 1500; i++) mkdirSync(join(x.home, "big", `d${String(i).padStart(4, "0")}`), { recursive: true });
  writeFileSync(join(x.home, ".env"), "SECRET-home");
  for (let i = 0; i < 400; i++) mkdirSync(join(x.point, `m${String(i).padStart(4, "0")}`));
  mkdirSync(join(x.point, "z"));
  writeFileSync(join(x.point, "z", "f.txt"), "SERVED-FILE");
  return x;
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
  test("servedWriteRoots compares by resolved path on both sides: a stop named through a link matches the root's real path, and a root named through a link matches the stop's", () => {
    const x = layout();
    const sub = join(x.point, "sub");
    mkdirSync(sub);
    // `<cwd>/home-link` -> the home: the stop spelled through it, as a home reached through a link (`/home -> /var/home`) is.
    const homeLink = join(x.cwd, "home-link");
    symlinkSync(x.home, homeLink);
    const linkedStop = join(homeLink, "Computer");
    expect(servedWriteRoots([x.point, sub, x.home, x.plain], new Set([linkedStop])).sort()).toEqual([x.point, sub].sort());
    // The other way round: the stop by its real path, the root through the link.
    expect(servedWriteRoots([join(homeLink, "Computer"), join(homeLink, "Computer", "sub")], new Set([x.point])).sort()).toEqual([x.point, sub].sort());
    // A stop whose parent is gone is kept as named (nothing to resolve) and matches only that spelling.
    expect(servedWriteRoots([x.point], new Set([join(x.cwd, "gone", "Computer")]))).toEqual([]);
  });
});

describe("a link at or below a stop serves nothing", () => {
  test("a stop that is itself a symbolic link serves nothing: its target is an ordinary root, and the result says why", () => {
    const x = layout();
    const target = temp("target");
    const stop = join(x.home, "Linked");
    symlinkSync(target, stop);
    expect(servedWriteRootsChecked([stop], new Set([stop]))).toEqual({ served: [], refused: [{ root: stop, stop, why: "stop-is-a-link" }] });
    // Named by the target's own path, the root lies under no stop: an ordinary root, nothing to say.
    expect(servedWriteRootsChecked([target], new Set([stop]))).toEqual({ served: [], refused: [] });
  });
  test("a root under the stop whose real path leaves it (a link below the stop) is not served; one that stays inside is", () => {
    const x = layout();
    const elsewhere = temp("elsewhere");
    symlinkSync(elsewhere, join(x.point, "out"));
    mkdirSync(join(x.point, "in"));
    const r = servedWriteRootsChecked([join(x.point, "out"), join(x.point, "in")], new Set([x.point]));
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
  function stage(kind: "record" | "tmpfs", log: string): string {
    const dir = temp("stage");
    const p = join(dir, "stand-in-mount");
    const body = kind === "record"
      ? `ls -A "$point" > '${log}'\nrm -rf "$point/.winter"\nexec "$@"`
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
    const x = mountHome();
    const d = computeDenyPaths({ sandboxSettings: { filesystem: { denyRead: ["/**/.env"] } } } as never);
    const lease = installHostCodeProtection({ revision: 1, denyReadPaths: [], denyWritePaths: [], walkStops: [x.point] });
    setPatternWalkBudgetForTest({ maxVisited: 300, maxMs: 60_000 });
    let out = "";
    try {
      const res = await runCommand({ command: `cat '${join(x.point, "z", "f.txt")}'; echo X > '${join(x.point, "w.txt")}' && echo POINTWROTE; cat '${join(x.home, ".env")}' 2>/dev/null; ls '${join(x.home, "big")}' 2>/dev/null | wc -l; echo end`, cwd: x.home, env: { ...process.env, TMPDIR: x.cwd }, timeoutMs: 30_000,
        settings: {} as SandboxSettings, writableRoots: [x.home, x.point], ...d, onStdout: (c: Buffer) => { out += c.toString(); }, onStderr: () => {} } as never) as { unfinishedReadWalks?: { folder: string; masked: string[] }[] };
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
  /** A command under a lease naming `stops`, with the given roots; what it printed and the result. */
  async function plainRun(cwd: string, roots: string[], stops: string[], command: string) {
    const lease = installHostCodeProtection({ revision: 1, denyReadPaths: [], denyWritePaths: [], walkStops: stops });
    let out = "", err = "";
    try {
      const res = await runCommand({ command, cwd, env: { ...process.env, TMPDIR: cwd }, timeoutMs: 30_000, settings: {} as SandboxSettings, writableRoots: roots,
        onStdout: (c: Buffer) => { out += c.toString(); }, onStderr: (c: Buffer) => { err += c.toString(); } } as never) as { servedRootsRefused?: { root: string; why: string }[] };
      return { out, err, refused: res.servedRootsRefused ?? [] };
    } finally { lease.close(); }
  }
  test("a link at the stop does not serve its target: the target keeps its project-folder hold, and the result names the refused root", async () => {
    const x = layout();
    const target = temp("target");
    const stop = join(x.home, "Linked");
    symlinkSync(target, stop);
    const r = await plainRun(x.cwd, [stop], [stop], `echo X > '${join(target, ".winter", "settings.json")}' 2>/dev/null && echo HOLDWROTE; echo X > '${join(target, "ok.txt")}' && echo TARGETWROTE; echo end`);
    console.log(`served-roots [link at the stop]: target hold wrote=${r.out.includes("HOLDWROTE")} target wrote=${r.out.includes("TARGETWROTE")} refused=${JSON.stringify(r.refused.map((f) => f.why))}`);
    expect(r.out).toContain("end");
    expect(r.out).toContain("TARGETWROTE");
    expect(r.out).not.toContain("HOLDWROTE");
    expect(r.refused.map((f) => f.why)).toEqual(["stop-is-a-link"]);
  }, 60_000);
  test("a root that only HOLDS a stop keeps its project-folder hold and the default protections outside the stop", async () => {
    const x = layout();
    writeFileSync(join(x.home, ".bashrc"), "# rc\n");
    const r = await plainRun(x.home, [x.home], [x.point], `echo X > '${join(x.home, ".winter", "settings.json")}' 2>/dev/null && echo HOLDWROTE; echo X >> '${join(x.home, ".bashrc")}' 2>/dev/null && echo RCWROTE; echo X > '${join(x.home, "ok.txt")}' && echo HOMEWROTE; echo end`);
    console.log(`served-roots [root holding a stop]: hold wrote=${r.out.includes("HOLDWROTE")} .bashrc wrote=${r.out.includes("RCWROTE")} home wrote=${r.out.includes("HOMEWROTE")}`);
    expect(r.out).toContain("end");
    expect(r.out).toContain("HOMEWROTE");
    expect(r.out).not.toContain("HOLDWROTE");
    expect(r.out).not.toContain("RCWROTE");
  }, 60_000);
  test("this machine's answer on nesting is said (the in-memory mount row runs only where it is allowed)", () => {
    console.log(`served-roots: bubblewrap inside bubblewrap here=${nests}`);
  });
});
