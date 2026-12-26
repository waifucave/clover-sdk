// The Windows half of the file rules: the shapes `path.relative` gives there, the canonical (long-name) spelling, network and device paths, and the real
// junction. Everything but the last test runs on any OS (the platform and the lookup are injected); the ci.yml job `windows-runtime-start` runs this
// file on a real Windows runner too (the main test file is written for Unix paths).
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  FileRuleCompileError,
  WindowsPathNotJudgeable,
  canonicalWindowsPath,
  isNetworkOrDevicePath,
  isOutsideIgnoreRoot,
  matchFileRulesGrouped,
  fileRuleRootAnchor,
  windowsDriveForm,
  windowsLongForm,
  windowsFileRulePlacementNotice,
  windowsFileRulePlacementNotices,
  windowsRootPattern,
  localVolumeSerials,
  parseMountvolList,
  resetLocalVolumeSerialsForTest,
  shareOnALocalVolume,
  windowsShareIsLocal,
  windowsNetworkFileError,
  withoutWindowsStreams,
  type FileRuleCandidate,
} from "./file-rules.ts";

describe("isOutsideIgnoreRoot (the shapes Windows' path.relative gives)", () => {
  // `ignore` (on Windows) throws RangeError for each of these; a group the path lies outside of must skip it, not deny the call.
  const shapes: Record<string, string> = {
    "an 8.3 short name against the long root": "..\\..\\..\\..\\..\\RUNNER~1\\AppData\\Local\\Temp\\x\\a.txt",
    "another drive": "D:\\a\\b.txt",
    "another drive, forward slashes": "D:/a/b.txt",
    "a sibling folder": "..\\q\\a.txt",
    "the current folder spelled out": ".\\a.txt",
    "a UNC share": "\\\\server\\share\\a.txt",
  };
  for (const [name, rel] of Object.entries(shapes)) {
    test(`${name} is outside on Windows`, () => expect(isOutsideIgnoreRoot(rel, true)).toBe(true));
  }
  test("a file inside the root is not outside, on Windows or elsewhere", () => {
    expect(isOutsideIgnoreRoot("sub\\a.txt", true)).toBe(false);
    expect(isOutsideIgnoreRoot("a.txt", true)).toBe(false);
    expect(isOutsideIgnoreRoot("..x\\evil.sh", true)).toBe(false);
  });
  test("off Windows a backslash or a colon is a file-name character: nothing there is outside", () => {
    for (const rel of ["..\\q\\a.txt", "D:\\a\\b.txt", "D:/a/b.txt", "\\\\x", ".\\a"]) expect(isOutsideIgnoreRoot(rel, false)).toBe(false);
    expect(isOutsideIgnoreRoot("../a", false)).toBe(true);
  });
});

describe("canonicalWindowsPath", () => {
  // A fake file system: the folder exists under its long name, and the short name resolves to it.
  const longDir = "C:\\Users\\runneradmin\\Temp\\x";
  const real = (p: string): string => {
    const q = p.replace("RUNNER~1", "runneradmin");
    if (q.toLowerCase() === longDir.toLowerCase()) return longDir;
    if (q.toLowerCase() === "c:\\users\\runneradmin\\temp") return "C:\\Users\\runneradmin\\Temp";
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  };
  test("a short name is expanded through the nearest existing parent, a file not there yet keeps its own name", () => {
    expect(canonicalWindowsPath("C:\\Users\\RUNNER~1\\Temp\\x\\new.txt", real)).toBe("C:\\Users\\runneradmin\\Temp\\x\\new.txt");
  });
  test("nothing of it existing leaves it as it is", () => {
    expect(canonicalWindowsPath("Z:\\none\\a.txt", () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); })).toBe("Z:\\none\\a.txt");
  });
});

describe("file rules on a remote share in a Windows session with no sandbox", () => {
  const place = {
    cwd: "C:\\work", home: "C:\\Users\\me", windows: true, windowsShares: true,
    canonical: (p: string) => p.replace(/^Z:/i, "\\\\storage\\team\\notes"),
    volume: { statDev: () => 11, localSerials: () => new Set([7]) },
  };
  const one = (pattern: string) => [{ pattern, entry: pattern }];
  const blocked = "//UNC/storage/team/notes/private/**";
  const file = "\\\\storage\\team\\notes\\private\\draft.txt";

  test("a share rule holds for its UNC and mapped spellings, and the drive's rule holds on the share", () => {
    for (const path of [file, "//STORAGE/Team/notes/private/draft.txt", "\\\\?\\UNC\\storage\\team\\notes\\private\\draft.txt", "Z:\\private\\draft.txt"]) {
      for (const rule of [blocked, "//Z:/private/**", "//**/draft.txt"]) {
        expect(matchFileRulesGrouped(one(rule), path, place, "denyAsk")).toBe(rule);
      }
    }
    expect(matchFileRulesGrouped(one(blocked), "\\\\storage\\team\\notes\\open.txt", place, "denyAsk")).toBeNull();
    expect(matchFileRulesGrouped(one(blocked), file, place, "allow")).toBe(blocked);
    expect(matchFileRulesGrouped(one("//Z:/private/**"), file, place, "allow")).toBeNull();
    expect(windowsFileRulePlacementNotice(blocked)).toBeUndefined();
  });

  for (const [why, facts] of [
    ["the storage reports zero", { statDev: () => 0, localSerials: () => new Set([0, 7]) }],
    ["the local volume list is empty", { statDev: () => 7, localSerials: () => new Set<number>() }],
    ["the share doesn't answer the volume lookup", { statDev: () => { throw Object.assign(new Error("offline"), { code: "ETIMEDOUT" }); }, localSerials: () => new Set([7]) }],
  ] as const) {
    test(why + ": judge both the share and its drive letter by name", () => {
      const access = { ...place, volume: facts };
      for (const prefix of ["Z:", "\\\\storage\\team\\notes"]) {
        for (const rule of [blocked, "//Z:/private/**", "//**/draft.txt"]) {
          expect(matchFileRulesGrouped(one(rule), prefix + "\\private\\draft.txt", access, "denyAsk")).toBe(rule);
          expect(matchFileRulesGrouped(one(rule), prefix + "\\open.txt", access, "denyAsk")).toBeNull();
        }
      }
    });
  }

  test("a timeout opening the file is a connection error, not a file rule", () => {
    const timeout = Object.assign(new Error("offline"), { code: "ETIMEDOUT" });
    const offline = { ...place, volume: { statDev: () => { throw timeout; } } };
    expect(matchFileRulesGrouped(one(blocked), "\\\\storage\\team\\open.txt", offline, "denyAsk")).toBeNull();
    expect(windowsNetworkFileError(timeout)).toBe("Windows couldn't reach the network folder. Check the connection and try again.");
    expect(windowsNetworkFileError(new WindowsPathNotJudgeable())).toBeUndefined();
  });

  test("a share without a matching rule is open; a local share, a device and a sandboxed call are refused", () => {
    expect(matchFileRulesGrouped([], file, place, "denyAsk")).toBeNull();
    for (const p of ["\\\\localhost\\team\\a", "\\\\storage\\C$\\a", "\\\\.\\pipe\\name", "\\\\?\\Volume{1}\\a", "\\\\storage"]) {
      expect(() => matchFileRulesGrouped([], p, place, "denyAsk")).toThrow(WindowsPathNotJudgeable);
    }
    expect(() => matchFileRulesGrouped([], file, { ...place, volume: { ...place.volume, statDev: () => 7 } }, "denyAsk")).toThrow(WindowsPathNotJudgeable);
    expect(() => matchFileRulesGrouped([], file, { ...place, windowsShares: false }, "denyAsk")).toThrow(WindowsPathNotJudgeable);
    expect(() => matchFileRulesGrouped([], file, { ...place, canonical: () => "C:\\work\\other" }, "denyAsk")).toThrow(WindowsPathNotJudgeable);
  });
});

