import { afterEach, expect, test, spyOn } from "bun:test";
import * as fs from "node:fs";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireLease, releaseLease, isLeaseHolderAlive, isLeaseOwnedByCurrentProcess } from "./leases.ts";
import { parseLinuxProcessIdentity, type LeaseProcessIdentity } from "./process-identity.ts";

const boot = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const oldBoot = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const current = { bootId: boot, startTicks: "9007199254740993" };
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function path() { const dir = mkdtempSync(join(tmpdir(), "winter-guest-lease-")); dirs.push(dir); return join(dir, "session.lock"); }
const probe = () => current;

test("Linux stat parser handles parenthesis/spaces in comm and preserves 64-bit ticks", () => {
  const fields = ["S", ...Array.from({ length: 18 }, () => "0"), current.startTicks];
  expect(parseLinuxProcessIdentity(`${boot.toUpperCase()}\n`, `42 (worker (name) spaced) ${fields.join(" ")}`)).toEqual(current);
  expect(parseLinuxProcessIdentity("not-a-boot", "42 (name) S")).toBeNull();
  expect(parseLinuxProcessIdentity(boot, "42 (name) S")).toBeNull();
});
test("previous boot needs explicit host termination evidence; current identity is reentrant", () => {
  const lock = path(); writeFileSync(lock, JSON.stringify({ pid: process.pid, startTimeMs: 1, processIdentity: { ...current, bootId: oldBoot } }));
  expect(releaseLease(lock, { identityProbe: probe })).toBe(false);
  expect(() => acquireLease(lock, { identityProbe: probe })).toThrow("live process");
  const acquired = acquireLease(lock, { identityProbe: probe, confirmPreviousBootTerminated: () => true });
  expect(acquired.processIdentity).toEqual(current);
  expect(acquireLease(lock, { identityProbe: probe })).toEqual(acquired);
  expect(releaseLease(lock, { identityProbe: probe })).toBe(true);
});
test("reused PID in same guest boot with different start ticks is stale", () => {
  const lock = path(); writeFileSync(lock, JSON.stringify({ pid: process.pid, startTimeMs: 1, processIdentity: { ...current, startTicks: "1" } }));
  expect(acquireLease(lock, { identityProbe: probe }).processIdentity).toEqual(current);
});
test("legacy live PID and unreadable identity never silently become own lease", () => {
  const lock = path(); writeFileSync(lock, JSON.stringify({ pid: process.pid, startTimeMs: 1 }));
  expect(() => acquireLease(lock, { identityProbe: probe })).toThrow("live process");
  expect(releaseLease(lock, { identityProbe: probe })).toBe(false);
  const saved = { pid: process.pid, startTimeMs: 1, processIdentity: current };
  expect(isLeaseHolderAlive(saved, { identityProbe: () => null })).toBe(true);
  expect(() => acquireLease(lock, { identityProbe: () => null })).toThrow("cannot establish");
});
test("corrupt identity requires recovery and leaves evidence unchanged", () => {
  const lock = path(); const bytes = JSON.stringify({ pid: process.pid, startTimeMs: 1, processIdentity: { bootId: "invalid", startTicks: "1" } });
  writeFileSync(lock, bytes);
  expect(() => acquireLease(lock, { identityProbe: probe })).toThrow("recovery");
  expect(readFileSync(lock, "utf8")).toBe(bytes);
});
test("new writer identity is stamped before exposing the lease", () => {
  const lock = path(); expect(existsSync(lock)).toBe(false);
  acquireLease(lock, { identityProbe: (_pid): LeaseProcessIdentity => current });
  expect(JSON.parse(readFileSync(lock, "utf8")).processIdentity).toEqual(current);
});
test("null, zero and numeric ticks cannot be coerced into trusted process identity", () => {
  for (const processIdentity of [null, 0, { bootId: boot, startTicks: 1 }]) {
    const lock = path(); const bytes = JSON.stringify({ pid: process.pid, startTimeMs: 1, processIdentity }); writeFileSync(lock, bytes);
    expect(() => acquireLease(lock, { identityProbe: probe })).toThrow("recovery");
    expect(readFileSync(lock, "utf8")).toBe(bytes);
  }
});

