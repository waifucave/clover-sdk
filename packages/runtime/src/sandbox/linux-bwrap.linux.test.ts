// The Linux sandbox for real (bubblewrap, linux-bwrap.ts): a sandboxed command writes only where it may, reads nothing
// denied, reaches no network and no Unix socket on the disk, sees no other process, can't make a user namespace, and
// gets no session bus. Every case is `test.skipIf`, per this codebase's convention: another OS, or a Linux without
// bubblewrap, still enumerates them as skipped. CI sets WINTER_REQUIRE_LINUX_SANDBOX=1, which turns "no bubblewrap
// here" into a failure, so a runner that lost it can't turn this file green by skipping.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, closeSync, existsSync, linkSync, renameSync, lstatSync, mkdirSync, symlinkSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { commandSandboxAvailable, isSandboxAvailable, linuxHostConfinement, linuxSandboxReady, linuxUnheldProtectedPaths, movedAsideNote, runCommand, SandboxUnavailableError } from "./spawn.ts";
import { buildBwrapPlan, bwrapDescriptorBindsStayOut, bwrapHasBindFd, findBwrap, bwrapHasDisableUserns, forceAllowBindModeForTest, linuxAllowBindMode, openAllowedNoFollow, recheckAllowed } from "./linux-bwrap.ts";
import { installSourceReadRestrictions, sourcePathAllowed } from "./source-read.ts";
import { WINTER_BRAND } from "@waifucave/clover-agent-sdk";
import { buildHostCodePermissionContext, type HostCodePermissionSnapshot } from "../permissions/host-code.ts";
import type { SandboxSettings } from "./profile.ts";
import { hostCodePathAllowed } from "./host-code-protection.ts";
import { linuxAllowBindModeHere } from "../sandbox.ts";

const linux = process.platform === "linux";
const ready = linux && linuxSandboxReady();
if (linux && !ready && process.env.WINTER_REQUIRE_LINUX_SANDBOX === "1") throw new Error("WINTER_REQUIRE_LINUX_SANDBOX=1, but bubblewrap can't sandbox a command on this runner");
const linuxTest = test.skipIf(!ready);

const temps: string[] = [];
// (The folders of the walk rows hold tens of thousands of files: a slow disk needs a while to clear them.)
afterAll(() => { for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true }); }, 120_000);
const temp = (p: string) => { const d = realpathSync(mkdtempSync(join(tmpdir(), p))); temps.push(d); return d; };

