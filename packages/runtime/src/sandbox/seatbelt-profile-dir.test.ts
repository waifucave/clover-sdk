// The folder Seatbelt profile files are written to (`seatbeltProfileDir`) is checked before every use and made afresh when a check fails:
// a folder that is a link, one with another mode, or one that is gone is not used. (A folder owned by another user can't be made here without
// privileges; the owner check is the same `lstat` look as the others.) Temp folders only.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seatbeltProfileDir, setSeatbeltProfileDirForTest } from "./spawn.ts";

const made: string[] = [];
afterEach(() => {
  setSeatbeltProfileDirForTest(undefined);
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

function dir(prefix: string): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.push(d);
  return d;
}

function expectOwnFolder(p: string): void {
  const s = lstatSync(p);
  expect(s.isDirectory()).toBe(true);
  expect(s.isSymbolicLink()).toBe(false);
  expect(s.mode & 0o777).toBe(0o700);
  if (process.getuid !== undefined) expect(s.uid).toBe(process.getuid());
}

describe("the profile folder", () => {
  test("is made with a random name and mode 0700, and kept while it passes the checks", () => {
    setSeatbeltProfileDirForTest(undefined);
    const a = seatbeltProfileDir();
    made.push(a);
    expectOwnFolder(a);
    expect(a).toMatch(/sandbox-profiles-[A-Za-z0-9]{6}$/);
    expect(seatbeltProfileDir()).toBe(a);
  });

  test("a folder that is a link is not used", () => {
    const base = dir("profile-dir-link-");
    const target = join(base, "real");
    mkdirSync(target, { mode: 0o700 });
    chmodSync(target, 0o700);
    const link = join(base, "link");
    symlinkSync(target, link);
    setSeatbeltProfileDirForTest(link);
    const used = seatbeltProfileDir();
    made.push(used);
    expect(used).not.toBe(link);
    expect(used).not.toBe(target);
    expectOwnFolder(used);
  });

  test("a folder with another mode is not used", () => {
    const base = dir("profile-dir-mode-");
    const open = join(base, "open");
    mkdirSync(open);
    chmodSync(open, 0o755);
    setSeatbeltProfileDirForTest(open);
    const used = seatbeltProfileDir();
    made.push(used);
    expect(used).not.toBe(open);
    expectOwnFolder(used);
  });

  test("a fresh folder replaces a missing one", () => {
    const base = dir("profile-dir-gone-");
    const gone = join(base, "gone");
    setSeatbeltProfileDirForTest(gone);
    const used = seatbeltProfileDir();
    made.push(used);
    expect(used).not.toBe(gone);
    expectOwnFolder(used);
  });
});