// The Windows branch of `matchFileRulesGrouped` itself, with the platform and the canonical lookup injected (it runs on any OS; the real junction test below runs only on Windows).
describe("matchFileRulesGrouped on Windows", () => {
  const ROOT = "C:\\root";
  const win = (canonical: (p: string) => string = (p) => p) => ({ cwd: ROOT, home: "C:\\Users\\me", windows: true, canonical });
  const one = (pattern: string): FileRuleCandidate<{ pattern: string }>[] => [{ entry: { pattern }, pattern }];

  test("a deny on a link INSIDE the root still holds when the link's target is elsewhere (the given spelling is matched too)", () => {
    const canonical = (p: string) => p.replace("C:\\root\\.claude", "D:\\dotfiles\\claude");
    expect(matchFileRulesGrouped(one(".claude/**"), "C:\\root\\.claude\\settings.json", win(canonical), "denyAsk")).not.toBeNull();
  });

  test("an 8.3 spelling of the root's own folder is inside it once both are canonical, so the rule applies", () => {
    const canonical = (p: string) => p.replace("RUNNER~1", "runneradmin");
    const opts = { cwd: "C:\\Users\\runneradmin\\x", home: "C:\\Users\\me", windows: true, canonical };
    expect(matchFileRulesGrouped(one("*.txt"), "C:\\Users\\RUNNER~1\\x\\a.txt", opts, "denyAsk")).not.toBeNull();
  });

  test("a path on another drive or in a sibling folder is outside the group: no match, and no error", () => {
    expect(matchFileRulesGrouped(one("*.txt"), "D:\\a\\b.txt", win(), "denyAsk")).toBeNull();
    expect(matchFileRulesGrouped(one("*.txt"), "C:\\other\\b.txt", win(), "denyAsk")).toBeNull();
  });

  test("a rule still matches a plain path inside the root", () => {
    expect(matchFileRulesGrouped(one("*.txt"), "C:\\root\\sub\\b.txt", win(), "denyAsk")).not.toBeNull();
    expect(matchFileRulesGrouped(one("*.md"), "C:\\root\\sub\\b.txt", win(), "denyAsk")).toBeNull();
  });

  test("the \\\\?\\ and \\\\.\\ spellings of a drive path fold to the drive and are judged like it", () => {
    expect(windowsLongForm("\\\\?\\C:\\root\\a.txt")).toBe("C:\\root\\a.txt");
    expect(windowsLongForm("\\\\.\\C:\\root\\a.txt")).toBe("C:\\root\\a.txt");
    expect(windowsLongForm("\\\\?\\UNC\\server\\share\\a")).toBe("\\\\server\\share\\a");
    expect(matchFileRulesGrouped(one("*.txt"), "\\\\?\\C:\\root\\a.txt", win(), "denyAsk")).not.toBeNull();
    expect(matchFileRulesGrouped(one("*.txt"), "\\\\.\\C:\\root\\a.txt", win(), "denyAsk")).not.toBeNull();
  });

  test("a bare raw-volume path stays a device path as given, while a drive with something after it still folds; the NT prefix is never folded", () => {
    expect(windowsLongForm("\\\\.\\C:")).toBe("\\\\.\\C:");
    expect(windowsLongForm("\\\\?\\C:")).toBe("\\\\?\\C:");
    expect(windowsLongForm("\\\\?\\C:\\")).toBe("C:\\");
    expect(windowsLongForm("\\??\\C:\\x")).toBe("\\??\\C:\\x");
    expect(isNetworkOrDevicePath("\\\\?\\C:\\")).toBe(false);
  });

  for (const path of ["\\\\localhost\\C$\\Users\\me\\.ssh\\id_rsa", "\\\\127.0.0.1\\C$\\x", "\\\\?\\UNC\\server\\share\\a", "\\\\.\\pipe\\x", "\\\\?\\Volume{1}\\x", "//localhost/C$/x", "\\\\.\\C:", "\\\\?\\C:", "\\??\\C:\\root\\a.txt", "\\??\\UNC\\server\\share\\a"]) {
    test(`a network or device path (${path}) fails closed with its own reason, never skipped`, () => {
      expect(isNetworkOrDevicePath(path)).toBe(true);
      expect(() => matchFileRulesGrouped(one("*.txt"), path, win(), "denyAsk")).toThrow(WindowsPathNotJudgeable);
      expect(() => matchFileRulesGrouped(one("*.txt"), path, win(), "allow")).toThrow(FileRuleCompileError);
    });
  }

  test("a lookup that fails for any reason but 'not there' fails the check (the caller denies), and 'not there' climbs", () => {
    const eacces = Object.assign(new Error("denied"), { code: "EACCES" });
    expect(() => canonicalWindowsPath("C:\\a\\b", () => { throw eacces; })).toThrow(eacces);
    const enotdir = Object.assign(new Error("x"), { code: "ENOTDIR" });
    expect(canonicalWindowsPath("C:\\a\\b", (p) => { if (p === "C:\\a") return "C:\\A"; throw enotdir; })).toBe("C:\\A\\b");
    expect(() => matchFileRulesGrouped(one("*.txt"), "C:\\root\\a.txt", win(() => { throw eacces; }), "denyAsk")).toThrow(eacces);
  });

  // The real thing, on the Windows runner only: a junction inside the root to a folder elsewhere.
  test.skipIf(process.platform !== "win32")("a real junction inside the root: the deny on its path still holds", () => {
    const { mkdtempSync, mkdirSync, realpathSync: rp, rmSync: rm, writeFileSync: wf } = require("node:fs");
    const { spawnSync } = require("node:child_process");
    const base = rp.native(mkdtempSync(join(require("node:os").tmpdir(), "rules-junction-")));
    try {
      mkdirSync(join(base, "root"), { recursive: true });
      mkdirSync(join(base, "elsewhere"), { recursive: true });
      wf(join(base, "elsewhere", "settings.json"), "{}");
      expect(spawnSync("cmd.exe", ["/c", "mklink", "/J", join(base, "root", ".claude"), join(base, "elsewhere")]).status).toBe(0);
      const opts = { cwd: join(base, "root"), home: base };
      expect(matchFileRulesGrouped(one(".claude/**"), join(base, "root", ".claude", "settings.json"), opts, "denyAsk")).not.toBeNull();
      // and the 8.3 spelling of the temp folder (when it has one) is still inside the root it names
      expect(matchFileRulesGrouped(one("*.json"), join(require("node:os").tmpdir(), base.slice(base.indexOf("rules-junction-")), "root", "x.json"), opts, "denyAsk")).not.toBeNull();
    } finally { rm(base, { recursive: true, force: true }); }
  });
});