test("foreign-kernel lease is alive even with no PID in the local namespace", () => {
  const lease = { pid: 2147483647, startTimeMs: 1, processIdentity: { ...current, bootId: oldBoot } };
  expect(isLeaseHolderAlive(lease, { identityProbe: pid => pid === process.pid ? current : null })).toBe(true);
  expect(isLeaseHolderAlive(lease, { identityProbe: pid => pid === process.pid ? current : null, confirmPreviousBootTerminated: () => false })).toBe(true);
  expect(isLeaseHolderAlive(lease, { identityProbe: pid => pid === process.pid ? current : null, confirmPreviousBootTerminated: () => true })).toBe(false);
});
test.skipIf(process.platform === "linux")("a host without a Linux identity probe cannot claim or steal a Linux lease", () => {
  expect(isLeaseOwnedByCurrentProcess({ pid: process.pid, startTimeMs: 1, processIdentity: current })).toBe(false);
  expect(isLeaseHolderAlive({ pid: 2147483647, startTimeMs: 1, processIdentity: current })).toBe(true);
});

test("normal holder release between EEXIST and lease read is retried atomically", () => {
  const lock = path();
  writeFileSync(lock, JSON.stringify({ pid: process.pid, startTimeMs: 1, processIdentity: current }));
  const originalRead = fs.readFileSync;
  let released = false;
  const read = spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof fs.readFileSync>) => {
    if (args[0] === lock && !released) { released = true; unlinkSync(lock); }
    return originalRead(...args);
  }) as typeof fs.readFileSync);
  try {
    const acquired = acquireLease(lock, { identityProbe: probe });
    expect(released).toBe(true);
    expect(acquired.processIdentity).toEqual(current);
    expect(JSON.parse(originalRead(lock, "utf8")).pid).toBe(process.pid);
  } finally { read.mockRestore(); }
});

test("Linux cannot steal an unidentified foreign writer using its local PID namespace", () => {
  const lock=path();const saved={pid:2147483647,startTimeMs:1};const bytes=JSON.stringify(saved);writeFileSync(lock,bytes);
  expect(isLeaseHolderAlive(saved,{identityProbe:probe})).toBe(true);
  expect(()=>acquireLease(lock,{identityProbe:probe})).toThrow("live process");expect(readFileSync(lock,"utf8")).toBe(bytes);
  expect(acquireLease(lock,{identityProbe:probe,confirmLegacyLeaseTerminated:()=>true}).processIdentity).toEqual(current);
});
// acquireLease reads the lease first: the holder releasing it before that read, and again (twice) between
// each later EEXIST and its read, is a missing lease every time, retried through atomic exposure.
test("repeated release/acquire ENOENT races remain missing, not corruption", () => {
  const lock=path();const bytes=JSON.stringify({pid:process.pid,startTimeMs:1,processIdentity:current});writeFileSync(lock,bytes);
  const originalRead=fs.readFileSync, originalLink=fs.linkSync;let releases=0, links=0;
  const read=spyOn(fs,"readFileSync").mockImplementation(((...args:Parameters<typeof fs.readFileSync>)=>{
    if(args[0]===lock && releases<3 && existsSync(lock)){unlinkSync(lock);releases++;}return originalRead(...args);
  }) as typeof fs.readFileSync);
  const link=spyOn(fs,"linkSync").mockImplementation((source,destination)=>{
    if(destination===lock && ++links<=2)writeFileSync(lock,bytes);originalLink(source,destination);
  });
  try {expect(acquireLease(lock,{identityProbe:probe}).processIdentity).toEqual(current);expect(releases).toBe(3);expect(links).toBe(3);}
  finally {read.mockRestore();link.mockRestore();}
});
test("a lease this process already holds is returned as it is, with no temporary lease written or linked", () => {
  const lock=path();const bytes=JSON.stringify({pid:process.pid,startTimeMs:1,processIdentity:current});writeFileSync(lock,bytes);
  const link=spyOn(fs,"linkSync");const open=spyOn(fs,"openSync");
  try {
    expect(acquireLease(lock,{identityProbe:probe})).toEqual({pid:process.pid,startTimeMs:1,processIdentity:current});
    expect(link).not.toHaveBeenCalled();expect(open).not.toHaveBeenCalled();expect(readFileSync(lock,"utf8")).toBe(bytes);
  } finally {link.mockRestore();open.mockRestore();}
});
test("lease read errors never become missing or corrupt recovery",()=>{
  const lock=path();const bytes=JSON.stringify({pid:process.pid,startTimeMs:1,processIdentity:current});writeFileSync(lock,bytes);const originalRead=fs.readFileSync;
  const read=spyOn(fs,"readFileSync").mockImplementation(((...args:Parameters<typeof fs.readFileSync>)=>{
    if(args[0]===lock)throw Object.assign(new Error("permission denied"),{code:"EACCES"});return originalRead(...args);
  }) as typeof fs.readFileSync);
  try {expect(()=>acquireLease(lock,{identityProbe:probe})).toThrow("permission denied");expect(originalRead(lock,"utf8")).toBe(bytes);}
  finally {read.mockRestore();}
});

