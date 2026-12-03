// A joined network namespace (`SandboxSettings.launcher.networkNamespace: "joined"`, Linux): the host's outer stage puts every command of
// a session into ONE private network namespace (loopback only) the host holds, so a server one command starts is reached by the next
// command, and the namespace reaches nothing of the computer's. Each row prints its own evidence line (`[network-namespace] ...`).
import { afterAll, describe, expect, test } from "bun:test";
import { spawn as nodeSpawn, spawnSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launcherBwrapPath } from "./launcher.ts";
import { SandboxConfigError, type SandboxSettings } from "./profile.ts";
import { holdStartupEnv, joinedNetworkCheck, joinedNetworkRefusal, joinedShell, linuxSandboxReady, runCommand } from "./spawn.ts";

const note = (line: string): void => console.log(`[network-namespace] ${line}`);
const base = realpathSync(mkdtempSync(join(tmpdir(), "clover-nn-")));
chmodSync(base, 0o755);
afterAll(() => rmSync(base, { recursive: true, force: true }));

const py = Bun.spawnSync(["python3", "-c", "print(1)"]).exitCode === 0;
const onLinux = process.platform === "linux" && linuxSandboxReady() && py;

/** A server that answers every connection with `pong <TAG>` and writes its port to `argv[2]` once it listens. */
const SERVER = `import socket, sys, os
fam = socket.AF_INET6 if sys.argv[1] == "6" else socket.AF_INET
s = socket.socket(fam); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("::1" if fam == socket.AF_INET6 else "127.0.0.1", int(sys.argv[3]) if len(sys.argv) > 3 else 0)); s.listen(8)
tmp = sys.argv[2] + ".tmp"; open(tmp, "w").write(str(s.getsockname()[1])); os.rename(tmp, sys.argv[2])
tag = os.environ.get("TAG", "")
while True:
    c, _ = s.accept(); c.sendall(("pong " + tag + "\\n").encode()); c.close()
`;
/** Connects to the loopback port in `argv[2]` (family 4 or 6) and prints what the server said, or the error name. */
const CLIENT = `import socket, sys, errno
fam = socket.AF_INET6 if sys.argv[1] == "6" else socket.AF_INET
try:
    c = socket.socket(fam); c.settimeout(3); c.connect(("::1" if fam == socket.AF_INET6 else "127.0.0.1", int(sys.argv[2]))); print(c.makefile().readline().strip())
except OSError as e:
    print("ERR", errno.errorcode.get(e.errno, e.errno))
`;
/** The Gradle shape: a client that starts its own daemon (forked, detached, output closed) when none answers, then talks to it. */
const DAEMON_CLIENT = `import os, socket, sys, time
pf = sys.argv[1]
def ask():
    try:
        port = int(open(pf).read())
        c = socket.create_connection(("127.0.0.1", port), timeout=2)
        return c.makefile().readline().strip()
    except Exception:
        return None
r = ask(); spawned = "no"
if r is None:
    spawned = "yes"
    try: os.remove(pf)
    except OSError: pass
    if os.fork() == 0:
        os.setsid()
        if os.fork() != 0: os._exit(0)
        fd = os.open("/dev/null", os.O_RDWR)
        for n in (0, 1, 2): os.dup2(fd, n)
        s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); s.bind(("127.0.0.1", 0)); s.listen(8)
        open(pf + ".pid", "w").write(str(os.getpid()))
        open(pf + ".tmp", "w").write(str(s.getsockname()[1])); os.rename(pf + ".tmp", pf)
        while True:
            c, _ = s.accept(); c.sendall(b"pong daemon\\n"); c.close()
    for _ in range(100):
        time.sleep(0.05)
        r = ask()
        if r: break
print("spawned=" + spawned, r)
`;
/** What a command's every non-loopback try came to: one line per try, `ERR <errno name>` or `OK`. */
const OUTWARD = `import socket, errno
def r(name, f):
    try: f(); out = "OK"
    except OSError as e: out = "ERR " + str(errno.errorcode.get(e.errno, e.errno))
    print(name + " " + out)
def tcp(fam, a, p):
    def f():
        s = socket.socket(fam); s.settimeout(2); s.connect((a, p) if fam == socket.AF_INET else (a, p, 0, 0)); s.close()
    return f
def udp(a, p):
    def f():
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.sendto(b"x", (a, p)); s.close()
    return f
def unix():
    s = socket.socket(socket.AF_UNIX); s.connect("/var/run/syslog")
r("tcp-1.1.1.1:53", tcp(socket.AF_INET, "1.1.1.1", 53))
r("tcp-192.0.2.1:80", tcp(socket.AF_INET, "192.0.2.1", 80))
r("tcp-10.255.255.1:80", tcp(socket.AF_INET, "10.255.255.1", 80))
r("tcp6-public:53", tcp(socket.AF_INET6, "2606:4700:4700::1111", 53))
r("udp-8.8.8.8:53", udp("8.8.8.8", 53))
r("udp-broadcast:9", lambda: (lambda s: (s.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1), s.sendto(b"x", ("255.255.255.255", 9))))(socket.socket(socket.AF_INET, socket.SOCK_DGRAM)))
r("unix-socket", unix)
r("dns-example.com", lambda: socket.getaddrinfo("example.com", 80))
`;

