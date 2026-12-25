// The launcher chain on a real bubblewrap (Linux with a working bwrap only; skipped elsewhere).
import { describe, expect, test } from "bun:test";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linuxSandboxReady, runCommand } from "./spawn.ts";
import { launcherBwrapPath } from "./launcher.ts";
import type { SandboxSettings } from "./profile.ts";

const BW = launcherBwrapPath() as string;
const here = process.platform === "linux" && linuxSandboxReady();

/** A world: `work` is the command's one writable root; `stages` holds the stage programs, outside it and closed to group and other. */
function world() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "clover-launcher-")));
  chmodSync(base, 0o755);
  const work = join(base, "work"), stages = join(base, "stages");
  mkdirSync(work); mkdirSync(stages);
  chmodSync(stages, 0o755);
  return { base, work, stages };
}
/** A stage program: runs `body`, then `exec`s what follows its own `--` (the next stage, or bubblewrap, or the shell). */
function stage(dir: string, name: string, body: string): string {
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\n${body}\nwhile [ "$1" != "--" ]; do shift; done; shift\nexec "$@"\n`);
  chmodSync(p, 0o755);
  return p;
}
async function run(w: { work: string }, command: string, launcher: SandboxSettings["launcher"], extra: Partial<SandboxSettings> = {}, timeoutMs = 30_000, runOpts: { denyReadPaths?: string[] } = {}) {
  let out = "", err = "";
  const settings = { filesystem: { allowWrite: [w.work] }, ...extra, ...(launcher !== undefined ? { launcher } : {}) } as SandboxSettings;
  const r = await runCommand({ command, cwd: w.work, env: { PATH: "/usr/bin:/bin", HOME: w.work, TMPDIR: w.work }, timeoutMs, settings, writableRoots: [w.work], ...runOpts, onStdout: (c) => { out += c.toString("utf8"); }, onStderr: (c) => { err += c.toString("utf8"); } });
  return { r, out, err };
}
const pyOk = here && Bun.spawnSync(["python3", "-c", "print(1)"]).exitCode === 0;

describe.skipIf(!here)("a host launcher chain, on the real sandbox", () => {
  test("an outer stage runs outside bubblewrap's pid namespace, an inner stage inside it with the command; the result says so", async () => {
    const w = world();
    const outer = stage(w.stages, "outer.sh", `echo "outer $(readlink /proc/self/ns/pid)" >> ${w.work}/log`);
    const inner = stage(w.stages, "inner.sh", `echo "inner $(readlink /proc/self/ns/pid)" >> ${w.work}/log`);
    const { r, out } = await run(w, `echo "cmd $(readlink /proc/self/ns/pid)" >> log; cat log`, { outer: [{ argv: [outer] }], inner: [{ argv: [inner] }], bwrap: BW });
    expect(r.exitCode).toBe(0);
    const ns = Object.fromEntries(out.trim().split("\n").map((l) => l.split(" ") as [string, string]));
    expect(ns.outer).toMatch(/^pid:\[\d+\]$/);
    expect(ns.inner).not.toBe(ns.outer); // inside bubblewrap's new pid namespace
    expect(ns.cmd).toBe(ns.inner); // and the command beside it
    expect(r.launcher).toEqual({ outer: 1, inner: 1, unixSockets: "blanket" });
    expect(r.applied).toEqual({ source: "session", stages: { outer: 1, inner: 1 }, unixSockets: "blanket" });
    expect(r.profile).toContain("outer:");
    expect(r.profile).toContain("inner:");
  });

  test("a host descriptor reaches an outer stage, survives it into bubblewrap and the inner stage, and the COMMAND never holds it, though no stage set close-on-exec", async () => {
    const w = world();
    const secret = join(w.base, "secret");
    writeFileSync(secret, "TOKEN");
    const fd = openSync(secret, "r");
    try {
      const listing = (who: string) => `for f in /proc/$$/fd/*; do readlink "$f"; done | grep -c '/secret$' | sed 's/^/${who} /' >> ${w.work}/seen || true`;
      const outer = stage(w.stages, "outer.sh", `${listing("outer")}`);
      const inner = stage(w.stages, "inner.sh", `${listing("inner")}`);
      const { r, out } = await run(w, `for f in /proc/$$/fd/*; do readlink "$f"; done | grep -c '/secret$' | sed 's/^/cmd /' >> seen; cat seen`, { outer: [{ argv: [outer, "{fd:0}"], fds: [fd] }], inner: [{ argv: [inner] }], bwrap: BW });
      expect(r.exitCode).toBe(0);
      const seen = Object.fromEntries(out.trim().split("\n").map((l) => l.split(" ") as [string, string]));
      expect(Number(seen.outer)).toBeGreaterThan(0); // handed to the outer stage
      expect(Number(seen.inner)).toBeGreaterThan(0); // and through bubblewrap to the inner one
      expect(seen.cmd).toBe("0"); // never to the command
    } finally { closeSync(fd); }
  });

  test("an inner stage gets its host descriptor as {fd:0} and a ready pipe as {ready}; with its byte seen, a command's own exit 125 is the command's", async () => {
    const w = world();
    const secret = join(w.base, "secret");
    writeFileSync(secret, "TOKEN");
    const fd = openSync(secret, "r");
    try {
      const inner = stage(w.stages, "inner.sh", `cat <&"$2" > ${w.work}/read; printf x >&"$4"`);
      const { r } = await run(w, "cat read; exit 125", { inner: [{ argv: [inner, "--fd", "{fd:0}", "--ready", "{ready}"], fds: [fd], ready: true }] });
      expect(r.exitCode).toBe(125);
      expect(r.launcherFailed).toBeUndefined();
    } finally { closeSync(fd); }
  });

  test("a ready stage that exits without its byte is the sandbox not starting, whatever its code, with its first stderr line", async () => {
    const w = world();
    const p = join(w.stages, "bad.sh");
    writeFileSync(p, "#!/bin/sh\necho 'bad: could not set up' >&2\nexit 3\n");
    chmodSync(p, 0o755);
    const { r } = await run(w, "echo never", { outer: [{ argv: [p], ready: true }], bwrap: BW });
    expect(r.exitCode).toBe(3);
    expect(r.launcherFailed).toEqual({ stage: "outer[0]", reason: "bad: could not set up" });
  });

  test("a read-denied folder is unreadable from the command, with and without a launcher chain (the deny is in the bubblewrap arguments, and a launcher's composition does not re-expose it)", async () => {
    for (const withLauncher of [false, true]) {
      const w = world();
      const hidden = join(w.base, "hidden");
      mkdirSync(hidden);
      chmodSync(hidden, 0o755);
      writeFileSync(join(hidden, "plain.txt"), "TOKEN");
      const stg = stage(w.stages, "inner.sh", "");
      const launcher = withLauncher ? { inner: [{ argv: [stg] }], bwrap: BW } : undefined;
      const { r, out } = await run(w, `cat ${hidden}/plain.txt; echo "cat=$?"; ls ${hidden} | wc -l`, launcher, {}, 30_000, { denyReadPaths: [hidden] });
      const evidence = JSON.stringify({ withLauncher, exit: r.exitCode, out, profile: r.profile });
      expect(out, evidence).not.toContain("TOKEN");
      expect(out, evidence).not.toMatch(/cat=0/);
      expect(r.profile ?? "", evidence).toContain(hidden);
    }
  });

  test("an inner stage the sandbox cannot see (under a read-denied folder) is the sandbox not starting, not the command's exit 1", async () => {
    const w = world();
    const hidden = join(w.base, "hidden");
    mkdirSync(hidden);
    chmodSync(hidden, 0o755);
    const inner = stage(hidden, "inner.sh", "printf x >&\"$2\"");
    // The read denial is `runCommand`'s `denyReadPaths` (the first attempt put it in the settings' filesystem list, which this entry point does not read: the stage ran, exit 0).
    const { r, err } = await run(w, "echo never", { inner: [{ argv: [inner, "--ready", "{ready}"], ready: true }] }, {}, 30_000, { denyReadPaths: [hidden] });
    expect(JSON.stringify({ exit: r.exitCode, failed: r.launcherFailed, stderr: err.slice(0, 300), profile: r.profile?.slice(0, 200) })).toContain('"stage":"inner[0]"');
    expect(r.launcherFailed?.reason ?? "").not.toBe(""); // bubblewrap's own first stderr line, the stage named beside it
  });

  test("a stage that forks instead of exec'ing (a mount launcher stays bubblewrap's parent): ready byte from the child, the exit code passes through, nothing is left behind, a timeout ends the whole group", async () => {
    const w = world();
    const p = join(w.stages, "parent.sh");
    // The parent stays alive, forks a child that writes the ready byte and execs the rest, and exits with the child's status.
    writeFileSync(p, `#!/bin/sh\nready=$2; shift 2; shift\n( printf x >&$ready; exec "$@" ) &\nwait $!\nexit $?\n`);
    chmodSync(p, 0o755);
    const stageFor = { argv: [p, "--ready", "{ready}"], ready: true };
    const ok = await run(w, "echo forked-ok", { outer: [stageFor], bwrap: BW });
    expect(ok.out).toContain("forked-ok");
    expect(ok.r.exitCode).toBe(0);
    expect(ok.r.launcherFailed).toBeUndefined();
    expect(ok.r.leftBehind).toBeUndefined();
    expect((await run(w, "exit 7", { outer: [stageFor], bwrap: BW })).r.exitCode).toBe(7);
    expect((await run(w, "exit 125", { outer: [stageFor], bwrap: BW })).r.launcherFailed).toBeUndefined();
    const t0 = Date.now();
    const slow = await run(w, "sleep 60", { outer: [stageFor], bwrap: BW }, {}, 1500);
    expect(slow.r.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(20_000);
    expect(Bun.spawnSync(["sh", "-c", `pgrep -f '[${p.slice(0, 1)}]${p.slice(1)} --ready' || true`]).stdout.toString().trim()).toBe(""); // the stage went with the group
  });

  test("refused, nothing run: a missing stage, one inside the command's writable root, one with `--` as an argument, hostFenced with a launcher", async () => {
    const w = world();
    await expect(run(w, "echo never", { outer: [{ argv: ["/nonexistent/stage"] }], bwrap: BW })).rejects.toThrow(/not an executable file/);
    const inRoot = stage(w.work, "mine.sh", "true");
    await expect(run(w, "echo never", { outer: [{ argv: [inRoot] }], bwrap: BW })).rejects.toThrow(/inside a folder the command can write/);
    await expect(run(w, "echo never", { inner: [{ argv: [inRoot] }] })).rejects.toThrow(/inside a folder the command can write/);
    const ok = stage(w.stages, "ok.sh", "true");
    await expect(run(w, "echo never", { inner: [{ argv: [ok, "--"] }] })).rejects.toThrow(/an argument is "--"/);
    await expect(run(w, "echo never", { outer: [{ argv: [ok] }] })).rejects.toThrow(/needs the bubblewrap path/);
    await expect(run(w, "echo never", { outer: [{ argv: [ok] }], bwrap: "/usr/local/bin/other-bwrap" })).rejects.toThrow(/expects bubblewrap at/);
    await expect(run(w, "echo never", { inner: [{ argv: [ok] }] }, { hostFenced: true })).rejects.toThrow(/not with hostFenced|refusing to run unsandboxed/); // (a process that is not itself fenced is refused first, on the runner)
  });

  test.skipIf(!pyOk)('unixSockets "host": a stream socket can be made, a datagram one and a raw one cannot, by socket() and by socketpair(); the blanket mode refuses every AF_UNIX socket()', async () => {
    const w = world();
    const inner = stage(w.stages, "inner.sh", "true");
    const py = (code: string): string => `python3 -c "${code}" 2>&1 | tail -1`;
    const host = { inner: [{ argv: [inner] }], unixSockets: "host" as const };
    const ok = await run(w, py("import socket;socket.socket(socket.AF_UNIX);print('stream-ok')"), host);
    expect(ok.r.launcher?.unixSockets).toBe("host");
    expect(ok.r.applied).toEqual({ source: "session", stages: { outer: 0, inner: 1 }, unixSockets: "host" });
    expect(ok.out).toContain("stream-ok");
    for (const kind of ["SOCK_DGRAM", "SOCK_RAW"]) {
      expect((await run(w, py(`import socket;socket.socket(socket.AF_UNIX,socket.${kind})`), host)).out).toMatch(/Operation not permitted|PermissionError/);
      expect((await run(w, py(`import socket;socket.socketpair(socket.AF_UNIX,socket.${kind})`), host)).out).toMatch(/Operation not permitted|PermissionError/);
      expect((await run(w, py(`import socket;socket.socketpair(socket.AF_UNIX,socket.${kind})`), undefined)).out).toMatch(/Operation not permitted|PermissionError/); // the blanket mode too
    }
    // The reviewer's one-liner: a raw pair must fail at the socketpair, before any sendto.
    const raw = await run(w, `python3 -c "import socket;a,b=socket.socketpair(socket.AF_UNIX,socket.SOCK_RAW);print(a.type);a.sendto(b'x','/dev/log')" 2>&1 | tail -2`, undefined);
    expect(raw.out).toMatch(/Operation not permitted|PermissionError/);
    expect(raw.out).not.toMatch(/SocketKind|^\d+$/m);
    expect((await run(w, py("import socket;socket.socket(socket.AF_UNIX)"), undefined)).out).toMatch(/Operation not permitted|PermissionError/);
    expect((await run(w, py("import socket;socket.socketpair(socket.AF_UNIX,socket.SOCK_STREAM);print('pair-ok')"), undefined)).out).toContain("pair-ok");
  });
});

describe.skipIf(!here)("a host's outer stage in front of a command with no sandbox", () => {
  const open = async (w: { base: string; work: string }, command: string, launcher: SandboxSettings["launcher"], applied: "per-command" | "session" = "per-command") => {
    let out = "", err = "";
    const r = await runCommand({ command, cwd: w.work, env: { PATH: "/usr/bin:/bin", HOME: w.work, TMPDIR: w.work }, timeoutMs: 30_000, settings: { enabled: false, ...(launcher !== undefined ? { launcher } : {}) } as SandboxSettings, writableRoots: [w.work], ...(applied === "per-command" ? { sandboxApplied: applied } : {}), onStdout: (c) => { out += c.toString(); }, onStderr: (c) => { err += c.toString(); } });
    return { r, out, err };
  };
  test("the stage runs, then the command: it writes outside its working directory, sees the system's processes and network, and holds none of the stage's descriptors", async () => {
    const w = world(), elsewhere = join(w.base, "elsewhere"), held = join(w.base, "held");
    mkdirSync(elsewhere); writeFileSync(held, "TOKEN");
    const fd = openSync(held, "r");
    try {
      const outer = stage(w.stages, "outer.sh", `cat <&"$1" > ${w.base}/read; printf x >&"$2"`);
      const { r, out } = await open(w, `echo x > ${elsewhere}/made; pwd; readlink /proc/self/ns/pid; readlink /proc/self/ns/net; for f in /proc/$$/fd/*; do readlink "$f"; done | grep -c '/held$' || true`, { outer: [{ argv: [outer, "{fd:0}", "{ready}"], fds: [fd], ready: true }], bwrap: BW });
      expect(r).toMatchObject({ exitCode: 0, posture: "config-disabled", launcher: { outer: 1, inner: 0 } });
      expect(r.launcherFailed).toBeUndefined();
      expect(out.trim().split("\n")).toEqual([w.work, readlinkSync("/proc/self/ns/pid"), readlinkSync("/proc/self/ns/net"), "0"]);
      expect([readFileSync(join(elsewhere, "made"), "utf8"), readFileSync(join(w.base, "read"), "utf8")]).toEqual(["x\n", "TOKEN"]);
    } finally { closeSync(fd); }
  });
  test("a stage that ends before its byte: the command doesn't run, and the result says so with the stage's line", async () => {
    const w = world(), outer = join(w.stages, "no.sh");
    writeFileSync(outer, "#!/bin/sh\necho 'the other computer is off' >&2\nexit 125\n"); chmodSync(outer, 0o755);
    const { r } = await open(w, "touch ran", { outer: [{ argv: [outer, "{ready}"], ready: true }], bwrap: BW });
    expect([r.exitCode, r.launcherFailed?.reason, existsSync(join(w.work, "ran"))]).toEqual([125, "the other computer is off", false]);
  });
  test("the command's own exit code, and a launcher of the session's (never one command's) is left alone", async () => {
    const w = world(), outer = stage(w.stages, "outer.sh", `echo ran >> ${w.base}/log`);
    expect((await open(w, "exit 7", { outer: [{ argv: [outer] }], bwrap: BW })).r.exitCode).toBe(7);
    const { r } = await open(w, "true", { outer: [{ argv: [outer] }], bwrap: BW }, "session");
    expect([r.exitCode, r.launcher, readFileSync(join(w.base, "log"), "utf8")]).toEqual([0, undefined, "ran\n"]);
  });
});