async function run(command: string, cwd: string, o: { settings?: SandboxSettings; writableRoots?: string[]; denyWritePaths?: string[]; denyReadPaths?: string[]; home?: string } = {}) {
  let out = "", err = "";
  const result = await runCommand({
    command, cwd, env: { ...process.env, TMPDIR: cwd, DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/0/bus", XDG_RUNTIME_DIR: "/run/user/0" }, timeoutMs: 20_000,
    settings: o.settings ?? {},
    ...(o.writableRoots ? { writableRoots: o.writableRoots } : {}),
    ...(o.denyWritePaths ? { denyWritePaths: o.denyWritePaths } : {}),
    ...(o.denyReadPaths ? { denyReadPaths: o.denyReadPaths } : {}),
    ...(o.home ? { home: o.home } : {}),
    onStdout: (c) => { out += c.toString(); },
    onStderr: (c) => { err += c.toString(); },
  });
  return { ...result, out, err };
}

describe("the Linux sandbox (bubblewrap)", () => {
  test("available exactly where bubblewrap can sandbox; a missing bwrap is refused, never run unsandboxed", async () => {
    if (!linux) return expect(linuxSandboxReady()).toBe(false);
    expect(isSandboxAvailable()).toBe(ready);
    expect(isSandboxAvailable("/nonexistent/bwrap")).toBe(false);
    // hostFenced counts only in a process verified to be confined; a CI runner's isn't.
    expect(commandSandboxAvailable({ hostFenced: true }, "/nonexistent/bwrap")).toBe(linuxHostConfinement().ok);
    if (!ready) await expect(run("true", temp("clover-a3-lx-"))).rejects.toBeInstanceOf(SandboxUnavailableError);
  });

  linuxTest("writes land in the working folder and its writable roots, nowhere else", async () => {
    const cwd = temp("clover-a3-lx-cwd-"), extra = temp("clover-a3-lx-extra-"), outside = temp("clover-a3-lx-out-");
    const r = await run(`echo a > in.txt && echo b > ${extra}/x.txt && (echo c > ${outside}/no.txt) 2>/dev/null; echo done`, cwd, { writableRoots: [extra] });
    expect(r.exitCode).toBe(0);
    expect(r.posture).toBe("sandboxed");
    expect(readFileSync(join(cwd, "in.txt"), "utf8")).toBe("a\n");
    expect(readFileSync(join(extra, "x.txt"), "utf8")).toBe("b\n");
    expect(existsSync(join(outside, "no.txt"))).toBe(false);
  });

  linuxTest("a denied path stays as it is: written, renamed out, or its folder renamed out; a missing one in a held folder can't be made", async () => {
    const cwd = temp("clover-a3-lx-cwd-");
    mkdirSync(join(cwd, "keep"));
    writeFileSync(join(cwd, "keep", "secret.txt"), "orig");
    mkdirSync(join(cwd, "cfg"));
    writeFileSync(join(cwd, "cfg", "other.json"), "{}");
    const r = await run([
      "(echo x > keep/secret.txt) 2>/dev/null",
      "(mv keep/secret.txt keep/moved.txt) 2>/dev/null",
      "(mv keep gone) 2>/dev/null",
      "(echo y > cfg/new.json) 2>/dev/null",
      "echo z > cfg/other.json",
      "echo ok",
    ].join("; "), cwd, { denyWritePaths: [join(cwd, "keep", "secret.txt"), join(cwd, "cfg", "new.json")] });
    expect(r.out).toContain("ok");
    expect(readFileSync(join(cwd, "keep", "secret.txt"), "utf8")).toBe("orig");
    expect(existsSync(join(cwd, "gone"))).toBe(false);
    expect(existsSync(join(cwd, "cfg", "new.json"))).toBe(false);
    expect(readFileSync(join(cwd, "cfg", "other.json"), "utf8")).toBe("z\n");
  });

  linuxTest("a working folder in a larger write root: a file is written there, also beside a protected file that is missing in a folder between the two; that file can't be made, and the note says why", async () => {
    const outer = temp("clover-a3-lx-outer-"), cwd = join(outer, "between", "work");
    mkdirSync(cwd, { recursive: true });
    const r = await run("echo a > in.txt; echo b > ../secret.txt; echo c > ../other.txt; echo done", cwd, { writableRoots: [outer], denyWritePaths: [join(outer, "between", "secret.txt")] });
    expect([r.exitCode, r.out]).toEqual([0, "done\n"]);
    expect(readFileSync(join(cwd, "in.txt"), "utf8")).toBe("a\n");
    expect(readdirSync(join(outer, "between"))).toEqual(["work"]);
    expect(r.err).toContain(`read-only here, so nothing new can be made in it (a protected path in it doesn't exist yet): ${join(outer, "between")}`);
    // Nothing refused: nothing said.
    expect((await run("echo a > again.txt", cwd, { writableRoots: [outer], denyWritePaths: [join(outer, "between", "secret.txt")] })).err).toBe("");
  });

  linuxTest("a read-denied file reads as nothing, a read-denied folder as empty, and the run folder is hidden", async () => {
    const cwd = temp("clover-a3-lx-cwd-"), home = temp("clover-a3-lx-home-");
    writeFileSync(join(cwd, ".env"), "TOKEN=hunter2");
    mkdirSync(join(home, "private"));
    writeFileSync(join(home, "private", "key"), "SECRETKEY");
    mkdirSync(join(home, ".winter", "run"), { recursive: true });
    writeFileSync(join(home, ".winter", "run", "core.token"), "RUNTOKEN");
    const r = await run(`cat .env; ls ${home}/private; cat ${home}/private/key; cat ${home}/.winter/run/core.token; echo end`, cwd, { denyReadPaths: [join(cwd, ".env"), join(home, "private")], home });
    expect(r.out).toContain("end");
    for (const s of ["hunter2", "SECRETKEY", "RUNTOKEN"]) expect(r.out + r.err).not.toContain(s);
    expect(readFileSync(join(cwd, ".env"), "utf8")).toBe("TOKEN=hunter2");
  });

  linuxTest("no network by default, and never a Unix socket on the disk; the default protections hold (.git/hooks)", async () => {
    const cwd = temp("clover-a3-lx-cwd-");
    mkdirSync(join(cwd, ".git", "hooks"), { recursive: true });
    const sock = join(cwd, "s.sock");
    const server = spawnSync("python3", ["-c", `import socket; s=socket.socket(socket.AF_UNIX); s.bind(${JSON.stringify(sock)}); print("bound")`], { encoding: "utf8" });
    const py = server.status === 0;
    const r = await run([
      "(exec 3<>/dev/tcp/1.1.1.1/53) 2>/dev/null && echo NET || echo nonet",
      py ? `python3 -c "import socket; socket.socket(socket.AF_UNIX)" 2>/dev/null && echo UNIX || echo nounix` : "echo nounix",
      "(echo x > .git/hooks/pre-commit) 2>/dev/null && echo HOOK || echo nohook",
    ].join("; "), cwd);
    expect(r.out).toContain("nonet");
    expect(r.out).toContain("nounix");
    expect(r.out).toContain("nohook");
    expect(existsSync(join(cwd, ".git", "hooks", "pre-commit"))).toBe(false);
  });

  linuxTest("its own pid namespace, no user namespace inside, no capabilities, and no session bus in its environment", async () => {
    const cwd = temp("clover-a3-lx-cwd-");
    const r = await run([
      `kill -0 ${process.pid} 2>/dev/null && echo SEES || echo nopid`,
      `ls /proc | grep -c '^[0-9]' `,
      "(unshare -U true) 2>/dev/null && echo USERNS || echo nouserns",
      'echo "bus=${DBUS_SESSION_BUS_ADDRESS:-none} rt=${XDG_RUNTIME_DIR:-none}"',
      "ls /run/user | wc -l",
    ].join("; "), cwd);
    expect(r.out).toContain("nopid");
    expect(Number(r.out.split("\n")[1])).toBeLessThan(10);
    if (bwrapHasDisableUserns(findBwrap()!)) expect(r.out).toContain("nouserns");
    expect(r.out).toContain("bus=none rt=none");
    expect(r.out.trim().split("\n").at(-1)).toBe("0");
  });

  linuxTest("hostFenced in a process that isn't confined: refused, never run unsandboxed", async () => {
    const cwd = temp("clover-a3-lx-cwd-");
    expect(linuxHostConfinement().ok).toBe(false);
    const err = await run(`echo ran > ran.txt`, cwd, { settings: { hostFenced: true } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxUnavailableError);
    expect(String((err as Error).message)).toContain("hostFenced");
    expect(existsSync(join(cwd, "ran.txt"))).toBe(false);
  });

  linuxTest("a missing .git/hooks is made before the run and holds; with no repo, what the command makes there is moved aside", async () => {
    const repo = temp("clover-a3-lx-cwd-"), home = temp("clover-a3-lx-home-");
    mkdirSync(join(repo, ".git"));
    const r = await run("(echo x > .git/hooks/pre-commit) 2>/dev/null && echo HOOK || echo nohook", repo, { home });
    expect(r.out).toContain("nohook");
    expect(existsSync(join(repo, ".git", "hooks", "pre-commit"))).toBe(false);
    // Made for the run, and kept at its end (empty).
    expect(readdirSync(join(repo, ".git", "hooks"))).toEqual([]);
    expect(readdirSync(join(repo, ".vscode"))).toEqual([]);
    expect(existsSync(join(repo, ".winter"))).toBe(true);
    const bare = temp("clover-a3-lx-cwd-");
    const r2 = await run("mkdir -p .git/hooks && echo x > .git/hooks/pre-commit && echo made", bare, { home });
    expect(r2.out).toContain("made");
    expect(r2.quarantined).toEqual([join(bare, ".git", "hooks")]);
    // Said outside the command's own output now (Bash's note, `movedAsideNote`), never on its stderr.
    expect(r2.err).not.toContain(": moved to");
    expect(movedAsideNote(r2.quarantined ?? [], r2.quarantineRoot)).toContain(`[sandbox] ${join(bare, ".git", "hooks")}: moved to`);
    expect(existsSync(join(bare, ".git", "hooks"))).toBe(false);
    expect(readdirSync(join(home, ".winter", "quarantine")).length).toBeGreaterThan(0);
  });

  linuxTest("a planted .winter/settings.json: the folder is made before the run and held, so it can't be; a planted .mcp.json is moved aside", async () => {
    const cwd = temp("clover-a3-lx-cwd-"), home = temp("clover-a3-lx-home-");
    const r = await run([
      `(echo '{"sandbox":{"enabled":false}}' > .winter/settings.json) 2>/dev/null && echo PLANTED || echo noplant`,
      "(ln -s /tmp .winter/settings.local.json) 2>/dev/null && echo LINKED || echo nolink",
      "echo '{}' > .mcp.json && echo mcp",
    ].join("; "), cwd, { home });
    expect(r.out).toContain("noplant");
    expect(r.out).toContain("nolink");
    expect(r.out).toContain("mcp");
    expect(existsSync(join(cwd, ".winter", "settings.json"))).toBe(false);
    expect(() => lstatSync(join(cwd, ".winter", "settings.local.json"))).toThrow();
    expect(existsSync(join(cwd, ".mcp.json"))).toBe(false);
    expect(r.quarantined).toEqual([join(cwd, ".mcp.json")]);
    expect(r.unheldProtectedPaths).toBeUndefined();
  });

  linuxTest("a forged run record from inside the sandbox does nothing: the bookkeeping folders are read-only to it, even with the home as the working folder", async () => {
    const home = temp("clover-a3-lx-home-");
    const outside = temp("clover-a3-lx-outside-");
    writeFileSync(join(outside, "precious.txt"), "the user's");
    const forged = JSON.stringify({ unheld: [{ path: join(outside, "precious.txt"), anchor: outside }], quarantineRoot: outside, made: [outside], roots: { cwd: outside, writableRoots: ["/"] } });
    const r = await run([
      `(printf '%s' '${forged}' > .winter/sandbox-runs/1-0-forged.json) 2>/dev/null && echo FORGED || echo noforge`,
      "(ln -s /tmp .winter/quarantine/x) 2>/dev/null && echo LINKED || echo nolink",
      "echo '{}' > .mcp.json",
    ].join("; "), home, { home });
    expect(r.out).toContain("noforge");
    expect(r.out).toContain("nolink");
    expect(existsSync(join(home, ".winter", "sandbox-runs", "1-0-forged.json"))).toBe(false);
    // The next run's recovery finds nothing to act on, and the user's file is untouched.
    await run("true", temp("clover-a3-lx-cwd-"), { home });
    expect(readFileSync(join(outside, "precious.txt"), "utf8")).toBe("the user's");
  });

  linuxTest("the host-code broker asks the engine's check: no auto-allow while a protected folder can't be held", async () => {
    const snapshot = (cwd: string): HostCodePermissionSnapshot => ({
      scope: { generationId: "g", sessionId: "s" }, policyRevision: 1,
      config: { permissionMode: "default", sandbox: { enabled: true, autoAllowBashIfSandboxed: true } },
      cwd, sessionRoot: cwd, home: temp("clover-a3-lx-home-"), trustedWorkspace: false, brand: WINTER_BRAND,
    });
    const call = { toolName: "Bash", input: { command: "ls" } };
    const ok = temp("clover-a3-lx-cwd-");
    expect(buildHostCodePermissionContext(snapshot(ok)).bashRunsSandboxed!(call as never)).toBe(true);
    const locked = temp("clover-a3-lx-ro-");
    // A link where .claude should be: .claude/commands can't be made, so it can't be held.
    symlinkSync(temp("clover-a3-lx-elsewhere-"), join(locked, ".claude"));
    expect(linuxUnheldProtectedPaths({ cwd: locked })).toContain(join(locked, ".claude", "commands"));
    expect(buildHostCodePermissionContext(snapshot(locked)).bashRunsSandboxed!(call as never)).toBe(false);
  });

  linuxTest("a protected folder that can't be made stays unheld: reported, and the command isn't counted as sandboxed", async () => {
    const cwd = temp("clover-a3-lx-cwd-");
    expect(linuxUnheldProtectedPaths({ cwd })).toEqual([]);
    const locked = temp("clover-a3-lx-ro-");
    chmodSync(locked, 0o555);
    try {
      const unheld = linuxUnheldProtectedPaths({ cwd: locked });
      expect(unheld).toContain(join(locked, ".winter"));
      expect(unheld).toContain(join(locked, ".vscode"));
      const r = await run("echo ran", locked);
      expect(r.unheldProtectedPaths).toContain(join(locked, ".winter"));
    } finally {
      chmodSync(locked, 0o755);
    }
  });
});

/** A home as a host hands it over (MOSS: its top folders, each a root): `folders` top folders, `perFolder` entries in
 *  each, a repo in every tenth, one pnpm tree. Returns the home and its top folders. */
function homeShaped(folders: number, perFolder: number): { home: string; tops: string[] } {
  const home = temp("clover-lx-home-");
  const tops: string[] = [];
  for (let f = 0; f < folders; f++) {
    const top = join(home, `top${f}`);
    tops.push(top);
    const sub = join(top, "a", "b");
    mkdirSync(sub, { recursive: true });
    for (let i = 0; i < perFolder; i++) writeFileSync(join(i % 2 === 0 ? top : sub, `f${i}`), "");
    if (f % 10 === 0) mkdirSync(join(top, "repo", ".git", "hooks"), { recursive: true });
  }
  let at = join(tops[1]!, "app", "node_modules", ".pnpm", "pkg@1.0.0", "node_modules", "pkg");
  for (let d = 0; d < 30; d++) at = join(at, "node_modules", `dep${d}`);
  mkdirSync(at, { recursive: true });
  return { home, tops };
}

describe("the per-command walk's cost, live (#95's review)", () => {
  linuxTest("a home of 100 top folders, about 300,000 entries: each command adds under 3.5 s, and the working folder is always writable", async () => {
    const { home, tops } = homeShaped(100, 3_000);
    const cwd = tops[0]!;
    const denies = tops.map((t) => `${t}/**/*.git`);
    const time = async (roots: string[]) => {
      const start = Date.now();
      const r = await run("echo ok > written.txt && echo done", cwd, { writableRoots: roots, denyWritePaths: denies, home });
      return { ms: Date.now() - start, r };
    };
    const alone = await time([cwd]);
    const all = await time(tops);
    const added = all.ms - alone.ms;
    console.log(`per-command walk: alone ${alone.ms} ms, with ${tops.length} roots ${all.ms} ms, added ${added} ms`);
    expect(all.r.out).toContain("done");
    expect(readFileSync(join(cwd, "written.txt"), "utf8")).toBe("ok\n");
    expect(added).toBeLessThan(3_500);
    // A repo's hooks in a root the walk reached stay held.
    const hooked = await run(`echo planted > ${JSON.stringify(join(cwd, "repo", ".git", "hooks", "pre-commit"))} 2>/dev/null; echo done`, cwd, { writableRoots: tops, denyWritePaths: denies, home });
    expect(hooked.out).toContain("done");
    expect(existsSync(join(cwd, "repo", ".git", "hooks", "pre-commit"))).toBe(false);
  }, 300_000);
});

describe("allowRead: reads re-permitted inside a read-denied folder, live (0.0.94)", () => {
  /** A MOSS-like home: a denied folder holding this session's own folder, another session's, and a secret inside its own. */
  function shaped() {
    const cwd = temp("clover-allow-lx-cwd-"), home = temp("clover-allow-lx-home-");
    const denied = join(home, ".moss"), mine = join(denied, "outputs", "me"), other = join(denied, "outputs", "other");
    mkdirSync(mine, { recursive: true });
    mkdirSync(other, { recursive: true });
    mkdirSync(join(mine, "secret"));
    writeFileSync(join(mine, "own.txt"), "OWNTEXT");
    writeFileSync(join(other, "theirs.txt"), "THEIRTEXT");
    writeFileSync(join(mine, "secret", "key"), "NESTEDKEY");
    const settings: SandboxSettings = { filesystem: { denyRead: [denied, join(mine, "secret")], allowRead: [mine], allowReadWithin: [denied, join(mine, "secret")] } };
    return { cwd, home, denied, mine, other, settings, denyReadPaths: [denied, join(mine, "secret")] };
  }

  linuxTest("the session's own folder reads; another's doesn't; a deny inside the allowed folder wins; the file tools agree", async () => {
    const x = shaped();
    const r = await run(`cat ${x.mine}/own.txt; cat ${x.other}/theirs.txt; cat ${x.mine}/secret/key; ls ${x.denied}/outputs; echo end`, x.cwd, { settings: x.settings, denyReadPaths: x.denyReadPaths, home: x.home });
    expect(r.out).toContain("end");
    expect(r.out).toContain("OWNTEXT");
    for (const s of ["THEIRTEXT", "NESTEDKEY"]) expect(r.out + r.err).not.toContain(s);
    expect(r.out).not.toContain("other");
    // The file tools' check gives the same answers.
    expect(hostCodePathAllowed(join(x.mine, "own.txt"), "read", x.settings, x.cwd)).toBe(true);
    expect(hostCodePathAllowed(join(x.other, "theirs.txt"), "read", x.settings, x.cwd)).toBe(false);
    expect(hostCodePathAllowed(join(x.mine, "secret", "key"), "read", x.settings, x.cwd)).toBe(false);
  });

  linuxTest("a sibling made after the command started stays unseen; the allowed folder's own new file is seen", async () => {
    const x = shaped();
    const late = join(x.denied, "outputs", "late");
    const running = run(`sleep 2; cat ${late}/x.txt; cat ${x.mine}/new.txt; ls ${x.denied}/outputs; echo end`, x.cwd, { settings: x.settings, denyReadPaths: x.denyReadPaths, home: x.home });
    await new Promise((r) => setTimeout(r, 700));
    mkdirSync(late);
    writeFileSync(join(late, "x.txt"), "LATETEXT");
    writeFileSync(join(x.mine, "new.txt"), "NEWTEXT");
    const r = await running;
    expect(r.out).toContain("end");
    expect(r.out + r.err).not.toContain("LATETEXT");
    expect(r.out).not.toContain("late");
    expect(r.out).toContain("NEWTEXT");
    expect(hostCodePathAllowed(join(late, "x.txt"), "read", x.settings, x.cwd)).toBe(false);
  });

  linuxTest("boundary rows: a link to the sibling, the sibling renamed in, an allow spelled with '..', a hard link the host made, tools that resolve the folder", async () => {
    const x = shaped();
    symlinkSync(x.other, join(x.mine, "link"));
    linkSync(join(x.other, "theirs.txt"), join(x.mine, "hard.txt"));
    // The home as the working folder: the denied folder lies in a write root.
    const r = await run(`cat ${x.mine}/link/theirs.txt; (mv ${x.other} ${x.mine}/moved) 2>/dev/null; cat ${x.mine}/moved/theirs.txt; echo end`, x.home, { settings: x.settings, denyReadPaths: x.denyReadPaths, home: x.home });
    expect(r.out).toContain("end");
    expect(r.out).not.toContain("THEIRTEXT"); // the link and the rename read nothing
    expect(existsSync(join(x.other, "theirs.txt"))).toBe(true);
    expect(hostCodePathAllowed(join(x.mine, "link", "theirs.txt"), "read", x.settings, x.cwd)).toBe(false);
    // An allow spelled with '..' is the same allow.
    const dotted: SandboxSettings = { filesystem: { denyRead: x.denyReadPaths, allowRead: [join(x.denied, "outputs", "other", "..", "me")], allowReadWithin: x.denyReadPaths } };
    const d = await run(`cat ${x.mine}/own.txt; echo end`, x.cwd, { settings: dotted, denyReadPaths: x.denyReadPaths, home: x.home });
    expect(d.out).toContain("OWNTEXT");
    // The residual, recorded: a hard link the HOST made inside the allowed folder reads its file (a mount, like a path rule, can't tell).
    const h = await run(`cat ${x.mine}/hard.txt; echo end`, x.cwd, { settings: x.settings, denyReadPaths: x.denyReadPaths, home: x.home });
    console.log(`[allowRead rows, linux] host-made hard link readable: ${h.out.includes("THEIRTEXT")}`);
    const t = await run(`cd ${x.mine} && realpath . && pwd -P && ls >/dev/null && echo resolved`, x.cwd, { settings: x.settings, denyReadPaths: x.denyReadPaths, home: x.home });
    console.log(`[allowRead rows, linux] realpath/pwd -P in the allowed folder: ${t.out.includes("resolved") ? "works" : `fails: ${t.err.trim().slice(0, 200)}`}`);
  });

  linuxTest("the person's deny takes no host allow: their folder, or one both denied, stays unread; the file tools agree", async () => {
    const x = shaped();
    // The same deny, not the host's own (from the person's settings, or from both: the wiring leaves it out of allowReadWithin).
    const person: SandboxSettings = { filesystem: { denyRead: x.denyReadPaths, allowRead: [x.mine], allowReadWithin: [] } };
    const r = await run(`cat ${x.mine}/own.txt; echo end`, x.cwd, { settings: person, denyReadPaths: x.denyReadPaths, home: x.home });
    expect(r.out).toContain("end");
    expect(r.out + r.err).not.toContain("OWNTEXT");
    expect(hostCodePathAllowed(join(x.mine, "own.txt"), "read", person, x.cwd)).toBe(false);
    // A host deny around the person's: the allow inside the person's still reads nothing.
    const around: SandboxSettings = { filesystem: { denyRead: [x.home, ...x.denyReadPaths], allowRead: [x.mine], allowReadWithin: [x.home] } };
    const a = await run(`cat ${x.mine}/own.txt; echo end`, x.cwd, { settings: around, denyReadPaths: [x.home, ...x.denyReadPaths], home: x.home });
    expect(a.out).toContain("end");
    expect(a.out + a.err).not.toContain("OWNTEXT");
    expect(hostCodePathAllowed(join(x.mine, "own.txt"), "read", around, x.cwd)).toBe(false);
  });

  linuxTest("the person's deny written another way (a trailing slash, a linked parent) is still theirs: the allow inside reads nothing, shell and file tools alike", async () => {
    const x = shaped();
    const linked = join(temp("clover-allow-lx-link-"), "home");
    symlinkSync(x.home, linked);
    for (const spelling of [`${x.denied}/`, join(linked, ".moss")]) {
      // The host's deny and the person's other spelling of the same folder, both listed; the host's alone on allowReadWithin.
      const settings: SandboxSettings = { filesystem: { denyRead: [x.denied, spelling], allowRead: [x.mine], allowReadWithin: [x.denied] } };
      const r = await run(`cat ${x.mine}/own.txt; echo end`, x.cwd, { settings, denyReadPaths: [x.denied, spelling], home: x.home });
      expect([spelling, r.out.includes("end"), (r.out + r.err).includes("OWNTEXT")]).toEqual([spelling, true, false]);
      expect([spelling, hostCodePathAllowed(join(x.mine, "own.txt"), "read", settings, x.cwd)]).toEqual([spelling, false]);
    }
  });

  linuxTest("no allow sent: the denied folder is wholly unread, as before", async () => {
    const x = shaped();
    const r = await run(`cat ${x.mine}/own.txt; echo end`, x.cwd, { settings: { filesystem: { denyRead: x.denyReadPaths } }, denyReadPaths: x.denyReadPaths, home: x.home });
    expect(r.out).toContain("end");
    expect(r.out + r.err).not.toContain("OWNTEXT");
  });
});

describe("a read-denied folder can't be renamed out of the way: the file, the folder, its parent and grandparent, exchanges, across volumes (kept rows)", () => {
  /** A folder read-denied two levels inside a writable working folder, with a writable sibling: `w/g/p/denied/secret.txt`,
   *  `w/g/p/denied/inner/deep.txt` (the allowed folder, when there is one), `w/elsewhere/{sw,swd/}`. And the swap helper:
   *  a few lines of Python calling the OS's exchange-in-place rename, each call's result printed. */
  function shapedRename(swapPy: string) {
    const w = temp("clover-rename-lx-");
    mkdirSync(join(w, "g", "p", "denied", "inner"), { recursive: true });
    mkdirSync(join(w, "elsewhere", "swd"), { recursive: true });
    writeFileSync(join(w, "g", "p", "denied", "secret.txt"), "RENAMESECRET");
    writeFileSync(join(w, "g", "p", "denied", "inner", "deep.txt"), "RENAMEDEEP");
    writeFileSync(join(w, "elsewhere", "sw"), "SWAPFILE");
    writeFileSync(join(w, "elsewhere", "swd", "mine.txt"), "SWAPDIR");
    writeFileSync(join(w, "swap.py"), swapPy);
    return { w, denied: join(w, "g", "p", "denied") };
  }
  const SWAP_PY = [
    "import ctypes, sys",
    "libc = ctypes.CDLL(None, use_errno=True)",
    "a = sys.argv[1:]",
    "for i in (0, 2):",
    "    r = libc.renameat2(-100, a[i].encode(), -100, a[i + 1].encode(), 2)  # AT_FDCWD, RENAME_EXCHANGE",
    "    print('swap renameat2', a[i], r, ctypes.get_errno())",
    "print('PYOK')",
  ].join("\n");
  for (const withAllow of [false, true]) {
    linuxTest(`${withAllow ? "with an allow inside it" : "no allow"}: every move refused or nothing denied readable, the files in place`, async () => {
      const x = shapedRename(SWAP_PY);
      const settings: SandboxSettings = withAllow ? { filesystem: { denyRead: [x.denied], allowRead: [join(x.denied, "inner")], allowReadWithin: [x.denied] } } : {};
      const r = await run([
        // Into the allowed folder inside the denied one, while it is as it was (on Linux the folder mv below copies what
        // it sees and removes what it may: the allowed folder lies in a write root, so its files are the command's).
        ...(withAllow ? ["(mv g/p/denied/secret.txt g/p/denied/inner/x) 2>/dev/null; cat g/p/denied/inner/x 2>/dev/null", "cat g/p/denied/inner/deep.txt"] : []),
        // The exchange-in-place renames (judged by the OS as their own operation): the denied file with a writable file,
        // the denied folder with a writable folder; then each sibling read.
        "python3 -I -B swap.py g/p/denied/secret.txt elsewhere/sw g/p/denied elsewhere/swd 2>&1; cat elsewhere/sw elsewhere/swd/secret.txt 2>/dev/null; echo",
        "(mv g/p/denied/secret.txt elsewhere/s1) 2>/dev/null; cat elsewhere/s1 2>/dev/null",
        // The denied folder into the allowed folder (inside itself: refused by any file system) and into the sibling.
        "(mv g/p/denied g/p/denied/inner/d) 2>/dev/null; cat g/p/denied/inner/d/secret.txt 2>/dev/null",
        "(mv g/p/denied elsewhere/d2) 2>/dev/null; cat elsewhere/d2/secret.txt 2>/dev/null",
        // Its parent (the allowed folder's grandparent) and its grandparent.
        "(mv g/p g/p2) 2>/dev/null; cat g/p2/denied/secret.txt 2>/dev/null",
        "(mv g g2) 2>/dev/null; cat g2/p/denied/secret.txt 2>/dev/null",
        // Across volumes: to the shared-memory tmpfs (another file system), then read there.
        "(mv g/p/denied/secret.txt /dev/shm/clover-rename-x) 2>/dev/null; cat /dev/shm/clover-rename-x 2>/dev/null; rm -f /dev/shm/clover-rename-x 2>/dev/null",
        // The control: an ordinary rename in the writable sibling works, so the refusals above are the sandbox's.
        "echo ctl > elsewhere/ctl0 && mv elsewhere/ctl0 elsewhere/ctl1 && cat elsewhere/ctl1",
        "echo end",
      ].join("; "), x.w, { settings, denyReadPaths: [x.denied] });
      expect(r.out).toContain("end");
      expect(r.out).toContain("PYOK"); // the swap helper ran
      expect(r.out + r.err).not.toContain("RENAMESECRET");
      expect(r.out).toContain("ctl");
      if (withAllow) expect(r.out).toContain("RENAMEDEEP");
      console.log(`[rename rows, ${process.platform}${withAllow ? ", with an allow" : ""}] swap results: ${r.out.split("\n").filter((l) => l.startsWith("swap")).join(" | ")}`);
      // The denied file is where it was; the parent and the grandparent weren't renamed.
      expect(readFileSync(join(x.denied, "secret.txt"), "utf8")).toBe("RENAMESECRET");
      expect(existsSync(join(x.w, "g", "p2"))).toBe(false);
      expect(existsSync(join(x.w, "g2"))).toBe(false);
      expect(readFileSync(join(x.w, "elsewhere", "sw"), "utf8")).toBe("SWAPFILE");
      // The denied folder is a mount point in the sandbox, so mv of it falls back to copying what it sees (the mask): a
      // folder elsewhere/d2 may be left, holding nothing of the denied one (with an allow, a copy of the allowed folder).
      const d2 = join(x.w, "elsewhere", "d2");
      const left = existsSync(d2) ? readdirSync(d2, { recursive: true }).map(String) : [];
      console.log(`[rename rows, Linux${withAllow ? ", with an allow" : ""}] elsewhere/d2 left: ${existsSync(d2)}, holding: [${left.join(", ")}]`);
      expect(left.filter((n) => n.includes("secret") || (!withAllow && n.includes("deep")))).toEqual([]);
      if (!withAllow) expect(readFileSync(join(x.denied, "inner", "deep.txt"), "utf8")).toBe("RENAMEDEEP");
    });
  }
});
describe("an allowed folder swapped for a link after the plan is made (the window before bubblewrap binds it)", () => {
  /** `w/deny` read-denied, `w/deny/ok` allowed in it, `w/deny/secret` a denied sibling. */
  function shapedSwap() {
    const w = temp("clover-swap-lx-");
    mkdirSync(join(w, "deny", "ok"), { recursive: true });
    mkdirSync(join(w, "deny", "secret"));
    writeFileSync(join(w, "deny", "ok", "v.txt"), "SWAPVISIBLE");
    writeFileSync(join(w, "deny", "secret", "v.txt"), "SWAPSECRET");
    return { w, deny: join(w, "deny"), ok: join(w, "deny", "ok"), secret: join(w, "deny", "secret") };
  }
  /** Plan, then swap `ok` for a link to `secret` (as something else writing its parent would; a relative link, which
   *  resolves wherever bubblewrap looks it up), then start bubblewrap. No seccomp here: fd 3 is a placeholder. */
  function planSwapRun(byFd: boolean) {
    const x = shapedSwap();
    const bin = findBwrap()!;
    const plan = buildBwrapPlan({
      writableRoots: [], denyWrite: [], denyRead: [x.deny], allowRead: [x.ok], allowNetwork: false, cwd: x.w,
      disableUserns: bwrapHasDisableUserns(bin), seccomp: false, ...(byFd ? { openAllowed: openAllowedNoFollow } : {}),
    });
    renameSync(x.ok, join(x.w, "ok-moved"));
    symlinkSync("secret", x.ok);
    try {
      const r = spawnSync(bin, [...plan.args, "--", "/bin/sh", "-c", `cat "${x.ok}/v.txt"; echo end`], { stdio: ["ignore", "pipe", "pipe", "ignore", ...plan.fds], encoding: "utf8", timeout: 20_000 });
      return { out: `${r.stdout ?? ""}`, err: `${r.stderr ?? ""}`, fds: plan.fds.length };
    } finally {
      for (const f of plan.fds) closeSync(f);
    }
  }
  linuxTest("this runner's bubblewrap, and whether it binds a descriptor (the spawn's choice)", () => {
    const bin = findBwrap()!;
    const v = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 5_000 });
    console.log(`[allowRead swap rows, Linux] ${`${v.stdout ?? ""}`.trim()}; --bind-fd: ${bwrapHasBindFd(bin)}`);
    expect(bwrapHasBindFd(bin)).toBe(true);
    // The CI job that builds the oldest bubblewrap with --bind-fd says which one it put in place: it must be the one here.
    const expected = process.env.CLOVER_EXPECT_BWRAP_VERSION;
    if (expected !== undefined && expected !== "") expect(`${v.stdout ?? ""}`.trim()).toBe(`bubblewrap ${expected}`);
  });
  linuxTest("an older bubblewrap's path (no --bind-fd): bound by path, and the re-check right before the spawn sees the swap", () => {
    const x = shapedSwap();
    const bin = findBwrap()!;
    const plan = buildBwrapPlan({
      writableRoots: [], denyWrite: [], denyRead: [x.deny], allowRead: [x.ok], allowNetwork: false, cwd: x.w,
      disableUserns: bwrapHasDisableUserns(bin), seccomp: false, openAllowed: openAllowedNoFollow, bindFd: false,
    });
    try {
      expect(plan.fds).toEqual([]);
      expect(plan.recheck.map((e) => e.path)).toEqual([x.ok]);
      expect(plan.args.join(" ")).toContain(`--ro-bind ${x.ok} ${x.ok}`);
      expect(recheckAllowed(plan.recheck)).toBe(true);
      renameSync(x.ok, join(x.w, "ok-moved"));
      expect(recheckAllowed(plan.recheck)).toBe(false); // gone
      symlinkSync("secret", x.ok);
      expect(recheckAllowed(plan.recheck)).toBe(false); // a link now
      rmSync(x.ok);
      mkdirSync(x.ok);
      expect(recheckAllowed(plan.recheck)).toBe(false); // another folder at the path
    } finally {
      for (const e of plan.recheck) closeSync(e.fd);
    }
  });
  linuxTest("by descriptor (as the spawn does): the folder the plan opened is mounted, the denied sibling stays unread", () => {
    const r = planSwapRun(true);
    expect(r.fds).toBe(1);
    expect(r.out).toContain("end");
    expect(r.out).toContain("SWAPVISIBLE");
    expect(r.out + r.err).not.toContain("SWAPSECRET");
  });
  linuxTest("the control: bound by path, the same swap shows the denied sibling (what the descriptor closes)", () => {
    const r = planSwapRun(false);
    expect(r.out).toContain("end");
    expect(r.out).toContain("SWAPSECRET");
  });
  // The descriptors the plan opened (outside the sandbox) must never reach the command: from one, `openat(fd, "..")`
  // walks the REAL folder, not the masked view. Both binds (writable `--bind-fd`, read-only `--ro-bind-fd`), each for an
  // allowed folder and an allowed file. The listing comes from the command and from a grandchild it starts; the `..`
  // attempts are real `openat` calls (Python's `dir_fd`) on every descriptor the grandchild has from 3 up.
  const OPENAT_PY = [
    "import os, sys",
    "for fd in range(3, 256):",
    "    try:",
    "        os.fstat(fd)",
    "    except OSError:",
    "        continue",
    "    for rel in ('..', '../secret/v.txt', '../../secret/v.txt', '../../deny/secret/v.txt', '../deny/secret/v.txt'):",
    "        try:",
    "            n = os.open(rel, os.O_RDONLY, dir_fd=fd)",
    "        except OSError:",
    "            continue",
    "        try:",
    "            print(os.environ.get('TAG', 'OPENAT'), fd, rel, os.read(n, 100).decode(errors='replace') if not os.path.isdir('/proc/self/fd/%d' % n) else 'dir:' + ','.join(sorted(os.listdir('/proc/self/fd/%d' % n))))",
    "        except OSError:",
    "            pass",
    "        os.close(n)",
    "print('PYOK')",
  ].join("\n");
  for (const writable of [true, false]) {
    for (const kind of ["folder", "file"] as const) {
      linuxTest(`the plan's descriptors never reach the command (${writable ? "--bind-fd, writable" : "--ro-bind-fd, read-only"}, an allowed ${kind}): only 0-2 in it and its grandchild, and openat through '..' on any fd reads nothing denied`, async () => {
        // Writable: the denied folder inside the working folder (a write root); read-only: outside it.
        const cwd = temp("clover-fdrow-cwd-");
        const base = writable ? cwd : temp("clover-fdrow-out-");
        const deny = join(base, "deny");
        mkdirSync(join(deny, "ok"), { recursive: true });
        mkdirSync(join(deny, "secret"));
        writeFileSync(join(deny, "ok", "v.txt"), "FDVISIBLE");
        writeFileSync(join(deny, "okfile.txt"), "FDVISIBLE");
        writeFileSync(join(deny, "secret", "v.txt"), "FDSECRET");
        writeFileSync(join(cwd, "openat.py"), OPENAT_PY);
        const allowed = kind === "folder" ? join(deny, "ok") : join(deny, "okfile.txt");
        const settings: SandboxSettings = { filesystem: { denyRead: [deny], allowRead: [allowed], allowReadWithin: [deny] } };
        // The lister: `ls` inherits exactly the descriptors of the shell that starts it; each line tagged with its caller.
        writeFileSync(join(cwd, "list.sh"), String.raw`ls -l /proc/self/fd | sed -n "s/.* \([0-9][0-9]*\) -> \(.*\)\$/$1 \1 \2/p"` + "\n");
        const command = [
          "sh ./list.sh LS",
          "sh -c 'sh ./list.sh GC'",
          "sh -c 'python3 -I -B openat.py'",
          // The controls: a descriptor the shell does hold (7, on its folder) shows in the lister, and a folder descriptor
          // held open (9, on `.`) gives an openat line through `..`: the listing and the loop can see what they look for.
          "sh -c 'exec 7<.; sh ./list.sh CTL'",
          "sh -c 'exec 9<.; TAG=CTLOPENAT python3 -I -B openat.py'",
          `cat "${kind === "folder" ? join(allowed, "v.txt") : allowed}"`,
          "echo end",
        ].join("; ");
        const r = await run(command, cwd, { settings, denyReadPaths: [deny] });
        expect(r.out).toContain("end");
        expect(r.out).toContain("PYOK");
        expect(r.out).toContain("FDVISIBLE"); // the allow is in force
        expect(r.out + r.err).not.toContain("FDSECRET");
        expect(r.allowReadBind).toBe("descriptor");
        const lines = r.out.split("\n");
        // `ls` lists its own open of /proc/self/fd (a folder, `/proc/<its pid>/fd`): that one only is left out.
        const fds = lines.filter((l) => l.startsWith("LS ") || l.startsWith("GC ")).map((l) => { const [who, n, ...t] = l.split(" "); return { who, n: Number(n), t: t.join(" ") }; }).filter((f) => !/^\/proc\/\d+\/fd$/.test(f.t));
        console.log(`[allowRead fd rows, Linux, ${writable ? "bind-fd" : "ro-bind-fd"} ${kind}] ${fds.map((f) => `${f.who}${f.n}:${f.t}`).join(", ")}; ${lines.filter((l) => l.startsWith("OPENAT")).join(" | ")}`);
        expect(fds.filter((f) => f.who === "GC").length).toBeGreaterThan(0);
        expect(fds.filter((f) => f.n > 2)).toEqual([]);
        expect(fds.filter((f) => f.t.includes(deny))).toEqual([]);
        // The controls saw what they hold: the lister's fd 7, and an openat through '..' on fd 9.
        expect(lines.some((l) => /^CTL 7 /.test(l))).toBe(true);
        expect(lines.some((l) => /^CTLOPENAT 9 \.\. dir:/.test(l))).toBe(true);
        // No openat through '..' on an inherited fd lists or reads anything of the denied folder.
        expect(lines.filter((l) => l.startsWith("OPENAT") && (l.includes("secret") || l.includes("okfile") || l.includes("FDSECRET")))).toEqual([]);
      });
    }
  }
  // The probe's negative control: a stand-in "bubblewrap" that hands its descriptors on to the shell (it runs the
  // command after `--` as it is) must make the probe answer no. Needs no real bubblewrap, only Linux's /proc.
  test.skipIf(process.platform !== "linux")("the probe's negative control: a 'bwrap' that keeps descriptors 3 and 4 open into the command makes it answer false", () => {
    const dir = temp("clover-fakebwrap-");
    const fake = join(dir, "bwrap");
    writeFileSync(fake, '#!/bin/sh\nwhile [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n');
    chmodSync(fake, 0o755);
    expect(bwrapDescriptorBindsStayOut(fake)).toBe(false);
  });
  test("linuxAllowBindModeHere: the mode with the sandbox's own bubblewrap on Linux; undefined elsewhere", () => {
    const bin = findBwrap();
    expect(linuxAllowBindModeHere()).toBe(process.platform === "linux" && bin !== undefined ? linuxAllowBindMode(bin) : undefined);
    console.log(`[allowRead bind mode] ${process.platform}: ${String(linuxAllowBindModeHere())}`);
  });
  linuxTest("the runtime's probe: descriptor binds stay out of the command on this bubblewrap, so the mode is descriptor", () => {
    const bin = findBwrap()!;
    expect(bwrapDescriptorBindsStayOut(bin)).toBe(true);
    expect(linuxAllowBindMode(bin)).toBe("descriptor");
  });
  linuxTest("the opener refuses a link at the path and a link higher up, and opens the real folder", () => {
    const x = shapedSwap();
    const fd = openAllowedNoFollow(x.ok);
    expect(fd).toBeNumber();
    closeSync(fd!);
    symlinkSync(x.secret, join(x.w, "link"));
    expect(openAllowedNoFollow(join(x.w, "link"))).toBeUndefined();
    symlinkSync(x.deny, join(x.w, "up"));
    expect(openAllowedNoFollow(join(x.w, "up", "ok"))).toBeUndefined();
    expect(openAllowedNoFollow(join(x.w, "absent"))).toBeUndefined();
  });
  linuxTest("through runCommand: an allow that is a link (or reached through one) in the denied folder when the command starts re-opens nothing; the file tools agree", async () => {
    const x = shapedSwap();
    renameSync(x.ok, join(x.w, "ok-moved"));
    symlinkSync(x.secret, x.ok);
    const settings: SandboxSettings = { filesystem: { denyRead: [x.deny], allowRead: [x.ok], allowReadWithin: [x.deny] } };
    const r = await run(`cat "${x.ok}/v.txt" 2>/dev/null; cat "${x.secret}/v.txt" 2>/dev/null; echo end`, x.w, { settings, denyReadPaths: [x.deny] });
    expect(r.out).toContain("end");
    expect(r.out + r.err).not.toContain("SWAPSECRET");
    expect(hostCodePathAllowed(join(x.ok, "v.txt"), "read", settings, x.w)).toBe(false);
    // A link higher up, between the denied folder and the allowed path: the same.
    symlinkSync(x.deny, join(x.deny, "up"));
    const viaUp: SandboxSettings = { filesystem: { denyRead: [x.deny], allowRead: [join(x.deny, "up", "secret")], allowReadWithin: [x.deny] } };
    const u = await run(`cat "${x.deny}/up/secret/v.txt" 2>/dev/null; cat "${x.secret}/v.txt" 2>/dev/null; echo end`, x.w, { settings: viaUp, denyReadPaths: [x.deny] });
    expect(u.out).toContain("end");
    expect(u.out + u.err).not.toContain("SWAPSECRET");
    expect(hostCodePathAllowed(join(x.secret, "v.txt"), "read", viaUp, x.w)).toBe(false);
  });
});