function setup(name: string): { work: string; file: (n: string) => string } {
  const work = join(base, name);
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "srv.py"), SERVER);
  writeFileSync(join(work, "cli.py"), CLIENT);
  writeFileSync(join(work, "daemon_client.py"), DAEMON_CLIENT);
  writeFileSync(join(work, "outward.py"), OUTWARD);
  return { work, file: (n) => join(work, n) };
}

interface Ran { exitCode: number | null; out: string; err: string }
const ENV = (work: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ PATH: "/usr/bin:/bin", HOME: work, TMPDIR: work, ...extra });

async function run(work: string, command: string, settings: SandboxSettings, extraEnv: Record<string, string> = {}): Promise<Ran> {
  let out = "", err = "";
  const r = await runCommand({ command, cwd: work, env: ENV(work, extraEnv), timeoutMs: 60_000, settings, writableRoots: [work], onStdout: (c) => { out += c.toString("utf8"); }, onStderr: (c) => { err += c.toString("utf8"); } });
  if (out.trim() === "" && process.platform === "linux") console.log(`[network-namespace] a command printed nothing: exit=${String(r.exitCode)} stderr="${err.trim().slice(0, 600)}" result=${JSON.stringify({ ...r, stdout: undefined, stderr: undefined }).slice(0, 400)}`);
  return { exitCode: r.exitCode, out: out.trim(), err: err.trim() };
}

/** A command that keeps running (a server): started, not awaited, stopped by the returned function. */
function background(work: string, command: string, settings: SandboxSettings, extraEnv: Record<string, string> = {}): { stop: () => Promise<void> } {
  const ac = new AbortController();
  const done = runCommand({ command, cwd: work, env: ENV(work, extraEnv), timeoutMs: 120_000, settings, writableRoots: [work], signal: ac.signal, onStdout: () => {}, onStderr: () => {} }).catch(() => undefined);
  return { stop: async () => { ac.abort(); await done; } };
}

async function waitFor(file: string, ms = 20_000): Promise<string> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (existsSync(file)) { const v = readFileSync(file, "utf8").trim(); if (v !== "") return v; }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`${file} never appeared`);
}

// ---- one private network namespace per session, joined by an outer stage ------------------------------------------------------

const BW = process.platform === "linux" ? launcherBwrapPath() : undefined;
const NSENTER = ["/usr/bin/nsenter", "/bin/nsenter"].find((p) => existsSync(p));

/** What a host does for a session: one bubblewrap holding a user + network namespace pair, and descriptors for both. The holder's
 *  command is a shell that writes its own pid (no pid namespace: the host's pid) and then waits, so the host opens /proc/<pid>/ns/{user,net}. */
interface Holder { userFd: number; netFd: number; ns: string; stop: () => void }

/** The user namespace that OWNS a network namespace (`ioctl(fd, NS_GET_USERNS)`), as a new descriptor. Joining a network namespace needs
 *  CAP_SYS_ADMIN in its owner, and bubblewrap's own shell is one nested user namespace below it (so the shell's is no use). */
