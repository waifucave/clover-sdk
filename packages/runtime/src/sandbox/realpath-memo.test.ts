// The host-code check resolves every denied path's ends once per check, with a memo of `realpath`'s answers that lives for that one check
// (`RealpathMemo`, permissions/paths.ts). Rows: the same ends with and without the memo over a table of paths (one memo shared by the whole
// table); and a link changed between two checks is seen by the second (the memo never outlives its check). Temp folders only.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSymlinkEnds, type RealpathMemo } from "../permissions/paths.ts";
import { hostCodePathAllowed, installHostCodeProtection } from "./host-code-protection.ts";

function dir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

describe("the realpath memo of one host-code check", () => {
  test("the same ends with and without the memo, for existing, missing and linked paths", () => {
    const base = dir("realpath-memo-");
    mkdirSync(join(base, "real", "sub"), { recursive: true });
    writeFileSync(join(base, "real", "sub", "file"), "x");
    symlinkSync(join(base, "real"), join(base, "link"));
    symlinkSync(join(base, "link"), join(base, "link2"));
    symlinkSync(join(base, "nowhere"), join(base, "dangling"));
    symlinkSync("sub/file", join(base, "real", "rel"));
    const paths = [
      join(base, "real", "sub", "file"),
      join(base, "real", "sub", "missing"),
      join(base, "real", "missing", "deeper", "still"),
      join(base, "link", "sub", "file"),
      join(base, "link", "missing", "x"),
      join(base, "link2", "sub"),
      join(base, "link2", "gone", "a", "b"),
      join(base, "dangling"),
      join(base, "dangling", "x"),
      join(base, "real", "rel"),
      join(base, "missing-root", "x"),
      "/",
      base,
    ];
    const memo: RealpathMemo = new Map();
    // Each path twice with the shared memo (the second answer comes from it), once without.
    for (const p of [...paths, ...paths]) expect({ p, ends: resolveSymlinkEnds(p, memo) }).toEqual({ p, ends: resolveSymlinkEnds(p) });
    expect(memo.size).toBeGreaterThan(0);
    rmSync(base, { recursive: true, force: true });
  });

  test("a link changed between two checks is seen by the second check", () => {
    const base = dir("realpath-memo-check-");
    const denied = join(base, "denied");
    const benign = join(base, "benign");
    mkdirSync(denied);
    mkdirSync(benign);
    const link = join(base, "link");
    symlinkSync(benign, link);
    const lease = installHostCodeProtection({ revision: 0, denyReadPaths: [], denyWritePaths: [denied] });
    try {
      expect(hostCodePathAllowed(join(link, "f"), "write", undefined, base)).toBe(true);
      unlinkSync(link);
      symlinkSync(denied, link);
      expect(hostCodePathAllowed(join(link, "f"), "write", undefined, base)).toBe(false);
    } finally {
      lease.close();
    }
    try {
      // A missing denied path under a linked folder, the link re-pointed between checks.
      unlinkSync(link);
      symlinkSync(benign, link);
      const settings = { filesystem: { denyWrite: [join(link, "not-yet", "x")] } };
      expect(hostCodePathAllowed(join(benign, "not-yet", "x", "f"), "write", settings, base)).toBe(false);
      expect(hostCodePathAllowed(join(denied, "not-yet", "x", "f"), "write", settings, base)).toBe(true);
      unlinkSync(link);
      symlinkSync(denied, link);
      expect(hostCodePathAllowed(join(denied, "not-yet", "x", "f"), "write", settings, base)).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
