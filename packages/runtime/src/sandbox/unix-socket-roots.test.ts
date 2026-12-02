// macOS: Unix sockets by path (`SandboxSettings.unixSocketRoots`): the profile text everywhere, the real sandbox on a Mac.
import { describe, expect, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { buildSeatbeltProfile, type SandboxSettings } from "./profile.ts";
import { spawnSync } from "node:child_process";
import { checkedUnixSocketRoots, checkSocketRootDevices, checkSocketRootsAreVolumes, runCommand } from "./spawn.ts";
import { homedir } from "node:os";

describe("the Seatbelt profile's Unix socket rule", () => {
  test("after (deny network*): bind, inbound and outbound by subpath for each root; none for no root, '/', a relative path or a network-allowed run", () => {
    const p = buildSeatbeltProfile({ cwd: "/tmp/w", allowNetwork: false, unixSocketRoots: ["/private/tmp/w/scratch", "/private/tmp/w/scratch", "/"] });
    expect(p).toContain('(deny network*)\n(allow network-bind (local unix-socket (subpath "/private/tmp/w/scratch")))');
    expect(p).toContain('(allow network-outbound (remote unix-socket (subpath "/private/tmp/w/scratch")))');
    expect(p.split('(allow network-bind (local unix-socket').length - 1).toBe(1); // a root twice is one rule; "/" none
    expect(buildSeatbeltProfile({ cwd: "/tmp/w", allowNetwork: false })).not.toContain("unix-socket");
    expect(buildSeatbeltProfile({ cwd: "/tmp/w", allowNetwork: false, unixSocketRoots: ["rel/path"] })).not.toContain("unix-socket");
    expect(buildSeatbeltProfile({ cwd: "/tmp/w", allowNetwork: true, unixSocketRoots: ["/x"] })).not.toContain("unix-socket");
    expect(buildSeatbeltProfile({ cwd: "/tmp/w", allowNetwork: false, unixSocketRoots: ['/a"b'] })).toContain('(subpath "/a\\"b")');
  });
});

const py = (body: string): string => `python3 - <<'PY'\nimport socket,os,errno\ntry:\n${body.split("\n").map((l) => `    ${l}`).join("\n")}\n    print('OK')\nexcept OSError as e:\n    print('ERR', errno.errorcode.get(e.errno, e.errno))\nPY`;

describe.skipIf(process.platform !== "darwin")("the rule on the real macOS sandbox", () => {
  test("a socket in the root is made and connected to; elsewhere, through a link, and outside the root are refused; other kinds of network stay refused", async () => {
    const base = realpathSync(mkdtempSync("/tmp/clover-us-"));
    const own = join(base, "own"), other = join(base, "other");
    mkdirSync(own); mkdirSync(other);
    symlinkSync(join(other, "s.sock"), join(own, "link"));
    const settings = (roots: string[] | undefined): SandboxSettings => ({ filesystem: { allowWrite: [base] }, ...(roots !== undefined ? { unixSocketRoots: roots, unixSocketRootsAllowMovesIn: true } : {}) } as SandboxSettings);
    const go = async (command: string, roots: string[] | undefined): Promise<string> => {
      let out = "";
      await runCommand({ command, cwd: base, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: base, TMPDIR: base }, timeoutMs: 30_000, settings: settings(roots), writableRoots: [base], onStdout: (c) => { out += c.toString("utf8"); }, onStderr: (c) => { out += c.toString("utf8"); } });
      return out.trim();
    };
    expect(await go(py(`a=socket.socket(socket.AF_UNIX);a.bind('${own}/a.sock');a.listen(1)\nc=socket.socket(socket.AF_UNIX);c.connect('${own}/a.sock')`), [own])).toBe("OK");
    expect(await go(py(`a=socket.socket(socket.AF_UNIX);a.bind('${other}/b.sock')`), [own])).toBe("ERR EPERM");
    expect(await go(py(`a=socket.socket(socket.AF_UNIX);a.bind('${other}/s.sock');a.listen(1)\nos.system('true')`), undefined)).toBe("ERR EPERM");
    expect(await go(py(`c=socket.socket(socket.AF_UNIX);c.connect('/var/run/syslog')`), [own])).toBe("ERR EPERM");
    expect(await go(py(`c=socket.socket();c.connect(('127.0.0.1',1))`), [own])).toBe("ERR EPERM");
    // (A link in the root to a socket outside it is proved with a live listener in the next test: there the target exists, so a refusal is the rule's, not a missing file.)
  });

  // The link boundary, proved with a REAL listener of our own outside the root (a throwaway socket in a fresh test folder; no engine, no real agent or system socket): a connect
  // that reaches it is counted. Both a symlink and a hard link placed in the root must be refused while the listener is up, and a hard link cannot be made from inside the sandbox.
  test("a symlink and a hard link in the root to a live socket outside it never reach it; the sandbox cannot make that hard link either", async () => {
    const base = realpathSync(mkdtempSync("/tmp/clover-ul-"));
    const own = join(base, "own"), other = join(base, "other");
    mkdirSync(own); mkdirSync(other);
    let reached = 0;
    const server = createServer((c) => { reached++; c.end(); });
    await new Promise<void>((resolve) => server.listen(join(other, "s.sock"), resolve));
    try {
      symlinkSync(join(other, "s.sock"), join(own, "sym.sock"));
      linkSync(join(other, "s.sock"), join(own, "hard.sock"));
      const go = async (command: string): Promise<string> => {
        let out = "";
        await runCommand({ command, cwd: own, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: base, TMPDIR: base }, timeoutMs: 30_000, settings: { filesystem: { allowWrite: [base] }, unixSocketRoots: [own], unixSocketRootsAllowMovesIn: true } as SandboxSettings, writableRoots: [base], onStdout: (c) => { out += c.toString(); } });
        return out.trim();
      };
      const conn = (name: string): string => py(`c=socket.socket(socket.AF_UNIX);c.connect('${name}')`);
      // The hard-link result under BOTH lookup orders, repeated on fresh links (20 each): which name the kernel reports for a file with several names can depend on its name cache, and
      // Seatbelt matches a vnode's path. Any `OK` is a hole, never a flake.
      const again: string[] = [];
      for (let i = 0; i < 20; i++) {
        // (a) the socket looked up through its OUTSIDE name first (from outside, then from inside the sandbox), then the connect through the link in the root.
        linkSync(join(other, "s.sock"), join(own, `a${i}.sock`));
        statSync(join(other, "s.sock"));
        again.push(`a${i}:` + await go(py(`os.stat('${join(other, "s.sock")}')\nc=socket.socket(socket.AF_UNIX);c.connect('a${i}.sock')`)));
        // (b) the link's name touched first, then the connect.
        linkSync(join(other, "s.sock"), join(own, `b${i}.sock`));
        statSync(join(own, `b${i}.sock`));
        again.push(`b${i}:` + await go(py(`os.stat('b${i}.sock')\nc=socket.socket(socket.AF_UNIX);c.connect('b${i}.sock')`)));
      }
      expect(again.filter((r) => !r.endsWith(":ERR EPERM"))).toEqual([]);
      const results = { symlink: await go(conn("sym.sock")), hard: await go(conn("hard.sock")), makeHard: await go(py(`os.link('${join(other, "s.sock")}','${join(own, "made.sock")}')`)) };
      console.log(`mq unix-socket link boundary (macOS): ${JSON.stringify(results)} reached=${reached}`);
      await new Promise((r) => setTimeout(r, 200));
      expect(results.symlink).toBe("ERR EPERM");
      expect(results.hard).toBe("ERR EPERM");
      expect(results.makeHard).toMatch(/^ERR (EPERM|EACCES)$/);
      expect(reached).toBe(0);
    } finally { server.close(); rmSync(base, { recursive: true, force: true }); }
  });
});