// The default probe on this OS (Linux /proc, macOS libproc + kern.boottime, Windows GetProcessTimes), no injected seam.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { creationInProcessList, defaultLeaseIdentityProbe, darwinProcessIdentity, listedLeaseIdentity, parseKinfoProc, windowsProcessIdentity, leaseIdentityOs } from "./process-identity.ts";

const children: ChildProcess[] = [];
afterEach(() => { for (const c of children.splice(0)) c.kill(); });
function liveChild(): number {
  const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  children.push(c);
  return c.pid as number;
}
function deadPid(): number {
  const r = spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" });
  return r.pid;
}
const real = defaultLeaseIdentityProbe();

// A pid the system gave, after a restart, to a program of another user: this user can't open that process, and the system's process list still
// tells when it started. The process that is always there and never this user's: launchd, init, or Windows' own.
const systemPid = process.platform === "win32" ? 4 : 1;
test("the start time of a process this user can't open is read all the same, and a lease of a stopped writer with its pid is taken over", () => {
  const theirs = real!(systemPid);
  expect(theirs).not.toBeNull();
  expect(real!(systemPid)).toEqual(theirs);
  const own = real!(process.pid)!, lock = path();
  writeFileSync(lock, JSON.stringify({ pid: systemPid, startTimeMs: 1, processIdentity: { bootId: own.bootId, startTicks: own.startTicks } }));
  expect(isLeaseHolderAlive(JSON.parse(readFileSync(lock, "utf8")))).toBe(false);
  expect(acquireLease(lock).pid).toBe(process.pid);
  // The same process as the lease says: still held.
  writeFileSync(lock, JSON.stringify({ pid: systemPid, startTimeMs: 1, processIdentity: theirs }));
  expect(() => acquireLease(lock)).toThrow("live process");
});
test("the system's process list tells the same start as the process itself does", () => {
  if (process.platform === "linux") return expect(listedLeaseIdentity(process.pid)).toBeNull();
  for (const pid of [process.pid, liveChild()]) {
    expect(real!(pid)).not.toBeNull();
    expect(listedLeaseIdentity(pid)).toEqual(real!(pid));
  }
});
test("the process lists of macOS and Windows are read by their own layout", () => {
  const kinfo = Buffer.alloc(648);
  kinfo.writeBigInt64LE(1700000100n, 0); kinfo.writeInt32LE(42, 8); kinfo.writeInt32LE(77, 40);
  expect(parseKinfoProc(kinfo, 77)).toEqual({ startSec: 1700000100, startUsec: 42 });
  expect(parseKinfoProc(kinfo, 78)).toBeNull();
  expect(parseKinfoProc(Buffer.alloc(0), 77)).toBeNull();
  const list = Buffer.alloc(400); // two records, the second the last one
  list.writeUInt32LE(200, 0); list.writeBigUInt64LE(133500000000000001n, 32); list.writeBigUInt64LE(4n, 80);
  list.writeBigUInt64LE(133500000000000002n, 232); list.writeBigUInt64LE(88n, 280);
  expect(creationInProcessList(list, 4)).toBe(133500000000000001n);
  expect(creationInProcessList(list, 88)).toBe(133500000000000002n);
  expect(creationInProcessList(list, 5)).toBeNull();
});

