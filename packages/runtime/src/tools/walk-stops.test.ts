// A host's live mounts (`HostCodeProtection.walkStops`) are never entered by the runtime's walks: Glob and Grep's scan
// (tools/safe-glob-scan.ts) and the Linux pattern walk (sandbox/linux-bwrap.ts). A stalled link would hold the process.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentHostWalkStops, installHostCodeProtection, type HostCodeProtectionLease } from "../sandbox/host-code-protection.ts";
import { symlinkSync } from "node:fs";
import { expandPatternsChecked, perCommandExpander, realBwrapFs, type BwrapFs } from "../sandbox/linux-bwrap.ts";
import { sweepExpander } from "../sandbox/spawn.ts";
import { scanReadableFiles } from "./safe-glob-scan.ts";

let lease: HostCodeProtectionLease | undefined;
const dirs: string[] = [];
afterEach(() => { lease?.close(); lease = undefined; for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function tree() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "walk-stops-")));
  dirs.push(root);
  mkdirSync(join(root, "home", "Studio", ".git", "hooks"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "a.txt"), "a");
  writeFileSync(join(root, "home", "Studio", "b.txt"), "b");
  return root;
}

describe("walk stops", () => {
  test("Glob's scan leaves out everything under a stop, and finds nothing when rooted in one", async () => {
    const root = tree();
    expect((await scanReadableFiles("**/*.txt", root, true)).sort()).toEqual([join(root, "home", "Studio", "b.txt"), join(root, "src", "a.txt")]);
    lease = installHostCodeProtection({ revision: 1, denyReadPaths: [], denyWritePaths: [], walkStops: [join(root, "home", "Studio")] });
    expect(currentHostWalkStops().has(join(root, "home", "Studio"))).toBe(true);
    expect(await scanReadableFiles("**/*.txt", root, true)).toEqual([join(root, "src", "a.txt")]);
    expect(await scanReadableFiles("**/*.txt", join(root, "home", "Studio"), true)).toEqual([]);
    lease.close();
    lease = undefined;
    expect(currentHostWalkStops().size).toBe(0);
  });

  test("the pattern walk stops there too, and stays complete", () => {
    const root = tree();
    const hooks = /\/\.git\/hooks(\/.*)?$/;
    expect(expandPatternsChecked(root, [hooks], { fs: realBwrapFs }).found[0]).toEqual([join(root, "home", "Studio", ".git", "hooks")]);
    lease = installHostCodeProtection({ revision: 1, denyReadPaths: [], denyWritePaths: [], walkStops: [join(root, "home", "Studio")] });
    expect(expandPatternsChecked(root, [hooks], { fs: realBwrapFs })).toMatchObject({ found: [[]], complete: true });
  });

  test("a walk that would START in a stop, by its spelling or through a link, walks nothing and stays complete", () => {
    const root = tree();
    const hooks = /\/\.git\/hooks(\/.*)?$/;
    const stop = join(root, "home", "Studio");
    symlinkSync(stop, join(root, "via"));
    const stops = new Set([stop]);
    expect(expandPatternsChecked(stop, [hooks], { fs: realBwrapFs, stops })).toMatchObject({ found: [[]], complete: true, visited: 0 });
    expect(expandPatternsChecked(join(stop, ".git"), [hooks], { fs: realBwrapFs, stops })).toMatchObject({ found: [[]], complete: true, visited: 0 });
    expect(expandPatternsChecked(join(root, "via"), [hooks], { fs: realBwrapFs, stops })).toMatchObject({ found: [[]], complete: true, visited: 0 });
  });

  test("perCommandExpander reads the stops once per command, not per prefix", () => {
    const root = tree();
    let reads = 0;
    const fs: BwrapFs = { ...realBwrapFs, mountStops: () => (reads++, new Set([join(root, "home", "Studio")])) };
    const e = perCommandExpander({ fs });
    e(join(root, "src"), [/x/]);
    e(join(root, "home"), [/x/]);
    e(root, [/x/]);
    expect(reads).toBe(1);
  });

  test("the end-of-run sweep never enters a stop, nor starts from one: nothing there is found, read or opened", () => {
    const root = tree();
    const stop = join(root, "home", "Studio");
    const hooks = /\/\.git\/hooks(\/.*)?$/;
    const unswept: { root: string; why: string }[] = [];
    // Without the stop the sweep finds the hook folder there (it would treat it as the command's and move it).
    expect(sweepExpander([root], unswept, { stops: new Set() })(root, [hooks]).found[0]).toEqual([join(stop, ".git", "hooks")]);
    const swept = sweepExpander([root], unswept, { stops: new Set([stop]) });
    expect(swept(root, [hooks]).found[0]).toEqual([]);
    expect(sweepExpander([stop], unswept, { stops: new Set([stop]) })(stop, [hooks]).found[0]).toEqual([]);
    expect(sweepExpander([join(stop, ".git")], unswept, { stops: new Set([stop]) })(join(stop, ".git"), [hooks]).found[0]).toEqual([]);
    expect(unswept).toEqual([]);
  });

  test("a stop is a literal absolute path, validated as the other lists", () => {
    expect(() => installHostCodeProtection({ revision: 1, denyReadPaths: [], denyWritePaths: [], walkStops: ["relative/x"] })).toThrow();
  });
});
