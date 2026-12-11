// Which write denies a Seatbelt profile holds (`writeDeniesThatDecide`): the ones where some rule allows a write. Paths only (no disk: none of
// them exists, so each is compared as written).
import { describe, expect, test } from "bun:test";
import { buildSeatbeltProfile, writeDeniesThatDecide } from "./profile.ts";

const T = "/nx/var/T";
const roots = ["/nx/home/u/Projects", "/nx/engine/scratch/alpha"];

describe("the write denies a profile holds", () => {
  test("a deny inside a write root is kept", () => {
    expect(writeDeniesThatDecide(["/nx/home/u/Projects/app/.git/hooks"], roots, T).kept).toEqual(["/nx/home/u/Projects/app/.git/hooks"]);
  });
  test("a deny at or above a write root is kept", () => {
    expect(writeDeniesThatDecide(["/nx/home/u/Projects", "/nx/home"], roots, T).kept).toEqual(["/nx/home/u/Projects", "/nx/home"]);
  });
  test("a deny outside every write root is left out, and pins nothing", () => {
    expect(writeDeniesThatDecide(["/nx/home/u/.zshrc", "/nx/home/u/Library/LaunchAgents"], roots, T)).toEqual({ kept: [], pins: [] });
  });
  test("a deny inside a root spelled with another case is kept", () => {
    expect(writeDeniesThatDecide(["/nx/home/u/projects/app/.envrc"], roots, T).kept).toEqual(["/nx/home/u/projects/app/.envrc"]);
  });
  test("a deny at, above or below /dev is kept", () => {
    expect(writeDeniesThatDecide(["/dev/nx/fd", "/dev"], roots, T).kept).toEqual(["/dev/nx/fd", "/dev"]);
  });
  test("the per-user temp folder: a deny on it, above it or on one of its entries is kept; one below an entry is left out and the entry pinned", () => {
    expect(writeDeniesThatDecide([T, "/nx/var", `${T}/entry`], roots, T).kept).toEqual([T, "/nx/var", `${T}/entry`]);
    expect(writeDeniesThatDecide([`${T}/entry/a/b`], roots, T)).toEqual({ kept: [], pins: [`${T}/entry`] });
  });
  test("a deny left out is not in the profile; a kept one and a pinned entry are", () => {
    const profile = buildSeatbeltProfile({ cwd: roots[1]!, writableRoots: [roots[0]!], denyWritePaths: ["/nx/home/u/.zshrc", "/nx/home/u/Projects/app/.husky", `${T}/entry/a`], darwinUserTempDir: T, allowNetwork: false });
    expect(profile).not.toContain("/nx/home/u/.zshrc");
    expect(profile).toContain('(subpath "/nx/home/u/Projects/app/.husky")');
    expect(profile).toContain(`(literal "${T}/entry")`);
    expect(profile).not.toContain(`${T}/entry/a"`);
  });
});
