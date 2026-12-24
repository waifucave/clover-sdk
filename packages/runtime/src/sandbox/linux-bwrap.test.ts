// The Linux sandbox's pure half (linux-bwrap.ts, profile.ts's `linuxSandboxListsFor`), on every OS: the bubblewrap
// arguments a policy becomes, the seccomp filter's bytes, and the paths the Seatbelt profile's policy maps to. The
// real runs are linux-bwrap.linux.test.ts.
import { protectedPathsNote } from "../tools/impl/bash.ts";
import { describe, expect, test } from "bun:test";
import { closeSync, fstatSync, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BWRAP_SYSTEM_PATHS, buildBwrapPlan, FIRST_ALLOW_FD, expandPatterns, expandPatternsChecked, findBwrap, hostMountStops, perCommandExpander, LINUX_UNSET_ENV, SECCOMP_FD, unixSocketFilter, type BwrapFs } from "./linux-bwrap.ts";
import { linuxSandboxListsFor, regexAnchorDir } from "./profile.ts";

/** A disk from a list of folders and files. */
function fakeFs(dirs: readonly string[], files: readonly string[] = []): BwrapFs {
  const d = new Set(dirs), f = new Set(files);
  return {
    kind: (p) => (d.has(p) ? "dir" : f.has(p) ? "file" : null),
    list: (dir) => [...d, ...f].filter((p) => p !== dir && p.startsWith(`${dir === "/" ? "" : dir}/`) && !p.slice(dir.length + 1).includes("/")).map((p) => p.slice(dir.length + 1)),
  };
}

/** The pairs `flag a b` in `args` (`--bind x x`, `--ro-bind x x`), as "flag a" strings for order checks. */
const pairs = (args: readonly string[], flag: string): string[] => args.flatMap((a, i) => (a === flag ? [args[i + 1]!] : []));

describe("unixSocketFilter (lane C's filter)", () => {
  test("each architecture's audit value and call numbers, the arch/x32/io_uring refusals first and the verdicts last; none elsewhere", () => {
    const x64 = unixSocketFilter("x64")!, arm = unixSocketFilter("arm64")!;
    expect(x64.readUInt32LE(8 + 4)).toBe(0xc000003e);
    expect(arm.readUInt32LE(8 + 4)).toBe(0xc00000b7);
    expect(x64.readUInt32LE(5 * 8 + 4)).toBe(41);
    expect(arm.readUInt32LE(5 * 8 + 4)).toBe(198);
    expect(x64.readUInt32LE(x64.length - 8 + 4)).toBe(0x00050001); // the last: EPERM
    expect(x64.readUInt32LE(x64.length - 16 + 4)).toBe(0x7fff0000); // before it: allow
    expect(unixSocketFilter("ia32")).toBeNull();
  });
});

describe("findBwrap", () => {
  test("system paths only, in order; never PATH", () => {
    expect(BWRAP_SYSTEM_PATHS).toEqual(["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"]);
    expect(findBwrap((p) => p === "/usr/local/bin/bwrap")).toBe("/usr/local/bin/bwrap");
    expect(findBwrap((p) => p === "/home/u/bin/bwrap")).toBeUndefined();
  });
});