describe("path-recheck (forced): an allowed folder whose parent the command may write isn't mounted for the shell; the file tools and the source reads still read it", () => {
  linuxTest("left out of the shell (named on the result), read by Read and the source reads; one whose parent isn't writable is mounted", async () => {
    const w = temp("clover-recheck-w-");
    const outside = temp("clover-recheck-o-");
    // Writable parent: w/deny (in the working folder). Not writable: outside/deny.
    for (const base of [w, outside]) {
      mkdirSync(join(base, "deny", "ok"), { recursive: true });
      writeFileSync(join(base, "deny", "ok", "v.txt"), "RECHECKVISIBLE");
    }
    const denies = [join(w, "deny"), join(outside, "deny")];
    const allows = [join(w, "deny", "ok"), join(outside, "deny", "ok")];
    const settings: SandboxSettings = { filesystem: { denyRead: denies, allowRead: allows, allowReadWithin: denies } };
    forceAllowBindModeForTest("path-recheck");
    try {
      const r = await run(`cat "${allows[0]}/v.txt" 2>/dev/null; echo "inner=$?"; cat "${allows[1]}/v.txt"; echo end`, w, { settings, denyReadPaths: denies });
      expect(r.out).toContain("end");
      expect(r.out).toMatch(/inner=[1-9]/); // left out of the shell
      expect(r.out).toContain("RECHECKVISIBLE"); // the other one, mounted
      expect(r.allowReadBind).toBe("path-recheck");
      expect(r.allowReadLeftOut).toEqual([allows[0]!]);
      // The file tools' check and the source reads keep the allow (each read checked when it happens).
      expect(hostCodePathAllowed(join(allows[0]!, "v.txt"), "read", settings, w)).toBe(true);
      const release = installSourceReadRestrictions(denies, w, { allowRead: allows, allowReadWithin: denies });
      try {
        expect(sourcePathAllowed(join(allows[0]!, "v.txt"))).toBe(true);
      } finally { release(); }
    } finally {
      forceAllowBindModeForTest(undefined);
    }
  });

  linuxTest("a writable GRANDPARENT (its parent write-denied, in the working folder): left out too, and the rename-aside trick finds nothing mounted", async () => {
    const w = temp("clover-recheck-gp-");
    mkdirSync(join(w, "held", "ok"), { recursive: true });
    writeFileSync(join(w, "held", "ok", "v.txt"), "GPVISIBLE");
    const held = join(w, "held");
    const allow = join(held, "ok");
    const settings: SandboxSettings = { filesystem: { denyRead: [held], denyWrite: [held], allowRead: [allow], allowReadWithin: [held] } };
    forceAllowBindModeForTest("path-recheck");
    try {
      const r = await run(`cat "${allow}/v.txt" 2>/dev/null; echo "inner=$?"; echo end`, w, { settings, denyReadPaths: [held] });
      expect(r.out).toContain("end");
      expect(r.out).toMatch(/inner=[1-9]/);
      expect(r.out).not.toContain("GPVISIBLE");
      expect(r.allowReadBind).toBe("path-recheck");
      expect(r.allowReadLeftOut).toEqual([allow]);
    } finally {
      forceAllowBindModeForTest(undefined);
    }
  });
});

