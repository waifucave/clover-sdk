// Local binding (`SandboxSettings.network.allowLocalBinding`): a command may use its computer's localhost ports, and nothing else on the
// network changes. macOS: three Seatbelt rules after `(deny network*)`. Linux: the host's outer stage joins ONE private network
// namespace (loopback only) for a whole session (`launcher.networkNamespace: "joined"`), so a server one command starts is reached
// by the next command. Each row prints its own evidence line (`[local-binding] ...`).
import { afterAll, describe, expect, test } from "bun:test";
import { spawn as nodeSpawn, spawnSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launcherBwrapPath } from "./launcher.ts";
import { buildSeatbeltProfile, resolveLocalBinding, SandboxConfigError, type SandboxSettings } from "./profile.ts";
import { linuxSandboxReady, runCommand } from "./spawn.ts";

const note = (line: string): void => console.log(`[local-binding] ${line}`);
const base = realpathSync(mkdtempSync(join(tmpdir(), "clover-lb-")));
chmodSync(base, 0o755);
afterAll(() => rmSync(base, { recursive: true, force: true }));

const py = Bun.spawnSync(["python3", "-c", "print(1)"]).exitCode === 0;
const onMac = process.platform === "darwin" && py;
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
    except OSError as e: out = "ERR " + errno.errorcode.get(e.errno, e.errno)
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
  if (out.trim() === "" && process.platform === "linux") console.log(`[local-binding] a command printed nothing: exit=${String(r.exitCode)} stderr="${err.trim().slice(0, 600)}" result=${JSON.stringify({ ...r, stdout: undefined, stderr: undefined }).slice(0, 400)}`);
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

describe("allowLocalBinding: the setting and the Seatbelt profile text", () => {
  test("only true counts; the profile has the three localhost rules after (deny network*) and none otherwise", () => {
    expect(resolveLocalBinding(undefined)).toBe(false);
    expect(resolveLocalBinding({})).toBe(false);
    expect(resolveLocalBinding({ allowLocalBinding: "yes" } as never)).toBe(false);
    expect(resolveLocalBinding({ allowLocalBinding: false })).toBe(false);
    expect(resolveLocalBinding({ allowLocalBinding: true })).toBe(true);
    const on = buildSeatbeltProfile({ cwd: "/tmp/w", allowNetwork: false, allowLocalBinding: true });
    expect(on).toContain('(deny network*)\n(allow network-bind (local ip "localhost:*"))\n(allow network-inbound (local ip "localhost:*"))\n(allow network-outbound (remote ip "localhost:*"))');
    expect(buildSeatbeltProfile({ cwd: "/tmp/w", allowNetwork: false })).not.toContain("localhost");
    expect(buildSeatbeltProfile({ cwd: "/tmp/w", allowNetwork: true, allowLocalBinding: true })).not.toContain("localhost");
    // Unix sockets keep their own rule and gain none from this one.
    const both = buildSeatbeltProfile({ cwd: "/tmp/w", allowNetwork: false, allowLocalBinding: true, unixSocketRoots: ["/private/tmp/w/s"] });
    expect(both.split("(allow network-bind (local unix-socket").length - 1).toBe(1);
    expect(both).not.toContain('(local ip "*');
  });
});