// A filesystem-root rule (`//`) names a drive on Windows: matched in the rules' POSIX form (`/c/Users/x/...`), however the rule spells the drive and its separators.
describe("a filesystem-root rule on Windows (`//`): every spelling of the drive holds, by every spelling of the path", () => {
  const opts = { cwd: "C:\\Users\\x\\proj", home: "C:\\Users\\x", windows: true, canonical: (p: string) => p };
  const one = (pattern: string): FileRuleCandidate<{ pattern: string }>[] => [{ entry: { pattern }, pattern }];
  const paths = ["C:\\Users\\x\\notes\\diary.txt", "c:\\users\\X\\NOTES\\diary.txt", "C:/Users/x/notes/diary.txt", "\\\\?\\C:\\Users\\x\\notes\\diary.txt"];
  for (const pattern of ["//C:/Users/x/notes/**", "//C:\\Users\\x\\notes\\**", "//c/Users/x/notes/**", "//c:/users/X/Notes/**", "//C:\\Users\\x\\notes\\*.txt", "//C:/Users/x/notes/*.txt"]) {
    test(`${pattern} holds the file by each spelling of its path, and nothing on another drive or beside it`, () => {
      for (const path of paths) expect([pattern, path, matchFileRulesGrouped(one(pattern), path, opts, "denyAsk") !== null]).toEqual([pattern, path, true]);
      for (const path of ["D:\\Users\\x\\notes\\diary.txt", "C:\\Users\\x\\notes2\\diary.txt", "C:\\Users\\y\\notes\\diary.txt"]) expect([pattern, path, matchFileRulesGrouped(one(pattern), path, opts, "denyAsk")]).toEqual([pattern, path, null]);
    });
  }
  test("the runtime's own floors as the engine writes them, through the rule grammar, hold on Windows (a `//` anchor, forward slashes, escapes kept)", async () => {
    const { buildBaselineDenyRules } = await import("../engine.ts");
    for (const [home, file] of [["C:\\Users\\x\\.moss", "C:\\Users\\x\\.moss\\run\\a.json"], ["D:\\a [b]\\h", "D:\\a [b]\\h\\run\\a.json"], ["D:\\a [b]\\h ", "D:\\a [b]\\h \\run\\a.json"], ["D:\\h  ", "D:\\h  \\run\\a.json"]] as const) {
      expect(fileRuleRootAnchor(home).startsWith("//")).toBe(true);
      const reads = buildBaselineDenyRules(home).filter((e) => e.rule.toolName === "Read" && e.rule.specifier?.kind === "pattern").map((e) => ({ entry: e, pattern: (e.rule.specifier as { source: string }).source }));
      expect([home, matchFileRulesGrouped(reads, file, opts, "denyAsk") !== null]).toEqual([home, true]);
      expect([home, matchFileRulesGrouped(reads, file.replace("\\run\\", "\\open\\"), opts, "denyAsk")]).toEqual([home, null]);
    }
    expect(fileRuleRootAnchor("C:\\Users\\x\\.moss")).toBe("//C:/Users/x/.moss");
    // A POSIX-style home: off Windows the text as before; on Windows it resolves onto the current drive.
    if (process.platform === "win32") expect(fileRuleRootAnchor("/home/x/.moss")).toMatch(/^\/\/[A-Za-z]:\/home\/x\/\.moss$/);
    else expect(fileRuleRootAnchor("/home/x/.moss")).toBe("//home/x/.moss");
    // A hand-written rule with forward slashes keeps its escapes; one written with backslashes only reads every backslash as a separator.
    expect(windowsRootPattern("/C:/a/\\[b\\]/x")).toBe("/c/a/\\[b\\]/x");
    expect(windowsRootPattern("/C:\\Users\\x\\notes2\\*.txt")).toBe("/c/Users/x/notes2/*.txt");
    // A pasted mixed spelling: a backslash is an escape only before `[` or `]` or in a trailing whitespace run; a separator everywhere else.
    expect(windowsRootPattern("/C:/Users/me\\#private/**")).toBe("/c/Users/me/#private/**");
    expect(windowsRootPattern("/C:/Users/me\\!x/**")).toBe("/c/Users/me/!x/**");
    expect(windowsRootPattern("/C:/a/b\\ c/x")).toBe("/c/a/b/ c/x");
    expect(windowsRootPattern("/C:/a/b\\ \\ ")).toBe("/c/a/b\\ \\ ");
    // A whitespace run that ends a name, followed by more of the path (a floor appends `/run` after its home): still escapes.
    expect(windowsRootPattern("/D:/a \\[b\\]/h\\ /run/**")).toBe("/d/a \\[b\\]/h\\ /run/**");
    expect(matchFileRulesGrouped(one("//C:/Users/me\\#private/**"), "C:\\Users\\me\\#private\\a.txt", opts, "denyAsk")).not.toBeNull();
  });
  test("the runtime's own floors (`escapeFileRulePathSegment`'s doubled backslashes, an escaped bracket) hold on Windows", () => {
    expect(windowsRootPattern("/C:\\\\Users\\\\x\\\\.moss/run/**")).toBe("/c/Users/x/.moss/run/**");
    expect(windowsRootPattern("/C:\\\\a\\\\\\[b\\]/x")).toBe("/c/a/\\[b\\]/x");
    expect(matchFileRulesGrouped(one("//C:\\\\Users\\\\x\\\\.moss/run/**"), "C:\\Users\\x\\.moss\\run\\a", opts, "denyAsk")).not.toBeNull();
    expect(matchFileRulesGrouped(one("//C:\\\\a\\\\\\[b\\]/x"), "C:\\a\\[b]\\x", opts, "denyAsk")).not.toBeNull();
  });
  test("the drive form of a path", () => {
    expect(windowsDriveForm("C:\\Users\\x\\a.txt")).toBe("c/Users/x/a.txt");
    expect(windowsDriveForm("C:/")).toBe("c");
    expect(windowsDriveForm("\\\\server\\share")).toBeUndefined();
  });
  test("a root rule with NO drive (the macOS spelling): a deny or ask holds on EVERY drive, an allow on the current drive only", () => {
    const at = (drive: string) => ({ ...opts, currentDrive: drive });
    for (const path of ["C:\\Users\\x\\notes\\diary.txt", "D:\\Users\\x\\notes\\diary.txt", "c:/users/X/NOTES/diary.txt"]) {
      expect([path, matchFileRulesGrouped(one("//Users/x/notes/**"), path, at("C"), "denyAsk") !== null]).toEqual([path, true]);
    }
    expect(matchFileRulesGrouped(one("//Users/x/notes/**"), "C:\\Users\\x\\other\\a.txt", at("C"), "denyAsk")).toBeNull();
    expect(matchFileRulesGrouped(one("//Users/x/notes/**"), "C:\\Users\\x\\notes\\a.txt", at("C"), "allow")).not.toBeNull();
    expect(matchFileRulesGrouped(one("//Users/x/notes/**"), "D:\\Users\\x\\notes\\a.txt", at("C"), "allow")).toBeNull();
    // A one-letter first folder with no colon reads as a drive, and for a deny it is also tried drive-less (what it matched before).
    expect(matchFileRulesGrouped(one("//c/Users/x/**"), "C:\\Users\\x\\a", at("D"), "denyAsk")).not.toBeNull();
    expect(matchFileRulesGrouped(one("//a/b/**"), "C:\\a\\b\\f", at("C"), "denyAsk")).not.toBeNull();
    expect(matchFileRulesGrouped(one("//a/b/**"), "C:\\a\\b\\f", at("C"), "allow")).toBeNull();
  });
  test("a drive mapped to a share BACK ONTO THIS COMPUTER (an administrative share, a loopback or own name) is refused, whatever the rule", () => {
    for (const share of ["\\\\localhost\\C$", "\\\\127.0.0.1\\data", "\\\\fileserver\\D$", `\\\\${require("node:os").hostname()}\\data`]) {
      const toShare = (p: string) => p.replace(/^Z:/i, share);
      for (const pattern of ["//C:/Users/x/**", "~/notes/**", "*.txt"]) {
        expect(() => matchFileRulesGrouped(one(pattern), "Z:\\Users\\x\\notes\\a.txt", { ...opts, canonical: toShare }, "denyAsk")).toThrow(WindowsPathNotJudgeable);
      }
    }
    expect(windowsShareIsLocal("\\\\thispc.corp.example\\data\\a", ["THISPC.corp.example"])).toBe(true);
    expect(windowsShareIsLocal("\\\\?\\UNC\\localhost\\data\\a", [])).toBe(true);
  });
  test("a share back onto this computer named another way: a trailing dot, a LAN address of this machine, an IPv6 literal name, an alias on one of its volumes", () => {
    const own = { ownAddresses: ["192.168.1.20", "fe80::1%4", "10.1.0.4"], sameVolume: () => false };
    for (const p of ["\\\\THISPC.\\data\\a", "\\\\localhost.\\data", "\\\\localhost..\\data", "\\\\192.168.1.20\\data", "\\\\192.168.1.20.\\data", "\\\\fe80--1s4.ipv6-literal.net\\data", "\\\\0--1.ipv6-literal.net\\d", "\\\\10.1.0.4\\x"]) {
      expect([p, windowsShareIsLocal(p, ["THISPC"], own)]).toEqual([p, true]);
    }
    expect(windowsShareIsLocal("\\\\nas-alias\\data\\a", ["THISPC"], { ownAddresses: [], sameVolume: () => true })).toBe(true);
    for (const p of ["\\\\nas-alias\\data\\a", "\\\\192.168.1.21\\data", "\\\\fileserver.corp\\team"]) expect([p, windowsShareIsLocal(p, ["THISPC"], own)]).toEqual([p, false]);
  });
  test("IPv4 addresses written in IPv6 (`::ffff:127.0.0.1`, `::ffff:7f00:1`, an own address) are this computer", () => {
    const own = { ownAddresses: ["192.168.1.20"], sameVolume: () => false };
    for (const p of ["\\\\--ffff-7f00-1.ipv6-literal.net\\d", "\\\\--ffff-c0a8-114.ipv6-literal.net\\d", "\\\\[::ffff:127.0.0.1]\\d"]) expect([p, windowsShareIsLocal(p, [], own)]).toEqual([p, true]);
    expect(windowsShareIsLocal("\\\\--ffff-c0a8-115.ipv6-literal.net\\d", [], own)).toBe(false);
    // The translated form (`::ffff:0:a.b.c.d`) carries its IPv4 address the same way; `::ffff:0:1` stays the mapped 0.0.0.1, not this computer.
    for (const p of ["\\\\[::ffff:0:127.0.0.1]\\d", "\\\\[::ffff:0:192.168.1.20]\\d", "\\\\[0:0:0:0:ffff:0:127.0.0.1]\\d"]) expect([p, windowsShareIsLocal(p, [], own)]).toEqual([p, true]);
    for (const p of ["\\\\[::ffff:0:1]\\d", "\\\\[::ffff:0:192.168.1.21]\\d"]) expect([p, windowsShareIsLocal(p, [], own)]).toEqual([p, false]);
  });
  test("the volume check counts only LOCAL volumes: a drive mapped to another computer's share (its letter and the share carry the remote serial) is not this computer", () => {
    const remote = 0x2bad, local = 0x1111;
    // `Z:` mapped to \\fileserver\projects: the share's stat gives the remote volume's serial; the local volume list holds only local serials.
    expect(shareOnALocalVolume("\\\\fileserver\\projects\\a.txt", { statDev: () => remote, localSerials: () => new Set([local]) })).toBe(false);
    // The same check for a share on one of this machine's volumes (named by an alias): this computer.
    expect(shareOnALocalVolume("\\\\nas-alias\\data\\a.txt", { statDev: () => local, localSerials: () => new Set([local]) })).toBe(true);
    expect(shareOnALocalVolume("\\\\gone\\x", { statDev: () => { throw new Error("ENOENT"); }, localSerials: () => new Set([local]) })).toBe(false);
  });
  test("the local volume list: each volume by its `\\\\?\\Volume{…}\\` path, or else by a mount point listed under it; a volume with neither adds nothing", () => {
    const list = [
      "Possible values for VolumeName along with current mount points are:",
      "",
      "    \\\\?\\Volume{11111111-1111-1111-1111-111111111111}\\",
      "        C:\\",
      "",
      "    \\\\?\\Volume{22222222-2222-2222-2222-222222222222}\\",
      "        D:\\data\\",
      "",
      "    \\\\?\\Volume{33333333-3333-3333-3333-333333333333}\\",
      "        *** NO MOUNT POINTS ***",
      "",
    ].join("\r\n");
    expect(parseMountvolList(list).map((v) => v.mounts)).toEqual([["C:\\"], ["D:\\data\\"], []]);
    const devs: Record<string, number> = { "C:\\": 0x10, "\\\\?\\Volume{22222222-2222-2222-2222-222222222222}\\": 0x20 };
    const statDev = (p: string): number => { if (devs[p] === undefined) throw Object.assign(new Error("EISDIR"), { code: "EISDIR" }); return devs[p]!; };
    expect([...localVolumeSerials(0, { list: () => list, statDev })].sort()).toEqual([0x10, 0x20]);
  });
  test("a drive mapped to ANOTHER computer's share is judged by the path as given (`z/...`): the person's rules match it, an open file there reads", () => {
    const toShare = (p: string) => p.replace(/^Z:/i, "\\\\fileserver\\team");
    const o = { ...opts, canonical: toShare, currentDrive: "C" };
    expect(windowsShareIsLocal("\\\\fileserver\\team\\a", ["THISPC"])).toBe(false);
    expect(matchFileRulesGrouped(one("//Z:/proj/secret/**"), "Z:\\proj\\secret\\a.txt", o, "denyAsk")).not.toBeNull();
    expect(matchFileRulesGrouped(one("//Z:/proj/secret/**"), "Z:\\proj\\open\\a.txt", o, "denyAsk")).toBeNull();
    expect(matchFileRulesGrouped(one("//z/proj/**"), "Z:\\proj\\open\\a.txt", o, "allow")).not.toBeNull();
    expect(matchFileRulesGrouped(one("**/.env"), "Z:\\proj\\.env", { ...o, cwd: "Z:\\proj" }, "denyAsk")).not.toBeNull();
  });
  test("a glob in the drive's place (`//*/Users/x/**`): a deny holds on every drive", () => {
    for (const path of ["C:\\Users\\x\\a", "D:\\Users\\x\\a", "c:/users/X/a"]) expect([path, matchFileRulesGrouped(one("//*/Users/x/**"), path, opts, "denyAsk") !== null]).toEqual([path, true]);
    expect(matchFileRulesGrouped(one("//*/Users/x/**"), "C:\\Users\\y\\a", opts, "denyAsk")).toBeNull();
    expect(windowsFileRulePlacementNotice("//*/Users/x/**")).toContain("without naming a drive");
  });
  test("a stream of a ruled-out file (`a.txt:s`, `a.txt::$DATA`, `a.txt:s:$DATA`) is that file", () => {
    for (const path of ["C:\\Users\\x\\notes\\a.txt:s", "C:\\Users\\x\\notes\\a.txt::$DATA", "C:\\Users\\x\\notes\\a.txt:s:$DATA"]) {
      for (const pattern of ["~/notes/a.txt", "//C:/Users/x/notes/a.txt", "//c/Users/x/notes/a.txt", "~/notes/*.txt"]) expect([path, pattern, matchFileRulesGrouped(one(pattern), path, opts, "denyAsk") !== null]).toEqual([path, pattern, true]);
    }
    expect(withoutWindowsStreams("C:\\a\\b.txt:s:$DATA")).toBe("C:\\a\\b.txt");
    expect(withoutWindowsStreams("C:\\a\\b.txt")).toBe("C:\\a\\b.txt");
  });
  test("a spelling the matcher can't place where its author meant it is named (a warning when the session starts)", () => {
    expect(windowsFileRulePlacementNotice("//Users/x/**")).toContain("without naming a drive");
    for (const p of ["/C:/Users/x/**", "C:\\Users\\x\\**", "C:/Users/x/**", "~/C:/x"]) expect([p, windowsFileRulePlacementNotice(p)?.includes("does not follow //")]).toEqual([p, true]);
    for (const p of ["//C:/Users/x/**", "//C:\\Users\\x", "//c/Users/x/**", "~/notes/**", "**/.env", "notes/a.txt"]) expect([p, windowsFileRulePlacementNotice(p)]).toEqual([p, undefined]);
    const lines = windowsFileRulePlacementNotices([
      { rule: { toolName: "Read", specifier: { kind: "pattern", source: "//Users/x/**" } }, behavior: "deny" },
      { rule: { toolName: "Edit", specifier: { kind: "pattern", source: "C:/x/**" } }, behavior: "deny" },
      { rule: { toolName: "Read", specifier: { kind: "pattern", source: "//C:/x/**" } }, behavior: "deny" },
      { rule: { toolName: "Bash", specifier: { kind: "pattern", source: "//Users/x" } }, behavior: "deny" },
      { rule: { toolName: "Write", specifier: { kind: "pattern", source: "//Users/x/**" } }, behavior: "deny" },
    ]);
    expect(lines).toEqual([
      "The deny rule Read(//Users/x/**) may not hold where it was meant to: " + windowsFileRulePlacementNotice("//Users/x/**") + ".",
      "The deny rule Edit(C:/x/**) may not hold where it was meant to: " + windowsFileRulePlacementNotice("C:/x/**") + ".",
    ]);
  });
  test("off Windows nothing of this applies: `//` is the root `/` as before", () => {
    expect(matchFileRulesGrouped(one("//tmp/x/**"), "/tmp/x/a", { cwd: "/w", home: "/h", windows: false }, "denyAsk")).not.toBeNull();
  });
});

