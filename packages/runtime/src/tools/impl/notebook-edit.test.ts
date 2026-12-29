// notebook-edit.ts tests (Phase 3, Lane B / task-5). Real mkdtemp'd fixture trees, no real usernames,
// cleaned up per-test (try/finally). readState is populated DIRECTLY via the SessionReadState seam
// (never through a Read executor -- lane independence from Lane A).
import { describe, test, expect } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSessionReadState, type SessionReadState } from "../read-state.ts";
import type { ReadAccessProbe } from "../../permissions/evaluator.ts";
import { getRegisteredTool, type ToolExecutionContext } from "../registry.ts";
import "./notebook-edit.ts";

function fixtureDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "winter-nbedit-test-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function makeCtx(cwd: string, opts?: { readState?: SessionReadState; probe?: ReadAccessProbe }): ToolExecutionContext {
  return {
    cwd,
    home: "/home/test",
    sessionId: "test-session",
    readState: opts?.readState ?? createSessionReadState({ cwd: process.cwd() }),
    emitFrame: () => {},
    permissions: { probeReadAccess: () => opts?.probe ?? "silent" },
    tempDir: "/unused",
    sandboxSettings: {},
    session: { setCwd() {}, addBoundedRoot() {}, removeBoundedRoot() {}, setPermissionMode() {}, getBoundedRoots: () => [], getPermissionMode: () => "default", getSessionRoot: () => "/work", setSessionRoot() {} },
  };
}

function notebookEditExecutor() {
  const tool = getRegisteredTool("NotebookEdit");
  if (!tool?.executor) throw new Error("NotebookEdit executor not registered");
  return tool.executor;
}

function readFully(state: SessionReadState, filePath: string): void {
  state.recordRead(filePath, { complete: true, mtimeMs: statSync(filePath).mtimeMs });
}

interface FixtureCell {
  id: string;
  cell_type: "code" | "markdown";
  source: string;
}

function buildNotebook(cells: FixtureCell[]): Record<string, unknown> {
  return {
    cells: cells.map((c) => ({
      id: c.id,
      cell_type: c.cell_type,
      metadata: {},
      source: c.source,
      ...(c.cell_type === "code" ? { execution_count: null, outputs: [] } : {}),
    })),
    metadata: { kernelspec: { name: "python3", language: "python", display_name: "Python 3" } },
    nbformat: 4,
    nbformat_minor: 5,
  };
}

function writeNotebook(dir: string, name: string, cells: FixtureCell[]): string {
  const filePath = join(dir, name);
  writeFileSync(filePath, JSON.stringify(buildNotebook(cells)));
  return filePath;
}

