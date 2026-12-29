// applyPatchOps over an in-memory file system: the same algorithm the local rows exercise, with no disk.
import { describe, expect, test } from "bun:test";
import { ApplyPatchError, applyPatchOps, parsePatchOrRefuse, type PatchIo, type PatchTouch } from "./apply-patch-run.ts";

function memoryIo(files: Record<string, string>, opts: { failWriteTo?: string } = {}): { io: PatchIo; files: Map<string, string>; log: string[] } {
  const map = new Map(Object.entries(files));
  const log: string[] = [];
  const io: PatchIo = {
    async inspect(path) {
      return { real: path, exists: map.has(path), kind: "file" };
    },
    async read(path) {
      const text = map.get(path);
      if (text === undefined) throw new Error(`"${path}" does not exist`);
      return { text, mtimeMs: 1 };
    },
    async write(path, content, expected) {
      if (path === opts.failWriteTo) throw new Error("disk full");
      if (map.get(path) !== expected) throw new Error(`"${path}" changed after the patch was checked; it was not written`);
      map.set(path, content);
      log.push(`write ${path}`);
      return { mtimeMs: 2 };
    },
    async remove(path, expected) {
      if (map.get(path) !== expected) throw new Error(`"${path}" changed after the patch was checked; it was not removed`);
      map.delete(path);
      log.push(`remove ${path}`);
    },
  };
  return { io, files: map, log };
}

const wrap = (...lines: string[]) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");
const run = (patch: string, io: PatchIo, extra: { authorize?: (t: readonly PatchTouch[]) => void } = {}) => applyPatchOps(parsePatchOrRefuse(patch), io, { cwd: "/w", ...extra });

async function failure(promise: Promise<unknown>): Promise<ApplyPatchError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof ApplyPatchError) return err;
    throw err;
  }
  throw new Error("expected a failure");
}

describe("applyPatchOps over an in-memory file system", () => {
  test("add, update, move and delete, in patch order, with the changed paths", async () => {
    const m = memoryIo({ "/w/u.txt": "a\n", "/w/m.txt": "x\ny\n", "/w/d.txt": "z\n" });
    const result = await run(wrap("*** Add File: n.txt", "+new", "*** Update File: u.txt", "-a", "+b", "*** Update File: m.txt", "*** Move to: sub/m2.txt", " x", "-y", "+Y", "*** Delete File: d.txt"), m.io);
    expect(result.changed).toEqual(["/w/n.txt", "/w/u.txt", "/w/sub/m2.txt", "/w/d.txt"]);
    expect([...m.files.entries()].sort()).toEqual([["/w/n.txt", "new\n"], ["/w/sub/m2.txt", "x\nY\n"], ["/w/u.txt", "b\n"]]);
    expect(m.log).toEqual(["write /w/n.txt", "write /w/u.txt", "write /w/sub/m2.txt", "remove /w/m.txt", "remove /w/d.txt"]);
  });

  test("a hunk that does not match writes nothing and names the file and the hunk", async () => {
    const m = memoryIo({ "/w/ok.txt": "a\n", "/w/bad.txt": "x\n" });
    const err = await failure(run(wrap("*** Update File: ok.txt", "-a", "+A", "*** Update File: bad.txt", "-nope", "+z"), m.io));
    expect(err.stage).toBe("check");
    expect(err.message).toContain('chunk 1 of "/w/bad.txt"');
    expect(err.message).toContain("Nothing was changed");
    expect(m.log).toEqual([]);
  });

  test("two operations on one file, a missing target and a refused door write nothing", async () => {
    const m = memoryIo({ "/w/a.txt": "a\n" });
    expect((await failure(run(wrap("*** Update File: a.txt", "-a", "+1", "*** Delete File: a.txt"), m.io))).message).toContain("two operations");
    expect((await failure(run(wrap("*** Delete File: gone.txt"), m.io))).message).toContain("does not exist");
    const refused = await failure(run(wrap("*** Delete File: a.txt"), m.io, { authorize: () => { throw new Error("Denied."); } }));
    expect(refused.stage).toBe("refused");
    expect(m.log).toEqual([]);
  });

  test("a failure on the second file leaves the first changed and names both", async () => {
    const m = memoryIo({}, { failWriteTo: "/w/b.txt" });
    const err = await failure(run(wrap("*** Add File: a.txt", "+a", "*** Add File: b.txt", "+b", "*** Add File: c.txt", "+c"), m.io));
    expect(err.stage).toBe("write");
    expect(err.message).toContain('Already changed: "/w/a.txt"');
    expect(err.message).toContain('"/w/b.txt" failed (disk full)');
    expect(err.message).toContain('Not attempted: "/w/c.txt"');
    expect(err.changed).toEqual(["/w/a.txt"]);
    expect(m.files.get("/w/a.txt")).toBe("a\n");
  });

  test("a file that changed after the check is not written over", async () => {
    const m = memoryIo({ "/w/a.txt": "a\n" });
    const real = m.io.read;
    m.io.read = async (p, f) => {
      const r = await real(p, f);
      m.files.set(p, "someone else\n"); // changes right after the check read it
      return r;
    };
    const err = await failure(run(wrap("*** Update File: a.txt", "-a", "+b"), m.io));
    expect(err.message).toContain("changed after the patch was checked");
    expect(m.files.get("/w/a.txt")).toBe("someone else\n");
  });

  test("CRLF, a byte-order mark and a missing final newline survive an update", async () => {
    const m = memoryIo({ "/w/crlf.txt": "a\r\nb\r\n", "/w/bom.txt": "﻿a\nb\n", "/w/bare.txt": "a\nb" });
    await run(wrap("*** Update File: crlf.txt", "-a", "+A", "+A2", " b", "*** Update File: bom.txt", "-a", "+A", "*** Update File: bare.txt", "-a", "+A", " b"), m.io);
    expect([m.files.get("/w/crlf.txt"), m.files.get("/w/bom.txt"), m.files.get("/w/bare.txt")]).toEqual(["A\r\nA2\r\nb\r\n", "﻿A\nb\n", "A\nb"]);
  });
});

