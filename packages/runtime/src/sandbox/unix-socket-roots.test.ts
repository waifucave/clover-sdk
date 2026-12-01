// macOS: Unix sockets by path (`SandboxSettings.unixSocketRoots`): the profile text everywhere, the real sandbox on a Mac.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { buildSeatbeltProfile, type SandboxSettings } from "./profile.ts";
import { runCommand } from "./spawn.ts";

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
    // A link inside the root to a socket outside it: the resolved path is outside, so refused.
    expect(await go(py(`c=socket.socket(socket.AF_UNIX);c.connect('${own}/link')`), [own])).toMatch(/^ERR (EPERM|ENOENT)$/);
  });
});