describe.skipIf(!onMac)("macOS: the real sandbox", () => {
  const on: SandboxSettings = { network: { allowLocalBinding: true } } as SandboxSettings;
  const off: SandboxSettings = {} as SandboxSettings;

  test("a server one command starts is reached by the next command of the session (IPv4 and ::1), and not without the setting", async () => {
    const w = setup("mac-pair");
    const server = background(w.work, `python3 srv.py 4 port4`, { ...on, filesystem: { allowWrite: [w.work] } } as SandboxSettings, { TAG: "mac" });
    const server6 = background(w.work, `python3 srv.py 6 port6`, { ...on, filesystem: { allowWrite: [w.work] } } as SandboxSettings, { TAG: "mac6" });
    try {
      const p4 = await waitFor(w.file("port4")), p6 = await waitFor(w.file("port6"));
      const s = { ...on, filesystem: { allowWrite: [w.work] } } as SandboxSettings;
      const a = await run(w.work, `python3 cli.py 4 ${p4}`, s);
      const b = await run(w.work, `python3 cli.py 6 ${p6}`, s);
      note(`macOS server-then-client: ipv4 reply="${a.out}" ipv6 reply="${b.out}"`);
      expect(a.out).toBe("pong mac");
      expect(b.out).toBe("pong mac6");
      const c = await run(w.work, `python3 cli.py 4 ${p4}`, { ...off, filesystem: { allowWrite: [w.work] } } as SandboxSettings);
      note(`macOS same client without the setting: "${c.out}"`);
      expect(c.out).toBe("ERR EPERM");
    } finally { await server.stop(); await server6.stop(); }
  }, 90_000);

  test("a daemon a client starts for itself (the Gradle shape) answers the next client", async () => {
    const w = setup("mac-daemon");
    const s = { ...on, filesystem: { allowWrite: [w.work] } } as SandboxSettings;
    try {
      const first = await run(w.work, `python3 daemon_client.py ${w.file("dpf")}`, s);
      const second = await run(w.work, `python3 daemon_client.py ${w.file("dpf")}`, s);
      note(`macOS daemon shape: first="${first.out}" second="${second.out}"`);
      expect(first.out).toBe("spawned=yes pong daemon");
      expect(second.out).toBe("spawned=no pong daemon"); // the daemon outlived the command that started it
    } finally {
      try { process.kill(Number(readFileSync(w.file("dpf.pid"), "utf8")), "SIGKILL"); } catch { /* it ended */ }
    }
  }, 90_000);

  test("other hosts, UDP, broadcast, Unix sockets and name lookups stay refused, with the setting on", async () => {
    const w = setup("mac-outward");
    const r = await run(w.work, "python3 outward.py", { ...on, filesystem: { allowWrite: [w.work] } } as SandboxSettings);
    for (const line of r.out.split("\n")) note(`macOS ${line}`);
    const lines = Object.fromEntries(r.out.split("\n").map((l) => [l.split(" ")[0], l.split(" ").slice(1).join(" ")]));
    for (const k of ["tcp-1.1.1.1:53", "tcp-192.0.2.1:80", "tcp-10.255.255.1:80", "tcp6-public:53", "udp-8.8.8.8:53", "udp-broadcast:9", "unix-socket"]) expect(lines[k]).toBe("ERR EPERM");
    expect(lines["dns-example.com"]).toStartWith("ERR");
  }, 90_000);

  test("another address of the 127/8 block is refused", async () => {
    const w = setup("mac-127");
    const server = background(w.work, `python3 srv.py 4 port4`, { ...on, filesystem: { allowWrite: [w.work] } } as SandboxSettings, { TAG: "x" });
    try {
      const p4 = await waitFor(w.file("port4"));
      const r = await run(w.work, `python3 - <<'PY'\nimport socket, errno\ntry:\n    socket.create_connection(("127.0.0.2", ${p4}), timeout=2); print("OK")\nexcept OSError as e:\n    print("ERR", errno.errorcode.get(e.errno, e.errno))\nPY`, { ...on, filesystem: { allowWrite: [w.work] } } as SandboxSettings);
      note(`macOS 127.0.0.2: ${r.out}`);
      expect(r.out).toBe("ERR EPERM");
    } finally { await server.stop(); }
  }, 90_000);
});

// ---- Linux: one private network namespace per session, joined by an outer stage ----------------------------------------------

const BW = process.platform === "linux" ? launcherBwrapPath() : undefined;
const NSENTER = ["/usr/bin/nsenter", "/bin/nsenter"].find((p) => existsSync(p));