describe("apply_patch: a move that changes only the name's letter case", () => {
  /** A place that folds case: one file per lower-cased name, kept under the name it was last given. */
  function foldingIo(files: Record<string, string>, withRename: boolean) {
    const map = new Map(Object.entries(files).map(([k, v]) => [k.toLowerCase(), { name: k, text: v }]));
    const log: string[] = [];
    const io: PatchIo = {
      same: (a, b) => a.toLowerCase() === b.toLowerCase(),
      async inspect(path) {
        return { real: map.get(path.toLowerCase())?.name ?? path, exists: map.has(path.toLowerCase()), kind: "file" };
      },
      async read(path) {
        const f = map.get(path.toLowerCase());
        if (f === undefined) throw new Error(`"${path}" does not exist`);
        return { text: f.text, mtimeMs: 1 };
      },
      async write(path, content, expected) {
        const f = map.get(path.toLowerCase());
        if (f?.text !== expected) throw new Error(`"${path}" changed`);
        map.set(path.toLowerCase(), { name: f?.name ?? path, text: content });
        log.push(`write ${path}`);
        return { mtimeMs: 2 };
      },
      async remove(path) {
        map.delete(path.toLowerCase());
        log.push(`remove ${path}`);
      },
      ...(withRename
        ? {
            async renameCase(from: string, to: string) {
              const f = map.get(from.toLowerCase())!;
              map.set(to.toLowerCase(), { name: to, text: f.text });
              log.push(`rename ${from} ${to}`);
            },
          }
        : {}),
    };
    return { io, map, log };
  }

  test("on a place that folds case, the file keeps its text, takes the patch and gets the new name; nothing is removed", async () => {
    const f = foldingIo({ "/w/Readme.md": "a\n" }, true);
    await run(wrap("*** Update File: Readme.md", "*** Move to: README.md", "@@", "-a", "+b"), f.io);
    expect(f.map.get("/w/readme.md")).toEqual({ name: "/w/README.md", text: "b\n" });
    expect(f.log).toEqual(["write /w/Readme.md", "rename /w/Readme.md /w/README.md"]);
  });

  test("a failed case rename reports the edit already saved under the old name", async () => {
    const f = foldingIo({ "/w/Readme.md": "a\n" }, true);
    f.io.renameCase = async () => { throw new Error("file busy"); };
    const err = await failure(run(wrap("*** Update File: Readme.md", "*** Move to: README.md", "@@", "-a", "+b"), f.io));
    expect(f.map.get("/w/readme.md")).toEqual({ name: "/w/Readme.md", text: "b\n" });
    expect(err.changed).toEqual(["/w/Readme.md"]);
    expect(err.files).toMatchObject([{ path: "/w/Readme.md", type: "update" }]);
    expect(err.message).toContain('Already changed: "/w/Readme.md"');
    expect(err.failed).toBe("/w/README.md");
  });

  test("where the files cannot be renamed, the move is refused and nothing is written", async () => {
    const f = foldingIo({ "/w/Readme.md": "a\n" }, false);
    const err = await failure(run(wrap("*** Update File: Readme.md", "*** Move to: README.md", "@@", "-a", "+b"), f.io));
    expect(err.message).toContain("itself");
    expect(f.log).toEqual([]);
  });
});