async function ownerUserFd(netFd: number): Promise<number> {
  const { dlopen, FFIType } = await import("bun:ffi");
  let lib: ReturnType<typeof dlopen<{ ioctl: { args: [typeof FFIType.i32, typeof FFIType.u64, typeof FFIType.i32]; returns: typeof FFIType.i32 } }>> | undefined;
  for (const n of ["libc.so.6", "libc.musl-x86_64.so.1", "libc.musl-aarch64.so.1"]) {
    try { lib = dlopen(n, { ioctl: { args: [FFIType.i32, FFIType.u64, FFIType.i32], returns: FFIType.i32 } }); break; } catch { /* the next name */ }
  }
  if (lib === undefined) throw new Error("no libc to call ioctl in");
  const fd = lib.symbols.ioctl(netFd, 0xb701n, 0);
  if (fd < 0) throw new Error("NS_GET_USERNS failed");
  return fd;
}
async function holder(): Promise<Holder> {
  const dir = mkdtempSync(join(base, "holder-"));
  const child = nodeSpawn(BW!, ["--die-with-parent", "--unshare-net", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--bind", dir, dir, "--", "/bin/sh", "-c", `echo $$ > "${dir}/pid.tmp" && mv "${dir}/pid.tmp" "${dir}/ready" && exec /bin/sleep 600`], { stdio: ["ignore", "ignore", "pipe"] });
  let errText = "";
  child.stderr!.on("data", (d: Buffer) => { errText += d.toString("utf8"); });
  const t0 = Date.now();
  let pid = 0;
  while (Date.now() - t0 < 15_000) {
    if (existsSync(join(dir, "ready"))) { pid = Number(readFileSync(join(dir, "ready"), "utf8").trim()); break; }
    if (child.exitCode !== null) throw new Error(`the holder ended (${child.exitCode}): ${errText}`);
    await new Promise((r) => setTimeout(r, 25));
  }
  if (!(pid > 0)) throw new Error(`no holder pid: ${errText}`);
  const netFd = openSync(`/proc/${pid}/ns/net`, "r");
  const ns = readlinkSync(`/proc/${pid}/ns/net`);
  const userFd = await ownerUserFd(netFd);
  return { userFd, netFd, ns, stop: () => { closeSync(userFd); closeSync(netFd); child.kill("SIGKILL"); } };
}

function joinedSettings(w: { work: string }, h: Holder): SandboxSettings {
  return {
    filesystem: { allowWrite: [w.work] },
    launcher: { outer: [{ argv: [NSENTER!, "--user=/proc/self/fd/{fd:0}", "--net=/proc/self/fd/{fd:1}", "--preserve-credentials"], fds: [h.userFd, h.netFd] }], bwrap: BW, networkNamespace: "joined" },
  } as SandboxSettings;
}

describe("the check at the head of a joined command", () => {
  test("a shell that can't prove its namespace is not the engine's ends with 125 before the command's first word (here: this process's own namespace, or no /proc at all)", () => {
    const own = process.platform === "linux" ? readlinkSync("/proc/self/ns/net") : "net:[1]";
    const r = spawnSync("/bin/bash", ["-c", `${joinedNetworkCheck(own)}\necho the-command-ran`], { encoding: "utf8" });
    note(`the check in the engine's own namespace: exit ${String(r.status)}, stdout "${r.stdout.trim()}", stderr "${r.stderr.trim().slice(0, 120)}"`);
    expect(r.status).toBe(125);
    expect(r.stdout).not.toContain("the-command-ran");
  });
});

/** A shared object whose constructor appends to `mark`, built in `dir` when this machine has a C compiler; its path, or undefined. */
function preloadObject(dir: string, mark: string): string | undefined {
  const cc = ["/usr/bin/cc", "/usr/bin/gcc"].find((x) => existsSync(x));
  if (cc === undefined) return undefined;
  const so = join(dir, "pre.so");
  writeFileSync(join(dir, "pre.c"), `#include <stdio.h>\n__attribute__((constructor)) static void f(void){ FILE *x = fopen("${mark}", "a"); if (x) { fputs("ran\\n", x); fclose(x); } }\n`);
  return spawnSync(cc, ["-shared", "-fPIC", "-o", so, join(dir, "pre.c")]).status === 0 ? so : undefined;
}

describe("the held startup environment and the check's shell", () => {
  test("an ALLOW-list: every variable but HOME, LANG and TERM is held back under another name (PATH is system folders for the stages), and restored by the shell's own exec", () => {
    const { env, held } = holdStartupEnv({ PATH: "/w/bin:/usr/bin", HOME: "/h", LANG: "C", TERM: "xterm", LD_PRELOAD: "/w/x.so", GCONV_PATH: "/w/g", LOCPATH: "/w/l", BASH_ENV: "/w/e.sh", ENV: "/w/e2", SHELLOPTS: "xtrace", PS4: "$(x)", "BASH_FUNC_ls%%": "() { :; }", GLIBC_TUNABLES: "a", LD_LIBRARY_PATH: "/w", TMPDIR: "/w/t", __CLOVER_HELD_9: "forged", KEEP: "1" });
    expect(env.PATH).toBe("/usr/sbin:/usr/bin:/sbin:/bin");              // never the command's own PATH
    expect(Object.keys(env).sort()).toEqual(["HOME", "LANG", "PATH", "TERM", ...held.map((_, i) => `__CLOVER_HELD_${i}`)].sort());
    expect(held.sort()).toEqual(["BASH_ENV", "BASH_FUNC_ls%%", "ENV", "GCONV_PATH", "GLIBC_TUNABLES", "KEEP", "LD_LIBRARY_PATH", "LD_PRELOAD", "LOCPATH", "PATH", "PS4", "SHELLOPTS", "TMPDIR"]);
    expect(Object.values(env)).not.toContain("forged");
    const argv = joinedShell("echo hi; echo 'q'", "net:[1]", ["LD_PRELOAD", "BASH_FUNC_ls%%"]);
    expect(argv.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
    expect(argv[4]).toBe("echo hi; echo 'q'"); // the command is an argument, never pasted into the script
    expect(argv[2]).not.toContain("echo hi");
    expect(argv[2]).toContain(`exec /usr/bin/env -u __CLOVER_HELD_0 -u __CLOVER_HELD_1 'LD_PRELOAD='"$__CLOVER_HELD_0" 'BASH_FUNC_ls%%='"$__CLOVER_HELD_1" /bin/bash -c "$1"`);
  });
  test("the check is plain POSIX shell: dash runs it (no bash-only syntax), and a namespace that is the engine's ends with 125", () => {
    const sh = ["/bin/dash", "/bin/sh"].find((x) => existsSync(x))!;
    const r = spawnSync(sh, ["-c", `${joinedNetworkCheck("net:[1]")}\necho passed`], { encoding: "utf8" });
    note(`the check under ${sh} outside any namespace: exit ${String(r.status)}, stdout "${r.stdout.trim()}"`);
    expect(r.stdout).not.toContain("passed");
    expect(r.status).toBe(125);
  });
  test("refusals: unknown value, no outer stage, the network allowed; fine with an outer stage and loopback only; nothing set, nothing said", () => {
    const outer = [{ argv: ["/o"] }];
    expect(joinedNetworkRefusal(undefined, false)).toBeUndefined();
    expect(joinedNetworkRefusal({ outer }, true)).toBeUndefined();
    expect(joinedNetworkRefusal({ outer, networkNamespace: "joined" }, false)).toBeUndefined();
    expect(joinedNetworkRefusal({ networkNamespace: "joined" }, false)).toContain("needs an outer stage");
    expect(joinedNetworkRefusal({ inner: [{ argv: ["/i"] }], networkNamespace: "joined" }, false)).toContain("needs an outer stage");
    expect(joinedNetworkRefusal({ outer, networkNamespace: "shared" as never }, false)).toContain('only "joined" is known');
    const open = joinedNetworkRefusal({ outer, networkNamespace: "joined" }, true);
    note(`joined with the network allowed: ${open}`);
    expect(open).toContain("with the network allowed: refused");
  });
});

describe.skipIf(process.platform !== "darwin" || !py)("macOS ignores launcher.networkNamespace (and Windows has no bubblewrap to read it)", () => {
  test("a command with the setting runs as it does without it", async () => {
    const w = setup("mac-ignore");
    const settings = { filesystem: { allowWrite: [w.work] }, launcher: { outer: [{ argv: ["/usr/bin/false"] }], networkNamespace: "joined" } } as SandboxSettings;
    const r = await run(w.work, "echo ran", settings);
    note(`macOS with launcher.networkNamespace joined: exit ${String(r.exitCode)}, stdout "${r.out}"`);
    expect(r.exitCode).toBe(0);
    expect(r.out).toBe("ran");
  }, 60_000);
});

describe.skipIf(!onLinux || NSENTER === undefined)("Linux: one private network namespace for a session, on the real sandbox", () => {
  test("a server one command starts is reached by the NEXT command of the same session; a second session has its own namespace (the same port, no collision)", async () => {
    const h1 = await holder(), h2 = await holder();
    expect(h1.ns).not.toBe(h2.ns);
    const w1 = setup("lin-s1"), w2 = setup("lin-s2");
    const s1 = joinedSettings(w1, h1), s2 = joinedSettings(w2, h2);
    const PORT = "38417";
    const a = background(w1.work, `python3 srv.py 4 port4 ${PORT}`, s1, { TAG: "session-1" });
    const b = background(w2.work, `python3 srv.py 4 port4 ${PORT}`, s2, { TAG: "session-2" });
    try {
      await waitFor(w1.file("port4")); await waitFor(w2.file("port4"));
      const c1 = await run(w1.work, `python3 cli.py 4 ${PORT}`, s1);
      const c2 = await run(w2.work, `python3 cli.py 4 ${PORT}`, s2);
      note(`Linux server-then-client: session 1 says "${c1.out}", session 2 says "${c2.out}", both on port ${PORT}; namespaces ${h1.ns} and ${h2.ns}`);
      expect(c1.out).toBe("pong session-1");
      expect(c2.out).toBe("pong session-2");
      // Control: without the joined namespace each command has a namespace of its own, so the server is not there.
      const alone = await run(w1.work, `python3 cli.py 4 ${PORT}`, { filesystem: { allowWrite: [w1.work] } } as SandboxSettings);
      note(`Linux the same client without the launcher: "${alone.out}"`);
      expect(alone.out).toBe("ERR ECONNREFUSED");
    } finally { await a.stop(); await b.stop(); h1.stop(); h2.stop(); }
  }, 120_000);

  test("a daemon a client starts for itself (the Gradle shape) answers within the command; the command's end takes the daemon with it, and the next client starts another", async () => {
    const h = await holder();
    const w = setup("lin-daemon");
    const s = joinedSettings(w, h);
    try {
      const first = await run(w.work, `python3 daemon_client.py ${w.file("dpf")}`, s);
      const second = await run(w.work, `python3 daemon_client.py ${w.file("dpf")}`, s);
      note(`Linux daemon shape: first="${first.out}" second="${second.out}"`);
      expect(first.out).toBe("spawned=yes pong daemon");
      expect(second.out).toBe("spawned=yes pong daemon");
    } finally { h.stop(); }
  }, 120_000);

  test("the namespace has loopback and nothing else: no other interface, the host's listeners and addresses are not reachable, other hosts and Unix sockets fail", async () => {
    const h = await holder();
    const w = setup("lin-out");
    const s = joinedSettings(w, h);
    // A listener the HOST process has (the person's own program): on 127.0.0.1 and on every address.
    const hostLo = createServer((c) => c.end("host-lo")); const hostAny = createServer((c) => c.end("host-any"));
    await new Promise<void>((r) => hostLo.listen(0, "127.0.0.1", () => r())); await new Promise<void>((r) => hostAny.listen(0, "0.0.0.0", () => r()));
    const pLo = (hostLo.address() as { port: number }).port, pAny = (hostAny.address() as { port: number }).port;
    const hostIp = spawnSync("hostname", ["-I"], { encoding: "utf8" }).stdout.trim().split(/\s+/)[0] ?? "";
    try {
      const dev = await run(w.work, "cat /proc/net/dev | tail -n +3 | cut -d: -f1 | tr -d ' ' | tr '\\n' ' '", s);
      note(`Linux interfaces seen by the command: "${dev.out}"`);
      expect(dev.out).toBe("lo");
      const toHost = await run(w.work, `python3 cli.py 4 ${pLo}; python3 - <<'PY'\nimport socket, errno\nfor a, p in (("127.0.0.1", ${pAny}), ("${hostIp || "10.255.255.254"}", ${pAny}), ("${hostIp || "10.255.255.254"}", ${pLo})):\n    try: socket.create_connection((a, p), timeout=2); print("OK", a, p)\n    except OSError as e: print("ERR", errno.errorcode.get(e.errno, e.errno), a)\nPY`, s);
      for (const l of toHost.out.split("\n")) note(`Linux host listeners: ${l}`);
      expect(toHost.out).not.toContain("host-lo");
      expect(toHost.out).not.toContain("OK");
      const out = await run(w.work, "python3 outward.py", s);
      for (const l of out.out.split("\n")) note(`Linux ${l}`);
      for (const l of out.out.split("\n")) expect(l).toMatch(/ ERR /);
      expect(out.out).toContain("dns-example.com ERR"); // a name lookup is one of the lines, and it fails
    } finally { hostLo.close(); hostAny.close(); h.stop(); }
  }, 120_000);

  test("a stage that joined nothing never opens the host's network: the run ends with 125 before the command; 'joined' without an outer stage is refused", async () => {
    const w = setup("lin-nojoin");
    const noop = join(w.work, "..", "noop.sh");
    writeFileSync(noop, `#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done; shift\nexec "$@"\n`);
    chmodSync(noop, 0o755);
    const s = { filesystem: { allowWrite: [w.work] }, launcher: { outer: [{ argv: [noop] }], bwrap: BW, networkNamespace: "joined" } } as SandboxSettings;
    const r = await run(w.work, "echo the-command-ran; cat /proc/net/dev | wc -l", s);
    note(`Linux a stage that joins nothing: exit ${r.exitCode}, stdout "${r.out}", stderr "${r.err}"`);
    expect(r.exitCode).toBe(125);
    expect(r.out).not.toContain("the-command-ran");
    expect(r.err).toContain("not in a private network namespace");
    await expect(run(w.work, "true", { filesystem: { allowWrite: [w.work] }, launcher: { inner: [{ argv: [noop] }], bwrap: BW, networkNamespace: "joined" } } as SandboxSettings)).rejects.toBeInstanceOf(SandboxConfigError);
    note("Linux 'joined' without an outer stage: refused (SandboxConfigError), nothing ran");
  }, 60_000);
  test("nothing of the command's environment loads before the verdict: BASH_ENV and LD_PRELOAD pointing at files the command could write do nothing when a stage joined nothing, and both still apply to the command when the namespace is joined", async () => {
    const w = setup("lin-env");
    const noop = join(w.work, "..", "noop-env.sh");
    writeFileSync(noop, `#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done; shift\nexec "$@"\n`);
    chmodSync(noop, 0o755);
    const none = { filesystem: { allowWrite: [w.work] }, launcher: { outer: [{ argv: [noop] }], bwrap: BW, networkNamespace: "joined" } } as SandboxSettings;
    // BASH_ENV: a file bash would source before the -c text.
    const bashEnv = join(w.work, "bash-env.sh"), mark1 = join(w.work, "mark-bash-env");
    writeFileSync(bashEnv, `echo ran > ${mark1}\n`);
    const a = await run(w.work, "echo the-command-ran", none, { BASH_ENV: bashEnv });
    note(`Linux BASH_ENV with a stage that joins nothing: exit ${String(a.exitCode)}, marker written ${existsSync(mark1)}`);
    expect(a.exitCode).toBe(125);
    expect(a.out).not.toContain("the-command-ran");
    expect(existsSync(mark1)).toBe(false);
    // LD_PRELOAD: a shared object whose constructor writes a marker, when this machine has a C compiler; otherwise a path that can't load, whose
    // loader error every process that reads the variable prints.
    const mark2 = join(w.work, "mark-preload");
    const compiled = preloadObject(w.work, mark2);
    const preload = compiled ?? join(w.work, "missing-preload.so");
    const b = await run(w.work, "echo the-command-ran", none, { LD_PRELOAD: preload });
    note(`Linux LD_PRELOAD (${compiled !== undefined ? "a constructor that writes a marker" : "a path that can't load"}) with a stage that joins nothing: exit ${String(b.exitCode)}, marker written ${existsSync(mark2)}, loader said "${b.err.split("\n").filter((l) => l.includes("LD_PRELOAD"))[0] ?? ""}"`);
    expect(b.exitCode).toBe(125);
    expect(existsSync(mark2)).toBe(false);
    expect(b.err).not.toContain("LD_PRELOAD");
    // Joined for real: the variables are put back for the command's own bash, which sources the file and loads the object.
    const h = await holder();
    try {
      const w2 = setup("lin-env2");
      const mark3 = join(w2.work, "mark-bash-env2");
      writeFileSync(join(w2.work, "bash-env.sh"), `echo ran > ${mark3}\n`);
      const c = await run(w2.work, "echo the-command-ran; echo \"BASH_ENV=$BASH_ENV\"", joinedSettings(w2, h), { BASH_ENV: join(w2.work, "bash-env.sh") });
      note(`Linux BASH_ENV in a joined namespace: exit ${String(c.exitCode)}, marker written ${existsSync(mark3)}, out ${JSON.stringify(c.out)}`);
      expect(c.exitCode).toBe(0);
      expect(existsSync(mark3)).toBe(true);
      expect(c.out).toContain(`BASH_ENV=${join(w2.work, "bash-env.sh")}`);
      const mark4 = join(w2.work, "mark-preload2");
      const preload2 = preloadObject(w2.work, mark4) ?? join(w2.work, "missing-preload.so");
      const d = await run(w2.work, "echo $__CLOVER_HELD_0$__CLOVER_HELD_1; env | grep -c CLOVER_HELD", joinedSettings(w2, h), { BASH_ENV: join(w2.work, "bash-env.sh"), LD_PRELOAD: preload2 });
      note(`Linux LD_PRELOAD in a joined namespace: marker written ${existsSync(mark4)} (the object ${preload2.endsWith("pre.so") ? "was built" : "could not be built here"})`);
      if (preload2.endsWith("pre.so")) expect(existsSync(mark4)).toBe(true);
      note(`Linux the held names after the restore: ${JSON.stringify(d.out)}`);
      expect(d.out.split("\n").pop()).toBe("0");
    } finally { h.stop(); }
  }, 120_000);

  test("a mount stage and the network stage together: either order gives the same verdict, the command is in the session's namespace; a mount stage alone is refused by the check", async () => {
    const h = await holder();
    const w = setup("lin-order");
    const noop = join(w.work, "..", "noop-order.sh");
    writeFileSync(noop, `#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done; shift\nexec "$@"\n`);
    chmodSync(noop, 0o755);
    const net = joinedSettings(w, h).launcher!.outer![0]!;
    try {
      const results: string[] = [];
      for (const [label, outer] of [["mount stage, then network stage", [{ argv: [noop] }, net]], ["network stage, then mount stage", [net, { argv: [noop] }]]] as [string, { argv: string[]; fds?: number[] }[]][]) {
        const s = { ...joinedSettings(w, h), launcher: { ...joinedSettings(w, h).launcher, outer } } as SandboxSettings;
        const r = await run(w.work, "readlink /proc/self/ns/net; tail -n +3 /proc/net/dev | cut -d: -f1 | tr -d ' '", s);
        note(`Linux ${label}: exit ${String(r.exitCode)}, ${r.out.replace(/\n/g, " | ")}`);
        expect(r.exitCode).toBe(0);
        expect(r.out.split("\n")[0]).toBe(h.ns);
        expect(r.out.split("\n")[1]).toBe("lo");
        results.push(r.out);
      }
      expect(results[0]).toBe(results[1]);
      const only = await run(w.work, "echo the-command-ran", { ...joinedSettings(w, h), launcher: { ...joinedSettings(w, h).launcher, outer: [{ argv: [noop] }] } } as SandboxSettings);
      note(`Linux a mount stage and no network stage: exit ${String(only.exitCode)}`);
      expect(only.exitCode).toBe(125);
    } finally { h.stop(); }
  }, 120_000);
  test("the check finds its one program by absolute path: a `readlink` planted early in PATH does not run, and the run still ends with 125 when a stage joined nothing", async () => {
    const w = setup("lin-path");
    const noop = join(w.work, "..", "noop-path.sh");
    writeFileSync(noop, `#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done; shift\nexec "$@"\n`);
    chmodSync(noop, 0o755);
    const bin = join(w.work, "planted-bin"), mark = join(w.work, "mark-readlink");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "readlink"), `#!/bin/sh\necho ran > ${mark}\nexec /usr/bin/readlink "$@"\n`);
    chmodSync(join(bin, "readlink"), 0o755);
    const none = { filesystem: { allowWrite: [w.work] }, launcher: { outer: [{ argv: [noop] }], bwrap: BW, networkNamespace: "joined" } } as SandboxSettings;
    const r = await run(w.work, "echo the-command-ran", none, { PATH: `${bin}:/usr/bin:/bin` });
    note(`Linux a readlink planted first in PATH, a stage that joins nothing: exit ${String(r.exitCode)}, marker written ${existsSync(mark)}`);
    expect(r.exitCode).toBe(125);
    expect(r.out).not.toContain("the-command-ran");
    expect(existsSync(mark)).toBe(false);
  }, 60_000);
  test("a joined command shows the person's OWN user and group id (the runtime process's), has no capabilities, makes files the person owns on the host, extracts a foreign-owner tar as it does without the option; `id -G` printed in both modes", async () => {
    const h = await holder();
    const w = setup("lin-ids");
    try {
      const archive = join(w.work, "foreign.tar");
      // A member owned by another user: as root in the command's namespace tar would try to give it that owner and fail ("Invalid argument").
      const made = spawnSync("tar", ["--owner=12345", "--group=12345", "-cf", archive, "-C", w.work, "srv.py"], { encoding: "utf8" });
      expect(made.status).toBe(0);
      const cmd = `echo "uid=$(id -u) gid=$(id -g) groups=$(id -G)"; grep -E '^CapEff' /proc/self/status | tr '\\t' ' '; touch made-here; mkdir -p ex; tar -xf foreign.tar -C ex; echo "tar=$?"; ls ex`;
      const joined = await run(w.work, cmd, joinedSettings(w, h));
      const joinedOwner = statSync(join(w.work, "made-here"));
      rmSync(join(w.work, "made-here")); rmSync(join(w.work, "ex"), { recursive: true, force: true });
      const plain = await run(w.work, cmd, { filesystem: { allowWrite: [w.work] } } as SandboxSettings);
      const own = `uid=${process.getuid!()} gid=${process.getgid!()}`;
      note(`Linux the runtime process is ${own} (groups ${spawnSync("id", ["-G"], { encoding: "utf8" }).stdout.trim()}); a JOINED command: ${joined.out.replace(/\n/g, " | ")}; the file it made is owned on the host by uid ${joinedOwner.uid} gid ${joinedOwner.gid}; with NO launcher: ${plain.out.replace(/\n/g, " | ")}`);
      expect(joined.exitCode).toBe(0);
      expect(joined.out.split("\n")[0]!.startsWith(own)).toBe(true);
      expect(joined.out).toContain("CapEff: 0000000000000000");
      expect(joinedOwner.uid).toBe(process.getuid!());
      expect(joinedOwner.gid).toBe(process.getgid!());
      expect(joined.out).toContain("tar=0");
      expect(plain.out).toContain("tar=0");          // as without the option
    } finally { h.stop(); }
  }, 120_000);
});
