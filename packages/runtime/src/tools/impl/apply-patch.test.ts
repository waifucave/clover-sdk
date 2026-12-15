// apply_patch (impl/apply-patch.ts): the rows are plain ones -- what is added, deleted, updated and moved, what is
// refused, and what a failure part way leaves. Real mkdtemp'd trees, removed per test.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSessionReadState, type SessionReadState } from "../read-state.ts";
import { buildAdvertisedSet, getRegisteredTool, type ToolExecutionContext } from "../registry.ts";
import { schedulingForCall } from "../concurrency.ts";
import { _setNoFollowWriteSeamForTests } from "../no-follow-write.ts";
import { ApplyPatchError, applyPatch, patchTouches, type PatchTouch } from "./apply-patch.ts";
import { parsePatch } from "../apply-patch-format.ts";

const dirs: string[] = [];
afterEach(() => {
  _setNoFollowWriteSeamForTests(undefined);
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function fixture(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "apply-patch-test-"));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

function makeCtx(cwd: string, opts: { strength?: "strong" | "medium" | "weak"; fence?: boolean; readState?: SessionReadState } = {}): ToolExecutionContext {
  return {
    cwd,
    home: "/home/test",
    sessionId: "test-session",
    readState: opts.readState ?? createSessionReadState({ cwd }),
    emitFrame: () => {},
    permissions: { probeReadAccess: () => "silent" },
    tempDir: "/unused",
    sandboxSettings: opts.fence === true ? { filesystem: { enforceWriteRootsInFileTools: true } } : {},
    ...(opts.strength !== undefined ? { editStrength: opts.strength } : { editStrength: "strong" as const }),
    session: { setCwd() {}, addBoundedRoot() {}, removeBoundedRoot() {}, setPermissionMode() {}, getBoundedRoots: () => [cwd], getPermissionMode: () => "default", getSessionRoot: () => "/work", setSessionRoot() {} },
  };
}

const wrap = (...lines: string[]) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");
const read = (dir: string, name: string) => readFileSync(join(dir, name), "utf8");

async function failure(promise: Promise<unknown>): Promise<ApplyPatchError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof ApplyPatchError) return err;
    throw err;
  }
  throw new Error("expected apply_patch to fail");
}

