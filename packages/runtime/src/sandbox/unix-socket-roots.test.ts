// macOS: Unix sockets by path (`SandboxSettings.unixSocketRoots`): the profile text everywhere, the real sandbox on a Mac.
import { describe, expect, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { buildSeatbeltProfile, type SandboxSettings } from "./profile.ts";
import { checkedUnixSocketRoots, runCommand } from "./spawn.ts";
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
    const settings = (roots: string[] | undefined): SandboxSettings => ({ filesystem: { allowWrite: [base] }, ...(roots !== undefined ? { unixSocketRoots: roots } : {}) } as SandboxSettings);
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
        await runCommand({ command, cwd: own, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: base, TMPDIR: base }, timeoutMs: 30_000, settings: { filesystem: { allowWrite: [base] }, unixSocketRoots: [own] } as SandboxSettings, writableRoots: [base], onStdout: (c) => { out += c.toString(); } });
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
