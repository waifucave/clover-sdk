// The climb and the comparison of places, by Windows' path rules on any system; then, on the machine itself (ci.yml's `windows-runtime-start` runs this file on
// Windows), a folder re-opened inside a denied one: it can be read and written, what lies beside it can't. Until 0.0.146 that never came back on Windows.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import { hostCodePathAllowed, readAllowBelow } from "./host-code-protection.ts";
import { comparedPlace, placeAndAbove } from "./place-compare.ts";
import type { SandboxSettings } from "./profile.ts";

describe("a place and what lies above it", () => {
  test("a drive's path ends at the drive, a network path at its share, and `/` is never waited for", () => {
    expect(placeAndAbove("C:\\Users\\x\\memory", win32)).toEqual(["C:\\Users\\x\\memory", "C:\\Users\\x", "C:\\Users"]);
    expect(placeAndAbove("C:/Users/x/", win32)).toEqual(["C:\\Users\\x", "C:\\Users"]);
    expect(placeAndAbove("\\\\server\\share\\a\\b", win32)).toEqual(["\\\\server\\share\\a\\b", "\\\\server\\share\\a"]);
    expect(placeAndAbove("C:\\", win32)).toEqual([]);
  });
  test("on a Mac and Linux as ever: up to the root, which is left out", () => {
    expect(placeAndAbove("/a/b/c/", posix)).toEqual(["/a/b/c", "/a/b", "/a"]);
    expect(placeAndAbove("/", posix)).toEqual([]);
    expect(placeAndAbove("a/b", posix)).toEqual(["a/b", "a"]);
  });
});

test("Windows' places are compared with one separator and no letter case; any other system's as they are", () => {
  expect(comparedPlace("C:\\Users\\X\\", "win32")).toBe("c:/users/x");
  expect(comparedPlace("\\\\Server\\Share\\a", "win32")).toBe("//server/share/a");
  expect(comparedPlace("C:\\", "win32")).toBe("c:");
  expect(comparedPlace("/Users/X/", "linux")).toBe("/Users/X/");
});

describe("a folder re-opened inside a denied one, on this machine", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "reopened-")));
  afterAll(() => rmSync(home, { recursive: true, force: true }));
  const memory = join(home, "projects", "shop", "memory"), work = join(home, "..", "work-of-nobody");
  mkdirSync(memory, { recursive: true });
  for (const f of [join(memory, "MEMORY.md"), join(home, "settings.json"), join(home, "projects", "other.md")]) writeFileSync(f, "x");
  const settings = { enabled: true, filesystem: { denyRead: [home], denyWrite: [home], allowRead: [memory], allowReadWithin: [home], allowWrite: [memory], allowWriteWithin: [home] } } as SandboxSettings;

  // A check that never comes back would hold this whole file, which no time limit of a row ends: asked first in a program of its own, which has one.
  const asked = spawnSync(process.execPath, ["-e", `const { hostCodePathAllowed } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dir, "host-code-protection.ts")).href)});
    for (const access of ["read", "write"]) hostCodePathAllowed(${JSON.stringify(join(memory, "MEMORY.md"))}, access, ${JSON.stringify(settings)}, ${JSON.stringify(work)});`], { timeout: 60_000, encoding: "utf8" });
  const comesBack = asked.status === 0;
  test("the check comes back at all", () => expect({ status: asked.status, stopped: asked.signal, said: asked.stderr.slice(0, 600) }).toEqual({ status: 0, stopped: null, said: "" }));

  test.if(comesBack)("it can be read and written: a file that is there, a new one, the folder itself", () => {
    for (const access of ["read", "write"] as const) for (const file of ["MEMORY.md", "new note.md"]) expect([access, file, hostCodePathAllowed(join(memory, file), access, settings, work)]).toEqual([access, file, true]);
    expect(hostCodePathAllowed(memory, "read", settings, work)).toBe(true);
  }, 10_000);

  test.if(comesBack)("what lies beside it stays closed, for reading and writing", () => {
    for (const access of ["read", "write"] as const) for (const file of [join(home, "settings.json"), join(home, "projects", "other.md"), join(home, "projects", "shop", "new.md")]) expect([access, file, hostCodePathAllowed(file, access, settings, work)]).toEqual([access, file, false]);
  }, 10_000);

  test("a denied folder holds what is in it without any re-opening too, and a place elsewhere is free", () => {
    const closed = { enabled: true, filesystem: { denyRead: [home], denyWrite: [home] } } as SandboxSettings;
    for (const access of ["read", "write"] as const) {
      expect([access, hostCodePathAllowed(join(home, "settings.json"), access, closed, work)]).toEqual([access, false]);
      expect([access, hostCodePathAllowed(`${home}-beside`, access, closed, work)]).toEqual([access, true]);
    }
  }, 10_000);

  test.if(comesBack)("a walk through the denied folder goes on to the re-opened one", () => {
    expect(readAllowBelow(home, settings, work)).toBe(true);
    expect(readAllowBelow(memory, settings, work)).toBe(false);
  }, 10_000);
});
