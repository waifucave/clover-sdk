import { describe, expect, test } from "bun:test";
import { hostUnixSocketFilter, unixSocketFilter } from "./linux-bwrap.ts";
import { composeLauncher, launcherDidNotStart, launcherStageCheck, launcherStageProblem } from "./launcher.ts";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxConfigError } from "./profile.ts";

const BWRAP = "/usr/bin/bwrap";
const head = ["--ro-bind", "/", "/", "--seccomp", "3"];
const shell = ["/bin/bash", "-c", "echo hi"];
const run = (launcher: Parameters<typeof composeLauncher>[0]["launcher"], extra: { canExec?: (p: string) => string | undefined } = {}) =>
  composeLauncher({ launcher, bwrap: BWRAP, bwrapArgsHead: head, shell, firstFd: 5, canExec: extra.canExec ?? (() => undefined) });

describe("the host's launcher chain", () => {
  test("outer stages come first, each followed by `--`, then bubblewrap's own argv unchanged", () => {
    const c = run({ outer: [{ argv: ["/usr/lib/moss/mount", "--mount", "/m"] }, { argv: ["/usr/lib/moss/second"] }], bwrap: BWRAP });
    expect(c.file).toBe("/usr/lib/moss/mount");
    expect(c.args).toEqual(["--mount", "/m", "--", "/usr/lib/moss/second", "--", BWRAP, ...head, "--", ...shell]);
    expect(c.report).toEqual({ outer: 2, inner: 0, unixSockets: "blanket" });
  });
  test("inner stages sit after bubblewrap's `--` and before the shell, and nothing of the runtime's goes between them", () => {
    const c = run({ inner: [{ argv: ["/opt/moss/shim", "--roots", "[]"] }], unixSockets: "host" });
    expect(c.file).toBe(BWRAP);
    expect(c.args).toEqual([...head, "--", "/opt/moss/shim", "--roots", "[]", "--", ...shell]); // no host descriptor: the shell's text is untouched
    expect(c.report).toEqual({ outer: 0, inner: 1, unixSockets: "host" });
  });
  test("both: outer, bubblewrap, inner, shell", () => {
    const c = run({ outer: [{ argv: ["/o"] }], inner: [{ argv: ["/i"] }], bwrap: BWRAP });
    expect([c.file, ...c.args]).toEqual(["/o", "--", BWRAP, ...head, "--", "/i", "--", ...shell]);
  });
  test("host descriptors are numbered after the runtime's own, in order, through {fd:K}; a ready pipe is {ready}", () => {
    const c = run({
      outer: [{ argv: ["/o", "--link-fd", "{fd:0}", "--token-fd", "{fd:1}"], fds: [30, 31], ready: true }],
      inner: [{ argv: ["/i", "--notes-fd", "{fd:0}", "--ready-fd", "{ready}"], fds: [40], ready: true }],
      bwrap: BWRAP,
    });
    // firstFd 5: outer fds are 5 and 6, its ready pipe 7; the inner fd 8, its ready pipe 9.
    expect(c.args.slice(0, 4)).toEqual(["--link-fd", "5", "--token-fd", "6"]);
    expect(c.args).toContain("8");
    expect(c.args).toContain("9");
    expect(c.stdio).toEqual([30, 31, "pipe", 40, "pipe"]);
    // The command's shell closes every launcher descriptor first, whatever the stages did.
    expect(c.args[c.args.length - 1]).toBe("exec 5>&- 6>&- 7>&- 8>&- 9>&-\necho hi");
    expect(c.args.slice(-3, -1)).toEqual(["/bin/bash", "-c"]);
    expect(c.ready).toEqual([{ stdioIndex: 2, stage: "outer[0]" }, { stdioIndex: 4, stage: "inner[0]" }]);
  });
  test("refused, never run plain: a stage that isn't an executable absolute path, a token it doesn't have, host sockets with no inner stage", () => {
    expect(() => run({ outer: [{ argv: ["relative/prog"] }], bwrap: BWRAP })).toThrow(SandboxConfigError);
    expect(() => run({ outer: [{ argv: [] }], bwrap: BWRAP })).toThrow(SandboxConfigError);
    expect(() => run({ outer: [{ argv: ["/o\0x"] }], bwrap: BWRAP })).toThrow(SandboxConfigError);
    expect(() => run({ outer: [{ argv: ["/gone"] }], bwrap: BWRAP }, { canExec: () => "is not an executable file here" })).toThrow(/not an executable file/);
    expect(() => run({ outer: [{ argv: ["/o", "{fd:0}"] }], bwrap: BWRAP })).toThrow(/descriptor the stage doesn't have/);
    expect(() => run({ outer: [{ argv: ["/o", "{ready}"] }], bwrap: BWRAP })).toThrow(/without ready/);
    expect(() => run({ outer: [{ argv: ["/o"], fds: [-1] }], bwrap: BWRAP })).toThrow(SandboxConfigError);
    expect(() => run({ outer: [{ argv: ["/o"] }], unixSockets: "host" })).toThrow(/needs an inner stage/);
    expect(() => run({ inner: [{ argv: ["/i", "--", "x"] }] })).toThrow(/an argument is "--"/);
    expect(() => run({ unixSockets: "other" as never })).toThrow(SandboxConfigError);
  });
  test("an outer stage grants its leave by path: the host must name bubblewrap's path, and the runtime's own must be exactly that", () => {
    expect(() => run({ outer: [{ argv: ["/o"] }] })).toThrow(/needs the bubblewrap path/);
    expect(() => run({ outer: [{ argv: ["/o"] }], bwrap: "/usr/local/bin/bwrap" })).toThrow(/expects bubblewrap at \/usr\/local\/bin\/bwrap and the runtime found it at \/usr\/bin\/bwrap/);
    expect(() => run({ outer: [{ argv: ["/o"] }], bwrap: "/bin/bwrap" })).toThrow(/refused/); // another spelling of the same file is not the same path
    expect(run({ outer: [{ argv: ["/o"] }], bwrap: BWRAP }).file).toBe("/o");
    expect(run({ inner: [{ argv: ["/i"] }] }).file).toBe(BWRAP); // inner stages never need it
  });
  test("a ready stage that never wrote its byte is the sandbox not starting, whatever the exit code (an inner stage bubblewrap cannot exec exits 1)", () => {
    expect(launcherDidNotStart(125, ["outer[0]"], new Set())).toBe("outer[0]");
    expect(launcherDidNotStart(1, ["inner[0]"], new Set(["outer[0]"]))).toBe("inner[0]");
    expect(launcherDidNotStart(125, ["outer[0]"], new Set(["outer[0]"]))).toBeUndefined(); // its byte was seen: the command's own 125
    expect(launcherDidNotStart(125, [], new Set())).toBeUndefined();
    expect(launcherDidNotStart(null, ["outer[0]"], new Set())).toBeUndefined();
  });
});

describe("which programs may be a launcher stage", () => {
  const tmpd = (): string => realpathSync(mkdtempSync(join(tmpdir(), "clover-stage-")));
  const prog = (dir: string, name = "stage", mode = 0o755): string => { const p = join(dir, name); writeFileSync(p, "#!/bin/sh\n"); chmodSync(p, mode); return p; };
  test("a program the command could replace, or anyone could, is refused; one outside every writable root and closed to group and other passes", () => {
    const d = tmpd(), work = join(d, "work"), stages = join(d, "stages");
    mkdirSync(work); mkdirSync(stages); chmodSync(d, 0o755); chmodSync(stages, 0o755);
    const ok = prog(stages);
    expect(launcherStageProblem(ok, [work])).toBeUndefined();
    expect(launcherStageProblem(prog(work), [work])).toMatch(/inside a folder the command can write/);
    expect(launcherStageProblem(ok, [d])).toMatch(/inside a folder the command can write/); // a root above it
    expect(launcherStageProblem(ok, [join(stages, "sub")])).toBeUndefined();
    expect(launcherStageProblem(prog(stages, "gw", 0o775), [work])).toMatch(/written by group or other/);
    const link = join(work, "link"); symlinkSync(ok, link);
    expect(launcherStageProblem(link, [work])).toBeUndefined(); // judged by the real path: a link in a root to a safe file is safe
    const swap = join(stages, "swap"); symlinkSync(join(work, "x"), swap); writeFileSync(join(work, "x"), "#!/bin/sh\n"); chmodSync(join(work, "x"), 0o755);
    expect(launcherStageProblem(swap, [work])).toMatch(/inside a folder the command can write/); // a link out of the stage folder into a root
    chmodSync(stages, 0o777);
    expect(launcherStageProblem(ok, [work])).toMatch(/written by group or other/); // a folder in its chain others can write
    chmodSync(stages, 0o755);
    expect(launcherStageProblem(join(stages, "nope"), [work])).toMatch(/not an executable file/);
    expect(launcherStageProblem(stages, [work])).toMatch(/not a regular file/);
    expect(launcherStageProblem(prog(stages, "noexec", 0o644), [work])).toMatch(/not an executable/);
  });
});

/** Runs a classic-BPF program over a seccomp_data of this call. */
function verdict(prog: Buffer, d: { nr: number; arch: number; args?: number[] }): number {
  let a = 0, pc = 0;
  for (let guard = 0; guard < 200; guard++) {
    const code = prog.readUInt16LE(pc * 8), jt = prog.readUInt8(pc * 8 + 2), jf = prog.readUInt8(pc * 8 + 3), k = prog.readUInt32LE(pc * 8 + 4);
    if (code === 0x20) { a = k === 0 ? d.nr : k === 4 ? d.arch : ((d.args?.[(k - 16) / 8] ?? 0) >>> 0); pc++; }
    else if (code === 0x54) { a = (a & k) >>> 0; pc++; }
    else if (code === 0x15) pc += 1 + (a === k ? jt : jf);
    else if (code === 0x35) pc += 1 + (a >= k ? jt : jf);
    else if (code === 0x06) return k;
    else throw new Error(`op ${code}`);
  }
  throw new Error("no verdict");
}

describe("the filter of a run whose Unix sockets a host stage decides", () => {
  const X64 = 0xc000003e, A64 = 0xc00000b7, ALLOW = 0x7fff0000, EPERM = 0x00050001;
  const f = hostUnixSocketFilter("x64")!;
  test("stream and seqpacket Unix sockets pass; datagram sockets and pairs, io_uring, x32 and another architecture are refused; the rest passes", () => {
    for (const type of [1, 1 | 0x800 | 0x80000, 5, 5 | 0x80000]) expect(verdict(f, { nr: 41, arch: X64, args: [1, type] })).toBe(ALLOW);
    for (const type of [2, 2 | 0x80000, 3]) expect(verdict(f, { nr: 41, arch: X64, args: [1, type] })).toBe(EPERM);
    expect(verdict(f, { nr: 41, arch: X64, args: [2, 2] })).toBe(ALLOW); // UDP over IP
    for (const type of [2, 2 | 0x80000, 3, 3 | 0x80000, 4, 6, 10]) expect([type, verdict(f, { nr: 53, arch: X64, args: [1, type] })]).toEqual([type, EPERM]); // datagram, RAW (the kernel makes it a datagram), the rest
    for (const type of [3, 3 | 0x80000, 4, 2]) expect([type, verdict(f, { nr: 41, arch: X64, args: [1, type] })]).toEqual([type, EPERM]);
    expect(verdict(f, { nr: 53, arch: X64, args: [1, 1] })).toBe(ALLOW);
    expect(verdict(f, { nr: 53, arch: X64, args: [1, 5 | 0x800] })).toBe(ALLOW);
    expect(verdict(f, { nr: 53, arch: X64, args: [2, 2] })).toBe(ALLOW);
    expect(verdict(f, { nr: 425, arch: X64 })).toBe(EPERM);
    expect(verdict(f, { nr: 41 | 0x40000000, arch: X64 })).toBe(EPERM);
    expect(verdict(f, { nr: 41, arch: A64, args: [1, 1] })).toBe(EPERM);
    expect(verdict(f, { nr: 1, arch: X64 })).toBe(ALLOW);
  });
  test("arm64 numbers likewise; no filter elsewhere; the blanket filter is unchanged", () => {
    const g = hostUnixSocketFilter("arm64")!;
    expect(verdict(g, { nr: 198, arch: A64, args: [1, 1] })).toBe(ALLOW);
    expect(verdict(g, { nr: 198, arch: A64, args: [1, 2] })).toBe(EPERM);
    expect(verdict(g, { nr: 199, arch: A64, args: [1, 2] })).toBe(EPERM);
    expect(hostUnixSocketFilter("ia32")).toBeNull();
    const b = unixSocketFilter("x64")!;
    for (const type of [1, 2, 3, 5]) expect(verdict(b, { nr: 41, arch: X64, args: [1, type] })).toBe(EPERM); // any AF_UNIX socket()
    expect(verdict(b, { nr: 41, arch: X64, args: [2, 1] })).toBe(ALLOW);
    // socketpair: stream and seqpacket pairs only; datagram and RAW pairs refused, here too
    for (const type of [2, 3, 4]) expect(verdict(b, { nr: 53, arch: X64, args: [1, type] })).toBe(EPERM);
    for (const type of [1, 5, 1 | 0x80000]) expect(verdict(b, { nr: 53, arch: X64, args: [1, type] })).toBe(ALLOW);
    expect(verdict(b, { nr: 53, arch: X64, args: [2, 2] })).toBe(ALLOW);
  });
});

describe("a stage named through a link runs at its CHECKED real path", () => {
  test("the argv carries the target the check saw, so a link repointed after the check changes nothing", () => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), "clover-stage-")));
    const real = join(d, "real-stage"), other = join(d, "other-stage"), link = join(d, "link-stage");
    writeFileSync(real, "#!/bin/sh\n"); writeFileSync(other, "#!/bin/sh\n"); chmodSync(real, 0o755); chmodSync(other, 0o755);
    symlinkSync(real, link);
    const c = run({ inner: [{ argv: [link, "--x"] }] });
    symlinkSync(other, join(d, "tmp-link")); // (the repoint: the composed argv was built before it and names the real file)
    expect(c.args).toContain(real);
    expect(c.args).not.toContain(link);
    expect(c.args).not.toContain(other);
  });
  test("the check returns the real path it checked, and composing without a stand-in checker execs that path (one resolution)", () => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), "clover-stage2-")));
    const link = join(d, "sh-link");
    symlinkSync("/bin/sh", link);
    const checked = launcherStageCheck(link, []);
    expect(checked).toEqual({ real: realpathSync("/bin/sh") });
    expect(launcherStageCheck(link, [d]).problem).toBeUndefined(); // the link's folder is a writable root, the program it leads to is not inside it
    expect(launcherStageCheck(join(d, "missing"), []).problem).toMatch(/not an executable/);
    const c = composeLauncher({ launcher: { inner: [{ argv: [link] }] }, bwrap: BWRAP, bwrapArgsHead: head, shell, firstFd: 5, writableRoots: [d] });
    expect(c.args).toContain(realpathSync("/bin/sh"));
    expect(c.args).not.toContain(link);
  });
  test("requireRootOwnedStages: a root-owned program in root-owned folders passes; one the user owns is refused, whatever the writable roots", () => {
    expect(launcherStageCheck("/bin/sh", [], { rootOwned: true }).problem).toBeUndefined();
    const d = realpathSync(mkdtempSync(join(tmpdir(), "clover-stage3-")));
    const mine = join(d, "mine");
    writeFileSync(mine, "#!/bin/sh\n"); chmodSync(mine, 0o755);
    if (process.getuid?.() !== 0) {
      expect(launcherStageCheck(mine, [], { rootOwned: true }).problem).toMatch(/not owned by root/);
      expect(() => composeLauncher({ launcher: { inner: [{ argv: [mine] }], requireRootOwnedStages: true }, bwrap: BWRAP, bwrapArgsHead: head, shell, firstFd: 5 })).toThrow(/root-owned|not owned by root/);
    }
  });
});

describe("a joined network namespace (launcher.networkNamespace)", () => {
  test("the report says it, and the argv is the outer stage's and bubblewrap's, unchanged", () => {
    const c = run({ outer: [{ argv: ["/o"] }], bwrap: BWRAP, networkNamespace: "joined" });
    expect([c.file, ...c.args]).toEqual(["/o", "--", BWRAP, ...head, "--", ...shell]);
    expect(c.report).toEqual({ outer: 1, inner: 0, unixSockets: "blanket", networkNamespace: "joined" });
    expect(run({ outer: [{ argv: ["/o"] }], bwrap: BWRAP }).report.networkNamespace).toBeUndefined();
  });
  test("refused without an outer stage that could join one, and for any value but \"joined\"", () => {
    expect(() => run({ networkNamespace: "joined" })).toThrow(SandboxConfigError);
    expect(() => run({ inner: [{ argv: ["/i"] }], bwrap: BWRAP, networkNamespace: "joined" })).toThrow(/needs an outer stage/);
    expect(() => run({ outer: [{ argv: ["/o"] }], bwrap: BWRAP, networkNamespace: "shared" as never })).toThrow(/only "joined" is known/);
  });
});