describe("buildBwrapPlan", () => {
  const base = { allowNetwork: false, disableUserns: true, seccomp: true, hidden: [] as string[] };

  test("the base: namespaces, no capabilities, the root read-only, roots writable, the env and the seccomp fd", () => {
    const fs = fakeFs(["/", "/w", "/run/user", "/mnt"]);
    const { args } = buildBwrapPlan({ ...base, hidden: ["/run/user", "/media", "/mnt"], writableRoots: ["/w", "/gone"], denyWrite: [], denyRead: [], cwd: "/w", fs });
    expect(args.slice(0, 11)).toEqual(["--die-with-parent", "--new-session", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try", "--unshare-user", "--disable-userns", "--unshare-net", "--cap-drop", "ALL"]);
    expect(args.join(" ")).toContain("--ro-bind / / --dev /dev --proc /proc --tmpfs /run/user --tmpfs /mnt --bind /w /w");
    expect(pairs(args, "--bind")).toEqual(["/w"]); // a root that isn't there isn't bound
    for (const v of LINUX_UNSET_ENV) expect(args.join(" ")).toContain(`--unsetenv ${v}`);
    expect(args.slice(-4)).toEqual(["--chdir", "/w", "--seccomp", String(SECCOMP_FD)]);
  });

  test("network allowed: no --unshare-net (the seccomp filter stays); an old bwrap: no user-namespace flags", () => {
    const { args } = buildBwrapPlan({ ...base, allowNetwork: true, disableUserns: false, writableRoots: ["/w"], denyWrite: [], denyRead: [], cwd: "/w", fs: fakeFs(["/w"]) });
    expect(args).not.toContain("--unshare-net");
    expect(args).not.toContain("--disable-userns");
    expect(args).not.toContain("--unshare-user");
    expect(args).toContain("--seccomp");
  });

  test("an existing denied path is bound read-only again, its folders up to the root are mount points (the rename fence)", () => {
    const fs = fakeFs(["/w", "/w/a", "/w/a/b", "/w/a/b/.git", "/w/a/b/.git/hooks"]);
    const { args, held } = buildBwrapPlan({ ...base, writableRoots: ["/w"], denyWrite: ["/w/a/b/.git/hooks", "/elsewhere/x"], denyRead: [], cwd: "/w", fs });
    expect(pairs(args, "--ro-bind")).toEqual(["/", "/w/a/b/.git/hooks"]);
    expect(pairs(args, "--bind")).toEqual(["/w", "/w/a", "/w/a/b", "/w/a/b/.git"]);
    expect(held).toEqual([]);
    // The holders come before the read-only bind, deepest last.
    expect(args.lastIndexOf("/w/a/b/.git/hooks")).toBeGreaterThan(args.lastIndexOf("/w/a/b/.git"));
  });

  // The plan alone leaves a missing path directly in a root or in `.git` unheld; the spawn closes that (#74's review
  // B1): it makes the protected folders before the run, and moves aside at the command's end what appeared at the rest
  // (linux-protected.test.ts, and the live cases in linux-bwrap.linux.test.ts).
  test("a missing denied path holds its nearest folder inside a root (read-only, present children writable), never the root or .git", () => {
    const fs = fakeFs(["/w", "/w/proj", "/w/proj/.clover", "/w/proj/src", "/w/.git"], ["/w/proj/.clover/other.json"]);
    const { args, held, unheld } = buildBwrapPlan({
      ...base, writableRoots: ["/w"], cwd: "/w", fs, denyRead: [],
      denyWrite: ["/w/proj/.clover/settings.json", "/w/.vscode", "/w/.git/hooks"],
    });
    expect(held).toEqual([{ folder: "/w/proj/.clover", because: "/w/proj/.clover/settings.json" }]);
    expect(unheld.sort()).toEqual(["/w/.git/hooks", "/w/.vscode"]);
    expect(pairs(args, "--ro-bind")).toContain("/w/proj/.clover");
    expect(pairs(args, "--bind")).toContain("/w/proj/.clover/other.json");
    expect(pairs(args, "--ro-bind")).not.toContain("/w");
    expect(pairs(args, "--ro-bind")).not.toContain("/w/.git");
  });

  test("a write root inside a held folder is bound writable again after it, with what is held inside it; the held folder stays read-only", () => {
    const fs = fakeFs(["/t", "/t/u", "/t/u/w", "/t/u/w/cfg", "/t/u/w/cfg/own"], ["/t/u/w/kept"]);
    const { args, held } = buildBwrapPlan({
      ...base, writableRoots: ["/t", "/t/u/w", "/t/u/w/cfg/own"], cwd: "/t/u/w", fs, denyRead: [],
      denyWrite: ["/t/u/.missing", "/t/u/w/kept", "/t/u/w/cfg/.missing"],
    });
    expect(held.map((h) => h.folder)).toEqual(["/t/u", "/t/u/w/cfg"]);
    const mounts = args.flatMap((a, i) => (a === "--bind" || a === "--ro-bind" ? [`${a === "--bind" ? "rw" : "ro"} ${args[i + 1]}`] : []));
    // What a path gets is the last mount at or above it.
    const at = (p: string) => mounts.filter((m) => p === m.slice(3) || p.startsWith(`${m.slice(3)}/`)).at(-1);
    expect(["/t/u/new", "/t/u/w/new", "/t/u/w/kept", "/t/u/w/cfg/new", "/t/u/w/cfg/own/new"].map(at)).toEqual(["ro /t/u", "rw /t/u/w", "ro /t/u/w/kept", "ro /t/u/w/cfg", "rw /t/u/w/cfg/own"]);
  });

  test("a write root inside a held folder that a write deny covers stays read-only, and is named", () => {
    const fs = fakeFs(["/t", "/t/u", "/t/u/shut", "/t/u/shut/w"]);
    const { args, readOnlyRoots } = buildBwrapPlan({ ...base, writableRoots: ["/t", "/t/u/shut/w"], cwd: "/t", fs, denyRead: [], denyWrite: ["/t/u/.missing", "/t/u/shut"] });
    expect(args.lastIndexOf("/t/u/shut")).toBeGreaterThan(args.lastIndexOf("/t/u/shut/w"));
    expect(readOnlyRoots).toEqual([{ path: "/t/u/shut/w", deny: "/t/u/shut" }]);
  });

  test("a protected folder made for the run that is not there when the plan looks is checked at the end itself, first; one that is there, a write deny or a root is not", () => {
    const fs = fakeFs(["/w", "/w/r", "/w/.vscode"], []);
    const { unheld } = buildBwrapPlan({
      ...base, writableRoots: ["/w", "/w/r"], cwd: "/w", fs, denyRead: [],
      denyWrite: ["/w/r/.clover/settings.json", "/w/.vscode", "/w/.idea"],
      ensureFolders: ["/w/r/.clover", "/w/.vscode", "/w/.idea", "/w/r", "/elsewhere/.clover"],
    });
    expect(unheld[0]).toBe("/w/r/.clover");
    expect(unheld.sort()).toEqual(["/w/.idea", "/w/r/.clover", "/w/r/.clover/settings.json"]);
  });

  test("write roots are bound shallowest first whatever order they are given in: a root inside another is mounted after it", () => {
    const fs = fakeFs(["/h", "/h/plugins", "/h/plugins/a", "/w"]);
    for (const writableRoots of [["/w", "/h/plugins/a", "/h/plugins"], ["/w", "/h/plugins", "/h/plugins/a"]]) {
      const { args } = buildBwrapPlan({ ...base, writableRoots, cwd: "/w", fs, denyRead: [], denyWrite: [] });
      const binds = pairs(args, "--bind");
      expect(binds.indexOf("/h/plugins")).toBeGreaterThanOrEqual(0);
      expect(binds.indexOf("/h/plugins")).toBeLessThan(binds.indexOf("/h/plugins/a"));
    }
  });

  test("a write root a write deny at or above it mounts read-only is named with that deny; one re-opened, or with no deny over it, is not", () => {
    const fs = fakeFs(["/h", "/h/plugins", "/h/plugins/a", "/h/plugins/b", "/w", "/w/own"], ["/w/own/f"]);
    const { readOnlyRoots, args } = buildBwrapPlan({
      ...base, writableRoots: ["/w", "/h/plugins/a", "/h/plugins", "/h/plugins/b", "/w/own"], cwd: "/w", fs, denyRead: [],
      denyWrite: ["/h/plugins", "/w/own", "/h/plugins/a/.kept"], reopened: ["/h/plugins/b"],
    });
    expect(readOnlyRoots.sort((x, y) => (x.path < y.path ? -1 : 1))).toEqual([
      { path: "/h/plugins", deny: "/h/plugins" }, { path: "/h/plugins/a", deny: "/h/plugins" }, { path: "/w/own", deny: "/w/own" },
    ]);
    // The deny's read-only mount comes after every root's bind.
    expect(args.lastIndexOf("/h/plugins")).toBeGreaterThan(args.indexOf("/h/plugins/a"));
  });

  test("Bash's note names a write root kept read-only by a write deny, in words", () => {
    const note = protectedPathsNote(undefined, undefined, { writeRootsReadOnly: [{ path: "/h/plugins/a", deny: "/h/plugins" }, { path: "/w/own", deny: "/w/own" }] });
    expect(note).toContain("[sandbox: named writable but read-only to this command (a write deny covers it): /h/plugins/a (inside the write-denied /h/plugins), /w/own (the folder itself is write-denied)]");
  });

  test("read denies: an empty tmpfs over a folder, /dev/null over a file, after every bind; a root inside one is bound back", () => {
    const fs = fakeFs(["/w", "/h", "/h/.clover", "/h/.clover/run", "/h/.clover/run/s"], ["/w/.env"]);
    const { args } = buildBwrapPlan({ ...base, writableRoots: ["/w", "/h/.clover/run/s"], denyWrite: [], denyRead: ["/h/.clover/run", "/w/.env", "/missing"], cwd: "/w", fs });
    const s = args.join(" ");
    expect(s).toContain("--tmpfs /h/.clover/run --bind /h/.clover/run/s /h/.clover/run/s");
    expect(s).toContain("--ro-bind /dev/null /w/.env");
    expect(s).not.toContain("/missing");
    expect(args.indexOf("/h/.clover/run")).toBeGreaterThan(args.indexOf("/w"));
  });

  test("a root bound back inside a read deny gets its held entries and its own read denies mounted again AFTER it", () => {
    // /h/proj is a write root inside a read-denied /h; it holds a held .git (write-denied) and a read-denied .env.
    const fs = fakeFs(["/h", "/h/proj", "/h/proj/.git", "/h/proj/src"], ["/h/proj/.env", "/h/proj/.envrc"]);
    const { args } = buildBwrapPlan({ ...base, writableRoots: ["/h/proj"], denyWrite: ["/h/proj/.git", "/h/proj/.envrc"], denyRead: ["/h", "/h/proj/.env"], cwd: "/h/proj", fs });
    const s = args.join(" ");
    const rebind = s.lastIndexOf("--bind /h/proj /h/proj");
    expect(rebind).toBeGreaterThan(s.indexOf("--tmpfs /h"));
    // Every write deny and read deny inside the root comes after its last bind-back: none is shadowed by it.
    expect(s.lastIndexOf("--ro-bind /h/proj/.git /h/proj/.git")).toBeGreaterThan(rebind);
    expect(s.lastIndexOf("--ro-bind /h/proj/.envrc /h/proj/.envrc")).toBeGreaterThan(rebind);
    expect(s.lastIndexOf("--ro-bind /dev/null /h/proj/.env")).toBeGreaterThan(rebind);
  });

  test("an inner root bound writable inside a read-only outer (its walk dropped): the inner root's held entries are read-only after its bind", () => {
    // The outer /h/Projects isn't a write root this run (#99: its walk didn't finish); /h/Projects/app is.
    const fs = fakeFs(["/h", "/h/Projects", "/h/Projects/app", "/h/Projects/app/.git"], ["/h/Projects/app/.envrc"]);
    const { args } = buildBwrapPlan({ ...base, writableRoots: ["/h/Projects/app"], denyWrite: ["/h/Projects/app/.git", "/h/Projects/app/.envrc", "/h/Projects/other/.git"], denyRead: [], cwd: "/h/Projects/app", fs });
    const s = args.join(" ");
    expect(pairs(args, "--bind")).toEqual(["/h/Projects/app"]);
    const bind = s.indexOf("--bind /h/Projects/app /h/Projects/app");
    expect(s.indexOf("--ro-bind /h/Projects/app/.git /h/Projects/app/.git")).toBeGreaterThan(bind);
    expect(s.indexOf("--ro-bind /h/Projects/app/.envrc /h/Projects/app/.envrc")).toBeGreaterThan(bind);
    // Outside the inner root nothing needs a mount: it is read-only already.
    expect(s).not.toContain("/h/Projects/other");
  });
});

describe("expandPatterns", () => {
  test("one walk for every pattern, node_modules skipped, a matched folder not walked into, bounded", () => {
    const fs = fakeFs(["/r", "/r/a", "/r/a/.git", "/r/a/.git/hooks", "/r/node_modules", "/r/node_modules/x", "/r/node_modules/x/.git", "/r/b"], ["/r/b/.env", "/r/a/.git/hooks/pre-commit"]);
    const [hooks, envs] = expandPatterns("/r", [/\/\.git\/hooks(\/.*)?$/, /\/\.env$/], { fs });
    expect(hooks).toEqual(["/r/a/.git/hooks"]);
    expect(envs).toEqual(["/r/b/.env"]);
    const capped = expandPatterns("/r", [/\.env$/], { fs, maxVisited: 2 });
    expect(capped[0]).toEqual([]);
  });

  test("checked: a walk stopped at its limits says so; node_modules is walked for the patterns, within its own budget", () => {
    const fs = fakeFs(["/r", "/r/node_modules", "/r/node_modules/p", "/r/node_modules/p/.git", "/r/node_modules/p/.git/hooks", "/r/a", "/r/a/b", "/r/a/b/c"]);
    const hooks = /\/\.git\/hooks(\/.*)?$/;
    const all = expandPatternsChecked("/r", [hooks], { fs });
    expect(all).toMatchObject({ found: [["/r/node_modules/p/.git/hooks"]], complete: true });
    expect(expandPatternsChecked("/r", [hooks], { fs, maxVisited: 1 }).complete).toBe(false);
    expect(expandPatternsChecked("/r", [hooks], { fs, maxDepth: 1 }).complete).toBe(false);
    expect(expandPatternsChecked("/r", [hooks], { fs, maxSkippedVisited: 1 }).complete).toBe(false);
  });

  test("a host's live mount (fuse.host-mount) is never entered nor stat'd, and the walk stays complete; a folder of the same name that isn't one is walked", () => {
    const base = fakeFs(["/r", "/r/home", "/r/home/Studio", "/r/home/Studio/.git", "/r/home/Studio/.git/hooks"]);
    const touched: string[] = [];
    const fs: BwrapFs = { kind: (p) => (touched.push(p), base.kind(p)), list: (d) => (touched.push(d), base.list(d)), mountStops: () => new Set(["/r/home/Studio"]) };
    const hooks = /\/\.git\/hooks(\/.*)?$/;
    expect(expandPatternsChecked("/r", [hooks], { fs })).toMatchObject({ found: [[]], complete: true });
    expect(touched.filter((p) => p.startsWith("/r/home/Studio"))).toEqual([]);
    expect(expandPatternsChecked("/r", [hooks], { fs: base })).toMatchObject({ found: [["/r/home/Studio/.git/hooks"]], complete: true });
  });

  test("the mount table: only fuse.host-mount mount points, octal escapes undone", () => {
    const table = [
      "36 35 98:0 / /mnt1 rw,noatime master:1 - ext3 /dev/root rw,errors=continue",
      "40 35 0:45 / /home/u/.host/scratch/b/home/Studio rw,nosuid,nodev - fuse.host-mount host-mount rw,user_id=1000",
      "41 35 0:46 / /home/u/with\\040space/home/X rw - fuse.host-mount host-mount rw",
      "42 35 0:47 / /home/u/sshfs rw - fuse.sshfs u@h: rw",
    ].join("\n");
    expect([...hostMountStops(table)]).toEqual(["/home/u/.host/scratch/b/home/Studio", "/home/u/with space/home/X"]);
  });
});

describe("a pnpm-shaped project, on a real disk: the project stays writable, the walk is quick", () => {
  test.skipIf(process.platform === "win32")("nested .pnpm/<pkg>/node_modules/<dep> trees far past 16 levels keep the project root; a repo in them is found", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "pnpm-shape-")));
    try {
      const proj = join(root, "app");
      mkdirSync(join(proj, "src"), { recursive: true });
      // 40 packages, each nesting 30 levels of node_modules/<dep>, as pnpm's store links lay them out.
      for (let p = 0; p < 40; p++) {
        let at = join(proj, "node_modules", ".pnpm", `pkg${p}@1.0.0`, "node_modules", `pkg${p}`);
        for (let d = 0; d < 30; d++) at = join(at, "node_modules", `dep${d}`);
        mkdirSync(at, { recursive: true });
        writeFileSync(join(at, "index.js"), "x");
      }
      const start = Date.now();
      const lists = linuxSandboxListsFor({ cwd: proj, writableRoots: [proj] } as Parameters<typeof linuxSandboxListsFor>[0], perCommandExpander());
      const ms = Date.now() - start;
      expect(lists.writableRoots).toContain(proj);
      expect(lists.notHeld).toBeUndefined();
      expect(ms).toBeLessThan(5_000);
      // A package from git deep in the tree: its .git hooks are held (a deny), and the project still writable.
      const deep = join(proj, "node_modules", ".pnpm", "pkg7@1.0.0", "node_modules", "pkg7", "node_modules", "dep0", "node_modules", "dep1");
      mkdirSync(join(deep, ".git", "hooks"), { recursive: true });
      const again = linuxSandboxListsFor({ cwd: proj, writableRoots: [proj] } as Parameters<typeof linuxSandboxListsFor>[0], perCommandExpander());
      expect(again.writableRoots).toContain(proj);
      expect(again.denyWrite).toContain(join(deep, ".git", "hooks"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("one command's budget across every prefix: the working folder's walk first, the rest fail closed once it is spent", () => {
    const fs = fakeFs(["/w", "/w/a", "/big", "/big/x", "/other"], ["/w/a/f", "/big/x/1", "/big/x/2", "/big/x/3"]);
    let t = 0;
    const lists = linuxSandboxListsFor({ cwd: "/w", writableRoots: ["/big", "/w", "/other"] } as Parameters<typeof linuxSandboxListsFor>[0], perCommandExpander({ fs, budget: { maxVisited: 4, maxMs: 10_000 }, now: () => t }));
    expect(lists.writableRoots).toContain("/w");
    expect(lists.writableRoots).not.toContain("/big");
    const timed = perCommandExpander({ fs, budget: { maxVisited: 1_000, maxMs: 5 }, now: () => (t += 10) });
    expect(timed("/w", [/x/]).complete).toBe(false);
  });

  test("the budget's clock starts at the first walk: time spent before it (gathering the patterns) isn't the walk's", () => {
    const fs = fakeFs(["/w", "/w/a"], ["/w/a/f"]);
    let t = 0;
    const expand = perCommandExpander({ fs, budget: { maxVisited: 1_000, maxMs: 3_000 }, now: () => t });
    t = 60_000; // a minute of setup between making the expander and its first walk
    expect(expand("/w", [/f$/]).complete).toBe(true);
  });
});

describe("the walk's order and shares: the working folder first, small remembered folders next, a fair share for the unknown", () => {
  type Lists = Parameters<typeof linuxSandboxListsFor>[0];
  /** A home: `/w` (the working folder, 2 entries), `/g` (a giant, 1,000 files), sixty small folders of 2 files. */
  const home = () => {
    const smalls = Array.from({ length: 60 }, (_, i) => `/s${i}`);
    const dirs = ["/w", "/w/a", "/g", ...smalls];
    const files = ["/w/a/f", ...Array.from({ length: 1_000 }, (_, i) => `/g/f${i}`), ...smalls.flatMap((s) => [`${s}/1`, `${s}/2`])];
    return { fs: fakeFs(dirs, files), smalls };
  };
  const run = (sizes: Map<string, number>, roots: string[], fs: BwrapFs, order: string[] = []) => linuxSandboxListsFor({ cwd: "/w", writableRoots: roots } as Lists, (() => {
    const e = perCommandExpander({ fs, budget: { maxVisited: 400, maxMs: 60_000 }, sizes });
    return (prefix: string, regexes: readonly RegExp[], hint?: { first?: boolean; remaining?: number }) => { order.push(prefix); return e(prefix, regexes, hint); };
  })(), { sizeOf: (p) => sizes.get(p) });

  test("a giant folder first in directory order no longer starves sixty small ones: with nothing known, each gets a fair share and the giant drops", () => {
    const { fs, smalls } = home();
    const lists = run(new Map(), ["/g", ...smalls], fs);
    expect(lists.writableRoots).toContain("/w");
    expect(lists.writableRoots).not.toContain("/g");
    expect(smalls.filter((s) => !lists.writableRoots.includes(s))).toEqual([]);
  });

  test("with sizes remembered: the working folder, then smallest first; the next command keeps the small ones and drops the giant", () => {
    const { fs, smalls } = home();
    const sizes = new Map<string, number>();
    run(sizes, ["/g", ...smalls], fs);
    const order: string[] = [];
    const again = run(sizes, ["/g", ...smalls], fs, order);
    expect(order[0]).toBe("/w");
    expect(order.at(-1)).toBe("/g");
    expect(smalls.filter((s) => !again.writableRoots.includes(s))).toEqual([]);
    expect(again.writableRoots).not.toContain("/g");
  });

  test("the working folder is walked first and on the whole budget, whatever its remembered size", () => {
    const { fs } = home();
    const sizes = new Map<string, number>([["/w", 10_000], ["/s0", 1]]);
    const order: string[] = [];
    const lists = run(sizes, ["/s0", "/g"], fs, order);
    expect(order[0]).toBe("/w");
    expect(order.slice(1, 2)).toEqual(["/s0"]);
    expect(lists.writableRoots).toContain("/w");
  });

  test("the time cap is checked at each folder read, not only every 1,024 entries", () => {
    const fs = fakeFs(["/r", "/r/a", "/r/b"], ["/r/a/1", "/r/b/1"]);
    let t = 0;
    // Each clock read moves a second on: the first folder read already passes a 1.5 s cap, long before 1,024 entries.
    const r = expandPatternsChecked("/r", [/x$/], { fs, maxMs: 1_500, now: () => (t += 1_000) });
    expect(r.complete).toBe(false);
    expect(r.visited).toBeLessThan(5);
  });
});

describe("linuxSandboxListsFor: each pattern only under the prefixes it can match, each prefix canonicalized once", () => {
  test("regexAnchorDir: the literal folder after `^`, never past a quantifier or a class", () => {
    expect(regexAnchorDir("^/h/top1/(.*/)?\\.git(/.*)?$")).toBe("/h/top1/");
    expect(regexAnchorDir("^/(.*/)?\\.git(/.*)?$")).toBe("/");
    expect(regexAnchorDir("^/h/top\\.1/(.*/)?[\\.]bashrc(/.*)?$")).toBe("/h/top.1/");
    expect(regexAnchorDir("^/a/?b")).toBe("/");
    expect(regexAnchorDir("^/a/b\\d/x")).toBe("/a/");
    expect(regexAnchorDir("(^|/)\\.git$")).toBeUndefined();
    // A `|` outside every group: several patterns, so tried everywhere; inside a group or a class it isn't one.
    expect(regexAnchorDir("^/a/x|^/b/y")).toBeUndefined();
    expect(regexAnchorDir("^/a/x/(b|c)$")).toBe("/a/x/");
    expect(regexAnchorDir("^/a/x/[|]$")).toBe("/a/x/");
    expect(regexAnchorDir("^/a/x/\\|$")).toBe("/a/x/");
  });

  test("a regex with two top-level branches is tried under the second branch's folder too", () => {
    const seen = new Map<string, string[]>();
    const two = "^/a/x/(.*/)?\\.git$|^/b/y/(.*/)?\\.git$";
    linuxSandboxListsFor({ cwd: "/b/y", writableRoots: ["/b/y"], denyWriteRegexes: [two] } as Parameters<typeof linuxSandboxListsFor>[0], (prefix, regexes) => {
      seen.set(prefix, [...(seen.get(prefix) ?? []), ...regexes.map((r) => r.source)]);
      return regexes.map(() => []);
    });
    expect(seen.get("/b/y")).toContain(new RegExp(two).source);
  });

  test("a pattern under one root isn't tried under another; one from `/` is tried under every root", () => {
    const seen = new Map<string, string[]>();
    const rx = (g: string) => g;
    // As the expander sees them (`RegExp.source` writes `/` as `\/`).
    const src = (g: string) => new RegExp(g).source;
    const git = src("^/a/x/(.*/)?\\.git(/.*)?$"), bashrc = src("^/(.*/)?\\.bashrc(/.*)?$");
    linuxSandboxListsFor({
      cwd: "/a/x", writableRoots: ["/a/x", "/a/y", "/a/x2"],
      denyWriteRegexes: [rx("^/a/x/(.*/)?\\.git(/.*)?$"), rx("^/(.*/)?\\.bashrc(/.*)?$")], denyWriteGlobFixedPrefixes: ["/a/x"],
    } as Parameters<typeof linuxSandboxListsFor>[0], (prefix, regexes) => {
      seen.set(prefix, [...(seen.get(prefix) ?? []), ...regexes.map((r) => r.source)]);
      return regexes.map(() => []);
    });
    expect(seen.get("/a/x")).toEqual(expect.arrayContaining([git, bashrc]));
    expect(seen.get("/a/y")).toContain(bashrc);
    expect(seen.get("/a/y")).not.toContain(git);
    // `/a/x2` only shares the characters, not the folder.
    expect(seen.get("/a/x2")).toContain(bashrc);
    expect(seen.get("/a/x2")).not.toContain(git);
  });

  test("a host's thousands of patterns over a hundred roots are gathered in well under a second (it took about a minute)", () => {
    const roots = Array.from({ length: 107 }, (_, i) => `/nonexistent-clover-probe/home/top${i}`);
    const names = Array.from({ length: 55 }, (_, i) => `name${i}`);
    const denyWriteRegexes = roots.flatMap((r) => names.map((n) => `^${r}/(.*/)?${n}(/.*)?$`));
    const start = performance.now();
    let pairs = 0;
    linuxSandboxListsFor({ cwd: roots[0]!, writableRoots: roots, denyWriteRegexes, denyWriteGlobFixedPrefixes: roots.flatMap((r) => names.map(() => r)) } as Parameters<typeof linuxSandboxListsFor>[0],
      (_prefix, regexes) => { pairs += regexes.length; return regexes.map(() => []); });
    const ms = performance.now() - start;
    // Each root gets its own 55 patterns, not all 5,885.
    expect(pairs).toBeLessThan(denyWriteRegexes.length * 2);
    expect(ms).toBeLessThan(5_000);
  });
});

describe("linuxSandboxListsFor: a walk that can't finish (fails closed)", () => {
  test("the root it covers isn't a writable root, and says so", () => {
    const lists = linuxSandboxListsFor({ cwd: "/w", writableRoots: ["/w", "/big"] } as Parameters<typeof linuxSandboxListsFor>[0], (prefix, regexes) => ({ found: regexes.map(() => []), complete: prefix !== "/big" }));
    expect(lists.writableRoots).toEqual(["/w"]);
    expect(lists.notHeld).toEqual([{ root: "/big", prefix: "/big" }]);
    const fine = linuxSandboxListsFor({ cwd: "/w", writableRoots: ["/w"] } as Parameters<typeof linuxSandboxListsFor>[0], (_p, regexes) => regexes.map(() => []));
    expect(fine.notHeld).toBeUndefined();
  });

  test("a working folder INSIDE a root whose walk can't finish stays writable when its own walk finished; the outer root drops", () => {
    // ~/Projects (huge: its walk stops) holding the bot's project ~/Projects/app (walked whole), both write roots.
    const host = { denyWriteRegexes: ["^/h/(.*/)?\\.husky(/.*)?$"], denyWriteGlobFixedPrefixes: ["/h"] };
    const lists = linuxSandboxListsFor({ cwd: "/h/Projects/app", writableRoots: ["/h/Projects/app", "/h/Projects"], ...host } as Parameters<typeof linuxSandboxListsFor>[0],
      (prefix, regexes) => ({ found: regexes.map(() => []), complete: prefix !== "/h/Projects" && prefix !== "/h" }));
    expect(lists.writableRoots).toEqual(["/h/Projects/app"]);
    expect(lists.notHeld).toEqual([{ root: "/h/Projects", prefix: "/h/Projects" }]);
  });

  test("a root inside an unfinished walk whose own walk wasn't asked every pattern of it (the working folder's protections) drops too", () => {
    const lists = linuxSandboxListsFor({ cwd: "/w", writableRoots: ["/w", "/w/sub"] } as Parameters<typeof linuxSandboxListsFor>[0],
      (prefix, regexes) => ({ found: regexes.map(() => []), complete: prefix !== "/w" }));
    expect(lists.writableRoots).toEqual([]);
    expect(lists.notHeld?.map((n) => n.root).sort()).toEqual(["/w", "/w/sub"]);
  });

  describe("a root inside an unfinished walk, with a pattern beside it (one the outer walk was asked and that can't match in it)", () => {
    // `/t` (a full temp folder: its walk stops, `/t/run` not entered) holds the project `/t/run/work`; the pattern is of `/t/run/home`, beside it.
    const beside = { denyReadRegexes: ["^/t/run/home/bots/[^/]*/memory(/.*)?$"] };
    const listsFor = (o: { cwd: string; writableRoots: string[] }, unfinished: string[]) => linuxSandboxListsFor({ ...o, ...beside } as Parameters<typeof linuxSandboxListsFor>[0],
      (prefix, regexes) => ({ found: regexes.map(() => []), complete: !unfinished.includes(prefix), ...(prefix === "/t" ? { unwalked: ["/t/run"] } : {}) }));

    test("its own walk finished: it stays writable, the outer one drops, and what the outer walk did not enter stays masked", () => {
      const lists = listsFor({ cwd: "/t/run/work", writableRoots: ["/t/run/work", "/t"] }, ["/t"]);
      expect(lists.writableRoots).toEqual(["/t/run/work"]);
      expect(lists.notHeld).toEqual([{ root: "/t", prefix: "/t" }]);
      expect(lists.denyRead).toContain("/t/run");
      // Bound back inside the masked folder, so the command starts in it.
      const dirs = new Set(["/t", "/t/run", "/t/run/work"]);
      const plan = buildBwrapPlan({ ...lists, cwd: "/t/run/work", allowNetwork: false, disableUserns: false, seccomp: false, fs: { kind: (p: string) => (dirs.has(p) ? "dir" : null), list: () => [], mountStops: () => new Set<string>() } });
      const masked = plan.args.findIndex((x, i) => x === "/t/run" && plan.args[i - 1] === "--tmpfs");
      expect(masked).toBeGreaterThan(-1);
      expect(plan.args.lastIndexOf("/t/run/work", plan.args.indexOf("--chdir") - 1)).toBeGreaterThan(masked);
    });

    test("its own walk didn't finish: it drops with the outer one", () => {
      const lists = listsFor({ cwd: "/t/run/work", writableRoots: ["/t/run/work", "/t"] }, ["/t", "/t/run/work"]);
      expect(lists.writableRoots).toEqual([]);
      expect(lists.notHeld?.map((n) => n.root).sort()).toEqual(["/t", "/t/run/work"]);
    });

    test("it wasn't asked a pattern of the outer walk that can match in it (the working folder's protections, the outer one's here): it drops", () => {
      const lists = listsFor({ cwd: "/t", writableRoots: ["/t", "/t/run/work"] }, ["/t"]);
      expect(lists.writableRoots).toEqual([]);
      expect(lists.notHeld?.map((n) => n.root).sort()).toEqual(["/t", "/t/run/work"]);
    });
  });
});

describe("linuxSandboxListsFor (the Seatbelt profile's policy as paths)", () => {
  test("the roots, the user's denies, the defaults, the control plane, the home floor, run/ and the provider state", () => {
    const asked: { prefix: string; n: number }[] = [];
    const lists = linuxSandboxListsFor({
      cwd: "/nonexistent-w", writableRoots: ["/nonexistent-t"], denyWritePaths: ["/nonexistent-w/secret"], denyReadPaths: ["/nonexistent-h/.ssh"],
      denyWriteRegexes: ["^/nonexistent-w/(.*/)?\\.env$"], allowNetwork: false, home: "/nonexistent-h", winterHome: "/nonexistent-h/.winter/sdk",
    }, (prefix, regexes) => {
      asked.push({ prefix, n: regexes.length });
      return regexes.map((re) => (prefix === "/nonexistent-w" && re.test("/nonexistent-w/sub/.env") ? ["/nonexistent-w/sub/.env"] : []));
    });
    expect(lists.writableRoots).toEqual(["/nonexistent-w", "/nonexistent-t"]);
    for (const p of [
      "/nonexistent-w/secret", "/nonexistent-w/sub/.env", "/nonexistent-w/.git/hooks", "/nonexistent-w/.git/config", "/nonexistent-w/.zshrc", "/nonexistent-w/.vscode",
      "/nonexistent-w/.winter/settings.json", "/nonexistent-t/.winter/settings.local.json", "/nonexistent-w/.winter/permissions.local.json",
      "/nonexistent-h/.winter/sdk/settings.json", "/nonexistent-h/.winter/sdk/agents", "/nonexistent-h/.winter/sdk/plugins", "/nonexistent-h/.winter/file-history", "/nonexistent-h/.winter/image-prep",
    ]) expect([p, lists.denyWrite.includes(p)]).toEqual([p, true]);
    for (const p of ["/nonexistent-h/.ssh", "/nonexistent-h/.winter/run", "/nonexistent-h/.winter/sdk/run"]) expect([p, lists.denyRead.includes(p)]).toEqual([p, true]);
    // Each prefix walked once, for all of its patterns.
    expect(asked.filter((a) => a.prefix === "/nonexistent-w")).toHaveLength(1);
    expect(asked.find((a) => a.prefix === "/nonexistent-w")!.n).toBeGreaterThan(10);
    expect(asked.some((a) => a.prefix === "/nonexistent-h/.winter/projects")).toBe(true);
  });

  test("allowGitConfigWrites leaves .git/config writable; every other protection stays", () => {
    const lists = linuxSandboxListsFor({ cwd: "/nonexistent-w", allowNetwork: false, allowGitConfigWrites: true }, (_p, r) => r.map(() => []));
    expect(lists.denyWrite).not.toContain("/nonexistent-w/.git/config");
    expect(lists.denyWrite).toContain("/nonexistent-w/.git/hooks");
  });
});

describe("allowRead: reads re-permitted inside a read-denied folder (0.0.94)", () => {
  const base = { allowNetwork: false, disableUserns: true, seccomp: true, hidden: [] as string[] };

  test("no allow: the plan is exactly as before, bit for bit", () => {
    const fs = fakeFs(["/w", "/h", "/h/.moss", "/h/.moss/outputs", "/h/.moss/outputs/me"]);
    const input = { ...base, writableRoots: ["/w"], denyWrite: ["/w/.git/hooks"], denyRead: ["/h/.moss"], cwd: "/w", fs };
    const before = buildBwrapPlan(input);
    expect(buildBwrapPlan({ ...input, allowRead: [] })).toEqual(before);
  });

  test("the denied folder masked, then the allowed one bound back from the disk (read-only outside a write root), after every read deny", () => {
    const fs = fakeFs(["/w", "/h", "/h/.moss", "/h/.moss/outputs", "/h/.moss/outputs/me", "/h/.moss/outputs/other"]);
    const { args } = buildBwrapPlan({ ...base, writableRoots: ["/w"], denyWrite: [], denyRead: ["/h/.moss"], allowRead: ["/h/.moss/outputs/me"], cwd: "/w", fs });
    const s = args.join(" ");
    expect(s).toContain("--tmpfs /h/.moss");
    expect(s).toContain("--ro-bind /h/.moss/outputs/me /h/.moss/outputs/me");
    expect(s.indexOf("--ro-bind /h/.moss/outputs/me")).toBeGreaterThan(s.indexOf("--tmpfs /h/.moss"));
    // The sibling is never bound: it stays inside the masked folder (made later or not).
    expect(s).not.toContain("/h/.moss/outputs/other");
  });

  test("inside a write root the allowed folder is bound writable, and its write side held again inside it", () => {
    const fs = fakeFs(["/h", "/h/.moss", "/h/.moss/outputs", "/h/.moss/outputs/me", "/h/.moss/outputs/me/.git"]);
    const { args } = buildBwrapPlan({ ...base, writableRoots: ["/h"], denyWrite: ["/h/.moss/outputs/me/.git"], denyRead: ["/h/.moss"], allowRead: ["/h/.moss/outputs/me"], cwd: "/h", fs });
    const s = args.join(" ");
    const bound = s.lastIndexOf("--bind /h/.moss/outputs/me /h/.moss/outputs/me");
    expect(bound).toBeGreaterThan(s.indexOf("--tmpfs /h/.moss"));
    // Its .git read-only again, after it is bound.
    expect(s.lastIndexOf("--ro-bind /h/.moss/outputs/me/.git /h/.moss/outputs/me/.git")).toBeGreaterThan(bound);
  });

  test("an allowed folder under a write deny is bound read-only, even inside a write root", () => {
    const fs = fakeFs(["/h", "/h/.moss", "/h/.moss/me"]);
    const { args } = buildBwrapPlan({ ...base, writableRoots: ["/h"], denyWrite: ["/h/.moss"], denyRead: ["/h/.moss"], allowRead: ["/h/.moss/me"], cwd: "/h", fs });
    const s = args.join(" ");
    expect(s.lastIndexOf("--ro-bind /h/.moss/me /h/.moss/me")).toBeGreaterThan(s.indexOf("--tmpfs /h/.moss"));
    expect(s).not.toContain("--bind /h/.moss/me /h/.moss/me");
  });

  test("a read deny inside the allowed folder wins: masked again after the allow (deny inside allow inside deny)", () => {
    const fs = fakeFs(["/w", "/h", "/h/.moss", "/h/.moss/me", "/h/.moss/me/secret"]);
    const { args } = buildBwrapPlan({ ...base, writableRoots: ["/w"], denyWrite: [], denyRead: ["/h/.moss", "/h/.moss/me/secret"], allowRead: ["/h/.moss/me"], cwd: "/w", fs });
    const s = args.join(" ");
    expect(s.lastIndexOf("--tmpfs /h/.moss/me/secret")).toBeGreaterThan(s.indexOf("--ro-bind /h/.moss/me /h/.moss/me"));
  });

  test("an allowed folder that doesn't exist when the command starts isn't bound: it stays unseen", () => {
    const fs = fakeFs(["/w", "/h", "/h/.moss"]);
    const { args } = buildBwrapPlan({ ...base, writableRoots: ["/w"], denyWrite: [], denyRead: ["/h/.moss"], allowRead: ["/h/.moss/me"], cwd: "/w", fs });
    expect(args.join(" ")).not.toContain("/h/.moss/me");
  });

  test("the allows that count: strictly inside a user's plain read deny; never inside the run folder, a pattern's match or a firm deny", () => {
    const lists = linuxSandboxListsFor({
      cwd: "/nonexistent-w", allowNetwork: false, home: "/nonexistent-h",
      denyReadPaths: ["/nonexistent-h/.moss", "/nonexistent-h/.winter", "/nonexistent-h/firm", "/nonexistent-h/person"], firmDenyReadPaths: ["/nonexistent-h/firm"],
      allowReadWithin: ["/nonexistent-h/.moss", "/nonexistent-h/.winter", "/nonexistent-h/firm"],
      denyReadRegexes: ["^/nonexistent-h/\\.moss/(.*/)?keys$"], denyReadGlobFixedPrefixes: ["/nonexistent-h/.moss"],
      allowReadPaths: [
        "/nonexistent-h/.moss/outputs/me", // counts
        "/nonexistent-h/.moss", // equal to the deny: no
        "/nonexistent-w/elsewhere", // in no deny: no
        "/nonexistent-h/firm/inside", // inside a firm deny: no
        "/nonexistent-h/.winter/run/x", // inside the run folder: no
        "/nonexistent-h/.moss/keys/x", // inside a pattern's match: no
        "/nonexistent-h/.winter/ok", // counts
        "/nonexistent-h/person/x", // inside the person's deny (not the host's own): no
      ],
    }, (_prefix, regexes) => regexes.map((re) => (re.test("/nonexistent-h/.moss/keys") ? ["/nonexistent-h/.moss/keys"] : [])));
    // The match lies inside the masked `.moss` with no counting allow around it: hidden by that mask, not mounted under its own name.
    expect(lists.denyRead).toContain("/nonexistent-h/.moss");
    expect(lists.denyRead).not.toContain("/nonexistent-h/.moss/keys");
    expect(lists.allowRead).toEqual(["/nonexistent-h/.moss/outputs/me", "/nonexistent-h/.winter/ok"]);
    // No allow sent: no field at all.
    expect("allowRead" in linuxSandboxListsFor({ cwd: "/nonexistent-w", allowNetwork: false, denyReadPaths: ["/nonexistent-h/.moss"] }, (_p, r) => r.map(() => []))).toBe(false);
  });
});

describe("allowRead bound by a descriptor opened when the plan is made (the swap window)", () => {
  const base = { allowNetwork: false, disableUserns: true, seccomp: true, hidden: [] as string[] };
  test("each allowed path opened is bound with --ro-bind-fd/--bind-fd at the child's fd from FIRST_ALLOW_FD, never by path; the fds come back in that order", () => {
    const fs = fakeFs(["/w", "/h", "/h/.moss", "/h/.moss/a", "/h/.moss/b", "/w/.moss", "/w/.moss/c"]);
    const opened: string[] = [];
    const plan = buildBwrapPlan({ ...base, writableRoots: ["/w"], denyWrite: [], denyRead: ["/h/.moss", "/w/.moss"], allowRead: ["/h/.moss/a", "/h/.moss/b", "/w/.moss/c"], cwd: "/w", fs, openAllowed: (p) => { opened.push(p); return 100 + opened.length; } });
    const s = plan.args.join(" ");
    expect(opened).toEqual(["/h/.moss/a", "/h/.moss/b", "/w/.moss/c"]);
    expect(plan.fds).toEqual([101, 102, 103]);
    expect(FIRST_ALLOW_FD).toBe(SECCOMP_FD + 1);
    expect(s).toContain(`--ro-bind-fd ${FIRST_ALLOW_FD} /h/.moss/a`);
    expect(s).toContain(`--ro-bind-fd ${FIRST_ALLOW_FD + 1} /h/.moss/b`);
    expect(s).toContain(`--bind-fd ${FIRST_ALLOW_FD + 2} /w/.moss/c`); // in a write root: writable
    expect(s).not.toContain("--ro-bind /h/.moss/a");
    expect(s).not.toContain("--bind /w/.moss/c");
    expect(s.indexOf(`--ro-bind-fd ${FIRST_ALLOW_FD}`)).toBeGreaterThan(s.indexOf("--tmpfs /h/.moss"));
  });
  test("an allowed path that can't be opened (a link, gone, elsewhere) isn't bound and takes no fd number: it stays masked", () => {
    const fs = fakeFs(["/w", "/h", "/h/.moss", "/h/.moss/a", "/h/.moss/b"]);
    const plan = buildBwrapPlan({ ...base, writableRoots: ["/w"], denyWrite: [], denyRead: ["/h/.moss"], allowRead: ["/h/.moss/a", "/h/.moss/b"], cwd: "/w", fs, openAllowed: (p) => (p === "/h/.moss/a" ? undefined : 7) });
    const s = plan.args.join(" ");
    expect(plan.fds).toEqual([7]);
    expect(s).not.toContain("/h/.moss/a");
    expect(s).toContain(`--ro-bind-fd ${FIRST_ALLOW_FD} /h/.moss/b`);
  });
  test("no allow: no fds, and the opener is never asked", () => {
    const fs = fakeFs(["/w", "/h", "/h/.moss"]);
    let asked = 0;
    const plan = buildBwrapPlan({ ...base, writableRoots: ["/w"], denyWrite: [], denyRead: ["/h/.moss"], cwd: "/w", fs, openAllowed: () => { asked++; return 9; } });
    expect(plan.fds).toEqual([]);
    expect(asked).toBe(0);
  });
});

describe("a throw inside buildBwrapPlan after it opened allow descriptors", () => {
  test("closes every descriptor it opened (bound or kept for the re-check) and rethrows", () => {
    for (const bindFd of [true, false]) {
      const base = fakeFs(["/w", "/h", "/h/.moss", "/h/.moss/a", "/h/.moss/b", "/h/.moss/b/c"]);
      // The disk fails on the deeper allow, after the shallower one was opened.
      const fs: BwrapFs = { list: base.list, kind: (p) => { if (p === "/h/.moss/b/c") throw new Error("EIO"); return base.kind(p); } };
      const opened: number[] = [];
      const open = () => { const fd = openSync("/dev/null", "r"); opened.push(fd); return fd; };
      expect(() => buildBwrapPlan({ allowNetwork: false, disableUserns: true, seccomp: true, hidden: [], writableRoots: ["/w"], denyWrite: [], denyRead: ["/h/.moss"], allowRead: ["/h/.moss/a", "/h/.moss/b/c"], cwd: "/w", fs, openAllowed: open, bindFd })).toThrow("EIO");
      expect(opened.length).toBe(1);
      for (const fd of opened) {
        let closed = false;
        try { fstatSync(fd); } catch { closed = true; }
        if (!closed) closeSync(fd);
        expect([bindFd, closed]).toEqual([bindFd, true]);
      }
    }
  });
});

describe("path-recheck: an allowed path with any ancestor the command may write is left out of the shell's mounts", () => {
  const base = { allowNetwork: false, disableUserns: true, seccomp: true, hidden: [] as string[] };
  test("the MOSS case: the home in a write root (the working directory its parent), cache/ write-denied, the own run folder allowed in it: left out", () => {
    const fs = fakeFs(["/u", "/u/.moss", "/u/.moss/cache", "/u/.moss/cache/runs", "/u/.moss/cache/runs/own", "/u/.moss/sdk", "/u/.moss/sdk/projects", "/u/.moss/sdk/projects/k"]);
    const plan = buildBwrapPlan({ ...base, writableRoots: ["/u"], denyWrite: ["/u/.moss/cache", "/u/.moss/sdk"], denyRead: ["/u/.moss"], allowRead: ["/u/.moss/cache/runs/own", "/u/.moss/sdk/projects/k"], cwd: "/u", fs, openAllowed: () => 5, bindFd: false });
    expect(plan.leftOut.sort()).toEqual(["/u/.moss/cache/runs/own", "/u/.moss/sdk/projects/k"]);
    expect(plan.recheck).toEqual([]);
    // Every ancestor write-denied or outside every root: bound (and re-checked).
    const held = buildBwrapPlan({ ...base, writableRoots: ["/w"], denyWrite: ["/u"], denyRead: ["/u/.moss"], allowRead: ["/u/.moss/cache/runs/own"], cwd: "/w", fs, openAllowed: () => 5, bindFd: false });
    expect(held.leftOut).toEqual([]);
    expect(held.recheck.map((e) => e.path)).toEqual(["/u/.moss/cache/runs/own"]);
  });
  test("its parent, or a grandparent (its parent write-denied), in a write root under no write deny: left out (named), never bound; outside every root, or the descriptor mode: bound", () => {
    const fs = fakeFs(["/w", "/w/deny", "/w/deny/ok", "/w/held", "/w/held/ok", "/h", "/h/deny", "/h/deny/ok"]);
    const open = () => 5;
    const recheck = buildBwrapPlan({ ...base, writableRoots: ["/w"], denyWrite: ["/w/held"], denyRead: ["/w/deny", "/w/held", "/h/deny"], allowRead: ["/w/deny/ok", "/w/held/ok", "/h/deny/ok"], cwd: "/w", fs, openAllowed: open, bindFd: false });
    // `/w/held` is write-denied, but `/w` (its parent) is writable: a concurrent command could rename `/w/held` aside and
    // rebuild `/w/held/ok` as a link between the re-check and the mount, so it is left out too (the security review of
    // 0.0.96).
    expect(recheck.leftOut).toEqual(["/w/deny/ok", "/w/held/ok"]);
    const s = recheck.args.join(" ");
    expect(s).not.toContain("/w/deny/ok");
    expect(s).not.toContain("--ro-bind /w/held/ok");
    expect(s).toContain("--ro-bind /h/deny/ok /h/deny/ok");
    expect(recheck.recheck.map((e) => e.path).sort()).toEqual(["/h/deny/ok"]);
    const byFd = buildBwrapPlan({ ...base, writableRoots: ["/w"], denyWrite: ["/w/held"], denyRead: ["/w/deny", "/w/held", "/h/deny"], allowRead: ["/w/deny/ok", "/w/held/ok", "/h/deny/ok"], cwd: "/w", fs, openAllowed: open });
    expect(byFd.leftOut).toEqual([]);
    expect(byFd.args.join(" ")).toContain("/w/deny/ok");
  });
});


describe("allowWriteWithin: the plan (the real runs are CI's)", () => {
  const base = { allowNetwork: false, disableUserns: true, seccomp: true, hidden: [] as string[] };
  const lastAt = (args: readonly string[], flag: string, path: string): number => { let at = -1; args.forEach((a, i) => { if (a === flag && args[i + 1] === path) at = i; }); return at; };
  test("a root inside a denied folder is bound writable again after the deny's read-only mount, the plain deny nested in it read-only once more; its parents stay read-only", () => {
    const fs = fakeFs(["/w", "/w/denied", "/w/denied/open", "/w/denied/open/nested", "/w/denied/sibling"]);
    const { args } = buildBwrapPlan({ ...base, writableRoots: ["/w", "/w/denied/open"], denyWrite: ["/w/denied", "/w/denied/open/nested"], denyRead: [], reopened: ["/w/denied/open"], cwd: "/w", fs });
    const ro = pairs(args, "--ro-bind"), rw = pairs(args, "--bind");
    const iDenied = args.findIndex((a, i) => a === "--ro-bind" && args[i + 1] === "/w/denied");
    const iOpen = lastAt(args, "--bind", "/w/denied/open");
    const iNested = lastAt(args, "--ro-bind", "/w/denied/open/nested");
    expect(iDenied).toBeGreaterThan(-1);
    expect(iOpen).toBeGreaterThan(iDenied); // re-opened AFTER the deny
    expect(iNested).toBeGreaterThan(iOpen); // the nested deny AFTER the re-open
    expect(rw).toContain("/w/denied/open");
    expect(ro).not.toContain("/w/denied/sibling"); // covered by the deny's own mount
  });
  test("without `reopened` the plan has no extra bind (a root inside a deny stays read-only: as before)", () => {
    const fs = fakeFs(["/w", "/w/denied", "/w/denied/open"]);
    const a = buildBwrapPlan({ ...base, writableRoots: ["/w", "/w/denied/open"], denyWrite: ["/w/denied"], denyRead: [], cwd: "/w", fs }).args;
    const b = buildBwrapPlan({ ...base, writableRoots: ["/w", "/w/denied/open"], denyWrite: ["/w/denied"], denyRead: [], reopened: [], cwd: "/w", fs }).args;
    expect(b).toEqual(a);
  });
  test("linuxSandboxListsFor: the same rule as the Seatbelt profile: the reopened root is named, one equal to its deny is dropped and reported", () => {
    const base2 = realpathSync(mkdtempSync(join(tmpdir(), "clover-bw-")));
    const denied = join(base2, "denied"), open = join(denied, "open");
    mkdirSync(open, { recursive: true });
    const lists = (roots: string[]) => linuxSandboxListsFor({ allowNetwork: false, cwd: base2, writableRoots: roots, denyWritePaths: [denied], allowWriteWithin: [denied] }, (_p, rs) => rs.map(() => []));
    const ok = lists([open]);
    expect(ok.reopened).toEqual([open]);
    expect(ok.writeNotReopened).toBeUndefined();
    const eq = lists([denied]);
    expect(eq.reopened).toBeUndefined();
    expect(eq.writeNotReopened).toEqual([{ path: denied, reason: expect.any(String), code: "denied-path-itself" }]);
    expect(eq.writableRoots).not.toContain(denied);
    rmSync(base2, { recursive: true, force: true });
  });
});