test("macOS and Windows identities are built from start time and boot time, tagged with their OS", () => {
  expect(darwinProcessIdentity(1700000000, 1700000100, 42)).toEqual({ bootId: "darwin:1700000000", startTicks: "1700000100000042" });
  expect(darwinProcessIdentity(0, 1, 1)).toBeNull();
  expect(windowsProcessIdentity(1700000000000, 133500000000000000n)).toEqual({ bootId: `win32:${Math.round(1700000000000 / 60000)}`, startTicks: "133500000000000000" });
  expect(windowsProcessIdentity(1700000000000, 0n)).toBeNull();
  expect(leaseIdentityOs("darwin:1")).toBe("darwin");
  expect(leaseIdentityOs("win32:1")).toBe("win32");
  expect(leaseIdentityOs(boot)).toBe("linux");
});
test("the default probe reads this process, a live child, and nothing for a pid that is not there", () => {
  expect(real).toBeDefined();
  const own = real!(process.pid);
  expect(own).not.toBeNull();
  expect(real!(process.pid)).toEqual(own);
  if (process.platform !== "linux") expect(leaseIdentityOs(own!.bootId) as string).toBe(process.platform);
  const child = real!(liveChild());
  expect(child).not.toBeNull();
  expect(child!.startTicks).not.toBe(own!.startTicks);
  expect(real!(deadPid())).toBeNull();
});
test("a lease whose pid now belongs to another process is taken over", () => {
  const lock = path(); const own = real!(process.pid)!;
  writeFileSync(lock, JSON.stringify({ pid: liveChild(), startTimeMs: 1, processIdentity: { bootId: own.bootId, startTicks: "1" } }));
  const acquired = acquireLease(lock);
  expect(acquired.pid).toBe(process.pid);
  expect(JSON.parse(readFileSync(lock, "utf8")).processIdentity).toEqual(own);
});
test("a lease held by its live process (matching identity) is not taken over", () => {
  const lock = path(); const pid = liveChild();
  const saved = JSON.stringify({ pid, startTimeMs: 1, processIdentity: real!(pid) });
  writeFileSync(lock, saved);
  expect(() => acquireLease(lock)).toThrow("live process");
  expect(readFileSync(lock, "utf8")).toBe(saved);
});
// macOS and Windows tell the boot time by the clock, which is set right now and then, and each thread asks for itself; the start time of a process stays as it is.
test.skipIf(process.platform === "linux")("this process's own lease stays its own when its boot time is read a step apart; another start time or another OS is not it", () => {
  const lock = path(); const own = real!(process.pid)!;
  const [os, at] = own.bootId.split(":") as [string, string];
  const lease = { pid: process.pid, startTimeMs: 1, processIdentity: { bootId: `${os}:${Number(at) + 1}`, startTicks: own.startTicks } };
  writeFileSync(lock, JSON.stringify(lease));
  expect(acquireLease(lock)).toEqual(lease);
  expect(releaseLease(lock)).toBe(true);
  expect(existsSync(lock)).toBe(false);
  expect(isLeaseOwnedByCurrentProcess({ ...lease, processIdentity: { ...lease.processIdentity, startTicks: `${own.startTicks}1` } })).toBe(false);
  expect(isLeaseOwnedByCurrentProcess({ ...lease, processIdentity: { ...lease.processIdentity, bootId: `${os === "darwin" ? "win32" : "darwin"}:${at}` } })).toBe(false);
});
test("a lease with no identity keeps today's rule", () => {
  const lock = path(); const pid = liveChild();
  writeFileSync(lock, JSON.stringify({ pid, startTimeMs: 1 }));
  expect(() => acquireLease(lock)).toThrow("live process"); // a live pid, on every OS
  if (process.platform !== "linux") {
    // macOS/Windows: an older runtime's lease is judged by its pid alone, so a dead one is taken over.
    writeFileSync(lock, JSON.stringify({ pid: deadPid(), startTimeMs: 1 }));
    expect(acquireLease(lock).pid).toBe(process.pid);
  } else {
    expect(isLeaseHolderAlive({ pid: deadPid(), startTimeMs: 1 })).toBe(true); // Linux needs host confirmation
  }
});
test("a lease written on another OS is never read as a match", () => {
  const foreign = process.platform === "linux" ? "darwin:1700000000" : process.platform === "darwin" ? "win32:1" : boot;
  const lease = { pid: liveChild(), startTimeMs: 1, processIdentity: { bootId: foreign, startTicks: "1" } };
  expect(isLeaseHolderAlive(lease)).toBe(true);
  expect(isLeaseOwnedByCurrentProcess({ ...lease, pid: process.pid })).toBe(false);
});