describe("unixSocketRoots must lie inside the command's own write roots and never open the home", () => {
  test("refused: outside every write root, the home, a folder above it, '/', a relative path; accepted: a folder inside a write root", () => {
    const base = realpathSync(mkdtempSync("/tmp/clover-ur-"));
    const own = join(base, "own"); mkdirSync(own);
    try {
      expect(checkedUnixSocketRoots([own], [base], ["/nonexistent-home"])).toEqual([own]);
      expect(checkedUnixSocketRoots([base], [base], [undefined])).toEqual([base]);
      expect(() => checkedUnixSocketRoots([own], [join(base, "else")], [])).toThrow(/not inside one of the command's own write roots/);
      expect(() => checkedUnixSocketRoots([homedir()], [homedir()], [homedir()])).toThrow(/home folder or a folder above it/);
      expect(() => checkedUnixSocketRoots([join(homedir(), "..")], ["/"], [homedir()])).toThrow(/home folder or a folder above/);
      expect(() => checkedUnixSocketRoots(["/"], ["/"], [])).toThrow(/every Unix socket/);
      expect(() => checkedUnixSocketRoots(["rel/own"], [base], [])).toThrow(/not an absolute path/);
      expect(() => checkedUnixSocketRoots([own], [], [])).toThrow(/write roots/);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });
  test.skipIf(process.platform !== "darwin")("the real run refuses a root that is not inside its write roots, with the reason, and runs nothing", async () => {
    const base = realpathSync(mkdtempSync("/tmp/clover-ur2-"));
    const outside = realpathSync(mkdtempSync("/tmp/clover-ur3-"));
    try {
      const marker = join(base, "ran");
      await expect(runCommand({ command: `touch '${marker}'`, cwd: base, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, timeoutMs: 10_000, settings: { filesystem: { allowWrite: [base] }, unixSocketRoots: [outside] } as SandboxSettings, writableRoots: [base] })).rejects.toThrow(/not inside one of the command's own write roots/);
      expect(existsSync(marker)).toBe(false);
    } finally { rmSync(base, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
  });
});

// A socket root keeps a command away from sockets it cannot MOVE in; a move in is possible from any place it can write on the same disk (Seatbelt judges the socket's current path). So the run is
// refused unless every other write place is on another disk, or the host accepts the limit.
describe("unixSocketRoots and the disk: a write place outside the roots on the same disk is refused unless the host accepts moves in", () => {
  test("the check: a place on the roots' disk is refused; one inside a root, an absent one in a place of another disk, and the flag are not; a place that doesn't exist is judged by its nearest folder", () => {
    const base = realpathSync(mkdtempSync("/tmp/clover-ud-"));
    const own = join(base, "own"), sibling = join(base, "sibling"); mkdirSync(own); mkdirSync(sibling);
    try {
      expect(() => checkSocketRootDevices([own], [own, sibling], false)).toThrow(/same disk as a socket folder/);
      expect(() => checkSocketRootDevices([own], [join(base, "not-yet", "deeper")], false)).toThrow(/same disk/);
      expect(() => checkSocketRootDevices([own], [join(own, "inner"), null, undefined, ""], false)).not.toThrow();
      expect(() => checkSocketRootDevices([own], [sibling], true)).not.toThrow();
      expect(() => checkSocketRootDevices([], [sibling], false)).not.toThrow();
    } finally { rmSync(base, { recursive: true, force: true }); }
  });

  test("the roots must be the mount points of their own volumes: a folder inside a volume is refused, a mount point passes, the flag allows", () => {
    const base = realpathSync(mkdtempSync("/tmp/clover-uv-"));
    const own = join(base, "own"); mkdirSync(own);
    try {
      expect(() => checkSocketRootsAreVolumes([own], false)).toThrow(/not the root of its own volume/);
      expect(() => checkSocketRootsAreVolumes([join(base, "absent")], false)).toThrow(/not the root of its own volume/);
      expect(() => checkSocketRootsAreVolumes([own], true)).not.toThrow();
      expect(() => checkSocketRootsAreVolumes([], false)).not.toThrow();
      if (process.platform === "darwin") expect(() => checkSocketRootsAreVolumes(["/dev"], false)).not.toThrow(); // a mount point (devfs)
    } finally { rmSync(base, { recursive: true, force: true }); }
  });

  test.skipIf(process.platform !== "darwin")("the real run: a write root on the roots' disk is refused with the reason and runs nothing; with the flag it runs", async () => {
    const base = realpathSync(mkdtempSync("/tmp/clover-ud2-"));
    const own = join(base, "own"); mkdirSync(own);
    try {
      const marker = join(own, "ran");
      const go = (flag: boolean) => runCommand({ command: `touch '${marker}'`, cwd: own, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: base, TMPDIR: own }, timeoutMs: 20_000, settings: { filesystem: { allowWrite: [base] }, unixSocketRoots: [own], ...(flag ? { unixSocketRootsAllowMovesIn: true } : {}) } as SandboxSettings, writableRoots: [base] });
      await expect(go(false)).rejects.toThrow(/same disk as a socket folder/);
      expect(existsSync(marker)).toBe(false);
      const accepted = await go(true);
      expect(existsSync(marker)).toBe(true);
      expect(accepted.unixSocketMovesInAccepted).toBe(true); // the host that accepts the limit is told at run time
    } finally { rmSync(base, { recursive: true, force: true }); }
  });

  // On the CI runner only (a disposable macOS machine): the TEST attaches a small disk image and the socket folder is the image's MOUNT POINT, so the roots' disk is another disk than the temp folders and the
  // home. Then the rule holds with no flag: a socket of the host's in the per-user temp folder (writable by the command) cannot be renamed or linked into the root (EXDEV), from inside the sandbox and from
  // this process, and the command's own socket in the root works. A root NESTED in the volume is refused. Never run on a developer's Mac: it attaches a volume. On GitHub Actions on macOS a missing tool FAILS it.
  test.skipIf(process.platform !== "darwin" || process.env["GITHUB_ACTIONS"] !== "true")("on its own disk image (the root is the mount point): no flag needed, the command's own socket works, and a socket moved or linked in from another disk fails with EXDEV; a root nested in the volume is refused", async () => {
    if (!existsSync("/usr/bin/hdiutil") || !existsSync("/usr/bin/python3")) throw new Error("hdiutil or python3 is missing on this runner: the disk-image row can't run");
    const work = realpathSync(mkdtempSync("/tmp/clover-img-"));
    const mount = join(work, "mnt"); mkdirSync(mount);
    const sh = (cmd: string, args: string[]) => spawnSync(cmd, args, { encoding: "utf8" });
    const made = sh("/usr/bin/hdiutil", ["create", "-size", "32m", "-fs", "APFS", "-volname", "sockvol", "-ov", join(work, "s.dmg")]);
    const attached = sh("/usr/bin/hdiutil", ["attach", "-nobrowse", "-noverify", "-mountpoint", mount, join(work, "s.dmg")]);
    console.log(`socket-root disk image: create=${made.status} attach=${attached.status} ${String(attached.stderr).slice(0, 120)}`);
    if (attached.status !== 0) { rmSync(work, { recursive: true, force: true }); throw new Error(`could not attach the image: ${attached.stderr}`); }
    let server: ReturnType<typeof createServer> | undefined;
    try {
      const root = realpathSync(mount); // the mount point itself is the socket root
      const userTemp = realpathSync(sh("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"]).stdout.trim());
      const outside = join(userTemp, `clover-img-${process.pid}.sock`);
      let reached = 0;
      server = createServer((c) => { reached++; c.end("REACHED"); });
      await new Promise<void>((resolve) => server!.listen(outside, resolve));
      const run = async (command: string, roots: string[]): Promise<string> => {
        let out = "";
        await runCommand({ command, cwd: root, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: work, TMPDIR: root }, timeoutMs: 30_000, settings: { filesystem: { allowWrite: [root] }, unixSocketRoots: roots } as SandboxSettings, writableRoots: [root], onStdout: (c) => { out += c.toString(); }, onStderr: (c) => { out += c.toString(); } });
        return out.trim();
      };
      expect(await run(py(`a=socket.socket(socket.AF_UNIX);a.bind('${root}/a.sock');a.listen(1)\nc=socket.socket(socket.AF_UNIX);c.connect('${root}/a.sock')`), [root])).toBe("OK");
      const moved = await run(`python3 - <<'PY'\nimport os,socket,errno\nres={}\nfor name,f in (('rename',lambda: os.rename('${outside}','${root}/m.sock')),('link',lambda: os.link('${outside}','${root}/l.sock'))):\n    try: f(); res[name]='OK'\n    except OSError as e: res[name]=errno.errorcode.get(e.errno,str(e.errno))\nfor p in ('m.sock','l.sock'):\n    c=socket.socket(socket.AF_UNIX)\n    try: c.connect('${root}/'+p); res[p]='CONNECTED'\n    except OSError as e: res[p]=errno.errorcode.get(e.errno,str(e.errno))\nprint('MOVED',sorted(res.items()))\nPY`, [root]);
      console.log(`socket-root disk image, move-in attempts from inside the sandbox: ${moved}`);
      // Inside the sandbox a link from a source the command can't write (the host's socket) is refused by the Seatbelt itself (EPERM) before the kernel could say EXDEV; a rename is let through
      // to the kernel, which says EXDEV. Either is a refusal; neither made a name in the root.
      expect(moved).toMatch(/\('link', '(EPERM|EXDEV)'\)/);
      expect(moved).toContain("('rename', 'EXDEV')");
      expect(moved).toContain("('l.sock', 'ENOENT')");
      expect(moved).toContain("('m.sock', 'ENOENT')");
      // From the test process (outside any sandbox) the same moves fail the same way: the disks differ.
      const fromHost: string[] = [];
      for (const [name, f] of [["rename", () => renameSync(outside, join(root, "h.sock"))], ["link", () => linkSync(outside, join(root, "h2.sock"))]] as const) { try { f(); fromHost.push(`${name}:OK`); } catch (e) { fromHost.push(`${name}:${(e as { code?: string }).code}`); } }
      console.log(`socket-root disk image, move-in attempts from the test process: ${fromHost.join(" ")}`);
      expect(fromHost).toEqual(["rename:EXDEV", "link:EXDEV"]);
      expect(reached).toBe(0);
      // A root NESTED in the volume is refused: writable places elsewhere on its disk could move a socket in.
      mkdirSync(join(root, "socks"));
      await expect(runCommand({ command: "true", cwd: join(root, "socks"), env: { PATH: "/usr/bin:/bin", HOME: work, TMPDIR: join(root, "socks") }, timeoutMs: 10_000, settings: { filesystem: { allowWrite: [join(root, "socks")] }, unixSocketRoots: [join(root, "socks")] } as SandboxSettings, writableRoots: [join(root, "socks")] })).rejects.toThrow(/not the root of its own volume/);
    } finally {
      server?.close();
      sh("/usr/bin/hdiutil", ["detach", "-force", mount]);
      rmSync(work, { recursive: true, force: true });
    }
  }, 120_000);
});
