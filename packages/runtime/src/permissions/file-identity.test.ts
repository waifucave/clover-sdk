// A file with several names to the permission evaluator: a literal deny rule and a protected FILE are matched by device and inode too, so a hard link under another name does not slip past either.
import { afterEach, describe, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PermissionMode } from "@waifucave/clover-agent-sdk";
import { evaluate, REAL_SPECIAL_CHECKS, NO_OPINION_HOOK_STAGE, NO_OPINION_PROMPT_STAGE, NO_OPINION_AUTO_ENGINE, type EvaluationContext, type PermissionCall } from "./evaluator.ts";
import { emptyRuleSet, rawToRuleValue, sourceRule } from "./ruleset.ts";
import { clearFileIdentityCache, firstSameFile, multiNamedIdentity } from "./file-identity.ts";

const dirs: string[] = [];
const world = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "clover-fid-")));
  dirs.push(d);
  const home = join(d, "home"), cwd = join(d, "work");
  mkdirSync(home); mkdirSync(cwd);
  clearFileIdentityCache();
  return { d, home, cwd };
};
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const ctxFor = (w: { home: string; cwd: string }, mode: PermissionMode, rules: string[] = []): EvaluationContext => ({
  policy: { mode, rules: { ...emptyRuleSet(), entries: rules.map((r) => sourceRule(rawToRuleValue(r), "deny", "user")) }, version: 1 },
  cwd: w.cwd, sessionRoot: w.cwd, home: w.home, trustedWorkspace: false, sessionBypassEnabled: mode === "bypassPermissions",
  hookStage: NO_OPINION_HOOK_STAGE, promptStage: NO_OPINION_PROMPT_STAGE, autoEngine: NO_OPINION_AUTO_ENGINE, specialChecks: REAL_SPECIAL_CHECKS, requiresInteraction: () => false,
});
const write = (file: string): PermissionCall => ({ toolName: "Write", input: { file_path: file, content: "x" }, toolUseId: "t" });
const bash = (command: string): PermissionCall => ({ toolName: "Bash", input: { command }, toolUseId: "t" });

describe("file identity helpers", () => {
  test("only a regular file with more than one name has an identity to compare; the same file under two names matches", () => {
    const w = world();
    writeFileSync(join(w.cwd, "a"), "1");
    expect(multiNamedIdentity(join(w.cwd, "a"))).toBeUndefined();
    linkSync(join(w.cwd, "a"), join(w.cwd, "b"));
    expect(multiNamedIdentity(join(w.cwd, "b"))).toBeDefined();
    expect(multiNamedIdentity(w.cwd)).toBeUndefined();
    writeFileSync(join(w.cwd, "other"), "2");
    expect(firstSameFile(join(w.cwd, "b"), [join(w.cwd, "other"), join(w.cwd, "gone"), join(w.cwd, "a")])).toBe(join(w.cwd, "a"));
    expect(firstSameFile(join(w.cwd, "b"), [join(w.cwd, "other")])).toBeUndefined();
  });
});

describe("a literal deny rule holds for another name of the file", () => {
  test("Edit(/secret) denies a Write to a hard link of it; a single-name file and a link to something else are not denied; the cache sees a file that appears later", async () => {
    const w = world();
    const secret = join(w.home, "secret.env"), hard = join(w.cwd, "hard.txt"), plain = join(w.cwd, "plain.txt");
    const rule = `Edit(/${secret})`;
    expect((await evaluate(write(hard), ctxFor(w, "bypassPermissions", [rule]))).decision).not.toBe("deny"); // nothing there yet
    writeFileSync(secret, "s"); writeFileSync(plain, "p");
    linkSync(secret, hard);
    const denied = await evaluate(write(hard), ctxFor(w, "bypassPermissions", [rule]));
    expect([denied.decision, denied.mechanism]).toEqual(["deny", "rule"]);
    expect((await evaluate(write(plain), ctxFor(w, "bypassPermissions", [rule]))).decision).not.toBe("deny");
    const viaSymlink = join(w.cwd, "sym");
    symlinkSync(hard, viaSymlink);
    expect((await evaluate(write(viaSymlink), ctxFor(w, "bypassPermissions", [rule]))).decision).toBe("deny");
  });

  test("a shell write to the hard link is denied too", async () => {
    const w = world();
    const secret = join(w.home, "secret.env"), hard = join(w.cwd, "hard.txt");
    writeFileSync(secret, "s"); linkSync(secret, hard);
    expect((await evaluate(bash(`echo x > ${hard}`), ctxFor(w, "bypassPermissions", [`Edit(/${secret})`]))).decision).toBe("deny");
  });
});

describe("a protected FILE holds for another name of it", () => {
  test("a hard link to the home's .zshrc is protected in acceptEdits; an ordinary file and a link to an ordinary file are not", async () => {
    const w = world();
    const rc = join(w.home, ".zshrc"), hard = join(w.cwd, "rc-copy"), plain = join(w.cwd, "notes.txt"), twin = join(w.cwd, "notes2.txt");
    writeFileSync(rc, "rc"); writeFileSync(plain, "n"); linkSync(plain, twin);
    const before = await evaluate(write(plain), ctxFor(w, "acceptEdits"));
    expect(before.decision).toBe("allow");
    linkSync(rc, hard);
    const after = await evaluate(write(hard), ctxFor(w, "acceptEdits"));
    expect(after.decision).not.toBe("allow");
    expect((await evaluate(write(twin), ctxFor(w, "acceptEdits"))).decision).toBe("allow");
    expect((await evaluate(bash(`echo x >> ${hard}`), ctxFor(w, "acceptEdits"))).decision).not.toBe("allow");
  });
});