describe("apply_patch: the four operations", () => {
  test("add creates a file (and its folders)", async () => {
    const dir = fixture();
    const result = await applyPatch({ patch: wrap("*** Add File: new/dir/a.txt", "+one", "+two") }, makeCtx(dir));
    expect(read(dir, "new/dir/a.txt")).toBe("one\ntwo\n");
    expect(result.changed).toEqual([join(dir, "new/dir/a.txt")]);
    expect(result.files[0]).toMatchObject({ type: "add" });
  });

  test("delete removes a file", async () => {
    const dir = fixture({ "gone.txt": "bye\n" });
    const result = await applyPatch({ patch: wrap("*** Delete File: gone.txt") }, makeCtx(dir));
    expect(existsSync(join(dir, "gone.txt"))).toBe(false);
    expect(result.changed).toEqual([join(dir, "gone.txt")]);
    expect(result.files[0]).toMatchObject({ type: "delete" });
  });

  test("update changes the lines it names and nothing else", async () => {
    const dir = fixture({ "a.txt": "one\ntwo\nthree\n" });
    const result = await applyPatch({ patch: wrap("*** Update File: a.txt", " one", "-two", "+TWO", " three") }, makeCtx(dir));
    expect(read(dir, "a.txt")).toBe("one\nTWO\nthree\n");
    expect(result.files[0]!.diff.filter((d) => d.type !== "context").map((d) => `${d.type}:${d.content}`)).toEqual(["remove:two", "add:TWO"]);
  });

  test("update with a move writes the new path and removes the old one", async () => {
    const dir = fixture({ "old/a.txt": "x\ny\n" });
    const result = await applyPatch({ patch: wrap("*** Update File: old/a.txt", "*** Move to: new/b.txt", " x", "-y", "+Y") }, makeCtx(dir));
    expect(read(dir, "new/b.txt")).toBe("x\nY\n");
    expect(existsSync(join(dir, "old/a.txt"))).toBe(false);
    expect(result.changed).toEqual([join(dir, "new/b.txt")]);
    expect(result.files[0]).toMatchObject({ type: "move", movedFrom: join(dir, "old/a.txt") });
  });

  test("several files in one patch, listed in patch order", async () => {
    const dir = fixture({ "u.txt": "a\n", "d.txt": "z\n" });
    const result = await applyPatch({ patch: wrap("*** Add File: n.txt", "+new", "*** Update File: u.txt", "-a", "+b", "*** Delete File: d.txt") }, makeCtx(dir));
    expect(result.changed).toEqual([join(dir, "n.txt"), join(dir, "u.txt"), join(dir, "d.txt")]);
    expect([read(dir, "n.txt"), read(dir, "u.txt"), existsSync(join(dir, "d.txt"))]).toEqual(["new\n", "b\n", false]);
  });

  test("a CRLF file keeps its line endings", async () => {
    const dir = fixture({ "w.txt": "a\r\nb\r\nc\r\n" });
    await applyPatch({ patch: wrap("*** Update File: w.txt", " a", "-b", "+B", "+B2", " c") }, makeCtx(dir));
    expect(read(dir, "w.txt")).toBe("a\r\nB\r\nB2\r\nc\r\n");
  });

  test("a BOM and a missing final newline stay on disk; a CRLF file keeps its mix", async () => {
    const dir = fixture({ "bom.txt": "\uFEFFa\nb\n", "bare.txt": "a\nb", "mix.txt": "a\r\nb\nc" });
    await applyPatch({ patch: wrap("*** Update File: bom.txt", "-a", "+A", "*** Update File: bare.txt", "-a", "+A", " b", "*** Update File: mix.txt", "-a", "+A", " b", " c") }, makeCtx(dir));
    expect([read(dir, "bom.txt"), read(dir, "bare.txt"), read(dir, "mix.txt")]).toEqual(["\uFEFFA\nb\n", "A\nb", "A\r\nb\nc"]);
    expect(readFileSync(join(dir, "bom.txt")).subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
  });

  test("a file that is not UTF-8 is refused and left as it is", async () => {
    const dir = fixture();
    writeFileSync(join(dir, "latin.txt"), Buffer.from([0x61, 0xe9, 0x0a]));
    const err = await failure(applyPatch({ patch: wrap("*** Update File: latin.txt", "-a", "+b") }, makeCtx(dir)));
    expect(err.message).toContain("not valid UTF-8");
    expect(readFileSync(join(dir, "latin.txt"))).toEqual(Buffer.from([0x61, 0xe9, 0x0a]));
  });

  test("the patch from the contract note's page 2 (quotes and a backslash) lands as written", async () => {
    const dir = fixture({ "src/greet.js": 'const msg = "Hello";\n' });
    // The note's JSON, exactly as it shows it: the patch is escaped once, as JSON only.
    const call = JSON.parse(String.raw`{"code":"x","texts":{"patch":"*** Begin Patch\n*** Update File: src/greet.js\n@@\n-const msg = \"Hello\";\n+const msg = \"Say \\\"hi\\\"\\n\";\n*** End Patch\n"}}`) as { texts: { patch: string } };
    await applyPatch({ patch: call.texts.patch }, makeCtx(dir));
    expect(read(dir, "src/greet.js")).toBe('const msg = "Say \\"hi\\"\\n";\n');
  });
});

describe("apply_patch: checked before anything is written", () => {
  test("a hunk that does not match writes nothing and names the file and the hunk", async () => {
    const dir = fixture({ "ok.txt": "a\n", "bad.txt": "x\ny\n" });
    const err = await failure(applyPatch({ patch: wrap("*** Add File: first.txt", "+hi", "*** Update File: ok.txt", "-a", "+A", "*** Update File: bad.txt", " x", "-nope", "+z") }, makeCtx(dir)));
    expect(err.stage).toBe("check");
    expect(err.message).toContain(join(dir, "bad.txt"));
    expect(err.message).toContain("chunk 1");
    expect(err.message).toContain("Nothing was changed");
    expect(err.changed).toEqual([]);
    expect([existsSync(join(dir, "first.txt")), read(dir, "ok.txt"), read(dir, "bad.txt")]).toEqual([false, "a\n", "x\ny\n"]);
  });

  test("a missing delete target writes nothing", async () => {
    const dir = fixture({ "a.txt": "a\n" });
    const err = await failure(applyPatch({ patch: wrap("*** Update File: a.txt", "-a", "+b", "*** Delete File: missing.txt") }, makeCtx(dir)));
    expect(err.message).toContain("missing.txt");
    expect(read(dir, "a.txt")).toBe("a\n");
  });

  test("a missing update target writes nothing", async () => {
    const dir = fixture();
    const err = await failure(applyPatch({ patch: wrap("*** Add File: n.txt", "+x", "*** Update File: nope.txt", "-a", "+b") }, makeCtx(dir)));
    expect(err.message).toContain("nope.txt");
    expect(existsSync(join(dir, "n.txt"))).toBe(false);
  });

  test("two operations on one file write nothing, and a move's new path counts", async () => {
    const dir = fixture({ "a.txt": "a\n", "b.txt": "b\n" });
    const twice = await failure(applyPatch({ patch: wrap("*** Update File: a.txt", "-a", "+1", "*** Delete File: a.txt") }, makeCtx(dir)));
    expect(twice.message).toContain("two operations");
    expect(read(dir, "a.txt")).toBe("a\n");
    const intoOther = await failure(applyPatch({ patch: wrap("*** Update File: a.txt", "*** Move to: b.txt", "-a", "+1", "*** Update File: b.txt", "-b", "+2") }, makeCtx(dir)));
    expect(intoOther.message).toContain("two operations");
    expect([read(dir, "a.txt"), read(dir, "b.txt")]).toEqual(["a\n", "b\n"]);
  });

  test("a patch that is not in the format changes nothing", async () => {
    const dir = fixture({ "a.txt": "a\n" });
    const err = await failure(applyPatch({ patch: "*** Update File: a.txt\n-a\n+b" }, makeCtx(dir)));
    expect(err.stage).toBe("parse");
    expect(read(dir, "a.txt")).toBe("a\n");
  });

  test("a path outside the session's write roots is refused and nothing is written", async () => {
    const dir = fixture({ "in.txt": "a\n" });
    const outside = fixture();
    const err = await failure(applyPatch({ patch: wrap("*** Update File: in.txt", "-a", "+b", "*** Add File: " + join(outside, "x.txt"), "+x") }, makeCtx(dir, { fence: true })));
    expect(err.stage).toBe("check");
    expect(err.message).toContain("outside this session's write roots");
    expect([read(dir, "in.txt"), existsSync(join(outside, "x.txt"))]).toEqual(["a\n", false]);
  });

  test("the host's door sees every touched path, a move as both, and a refusal writes nothing", async () => {
    const dir = fixture({ "a.txt": "a\n", "m.txt": "m\n" });
    const seen: PatchTouch[] = [];
    const patch = wrap("*** Add File: n.txt", "+n", "*** Update File: a.txt", "-a", "+b", "*** Update File: m.txt", "*** Move to: moved.txt", " m", "*** Delete File: gone.txt");
    const err = await failure(applyPatch({ patch }, makeCtx(dir), { authorize: (touches) => { seen.push(...touches); throw new Error("Denied by a rule on a.txt."); } }));
    expect(err.stage).toBe("refused");
    expect(err.message).toContain("Denied by a rule on a.txt.");
    expect(seen.map((t) => `${t.as}:${t.role}:${t.path.slice(dir.length + 1)}`)).toEqual(["Write:add:n.txt", "Edit:update:a.txt", "Edit:move-from:m.txt", "Write:move-to:moved.txt", "Edit:delete:gone.txt"]);
    expect([existsSync(join(dir, "n.txt")), read(dir, "a.txt")]).toEqual([false, "a\n"]);
  });

  test("patchTouches trims a path's blanks like Write and Edit do", () => {
    const touches = patchTouches(parsePatch(wrap("*** Add File:   a.txt  ", "+x")), "/w");
    expect(touches[0]!.path).toBe("/w/a.txt");
  });
});

describe("apply_patch: the hunks are the proof, as in Codex", () => {
  test("a weak model updates, deletes and moves a file it never read", async () => {
    const dir = fixture({ "a.txt": "a\n", "d.txt": "d\n", "m.txt": "m\n" });
    await applyPatch({ patch: wrap("*** Update File: a.txt", "-a", "+b", "*** Delete File: d.txt", "*** Update File: m.txt", "*** Move to: n.txt", "-m", "+n") }, makeCtx(dir, { strength: "weak" }));
    expect([read(dir, "a.txt"), existsSync(join(dir, "d.txt")), existsSync(join(dir, "m.txt")), read(dir, "n.txt")]).toEqual(["b\n", false, false, "n\n"]);
  });

  test("adding a file that exists replaces it, as Codex does, read or not", async () => {
    const dir = fixture({ "a.txt": "old\n" });
    await applyPatch({ patch: wrap("*** Add File: a.txt", "+new") }, makeCtx(dir, { strength: "weak" }));
    expect(read(dir, "a.txt")).toBe("new\n");
  });

  test("a hunk whose context no longer matches writes nothing and names the hunk", async () => {
    const dir = fixture({ "a.txt": "a\n", "b.txt": "b\n" });
    const err = await failure(applyPatch({ patch: wrap("*** Add File: c.txt", "+c", "*** Update File: b.txt", "-gone", "+x") }, makeCtx(dir, { strength: "weak" })));
    expect(err.message).toContain("does not apply");
    expect(err.message).toMatch(/chunk 1 of "[^"]*b\.txt"/);
    expect(err.message).toContain("Nothing was changed");
    expect([read(dir, "b.txt"), existsSync(join(dir, "c.txt"))]).toEqual(["b\n", false]);
  });

  test("an update records what the model now knows of the file", async () => {
    const dir = fixture({ "a.txt": "a\n" });
    const ctx = makeCtx(dir);
    await applyPatch({ patch: wrap("*** Update File: a.txt", "-a", "+b") }, ctx);
    expect(ctx.readState.lookup(join(dir, "a.txt"))?.content).toBe("b\n");
  });
});

describe("apply_patch: a failure part way", () => {
  test("the first file stays changed and the error names it and the one that failed", async () => {
    const dir = fixture();
    _setNoFollowWriteSeamForTests((stage, plan) => {
      if (stage === "beforeOpen" && plan.base === "b.txt") throw new Error("no space left on device");
    });
    const err = await failure(applyPatch({ patch: wrap("*** Add File: a.txt", "+a", "*** Add File: b.txt", "+b", "*** Add File: c.txt", "+c") }, makeCtx(dir)));
    expect(err.stage).toBe("write");
    expect(err.message).toContain(`"${join(dir, "a.txt")}"`);
    expect(err.message).toContain(`"${join(dir, "b.txt")}" failed`);
    expect(err.message).toContain("no space left on device");
    expect(err.message).toContain(`Not attempted: "${join(dir, "c.txt")}"`);
    expect(err.changed).toEqual([join(dir, "a.txt")]);
    expect(err.failed).toBe(join(dir, "b.txt"));
    expect(err.files).toHaveLength(1);
    expect([read(dir, "a.txt"), existsSync(join(dir, "b.txt")), existsSync(join(dir, "c.txt"))]).toEqual(["a\n", false, false]);
  });

  test("a file that changed after the check is not written over", async () => {
    const dir = fixture({ "a.txt": "a\n", "b.txt": "b\n" });
    let opens = 0; // the check reads b.txt once; the write is its second open
    _setNoFollowWriteSeamForTests((stage, plan) => {
      if (stage === "beforeOpen" && plan.base === "b.txt" && ++opens === 2) writeFileSync(join(dir, "b.txt"), "someone else\n");
    });
    const err = await failure(applyPatch({ patch: wrap("*** Update File: a.txt", "-a", "+A", "*** Update File: b.txt", "-b", "+B") }, makeCtx(dir)));
    expect(err.message).toContain("changed after the patch was checked");
    expect([read(dir, "a.txt"), read(dir, "b.txt")]).toEqual(["A\n", "someone else\n"]);
  });
});

describe("apply_patch: the registered tool", () => {
  test("its executor answers with the changed paths as JSON, and a refusal as an error", async () => {
    const dir = fixture({ "a.txt": "a\n" });
    const executor = getRegisteredTool("apply_patch")?.executor;
    if (executor === undefined) throw new Error("apply_patch executor not registered");
    // The engine's door judges each path; here every path is allowed.
    const judged = (): ToolExecutionContext => ({ ...makeCtx(dir), exec: { authorizeTouches: async () => undefined } as unknown as NonNullable<ToolExecutionContext["exec"]> });
    const ok = await executor.execute({ patch: wrap("*** Update File: a.txt", "-a", "+b") }, judged());
    expect(ok.isError).toBeUndefined();
    expect(JSON.parse(ok.output).changed).toEqual([join(dir, "a.txt")]);
    const bad = await executor.execute({ patch: wrap("*** Update File: a.txt", "-zzz", "+b") }, judged());
    expect(bad.isError).toBe(true);
    expect(bad.output).toContain("Nothing was changed");
    expect((await executor.execute({ nope: 1 }, makeCtx(dir))).isError).toBe(true);
  });

  test("with no door to judge its paths, a patch is refused and nothing is changed", async () => {
    const dir = fixture({ "a.txt": "a\n" });
    const executor = getRegisteredTool("apply_patch")!.executor!;
    const refused = await executor.execute({ patch: wrap("*** Update File: a.txt", "-a", "+b") }, makeCtx(dir));
    expect(refused.isError).toBe(true);
    expect(refused.output).toContain("nothing was changed");
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("a\n");
  });

  test("it is not offered at the top level unless the host's tools list names it", () => {
    expect(buildAdvertisedSet({ mode: "default" }).map((d) => d.canonicalName)).not.toContain("apply_patch");
    expect(buildAdvertisedSet({ mode: "default", tools: ["apply_patch"] }).map((d) => d.canonicalName)).toContain("apply_patch");
  });

  test("it runs alone in its round, like Write and Edit", () => {
    expect(schedulingForCall("apply_patch", { patch: "" })).toEqual({ kind: "serial" });
    expect(schedulingForCall("Write", {})).toEqual({ kind: "serial" });
  });
});