/** What a host (MOSS) does for a session: one bubblewrap holding a user + network namespace pair, and descriptors for both. The holder's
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
async function holder(extra: string[] = [], tool: "bwrap" | "unshare" = "bwrap", withUserFlag = false, useOwner = true): Promise<Holder> {
  const dir = mkdtempSync(join(base, "holder-"));
  const script = `echo $$ > "${dir}/pid.tmp" && mv "${dir}/pid.tmp" "${dir}/ready" && exec /bin/sleep 600`;
  const child = tool === "unshare" ? nodeSpawn("/usr/bin/unshare", ["--user", "--map-current-user", "--net", "--", "/bin/sh", "-c", script], { stdio: ["ignore", "ignore", "pipe"] }) : nodeSpawn(BW!, ["--die-with-parent", ...(withUserFlag ? ["--unshare-user"] : []), "--unshare-net", ...extra, "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--bind", dir, dir, "--", "/bin/sh", "-c", `echo $$ > "${dir}/pid.tmp" && mv "${dir}/pid.tmp" "${dir}/ready" && exec /bin/sleep 600`], { stdio: ["ignore", "ignore", "pipe"] });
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
  const shellUserFd = openSync(`/proc/${pid}/ns/user`, "r"), netFd = openSync(`/proc/${pid}/ns/net`, "r");
  const ns = readlinkSync(`/proc/${pid}/ns/net`);
  let userFd = shellUserFd;
  if (useOwner) { userFd = await ownerUserFd(netFd); closeSync(shellUserFd); }
  return { userFd, netFd, ns, stop: () => { closeSync(userFd); closeSync(netFd); child.kill("SIGKILL"); } };
}

function joinedSettings(w: { work: string }, h: Holder): SandboxSettings {
  return {
    filesystem: { allowWrite: [w.work] },
    network: { allowLocalBinding: true },
    launcher: { outer: [{ argv: [NSENTER!, "--user=/proc/self/fd/{fd:0}", "--net=/proc/self/fd/{fd:1}", "--preserve-credentials"], fds: [h.userFd, h.netFd] }], bwrap: BW, networkNamespace: "joined" },
  } as SandboxSettings;
}

describe.skipIf(!onLinux || NSENTER === undefined)("Linux: one private network namespace for a session, on the real sandbox", () => {
  test("owners: which user namespace owns the holder's net namespace, for a bwrap holder and an unshare holder; with and without the AppArmor userns restriction (runner only)", async () => {
    const OWN = [
      "import os, fcntl",
      "def ino(fd): return os.fstat(fd).st_ino",
      "U, N = 3, 4",
      "own = fcntl.ioctl(N, 0xb701, 0)",
      "print('user ns we would join', ino(U), '| owner of its net ns', ino(own), '| same', ino(U) == ino(own), '| ours', os.stat('/proc/self/ns/user').st_ino)",
      "def chain(fd):",
      "    out = []",
      "    for _ in range(4):",
      "        try: fd = fcntl.ioctl(fd, 0xb702, 0); out.append(ino(fd))",
      "        except OSError as e: out.append('end'); break",
      "    return out",
      "print('parents of the one we join', chain(U), '| parents of the net ns owner', chain(own))",
      "try:",
      "    os.setns(U, 0x10000000)",
      "    print('joined user ns;', [l.replace(chr(9), ' ') for l in open('/proc/self/status').read().splitlines() if l.startswith(('CapEff', 'CapPrm'))])",
      "    os.setns(N, 0x40000000); print('joined net ns: ok')",
      "except OSError as e:",
      "    print('setns failed', e.errno, e.strerror)",
    ].join("\n");
    const probe = async (label: string, h: Holder) => {
      const r = spawnSync("/usr/bin/python3", ["-c", OWN], { stdio: ["ignore", "pipe", "pipe", h.userFd, h.netFd], encoding: "utf8", timeout: 20_000 });
      console.log(`[local-binding] owners ${label}: exit=${String(r.status)} ${(r.stdout ?? "").trim().replace(/\n/g, " || ")} err="${(r.stderr ?? "").trim().slice(0, 300)}"`);
      const ns = spawnSync(NSENTER!, ["--user=/proc/self/fd/3", "--net=/proc/self/fd/4", "--preserve-credentials", "--", "/bin/sh", "-c", "tail -n +3 /proc/net/dev | cut -d: -f1 | tr -d ' '"], { stdio: ["ignore", "pipe", "pipe", h.userFd, h.netFd], encoding: "utf8", timeout: 20_000 });
      console.log(`[local-binding] nsenter with the ${label} holder: exit=${String(ns.status)} interfaces="${(ns.stdout ?? "").trim()}" err="${(ns.stderr ?? "").trim().slice(0, 200)}"`);
    };
    // bubblewrap with `--unshare-user` makes TWO nested user namespaces (the first owns the network namespace, the shell runs in the second), so
    // joining the shell's one leaves the network namespace's owner out of reach; without the flag it makes one.
    const b0 = await holder([], "bwrap", true, false);
    try { await probe("bwrap with --unshare-user", b0); } finally { b0.stop(); }
    const b1 = await holder([], "bwrap", false, false);
    try { await probe("bwrap without --unshare-user", b1); } finally { b1.stop(); }
    const b3 = await holder([], "bwrap", false, true);
    try { await probe("bwrap, the OWNER user namespace by ioctl (bun:ffi)", b3); } finally { b3.stop(); }
  }, 180_000);

  test("bun:ffi in a COMPILED binary reaches NS_GET_USERNS; the fallback (a holder with --unshare-pid, the process that stayed in the owner namespace) as measured", async () => {
    const h = await holder([], "bwrap", false, false);
    try {
      const src = join(base, "own.ts"), out = join(base, "own-bin");
      writeFileSync(src, [
        'import { dlopen, FFIType } from "bun:ffi";',
        'import { fstatSync } from "node:fs";',
        'const lib = dlopen("libc.so.6", { ioctl: { args: [FFIType.i32, FFIType.u64, FFIType.i32], returns: FFIType.i32 } });',
        'const fd = lib.symbols.ioctl(4, 0xb701n, 0);',
        'console.log("owner fd", fd >= 0, "owner ino", fd >= 0 ? fstatSync(fd).ino : -1, "shell user ino", fstatSync(3).ino);',
      ].join("\n"));
      const c = spawnSync(process.execPath, ["build", "--compile", "--outfile", out, src], { encoding: "utf8", timeout: 120_000 });
      console.log(`[local-binding] compiled binary: build exit=${String(c.status)} ${(c.stderr ?? "").trim().slice(0, 200)}`);
      const r = spawnSync(out, [], { stdio: ["ignore", "pipe", "pipe", h.userFd, h.netFd], encoding: "utf8", timeout: 30_000 });
      console.log(`[local-binding] compiled binary: ran exit=${String(r.status)} out="${(r.stdout ?? "").trim()}" err="${(r.stderr ?? "").trim().slice(0, 300)}"`);
    } finally { h.stop(); }
    // The fallback: bubblewrap's own init stays behind in the owner namespace when the sandbox has a pid namespace.
    const dir = mkdtempSync(join(base, "holder-pidns-"));
    const child = nodeSpawn(BW!, ["--die-with-parent", "--unshare-net", "--unshare-pid", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--bind", dir, dir, "--", "/bin/sh", "-c", `echo ok > "${dir}/r.tmp" && mv "${dir}/r.tmp" "${dir}/ready" && exec /bin/sleep 600`], { stdio: ["ignore", "ignore", "pipe"] });
    try {
      const t0 = Date.now();
      while (!existsSync(join(dir, "ready")) && Date.now() - t0 < 15_000) await new Promise((r) => setTimeout(r, 25));
      const kids = (pid: number): number[] => { try { return readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim().split(/\s+/).filter(Boolean).map(Number); } catch { return []; } };
      const all: number[] = []; const walk = (p: number) => { for (const k of kids(p)) { all.push(k); walk(k); } }; walk(child.pid!);
      const rows = all.map((p) => { const ino = (n: string) => { try { return readlinkSync(`/proc/${p}/ns/${n}`); } catch { return "?"; } }; let comm = "?"; try { comm = readFileSync(`/proc/${p}/comm`, "utf8").trim(); } catch { /* gone */ } return { p, comm, user: ino("user"), net: ino("net") }; });
      console.log(`[local-binding] pidns holder: our user ${readlinkSync("/proc/self/ns/user")}, our net ${readlinkSync("/proc/self/ns/net")}; descendants: ${rows.map((r) => `${r.p}:${r.comm}:${r.user}:${r.net}`).join(" ")}`);
      for (const r of rows) {
        const uf = openSync(`/proc/${r.p}/ns/user`, "r"), nf = openSync(`/proc/${r.p}/ns/net`, "r");
        try {
          const j = spawnSync(NSENTER!, ["--user=/proc/self/fd/3", "--net=/proc/self/fd/4", "--preserve-credentials", "--", "/bin/sh", "-c", "tail -n +3 /proc/net/dev | cut -d: -f1 | tr -d ' '"], { stdio: ["ignore", "pipe", "pipe", uf, nf], encoding: "utf8", timeout: 20_000 });
          console.log(`[local-binding] pidns holder: nsenter into ${r.p}:${r.comm}: exit=${String(j.status)} interfaces="${(j.stdout ?? "").trim()}" err="${(j.stderr ?? "").trim().slice(0, 160)}"`);
        } finally { closeSync(uf); closeSync(nf); }
      }
    } finally { child.kill("SIGKILL"); }
  }, 240_000);

  test("stages: the holder, nsenter alone, nsenter then bubblewrap (what each prints on this machine)", async () => {
    const h = await holder();
    const stage = (label: string, argv: string[]) => {
      const a = argv.map((x) => x.replace("{fd:0}", "3").replace("{fd:1}", "4"));
      const r = spawnSync(a[0]!, a.slice(1), { stdio: ["ignore", "pipe", "pipe", h.userFd, h.netFd], encoding: "utf8", timeout: 20_000 });
      console.log(`[local-binding] stage ${label}: exit=${String(r.status)} signal=${String(r.signal)} out="${(r.stdout ?? "").trim().slice(0, 300)}" err="${(r.stderr ?? "").trim().slice(0, 400)}"`);
    };
    const ns = [NSENTER!, "--user=/proc/self/fd/{fd:0}", "--net=/proc/self/fd/{fd:1}", "--preserve-credentials"];
    try {
      stage("holder ns", ["/bin/readlink", `/proc/self/ns/net`]);
      stage("machine", ["/bin/sh", "-c", `${NSENTER!} --version; id; cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns /proc/sys/kernel/unprivileged_userns_clone /proc/sys/user/max_user_namespaces 2>&1 | tr '\\n' ' '; uname -r; readlink /proc/self/ns/user /proc/self/ns/net; grep -i cap /proc/self/status | tr '\\n' ' '`]);
      stage("nsenter user only", [NSENTER!, "--user=/proc/self/fd/{fd:0}", "--preserve-credentials", "--", "/bin/sh", "-c", "readlink /proc/self/ns/user; grep -i cap /proc/self/status | tr '\\n' ' '"]);
      stage("label after joining the user namespace", [NSENTER!, "--user=/proc/self/fd/{fd:0}", "--preserve-credentials", "--", "/bin/sh", "-c", "cat /proc/self/attr/current 2>&1; id -u; cat /proc/self/uid_map"]);
      stage("two nsenters, user then net", [NSENTER!, "--user=/proc/self/fd/{fd:0}", "--preserve-credentials", "--", NSENTER!, "--net=/proc/self/fd/{fd:1}", "--", "/bin/true"]);
      const PY = "import os,sys,fcntl\nU,N=3,4\nown=os.fstat(fcntl.ioctl(N,0xb701,b'    ') if False else N).st_ino\ntry:\n    ow=fcntl.ioctl(N,0xb701)\n    print('net owner userns fd', ow)\nexcept Exception as e:\n    print('owner ioctl', e)\nfor name,fd,flag in (('user',U,0x10000000),('net',N,0x40000000)):\n    try:\n        os.setns(fd,flag); print('setns',name,'ok')\n    except OSError as e:\n        print('setns',name,'failed',e)\n";
      stage("python setns user then net", ["/usr/bin/python3", "-c", PY]);
      const root = await holder(["--uid", "0", "--gid", "0"]);
      try {
        const a = [NSENTER!, "--user=/proc/self/fd/3", "--net=/proc/self/fd/4", "--", "/bin/sh", "-c", "id -u; readlink /proc/self/ns/net; tail -n +3 /proc/net/dev | cut -d: -f1 | tr -d ' '"];
        const r = spawnSync(a[0]!, a.slice(1), { stdio: ["ignore", "pipe", "pipe", root.userFd, root.netFd], encoding: "utf8", timeout: 20_000 });
        console.log(`[local-binding] stage root-mapped holder, nsenter user+net: exit=${String(r.status)} out="${(r.stdout ?? "").trim().replace(/\n/g, " | ")}" err="${(r.stderr ?? "").trim().slice(0, 300)}"`);
      } finally { root.stop(); }
      stage("nsenter net only", [NSENTER!, "--net=/proc/self/fd/{fd:1}", "--", "/bin/true"]);
      stage("nsenter net+user as root-in-ns", [NSENTER!, "--user=/proc/self/fd/{fd:0}", "--net=/proc/self/fd/{fd:1}", "--", "/bin/true"]);
      stage("nsenter true", [...ns, "--", "/bin/true"]);
      stage("nsenter sees", [...ns, "--", "/bin/sh", "-c", "readlink /proc/self/ns/net; id -u; tail -n +3 /proc/net/dev | cut -d: -f1 | tr -d ' '"]);
      stage("nsenter bwrap", [...ns, "--", BW!, "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--", "/bin/sh", "-c", "tail -n +3 /proc/net/dev | cut -d: -f1 | tr -d ' '"]);
      stage("nsenter bwrap userns", [...ns, "--", BW!, "--unshare-user", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--", "/bin/true"]);
      stage("nsenter bwrap pid", [...ns, "--", BW!, "--unshare-pid", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--", "/bin/true"]);
    } finally { h.stop(); }
  }, 120_000);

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
      const alone = await run(w1.work, `python3 cli.py 4 ${PORT}`, { filesystem: { allowWrite: [w1.work] }, network: { allowLocalBinding: true } } as SandboxSettings);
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
    } finally { hostLo.close(); hostAny.close(); h.stop(); }
  }, 120_000);

  test("a stage that joined nothing never opens the host's network: the run ends with 125 before the command; 'joined' without an outer stage is refused", async () => {
    const w = setup("lin-nojoin");
    const noop = join(w.work, "..", "noop.sh");
    writeFileSync(noop, `#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done; shift\nexec "$@"\n`);
    chmodSync(noop, 0o755);
    const s = { filesystem: { allowWrite: [w.work] }, network: { allowLocalBinding: true }, launcher: { outer: [{ argv: [noop] }], bwrap: BW, networkNamespace: "joined" } } as SandboxSettings;
    const r = await run(w.work, "echo the-command-ran; cat /proc/net/dev | wc -l", s);
    note(`Linux a stage that joins nothing: exit ${r.exitCode}, stdout "${r.out}", stderr "${r.err}"`);
    expect(r.exitCode).toBe(125);
    expect(r.out).not.toContain("the-command-ran");
    expect(r.err).toContain("not in a private network namespace");
    await expect(run(w.work, "true", { filesystem: { allowWrite: [w.work] }, network: { allowLocalBinding: true }, launcher: { inner: [{ argv: [noop] }], bwrap: BW, networkNamespace: "joined" } } as SandboxSettings)).rejects.toBeInstanceOf(SandboxConfigError);
    note("Linux 'joined' without an outer stage: refused (SandboxConfigError), nothing ran");
  }, 60_000);
});
