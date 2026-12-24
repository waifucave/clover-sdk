import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

/** Linux kernel evidence, not a caller's wall-clock timestamp or a host PID. */
export interface LeaseProcessIdentity { bootId: string; startTicks: string }
export type LeaseIdentityProbe = (pid: number) => LeaseProcessIdentity | null;

export function parseLinuxProcessIdentity(boot: string, stat: string): LeaseProcessIdentity | null {
  const bootId = boot.trim();
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(bootId)) return null;
  // comm (field2) may itself contain spaces or ')'; starttime is field22.
  const close = stat.lastIndexOf(")");
  if (close < 0) return null;
  const startTicks = stat.slice(close + 1).trim().split(/\s+/)[19];
  if (startTicks === undefined || !/^\d+$/.test(startTicks)) return null;
  return { bootId: bootId.toLowerCase(), startTicks };
}

export const readLinuxProcessIdentity: LeaseIdentityProbe = (pid) => {
  if (!Number.isSafeInteger(pid) || pid < 1) return null;
  try {
    return parseLinuxProcessIdentity(readFileSync("/proc/sys/kernel/random/boot_id", "utf8"), readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch { return null; } // missing/unreadable identity is unknown, not proof of death
};
export function sameLeaseProcessIdentity(a: LeaseProcessIdentity, b: LeaseProcessIdentity): boolean {
  return a.bootId === b.bootId && a.startTicks === b.startTicks;
}

/** macOS and Windows identities carry an OS prefix in `bootId`, so a lease written on one OS never reads as a match on another. */
export type LeaseIdentityOs = "linux" | "darwin" | "win32";
export function leaseIdentityOs(bootId: string): LeaseIdentityOs {
  return bootId.startsWith("darwin:") ? "darwin" : bootId.startsWith("win32:") ? "win32" : "linux";
}

/** macOS: boot time (`kern.boottime`, seconds) and the process start time (`pbi_start_tvsec`/`tvusec`, kept as microseconds since the epoch). */
export function darwinProcessIdentity(bootSec: number, startSec: number, startUsec: number): LeaseProcessIdentity | null {
  if (![bootSec, startSec, startUsec].every((n) => Number.isSafeInteger(n) && n >= 0) || bootSec === 0 || startSec === 0) return null;
  return { bootId: `darwin:${bootSec}`, startTicks: String(startSec * 1_000_000 + startUsec) };
}
/** Windows: boot time (now minus uptime, rounded to a minute so it is stable) and the `GetProcessTimes` creation FILETIME. */
export function windowsProcessIdentity(bootMs: number, creationFileTime: bigint): LeaseProcessIdentity | null {
  if (!Number.isFinite(bootMs) || bootMs <= 0 || creationFileTime <= 0n) return null;
  return { bootId: `win32:${Math.round(bootMs / 60000)}`, startTicks: creationFileTime.toString() };
}

interface FfiLib { symbols: Record<string, (...args: never[]) => unknown> }
interface FfiModule { dlopen(path: string, symbols: Record<string, { args: string[]; returns: string }>): FfiLib; ptr(buf: Buffer): number }
function loadFfi(): FfiModule | null {
  try { return createRequire(import.meta.url)("bun:ffi") as FfiModule; } catch { return null; }
}
type RawReader = (pid: number) => { startSec: number; startUsec: number } | null;
let darwinReader: RawReader | null | undefined;
let darwinListed: RawReader | undefined;
let darwinBootSec: number | null | undefined;
/** `struct kinfo_proc` (sysctl KERN_PROC_PID, what `ps` reads): its size, its start time and its pid. */
export function parseKinfoProc(info: Buffer, pid: number): { startSec: number; startUsec: number } | null {
  if (info.length < 648 || info.readInt32LE(40) !== pid) return null; // p_pid
  return { startSec: Number(info.readBigInt64LE(0)), startUsec: info.readInt32LE(8) }; // p_starttime
}
function loadDarwin(): RawReader | null {
  if (darwinReader !== undefined) return darwinReader;
  darwinReader = null;
  const ffi = loadFfi();
  if (!ffi) return null;
  try {
    const lib = ffi.dlopen("/usr/lib/libSystem.B.dylib", {
      proc_pidinfo: { args: ["i32", "i32", "u64", "ptr", "i32"], returns: "i32" },
      sysctlbyname: { args: ["ptr", "ptr", "ptr", "ptr", "u64"], returns: "i32" },
      sysctl: { args: ["ptr", "u32", "ptr", "ptr", "ptr", "u64"], returns: "i32" },
    });
    const pidinfo = lib.symbols.proc_pidinfo as unknown as (pid: number, flavor: number, arg: bigint, buf: number, size: number) => number;
    const sysctl = lib.symbols.sysctlbyname as unknown as (name: Buffer, old: number, oldlen: number, nw: number, nwlen: bigint) => number;
    {
      const tv = Buffer.alloc(16), len = Buffer.alloc(8);
      len.writeBigUInt64LE(16n);
      darwinBootSec = sysctl(Buffer.from("kern.boottime\0"), ffi.ptr(tv), ffi.ptr(len), 0, 0n) === 0 ? Number(tv.readBigInt64LE(0)) : null;
    }
    const sysctlMib = lib.symbols.sysctl as unknown as (mib: number, n: number, old: number, oldlen: number, nw: number, nwlen: bigint) => number;
    // Another user's process: proc_pidinfo refuses it (EPERM), and the process list tells the same start time, to the microsecond, of
    // every process. Without it a lease whose pid macOS gave to a system program looked held for as long as that program ran.
    const listed: RawReader = (pid) => {
      const mib = Buffer.alloc(16), info = Buffer.alloc(648), len = Buffer.alloc(8);
      [1, 14, 1, pid].forEach((n, i) => mib.writeInt32LE(n, i * 4)); // CTL_KERN, KERN_PROC, KERN_PROC_PID, pid
      len.writeBigUInt64LE(648n);
      if (sysctlMib(ffi.ptr(mib), 4, ffi.ptr(info), ffi.ptr(len), 0, 0n) !== 0 || len.readBigUInt64LE(0) !== 648n) return null;
      return parseKinfoProc(info, pid);
    };
    darwinListed = listed;
    darwinReader = (pid) => {
      const info = Buffer.alloc(136); // struct proc_bsdinfo (PROC_PIDTBSDINFO = 3)
      if (pidinfo(pid, 3, 0n, ffi.ptr(info), 136) !== 136) return listed(pid);
      if (info.readUInt32LE(12) !== pid) return null; // pbi_pid
      return { startSec: Number(info.readBigUInt64LE(120)), startUsec: Number(info.readBigUInt64LE(128)) };
    };
  } catch { darwinReader = null; }
  return darwinReader;
}
export const readDarwinProcessIdentity: LeaseIdentityProbe = (pid) => {
  if (!Number.isSafeInteger(pid) || pid < 1 || process.platform !== "darwin") return null;
  try {
    const read = loadDarwin();
    if (!read || !darwinBootSec) return null;
    const raw = read(pid);
    return raw ? darwinProcessIdentity(darwinBootSec, raw.startSec, raw.startUsec) : null;
  } catch { return null; }
};

type WinReader = (pid: number) => bigint | null;
let windowsReader: WinReader | null | undefined;
let windowsListed: WinReader | undefined;
let windowsBootMs: number | undefined;
/** The creation time of `pid` in the system's own process list (`SYSTEM_PROCESS_INFORMATION` records, 64-bit), or null. */
export function creationInProcessList(list: Buffer, pid: number): bigint | null {
  for (let at = 0; at + 88 <= list.length;) {
    if (list.readBigUInt64LE(at + 80) === BigInt(pid)) return list.readBigUInt64LE(at + 32); // UniqueProcessId, CreateTime
    const next = list.readUInt32LE(at); // NextEntryOffset
    if (next === 0) return null;
    at += next;
  }
  return null;
}
function loadWindows(): WinReader | null {
  if (windowsReader !== undefined) return windowsReader;
  windowsReader = null;
  const ffi = loadFfi();
  if (!ffi) return null;
  try {
    const lib = ffi.dlopen("kernel32.dll", {
      OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" },
      GetProcessTimes: { args: ["u64", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
      CloseHandle: { args: ["u64"], returns: "i32" },
      GetTickCount64: { args: [], returns: "u64" },
    });
    const open = lib.symbols.OpenProcess as unknown as (access: number, inherit: number, pid: number) => bigint;
    const times = lib.symbols.GetProcessTimes as unknown as (h: bigint, a: number, b: number, c: number, d: number) => number;
    const close = lib.symbols.CloseHandle as unknown as (h: bigint) => number;
    const ticks = lib.symbols.GetTickCount64 as unknown as () => bigint;
    windowsBootMs = Date.now() - Number(ticks());
    // A process this user may not open (a system one, another user's): the system's process list tells its creation time to anyone.
    let query: ((kind: number, buf: number, size: number, needed: number) => number) | undefined;
    try {
      query = ffi.dlopen("ntdll.dll", { NtQuerySystemInformation: { args: ["i32", "ptr", "u32", "ptr"], returns: "i32" } }).symbols.NtQuerySystemInformation as unknown as typeof query;
    } catch { /* without it such a process stays unknown */ }
    const listed: WinReader = (pid) => {
      if (query === undefined) return null;
      const needed = Buffer.alloc(4);
      for (let size = 1 << 20, tries = 0; tries < 5; tries++) {
        const list = Buffer.alloc(size);
        const status = query(5, ffi.ptr(list), size, ffi.ptr(needed)); // SystemProcessInformation
        if (status === 0) return creationInProcessList(list.subarray(0, needed.readUInt32LE(0)), pid);
        if (status !== (0xc0000004 | 0)) return null; // STATUS_INFO_LENGTH_MISMATCH: processes came meanwhile
        size = needed.readUInt32LE(0) + (1 << 17);
      }
      return null;
    };
    windowsListed = listed;
    windowsReader = (pid) => {
      const handle = open(0x1000, 0, pid); // PROCESS_QUERY_LIMITED_INFORMATION
      if (!handle) return listed(pid);
      try {
        const creation = Buffer.alloc(8), exit = Buffer.alloc(8), kernel = Buffer.alloc(8), user = Buffer.alloc(8);
        if (times(handle, ffi.ptr(creation), ffi.ptr(exit), ffi.ptr(kernel), ffi.ptr(user)) === 0) return null;
        return exit.readBigUInt64LE(0) === 0n ? creation.readBigUInt64LE(0) : null; // an exited process is not a holder
      } finally { close(handle); }
    };
  } catch { windowsReader = null; }
  return windowsReader;
}
export const readWindowsProcessIdentity: LeaseIdentityProbe = (pid) => {
  if (!Number.isSafeInteger(pid) || pid < 1 || process.platform !== "win32") return null;
  try {
    const read = loadWindows();
    if (!read || windowsBootMs === undefined) return null;
    const created = read(pid);
    return created === null ? null : windowsProcessIdentity(windowsBootMs, created);
  } catch { return null; }
};

/** A process's identity by the system's process list alone, which tells it of every user's processes. Null on Linux, where the probe itself reads it. */
export function listedLeaseIdentity(pid: number): LeaseProcessIdentity | null {
  if (process.platform === "darwin") {
    const raw = loadDarwin() && darwinListed?.(pid);
    return raw && darwinBootSec ? darwinProcessIdentity(darwinBootSec, raw.startSec, raw.startUsec) : null;
  }
  const created = process.platform === "win32" && loadWindows() ? windowsListed?.(pid) : undefined;
  return created == null || windowsBootMs === undefined ? null : windowsProcessIdentity(windowsBootMs, created);
}

/** The macOS and Windows default probes read a start time only; a lease they cannot judge keeps the pid-liveness rule those OSes always had. */
export const isPidLivenessProbe = (probe: LeaseIdentityProbe): boolean => probe === readDarwinProcessIdentity || probe === readWindowsProcessIdentity;
export const defaultLeaseIdentityProbe = (): LeaseIdentityProbe | undefined =>
  process.platform === "linux" ? readLinuxProcessIdentity
    : process.platform === "darwin" ? readDarwinProcessIdentity
      : process.platform === "win32" ? readWindowsProcessIdentity : undefined;
