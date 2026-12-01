// The launcher chain on a real bubblewrap (Linux with a working bwrap only; skipped elsewhere).
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linuxSandboxReady, runCommand } from "./spawn.ts";
import { launcherBwrapPath } from "./launcher.ts";
import type { SandboxSettings } from "./profile.ts";

const BW = launcherBwrapPath() as string;
const here = process.platform === "linux" && linuxSandboxReady();
const tmp = (): string => realpathSync(mkdtempSync(join(tmpdir(), "clover-launcher-")));
/** A stage program: runs `body`, then `exec`s what follows its own `--` (the next stage, or bubblewrap, or the shell). */
function stage(dir: string, name: string, body: string): string {
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\n${body}\nwhile [ "$1" != "--" ]; do shift; done; shift\nexec "$@"\n`);
  chmodSync(p, 0o755);
  return p;
}
async function run(command: string, launcher: SandboxSettings["launcher"], dir: string) {
  let out = "", err = "";
  const r = await runCommand({ command, cwd: dir, env: { PATH: "/usr/bin:/bin", HOME: dir, TMPDIR: dir }, timeoutMs: 30_000, settings: { filesystem: { allowWrite: [dir] }, ...(launcher !== undefined ? { launcher } : {}) } as SandboxSettings, writableRoots: [dir], onStdout: (c) => { out += c.toString("utf8"); }, onStderr: (c) => { err += c.toString("utf8"); } });
  return { r, out, err };
}

describe.skipIf(!here)("a host launcher chain, on the real sandbox", () => {
  test("an outer stage runs outside the sandbox, an inner stage inside it, the command last; the result says so", async () => {
    const dir = tmp();
    const outer = stage(dir, "outer.sh", `echo "outer-pid-ns:$(readlink /proc/self/ns/pid)" >> ${dir}/log`);
    const inner = stage(dir, "inner.sh", `echo "inner-pid-ns:$(readlink /proc/self/ns/pid)" >> ${dir}/log`);
    const { r, out } = await run(`echo ran; cat ${dir}/log | cut -d: -f1`, { outer: [{ argv: [outer] }], inner: [{ argv: [inner] }], bwrap: BW }, dir);
    expect(r.exitCode).toBe(0);
    expect(out).toContain("ran");
    expect(out).toContain("outer-pid-ns");
    expect(out).toContain("inner-pid-ns");
    expect(r.launcher).toEqual({ outer: 1, inner: 1, unixSockets: "blanket" });
  });
  test("a host descriptor reaches an inner stage as {fd:0}; its ready byte is seen, so a command's own exit 125 is the command's", async () => {
    const dir = tmp();
    const inner = stage(dir, "inner.sh", `printf x >&"$2"`);
    const { r } = await run("exit 125", { inner: [{ argv: [inner, "--ready", "{ready}"], ready: true }] }, dir);
    expect(r.exitCode).toBe(125);
    expect(r.launcherFailed).toBeUndefined();
  });
  test("a stage that exits 125 without its ready byte is the sandbox not starting, with its first stderr line", async () => {
    const dir = tmp();
    const p = join(dir, "bad.sh");
    writeFileSync(p, "#!/bin/sh\necho 'bad: could not set up' >&2\nexit 125\n");
    chmodSync(p, 0o755);
    const { r } = await run("echo never", { outer: [{ argv: [p], ready: true }], bwrap: BW }, dir);
    expect(r.exitCode).toBe(125);
    expect(r.launcherFailed).toEqual({ stage: "outer[0]", reason: "bad: could not set up" });
  });
  test("a stage that forks instead of exec'ing (a mount launcher stays bubblewrap's parent): its ready byte comes from the child, the exit code passes through, and a timeout ends everything", async () => {
    const dir = tmp();
    const p = join(dir, "parent.sh");
    // The parent stays alive, forks a child that writes the ready byte and execs the rest, and exits with the child's status.
    writeFileSync(p, `#!/bin/sh\nready=$2; shift 2; shift\n( printf x >&$ready; exec "$@" ) &\nwait $!\nexit $?\n`);
    chmodSync(p, 0o755);
    const stageFor = { argv: [p, "--ready", "{ready}"], ready: true };
    const ok = await run("echo forked-ok", { outer: [stageFor], bwrap: BW }, dir);
    expect(ok.out).toContain("forked-ok");
    expect(ok.r.exitCode).toBe(0);
    expect(ok.r.launcherFailed).toBeUndefined();
    expect((await run("exit 7", { outer: [stageFor], bwrap: BW }, dir)).r.exitCode).toBe(7);
    expect((await run("exit 125", { outer: [stageFor], bwrap: BW }, dir)).r.launcherFailed).toBeUndefined(); // its byte was seen: the command's own 125
    const t0 = Date.now();
    const slow = await runCommand({ command: "sleep 60", cwd: dir, env: { PATH: "/usr/bin:/bin", HOME: dir, TMPDIR: dir }, timeoutMs: 1500, settings: { launcher: { outer: [stageFor], bwrap: BW } } as never, writableRoots: [dir] });
    expect(slow.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(20_000); // the whole group was ended, not just the first program
  });
  test("a host descriptor handed to an outer stage is never in the command unless the stage left it inheritable (its duty: close-on-exec)", async () => {
    const dir = tmp();
    const py = Bun.spawnSync(["python3", "-c", "print(1)"]).exitCode === 0;
    if (!py) return;
    const secret = join(dir, "secret");
    writeFileSync(secret, "TOKEN");
    const { openSync, closeSync } = await import("node:fs");
    const closing = join(dir, "closing.py"), leaving = join(dir, "leaving.py");
    const body = (close: boolean): string => `#!/usr/bin/python3\nimport os,sys\nfd=int(sys.argv[1])\n${close ? "os.set_inheritable(fd, False)\n" : ""}i=sys.argv.index('--')\nos.execv(sys.argv[i+1], sys.argv[i+1:])\n`;
    writeFileSync(closing, body(true)); writeFileSync(leaving, body(false));
    chmodSync(closing, 0o755); chmodSync(leaving, 0o755);
    const fds = async (stagePath: string): Promise<string> => {
      const fd = openSync(secret, "r");
      try {
        const { out } = await run("for f in /proc/$$/fd/*; do readlink $f; done | grep -c '/secret$' || true", { outer: [{ argv: [stagePath, "{fd:0}"], fds: [fd] }], bwrap: BW }, dir);
        return out.trim();
      } finally { closeSync(fd); }
    };
    // The command's own descriptors point at no host file: the one the stage closed is not among them.
    expect(await fds(closing)).toBe("0");
    // The control: a stage that does not close it leaves it in the command.
    expect(Number(await fds(leaving))).toBeGreaterThan(0);
  });
  test("a stage that isn't there refuses the run; nothing runs unsandboxed", async () => {
    const dir = tmp();
    await expect(run("echo never", { outer: [{ argv: ["/nonexistent/stage"] }], bwrap: BW }, dir)).rejects.toThrow(/not an executable file/);
  });
  test('unixSockets "host" lets a stream socket be made in the sandbox and still refuses a datagram one', async () => {
    const dir = tmp();
    const inner = stage(dir, "inner.sh", "true");
    const py = "python3 -c \"import socket;socket.socket(socket.AF_UNIX);print('stream-ok')\"; python3 -c \"import socket;socket.socket(socket.AF_UNIX,socket.SOCK_DGRAM)\" 2>&1 | tail -1";
    const { r, out } = await run(py, { inner: [{ argv: [inner] }], unixSockets: "host" }, dir);
    expect(r.launcher?.unixSockets).toBe("host");
    expect(out).toContain("stream-ok");
    expect(out).toMatch(/Operation not permitted|PermissionError/);
    const blanket = await run("python3 -c \"import socket;socket.socket(socket.AF_UNIX)\" 2>&1 | tail -1", undefined, dir);
    expect(blanket.out).toMatch(/Operation not permitted|PermissionError/);
  });
});