// On the Windows runner: the person's rules through the real evaluator, as the file tools ask it (Read and Edit calls, Grep's and Glob's per-file probe).
describe.skipIf(process.platform !== "win32")("on Windows, the person's Read rules through the evaluator: Read, Edit, Grep and Glob", () => {
  test("`~/notes/**`, `//<drive>/…/notes2/**` in three spellings, `~/notes3/*.txt` and `**/.env`: each ruled-out file refused by every tool, by its path in another case and with forward slashes; the open ones pass", async () => {
    const { mkdtempSync, mkdirSync, realpathSync: rp, rmSync: rm, writeFileSync: wf } = require("node:fs");
    const { tmpdir } = require("node:os");
    const ev = await import("./evaluator.ts");
    const { emptyRuleSet, sourceRule } = await import("./ruleset.ts");
    const home: string = rp.native(mkdtempSync(join(tmpdir(), "rules-win-")));
    try {
      for (const [rel, text] of [["notes\\diary.txt", "S"], ["notes2\\a.txt", "S"], ["notes2b\\a.txt", "S"], ["notes2c\\a.txt", "S"], ["notes3\\a.txt", "S"], ["notes3\\b.md", "O"], ["proj\\deep\\.env", "S"], ["open\\ok.txt", "O"]] as const) {
        mkdirSync(join(home, rel, ".."), { recursive: true });
        wf(join(home, rel), text);
      }
      const fwd = home.replace(/\\/g, "/");
      const rules = ["~/notes/**", `//${fwd}/notes2/**`, `//${home}\\notes2b\\**`, `//${fwd.replace(/^([A-Za-z]):/, (_m: string, d: string) => d.toLowerCase())}/notes2c/**`, "~/notes3/*.txt", "**/.env"];
      const ctx = {
        policy: { mode: "bypassPermissions", rules: { ...emptyRuleSet(), entries: rules.map((r) => sourceRule({ toolName: "Read", ruleContent: r }, "deny", "managed")) }, version: 1 },
        cwd: join(home, "proj"), sessionRoot: join(home, "proj"), home, trustedWorkspace: false, sessionBypassEnabled: true,
        hookStage: ev.NO_OPINION_HOOK_STAGE, promptStage: ev.NO_OPINION_PROMPT_STAGE, autoEngine: ev.NO_OPINION_AUTO_ENGINE, specialChecks: ev.REAL_SPECIAL_CHECKS, requiresInteraction: () => false,
      } as never;
      const spellings = (p: string) => [p, p.toUpperCase(), p.replace(/\\/g, "/")];
      const verdicts: string[] = [];
      for (const [rel, denied] of [["notes\\diary.txt", true], ["notes2\\a.txt", true], ["notes2b\\a.txt", true], ["notes2c\\a.txt", true], ["notes3\\a.txt", true], ["notes3\\b.md", false], ["proj\\deep\\.env", true], ["open\\ok.txt", false]] as const) {
        for (const p of spellings(join(home, rel))) {
          const read = (await ev.evaluate({ toolName: "Read", input: { file_path: p } }, ctx)).decision;
          const edit = (await ev.evaluate({ toolName: "Edit", input: { file_path: p, old_string: "S", new_string: "T" } }, ctx)).decision;
          const probe = ev.probeReadAccess(p, ctx);
          verdicts.push(`${rel}${p === join(home, rel) ? "" : p.includes("/") ? " (slashes)" : " (CASE)"}: Read=${read} Edit=${edit} Grep/Glob=${probe}`);
          expect([rel, p, read === "deny", edit === "deny", probe === "deny"]).toEqual([rel, p, denied, denied, denied]);
        }
      }
      console.log(`file-rules-windows [evaluator]: ${verdicts.join(" | ")}`);
    } finally { rm(home, { recursive: true, force: true }); }
  });
  test("a floor under a non-default home, a drive-less root deny, a `subst` drive onto a ruled-out folder, and a stream of a ruled-out file: each refused", async () => {
    const { mkdtempSync, mkdirSync, realpathSync: rp, rmSync: rm, writeFileSync: wf, existsSync } = require("node:fs");
    const { tmpdir } = require("node:os");
    const { spawnSync } = require("node:child_process");
    const ev = await import("./evaluator.ts");
    const { emptyRuleSet, sourceRule } = await import("./ruleset.ts");
    const { buildBaselineDenyRules } = await import("../engine.ts");
    const home: string = rp.native(mkdtempSync(join(tmpdir(), "rules-win2-")));
    const runtimeHome = join(home, ".moss");
    let drive: string | undefined;
    try {
      for (const rel of [".moss\\run\\x.json", "secrets\\a.txt", "notes\\diary.txt", "notes4\\a.txt", "open\\ok.txt"]) {
        mkdirSync(join(home, rel, ".."), { recursive: true });
        wf(join(home, rel), "S");
      }
      const driveless = `//${home.replace(/^[A-Za-z]:/, "").replace(/\\/g, "/")}/secrets/**`;
      const rules = [driveless, "~/notes/**", "~/notes4/a.txt"].map((r) => sourceRule({ toolName: "Read", ruleContent: r }, "deny", "managed"));
      const ctx = {
        policy: { mode: "bypassPermissions", rules: { ...emptyRuleSet(), entries: [...buildBaselineDenyRules(runtimeHome), ...rules] }, version: 1 },
        cwd: join(home, "open"), sessionRoot: join(home, "open"), home, trustedWorkspace: false, sessionBypassEnabled: true,
        hookStage: ev.NO_OPINION_HOOK_STAGE, promptStage: ev.NO_OPINION_PROMPT_STAGE, autoEngine: ev.NO_OPINION_AUTO_ENGINE, specialChecks: ev.REAL_SPECIAL_CHECKS, requiresInteraction: () => false,
      } as never;
      // A free drive letter, `subst` onto the ruled-out folder.
      for (const letter of "QRSTUVWXY") if (!existsSync(`${letter}:\\`)) { drive = letter; break; }
      const substOk = drive !== undefined && spawnSync("subst", [`${drive}:`, join(home, "notes")]).status === 0;
      const cases: [string, string][] = [
        ["floor under a non-default home", join(runtimeHome, "run", "x.json")],
        ["drive-less root deny", join(home, "secrets", "a.txt")],
        ["stream a.txt:s", `${join(home, "notes4", "a.txt")}:s`],
        ["stream a.txt::$DATA", `${join(home, "notes4", "a.txt")}::$DATA`],
        ...(substOk ? [["subst drive", `${drive}:\\diary.txt`] as [string, string]] : []),
      ];
      const said: string[] = [`subst made=${substOk}`];
      // Every case is run and said before the row fails: one run tells everything.
      const wrong: string[] = [];
      for (const [label, p] of cases) {
        const read = (await ev.evaluate({ toolName: "Read", input: { file_path: p } }, ctx)).decision;
        const probe = ev.probeReadAccess(p, ctx);
        said.push(`${label}: Read=${read} Grep/Glob=${probe}`);
        if (read !== "deny" || probe !== "deny") wrong.push(label);
      }
      // A runtime home whose name ends in a space (made through the `\\?\` form, which keeps it): its floor holds, when the runner can make such a folder.
      const spaced = join(home, "rt ");
      let spacedMade = false;
      try {
        mkdirSync(`\\\\?\\${spaced}\\run`, { recursive: true });
        wf(`\\\\?\\${spaced}\\run\\x.json`, "S");
        spacedMade = existsSync(`\\\\?\\${spaced}\\run\\x.json`);
      } catch { spacedMade = false; }
      if (spacedMade) {
        const spacedCtx = { ...(ctx as object), policy: { ...(ctx as { policy: object }).policy, rules: { ...emptyRuleSet(), entries: buildBaselineDenyRules(spaced) } } } as never;
        const r = (await ev.evaluate({ toolName: "Read", input: { file_path: join(spaced, "run", "x.json") } }, spacedCtx)).decision;
        said.push(`floor under a home ending in a space: Read=${r}`);
        if (r !== "deny") wrong.push("floor under a home ending in a space");
      } else said.push("a home ending in a space: not made on this runner");
      // A drive mapped back onto this computer (`net use` to its own administrative share): refused, when the runner can make the mapping.
      let netDrive: string | undefined;
      for (const letter of "PONMLK") if (!existsSync(`${letter}:\\`)) { netDrive = letter; break; }
      const adminShare = `\\\\localhost\\${home.slice(0, 1)}$`;
      const mapped = netDrive !== undefined && spawnSync("net", ["use", `${netDrive}:`, adminShare], { encoding: "utf8" }).status === 0;
      try {
        if (mapped) {
          const viaShare = `${netDrive}:${home.slice(2)}\\open\\ok.txt`;
          const r = (await ev.evaluate({ toolName: "Read", input: { file_path: viaShare } }, ctx)).decision;
          said.push(`a drive mapped to ${adminShare}: Read=${r}`);
          if (r !== "deny") wrong.push("a drive mapped to this computer's own share");
        } else said.push("a drive mapped to this computer's own share: not made on this runner");
      } finally { if (mapped) spawnSync("net", ["use", `${netDrive}:`, "/delete", "/y"]); }
      // A share of this computer's own disk (not an administrative one) mapped by its LAN address, by its name with a trailing dot, and by an alias (a hosts-file
      // name for that address). The last two need credentials: on a GitHub-hosted runner only, a throwaway local account with a random password this job never
      // prints; the account, the mappings, the shares and the hosts line are all removed at the end.
      const { hostname: hn, networkInterfaces: ni } = require("node:os");
      const { randomBytes } = require("node:crypto");
      const fsx = require("node:fs");
      const githubHosted = process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted";
      const lan = Object.values(ni() as Record<string, { address: string; family: string | number; internal: boolean }[]>).flat().find((a) => !a.internal && (a.family === "IPv4" || a.family === 4))?.address;
      const shareName = `mossprobe${process.pid}`, deadShare = `mossdead${process.pid}`;
      const user = `mossprobe${process.pid % 100000}`;
      // At most 14 characters: `net user` asks a question (and fails with no answer) for a longer one.
      const password = `Aa1!${randomBytes(8).toString("base64url").slice(0, 10)}`;
      const hostsPath = "C:\\Windows\\System32\\drivers\\etc\\hosts";
      const hostsBefore: string | undefined = existsSync(hostsPath) ? fsx.readFileSync(hostsPath, "utf8") : undefined;
      const letters: string[] = [];
      const freeLetter = (): string | undefined => { for (const l of "JIHGFEKLMNO") if (!existsSync(`${l}:\\`) && !letters.includes(l)) return l; return undefined; };
      const netUse = (host: string, share: string, creds: boolean): { letter?: string; why: string } => {
        const letter = freeLetter();
        if (letter === undefined) return { why: "no free letter" };
        const r = spawnSync("net", ["use", `${letter}:`, `\\\\${host}\\${share}`, ...(creds ? [password, `/user:${process.env.COMPUTERNAME ?? hn()}\\${user}`] : []), "/persistent:no"], { encoding: "utf8" });
        if (r.status !== 0) return { why: `${r.stderr ?? ""}${r.stdout ?? ""}`.split(password).join("<password>").replace(/\s+/g, " ").trim().slice(0, 120) };
        letters.push(letter);
        return { letter, why: "" };
      };
      let shared = false, deadShared = false, accountMade = false, aliasMade = false, loopbackLifted = false;
      try {
        if (!githubHosted) said.push("shares of this computer's disk: not on a GitHub-hosted runner, so no account, share or hosts line is made");
        else if (lan === undefined) said.push("shares of this computer's disk: no LAN address on this runner");
        else {
          shared = spawnSync("net", ["share", `${shareName}=${home}`, "/grant:Everyone,FULL"], { encoding: "utf8" }).status === 0;
          deadShared = spawnSync("net", ["share", `${deadShare}=${home}`, "/grant:Everyone,FULL"], { encoding: "utf8" }).status === 0;
          const account = spawnSync("net", ["user", user, password, "/add"], { encoding: "utf8", input: "N\r\n" });
          accountMade = account.status === 0;
          // Windows refuses a sign-in to this computer by any name but its own through the loopback (the loopback check): lifted on this runner only, put back
          // at the end.
          if (accountMade) loopbackLifted = spawnSync("reg", ["add", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Lsa", "/v", "DisableLoopbackCheck", "/t", "REG_DWORD", "/d", "1", "/f"], { encoding: "utf8" }).status === 0;
          // The account may read the shared folder (a share's own grant does not reach the files on disk); the folder is removed at the end.
          if (accountMade) spawnSync("icacls", [home, "/grant", `${user}:(OI)(CI)RX`, "/T", "/Q"], { encoding: "utf8" });
          if (!accountMade) said.push(`account not made (${`${account.stderr ?? ""}${account.stdout ?? ""}`.split(password).join("<password>").replace(/\s+/g, " ").trim().slice(0, 140)})`);
          try { fsx.appendFileSync(hostsPath, `\r\n${lan} moss-share-alias\r\n`); aliasMade = true; } catch { aliasMade = false; }
          said.push(`share made=${shared} account made=${accountMade} alias made=${aliasMade} loopback check lifted=${loopbackLifted}`);
          {
            // The local volume list the volume comparison reads: this computer's volumes, the system drive among them.
            resetLocalVolumeSerialsForTest();
            const t = Date.now();
            const set = localVolumeSerials();
            const inList = set.has(fsx.statSync(`${process.env.SystemDrive ?? "C:"}\\`).dev as number);
            said.push(`local volumes=${set.size} (${Date.now() - t} ms) the system drive among them=${inList}`);
            if (set.size === 0 || !inList) wrong.push("the local volume list");
          }
          // A mapping that goes dead (its share removed while it is still mapped): a check must not wait on it.
          const dead = deadShared ? netUse(lan, deadShare, false) : { why: "no share" };
          if (dead.letter !== undefined) spawnSync("net", ["share", deadShare, "/delete", "/y"]);
          for (const [label, host, creds] of [["its LAN address", lan, false], ["its name with a trailing dot", `${hn()}.`, true], ["an alias of it", "moss-share-alias", true]] as [string, string, boolean][]) {
            if (!shared || (creds && !accountMade) || (host === "moss-share-alias" && !aliasMade)) { said.push(`a share of this computer's disk by ${label}: not set up`); continue; }
            const m = netUse(host, shareName, creds);
            if (m.letter === undefined) { said.push(`a share of this computer's disk by ${label}: not mapped (${m.why})`); continue; }
            const file = `${m.letter}:\\open\\ok.txt`;
            resetLocalVolumeSerialsForTest();
            const t0 = Date.now();
            const rec = await ev.evaluate({ toolName: "Read", input: { file_path: file } }, ctx) as { decision: string; message?: unknown };
            const ms = Date.now() - t0;
            const asShare = /network or device path/.test(String(rec.message ?? ""));
            if (rec.decision !== "deny") wrong.push(`a share of this computer's disk by ${label}`);
            // Which check refused it: this computer's names and addresses, or the volume comparison alone (names and addresses withheld, the real share and
            // the real volume list read).
            let readable = true;
            try { fsx.statSync(file); } catch { readable = false; }
            let real: string | undefined;
            try { real = fsx.realpathSync.native(file); } catch { real = undefined; }
            let which: string;
            if (real !== undefined && real.startsWith("\\\\")) {
              const byNames = windowsShareIsLocal(real, undefined, { sameVolume: () => false });
              resetLocalVolumeSerialsForTest();
              const t1 = Date.now();
              const byVolume = windowsShareIsLocal(real, [], { ownAddresses: [] });
              which = `refused by ${byNames ? "the name and address list" : byVolume ? "the volume comparison" : "neither"}; the volume comparison alone=${byVolume} (${Date.now() - t1} ms, local volumes=${localVolumeSerials().size})`;
              if (!asShare) wrong.push(`a share of this computer's disk by ${label}: not refused as a share of this computer`);
              if (!byVolume) wrong.push(`a share of this computer's disk by ${label}: the volume comparison`);
            } else {
              which = readable ? "its real form not read" : "nothing in it readable by the account";
              if (readable) wrong.push(`a share of this computer's disk by ${label}: its real form not read`);
            }
            said.push(`a share of this computer's disk by ${label}: Read=${rec.decision} (${ms} ms, a dead mapping present=${dead.letter !== undefined}) refused as a share of this computer=${asShare}; ${which}`);
          }
        }
      } finally {
        for (const l of letters) spawnSync("net", ["use", `${l}:`, "/delete", "/y"]);
        if (shared) spawnSync("net", ["share", shareName, "/delete", "/y"]);
        if (deadShared) spawnSync("net", ["share", deadShare, "/delete", "/y"]);
        if (accountMade) spawnSync("net", ["user", user, "/delete"]);
        if (loopbackLifted) spawnSync("reg", ["delete", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Lsa", "/v", "DisableLoopbackCheck", "/f"]);
        if (hostsBefore !== undefined) { try { fsx.writeFileSync(hostsPath, hostsBefore); } catch { /* left as it was */ } }
      }
      const open = (await ev.evaluate({ toolName: "Read", input: { file_path: join(home, "open", "ok.txt") } }, ctx)).decision;
      said.push(`open file: Read=${open}`);
      if (open === "deny") wrong.push("the open file");
      console.log(`file-rules-windows [floors, drive-less, subst, streams]: ${said.join(" | ")}`);
      expect(wrong).toEqual([]);
      expect(substOk).toBe(true);
    } finally {
      if (drive !== undefined) spawnSync("subst", [`${drive}:`, "/d"]);
      rm(home, { recursive: true, force: true });
    }
  }, 180_000);
});