function readNotebook(filePath: string): { cells: Array<Record<string, unknown>>; [k: string]: unknown } {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

describe("NotebookEdit -- input validation", () => {
  test("leaves a notebook with invalid UTF-8 in another cell intact", async () => {
    const { dir, cleanup } = fixtureDir();
    try {
      const file = join(dir, "notes.ipynb");
      const original = Buffer.from(JSON.stringify(buildNotebook([
        { id: "one", cell_type: "markdown", source: "café" },
        { id: "two", cell_type: "code", source: "old" },
      ])), "latin1");
      writeFileSync(file, original);
      const ctx = makeCtx(dir);
      readFully(ctx.readState, file);
      const result = await notebookEditExecutor().execute({ notebook_path: file, cell_id: "two", new_source: "new" }, ctx);
      expect(readFileSync(file).equals(original)).toBe(true);
      expect(result.isError).toBe(true);
      expect(result.output).toContain("UTF-8");
    } finally {
      cleanup();
    }
  });

  test("rejects a non-object input", async () => {
    const { dir, cleanup } = fixtureDir();
    try {
      const result = await notebookEditExecutor().execute("nope", makeCtx(dir));
      expect(result.isError).toBe(true);
    } finally {
      cleanup();
    }
  });

  test("rejects an invalid cell_type", async () => {
    const { dir, cleanup } = fixtureDir();
    try {
      const result = await notebookEditExecutor().execute({ notebook_path: "nb.ipynb", new_source: "x", cell_type: "prose" }, makeCtx(dir));
      expect(result.isError).toBe(true);
    } finally {
      cleanup();
    }
  });

  test("rejects an invalid edit_mode", async () => {
    const { dir, cleanup } = fixtureDir();
    try {
      const result = await notebookEditExecutor().execute({ notebook_path: "nb.ipynb", new_source: "x", edit_mode: "append" }, makeCtx(dir));
      expect(result.isError).toBe(true);
    } finally {
      cleanup();
    }
  });

  test("insert without cell_type errors", async () => {
    const { dir, cleanup } = fixtureDir();
    try {
      const filePath = writeNotebook(dir, "nb.ipynb", [{ id: "a", cell_type: "code", source: "1" }]);
      const state = createSessionReadState({ cwd: process.cwd() });
      readFully(state, filePath);
      const result = await notebookEditExecutor().execute({ notebook_path: "nb.ipynb", new_source: "x", edit_mode: "insert" }, makeCtx(dir, { readState: state }));
      expect(result.isError).toBe(true);
      expect(result.output).toContain("cell_type");
    } finally {
      cleanup();
    }
  });

  test("replace without cell_id errors", async () => {
    const { dir, cleanup } = fixtureDir();
    try {
      const filePath = writeNotebook(dir, "nb.ipynb", [{ id: "a", cell_type: "code", source: "1" }]);
      const state = createSessionReadState({ cwd: process.cwd() });
      readFully(state, filePath);
      const result = await notebookEditExecutor().execute({ notebook_path: "nb.ipynb", new_source: "x" }, makeCtx(dir, { readState: state }));
      expect(result.isError).toBe(true);
      expect(result.output).toContain("cell_id");
    } finally {
      cleanup();
    }
  });

  test("delete without cell_id errors", async () => {
    const { dir, cleanup } = fixtureDir();
    try {
      const filePath = writeNotebook(dir, "nb.ipynb", [{ id: "a", cell_type: "code", source: "1" }]);
      const state = createSessionReadState({ cwd: process.cwd() });
      readFully(state, filePath);
      const result = await notebookEditExecutor().execute({ notebook_path: "nb.ipynb", new_source: "x", edit_mode: "delete" }, makeCtx(dir, { readState: state }));
      expect(result.isError).toBe(true);
      expect(result.output).toContain("cell_id");
    } finally {
      cleanup();
    }
  });

  test("errors when the notebook does not exist", async () => {
    const { dir, cleanup } = fixtureDir();
    try {
      const result = await notebookEditExecutor().execute({ notebook_path: "missing.ipynb", new_source: "x", cell_id: "a" }, makeCtx(dir));
      expect(result.isError).toBe(true);
      expect(result.output).toContain("does not exist");
    } finally {
      cleanup();
    }
  });

  test("errors when the notebook path is a directory", async () => {
    const { dir, cleanup } = fixtureDir();
    try {
      mkdirSync(join(dir, "adir"));
      const result = await notebookEditExecutor().execute({ notebook_path: "adir", new_source: "x", cell_id: "a" }, makeCtx(dir));
      expect(result.isError).toBe(true);
    } finally {
      cleanup();
    }
  });

  test("errors on malformed JSON", async () => {
    const { dir, cleanup } = fixtureDir();
    try {
      const filePath = join(dir, "nb.ipynb");
      writeFileSync(filePath, "{not json");
      const state = createSessionReadState({ cwd: process.cwd() });
      readFully(state, filePath);
      const result = await notebookEditExecutor().execute({ notebook_path: "nb.ipynb", new_source: "x", cell_id: "a" }, makeCtx(dir, { readState: state }));
      expect(result.isError).toBe(true);
      expect(result.output).toContain("not valid JSON");
    } finally {
      cleanup();
    }
  });

  test("errors when 'cells' is missing", async () => {
    const { dir, cleanup } = fixtureDir();
    try {
      const filePath = join(dir, "nb.ipynb");
      writeFileSync(filePath, JSON.stringify({ metadata: {}, nbformat: 4, nbformat_minor: 5 }));
      const state = createSessionReadState({ cwd: process.cwd() });
      readFully(state, filePath);
      const result = await notebookEditExecutor().execute({ notebook_path: "nb.ipynb", new_source: "x", cell_id: "a" }, makeCtx(dir, { readState: state }));
      expect(result.isError).toBe(true);
      expect(result.output).toContain("cells");
    } finally {
      cleanup();
    }
  });
});

describe("NotebookEdit -- the read-before-edit ladder gates the target", () => {
  test("strict + never read -> denied, file left untouched", async () => {
    const { dir, cleanup } = fixtureDir();
    try {
      const filePath = writeNotebook(dir, "nb.ipynb", [{ id: "a", cell_type: "code", source: "1" }]);
      const before = readFileSync(filePath, "utf8");
      const result = await notebookEditExecutor().execute({ notebook_path: "nb.ipynb", new_source: "2", cell_id: "a" }, makeCtx(dir));
      expect(result.isError).toBe(true);
      expect(readFileSync(filePath, "utf8")).toBe(before);
    } finally {
      cleanup();
    }
  });

  test("a complete, fresh read allows the edit", async () => {
    const { dir, cleanup } = fixtureDir();
    try {
      const filePath = writeNotebook(dir, "nb.ipynb", [{ id: "a", cell_type: "code", source: "1" }]);
      const state = createSessionReadState({ cwd: process.cwd() });
      readFully(state, filePath);
      const result = await notebookEditExecutor().execute({ notebook_path: "nb.ipynb", new_source: "2", cell_id: "a" }, makeCtx(dir, { readState: state }));
      expect(result.isError).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  // Fix round 10, item B: claude trims a path argument before resolving it -- see
  // write.test.ts's identical fixture. A model-supplied `notebook_path` with surrounding whitespace
  // edits the TRIMMED path.
  test("fix round 10, item B: a notebook_path with surrounding whitespace is trimmed before resolution", async () => {
    const { dir, cleanup } = fixtureDir();
    try {
      const filePath = writeNotebook(dir, "nb.ipynb", [{ id: "a", cell_type: "code", source: "1" }]);
      const state = createSessionReadState({ cwd: process.cwd() });
      readFully(state, filePath);
      const result = await notebookEditExecutor().execute({ notebook_path: "  nb.ipynb  ", new_source: "2", cell_id: "a" }, makeCtx(dir, { readState: state }));
      expect(result.isError).toBeUndefined();
      const saved = JSON.parse(readFileSync(filePath, "utf8")) as { cells: Array<{ source: string }> };
      expect(saved.cells[0]?.source).toBe("2");
    } finally {
      cleanup();
    }
  });

  test("relaxed + never read + silent probe is NOT enough on its own to test here (profile isn't plumbed in) -- default strict still denies", async () => {
    const { dir, cleanup } = fixtureDir();
    try {
      const filePath = writeNotebook(dir, "nb.ipynb", [{ id: "a", cell_type: "code", source: "1" }]);
      const result = await notebookEditExecutor().execute({ notebook_path: "nb.ipynb", new_source: "2", cell_id: "a" }, makeCtx(dir, { probe: "silent" }));
      expect(result.isError).toBe(true);
    } finally {
      cleanup();
    }
  });

  test("a drifted notebook is ALWAYS denied, even with a silent probe -- no drift rescue for notebooks", async () => {
    const { dir, cleanup } = fixtureDir();
    try {
      const filePath = writeNotebook(dir, "nb.ipynb", [{ id: "a", cell_type: "code", source: "1" }]);
      const state = createSessionReadState({ cwd: process.cwd() });
      readFully(state, filePath);
      utimesSync(filePath, new Date(Date.now() + 10_000), new Date(Date.now() + 10_000));
      const result = await notebookEditExecutor().execute({ notebook_path: "nb.ipynb", new_source: "2", cell_id: "a" }, makeCtx(dir, { readState: state, probe: "silent" }));
      expect(result.isError).toBe(true);
    } finally {
      cleanup();
    }
  });
});

describe("NotebookEdit -- replace", () => {
  test("replaces the target cell's source, preserving its cell_type", async () => {
    const { dir, cleanup } = fixtureDir();
    try {
      const filePath = writeNotebook(dir, "nb.ipynb", [
        { id: "a", cell_type: "code", source: "print(1)" },
        { id: "b", cell_type: "markdown", source: "# hi" },
      ]);
      const state = createSessionReadState({ cwd: process.cwd() });
      readFully(state, filePath);
      const result = await notebookEditExecutor().execute({ notebook_path: "nb.ipynb", new_source: "print(2)", cell_id: "a" }, makeCtx(dir, { readState: state }));
      expect(result.isError).toBeUndefined();
      const nb = readNotebook(filePath);
      expect(nb.cells[0]!["source"]).toBe("print(2)");
      expect(nb.cells[0]!["cell_type"]).toBe("code");
      expect(nb.cells.length).toBe(2);
      const parsed = JSON.parse(result.output);
      expect(parsed.oldSource).toBe("print(1)");
      expect(parsed.newSource).toBe("print(2)");
      expect(parsed.cellId).toBe("a");
      expect(parsed.editMode).toBe("replace");
      expect(parsed.language).toBe("python");
    } finally {
      cleanup();
    }
  });

  test("replace can also change the cell_type when cell_type is provided", async () => {
    const { dir, cleanup } = fixtureDir();
    try {
      const filePath = writeNotebook(dir, "nb.ipynb", [{ id: "a", cell_type: "code", source: "print(1)" }]);
      const state = createSessionReadState({ cwd: process.cwd() });
      readFully(state, filePath);
      const result = await notebookEditExecutor().execute(
        { notebook_path: "nb.ipynb", new_source: "# now prose", cell_id: "a", cell_type: "markdown" },
        makeCtx(dir, { readState: state }),
      );
      expect(result.isError).toBeUndefined();
      const nb = readNotebook(filePath);
      expect(nb.cells[0]!["cell_type"]).toBe("markdown");
    } finally {
      cleanup();
    }
  });

  test("changing cell_type from code to markdown strips execution_count/outputs", async () => {
    const { dir, cleanup } = fixtureDir();
    try {
      const filePath = writeNotebook(dir, "nb.ipynb", [{ id: "a", cell_type: "code", source: "print(1)" }]);
      const state = createSessionReadState({ cwd: process.cwd() });
      readFully(state, filePath);
      await notebookEditExecutor().execute({ notebook_path: "nb.ipynb", new_source: "# prose", cell_id: "a", cell_type: "markdown" }, makeCtx(dir, { readState: state }));
      const nb = readNotebook(filePath);
      expect(nb.cells[0]!["execution_count"]).toBeUndefined();
      expect(nb.cells[0]!["outputs"]).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  test("changing cell_type from markdown to code adds execution_count/outputs", async () => {
    const { dir, cleanup } = fixtureDir();
    try {
      const filePath = writeNotebook(dir, "nb.ipynb", [{ id: "a", cell_type: "markdown", source: "# hi" }]);
      const state = createSessionReadState({ cwd: process.cwd() });
      readFully(state, filePath);
      await notebookEditExecutor().execute({ notebook_path: "nb.ipynb", new_source: "print(1)", cell_id: "a", cell_type: "code" }, makeCtx(dir, { readState: state }));
      const nb = readNotebook(filePath);
      expect(nb.cells[0]!["execution_count"]).toBeNull();
      expect(nb.cells[0]!["outputs"]).toEqual([]);
    } finally {
      cleanup();
    }
  });

  test("replace with an unknown cell_id errors and leaves the file untouched", async () => {
    const { dir, cleanup } = fixtureDir();
    try {
      const filePath = writeNotebook(dir, "nb.ipynb", [{ id: "a", cell_type: "code", source: "print(1)" }]);
      const before = readFileSync(filePath, "utf8");
      const state = createSessionReadState({ cwd: process.cwd() });
      readFully(state, filePath);
      const result = await notebookEditExecutor().execute({ notebook_path: "nb.ipynb", new_source: "x", cell_id: "nope" }, makeCtx(dir, { readState: state }));
      expect(result.isError).toBe(true);
      expect(readFileSync(filePath, "utf8")).toBe(before);
    } finally {
      cleanup();
    }
  });

  test("nbformat/nbformat_minor/top-level metadata are preserved verbatim", async () => {
    const { dir, cleanup } = fixtureDir();
    try {
      const filePath = writeNotebook(dir, "nb.ipynb", [{ id: "a", cell_type: "code", source: "1" }]);
      const state = createSessionReadState({ cwd: process.cwd() });
      readFully(state, filePath);
      await notebookEditExecutor().execute({ notebook_path: "nb.ipynb", new_source: "2", cell_id: "a" }, makeCtx(dir, { readState: state }));
      const nb = readNotebook(filePath);
      expect(nb["nbformat"]).toBe(4);
      expect(nb["nbformat_minor"]).toBe(5);
      expect((nb["metadata"] as Record<string, unknown>)["kernelspec"]).toEqual({ name: "python3", language: "python", display_name: "Python 3" });
    } finally {
      cleanup();
    }
  });
});

describe("NotebookEdit -- delete", () => {
  test("removes the targeted cell and reports its prior source", async () => {
    const { dir, cleanup } = fixtureDir();
    try {
      const filePath = writeNotebook(dir, "nb.ipynb", [
        { id: "a", cell_type: "code", source: "keep" },
        { id: "b", cell_type: "code", source: "drop me" },
      ]);
      const state = createSessionReadState({ cwd: process.cwd() });
      readFully(state, filePath);
      const result = await notebookEditExecutor().execute({ notebook_path: "nb.ipynb", new_source: "", cell_id: "b", edit_mode: "delete" }, makeCtx(dir, { readState: state }));
      expect(result.isError).toBeUndefined();
      const nb = readNotebook(filePath);
      expect(nb.cells.length).toBe(1);
      expect(nb.cells[0]!["id"]).toBe("a");
      const parsed = JSON.parse(result.output);
      expect(parsed.oldSource).toBe("drop me");
      expect(parsed.newSource).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  test("delete with an unknown cell_id errors", async () => {
    const { dir, cleanup } = fixtureDir();
    try {
      const filePath = writeNotebook(dir, "nb.ipynb", [{ id: "a", cell_type: "code", source: "1" }]);
      const state = createSessionReadState({ cwd: process.cwd() });
      readFully(state, filePath);
      const result = await notebookEditExecutor().execute({ notebook_path: "nb.ipynb", new_source: "", cell_id: "nope", edit_mode: "delete" }, makeCtx(dir, { readState: state }));
      expect(result.isError).toBe(true);
    } finally {
      cleanup();
    }
  });
});

describe("NotebookEdit -- insert", () => {
  test("inserts after cell_id, giving the new cell a fresh id", async () => {
    const { dir, cleanup } = fixtureDir();
    try {
      const filePath = writeNotebook(dir, "nb.ipynb", [
        { id: "a", cell_type: "code", source: "first" },
        { id: "b", cell_type: "code", source: "third" },
      ]);
      const state = createSessionReadState({ cwd: process.cwd() });
      readFully(state, filePath);
      const result = await notebookEditExecutor().execute(
        { notebook_path: "nb.ipynb", new_source: "second", cell_id: "a", cell_type: "code", edit_mode: "insert" },
        makeCtx(dir, { readState: state }),
      );
      expect(result.isError).toBeUndefined();
      const nb = readNotebook(filePath);
      expect(nb.cells.length).toBe(3);
      expect(nb.cells.map((c) => c["source"])).toEqual(["first", "second", "third"]);
      const insertedId = nb.cells[1]!["id"];
      expect(typeof insertedId).toBe("string");
      expect(insertedId).not.toBe("a");
      expect(insertedId).not.toBe("b");
      expect(nb.cells[1]!["execution_count"]).toBeNull();
      expect(nb.cells[1]!["outputs"]).toEqual([]);
      const parsed = JSON.parse(result.output);
      expect(parsed.cellId).toBe(insertedId);
      expect(parsed.editMode).toBe("insert");
      expect(parsed.oldSource).toBeUndefined();
      expect(parsed.newSource).toBe("second");
    } finally {
      cleanup();
    }
  });

  test("inserts at the start when cell_id is omitted", async () => {
    const { dir, cleanup } = fixtureDir();
    try {
      const filePath = writeNotebook(dir, "nb.ipynb", [{ id: "a", cell_type: "code", source: "was-first" }]);
      const state = createSessionReadState({ cwd: process.cwd() });
      readFully(state, filePath);
      const result = await notebookEditExecutor().execute(
        { notebook_path: "nb.ipynb", new_source: "now-first", cell_type: "markdown", edit_mode: "insert" },
        makeCtx(dir, { readState: state }),
      );
      expect(result.isError).toBeUndefined();
      const nb = readNotebook(filePath);
      expect(nb.cells.map((c) => c["source"])).toEqual(["now-first", "was-first"]);
      expect(nb.cells[0]!["cell_type"]).toBe("markdown");
      expect(nb.cells[0]!["execution_count"]).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  test("insert with an unknown cell_id (to insert after) errors", async () => {
    const { dir, cleanup } = fixtureDir();
    try {
      const filePath = writeNotebook(dir, "nb.ipynb", [{ id: "a", cell_type: "code", source: "1" }]);
      const state = createSessionReadState({ cwd: process.cwd() });
      readFully(state, filePath);
      const result = await notebookEditExecutor().execute(
        { notebook_path: "nb.ipynb", new_source: "x", cell_id: "nope", cell_type: "code", edit_mode: "insert" },
        makeCtx(dir, { readState: state }),
      );
      expect(result.isError).toBe(true);
    } finally {
      cleanup();
    }
  });
});

describe("NotebookEdit -- post-edit read state", () => {
  test("carries a prior complete read forward as complete at the new mtime", async () => {
    const { dir, cleanup } = fixtureDir();
    try {
      const filePath = writeNotebook(dir, "nb.ipynb", [{ id: "a", cell_type: "code", source: "1" }]);
      const state = createSessionReadState({ cwd: process.cwd() });
      readFully(state, filePath);
      await notebookEditExecutor().execute({ notebook_path: "nb.ipynb", new_source: "2", cell_id: "a" }, makeCtx(dir, { readState: state }));
      const record = state.lookup(filePath);
      expect(record?.complete).toBe(true);
      expect(record?.mtimeMs).toBe(statSync(filePath).mtimeMs);
    } finally {
      cleanup();
    }
  });

  test("consecutive edits on the same notebook stay eligible without an intervening Read", async () => {
    const { dir, cleanup } = fixtureDir();
    try {
      const filePath = writeNotebook(dir, "nb.ipynb", [{ id: "a", cell_type: "code", source: "1" }]);
      const state = createSessionReadState({ cwd: process.cwd() });
      readFully(state, filePath);
      const first = await notebookEditExecutor().execute({ notebook_path: "nb.ipynb", new_source: "2", cell_id: "a" }, makeCtx(dir, { readState: state, probe: "deny" }));
      expect(first.isError).toBeUndefined();
      const second = await notebookEditExecutor().execute({ notebook_path: "nb.ipynb", new_source: "3", cell_id: "a" }, makeCtx(dir, { readState: state, probe: "deny" }));
      expect(second.isError).toBeUndefined();
      expect(readNotebook(filePath).cells[0]!["source"]).toBe("3");
    } finally {
      cleanup();
    }
  });
});

describe("NotebookEdit -- a cell id the notebook does not hold", () => {
  test("the error lists the ids the notebook does hold", async () => {
    const { dir, cleanup } = fixtureDir();
    try {
      const file = join(dir, "ids.ipynb");
      writeFileSync(file, JSON.stringify(buildNotebook([{ id: "intro", cell_type: "markdown", source: "# t" }, { id: "load", cell_type: "code", source: "x = 1" }])));
      const ctx = makeCtx(dir);
      readFully(ctx.readState, file);
      const result = await notebookEditExecutor().execute({ notebook_path: file, cell_id: "cell-1", new_source: "x = 2" }, ctx);
      expect(result.isError).toBe(true);
      expect(result.output).toBe(`Error: no cell with id "cell-1" in "${file}". Its cell ids: intro, load.`);
    } finally {
      cleanup();
    }
  });

  test("a notebook whose cells have no ids says so and names Edit", async () => {
    const { dir, cleanup } = fixtureDir();
    try {
      const file = join(dir, "older.ipynb");
      const before = JSON.stringify({ cells: [{ cell_type: "code", metadata: {}, source: ["a = 1"], outputs: [], execution_count: 1 }, { cell_type: "markdown", metadata: {}, source: "note" }], metadata: {}, nbformat: 4, nbformat_minor: 2 });
      writeFileSync(file, before);
      const ctx = makeCtx(dir);
      readFully(ctx.readState, file);
      for (const edit_mode of ["replace", "delete", "insert"] as const) {
        const result = await notebookEditExecutor().execute({ notebook_path: file, cell_id: "cell-1", new_source: "a = 2", edit_mode, cell_type: "code" }, ctx);
        expect(result.isError).toBe(true);
        expect(result.output).toBe(`Error: no cell with id "cell-1" in "${file}": its 2 cells have no ids (it was saved in a notebook format older than 4.5), so NotebookEdit cannot name one. Change the cell's text in the notebook's JSON with Edit.`);
      }
      expect(readFileSync(file, "utf8")).toBe(before);
    } finally {
      cleanup();
    }
  });
});

describe("NotebookEdit -- JSON that is not a notebook", () => {
  test.each([
    ["null", 'is not a valid notebook (missing a "cells" array)'],
    ['{"cells":[null,{"cell_type":"code","id":"a","source":"x"}],"nbformat":4}', "is not a valid notebook (cell 1 is not an object)"],
  ])("%s is refused in plain words and left as it is", async (text, reason) => {
    const { dir, cleanup } = fixtureDir();
    try {
      const file = join(dir, "odd.ipynb");
      writeFileSync(file, text);
      const ctx = makeCtx(dir);
      readFully(ctx.readState, file);
      const result = await notebookEditExecutor().execute({ notebook_path: file, cell_id: "a", new_source: "y" }, ctx);
      expect(result.isError).toBe(true);
      expect(result.output).toBe(`Error: "${file}" ${reason}`);
      expect(readFileSync(file, "utf8")).toBe(text);
    } finally {
      cleanup();
    }
  });
});
