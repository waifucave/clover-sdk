import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { dependsOnWorkingFolder } from "./working-folder.ts";

const absolute = join(tmpdir(), "a.txt");

describe("dependsOnWorkingFolder", () => {
  const rows: Array<[string, unknown, boolean]> = [
    ["Bash", { command: "ls" }, true],
    ["Bash", { command: "ls", workdir: "sub" }, true],
    ["Bash", { command: "ls", workdir: absolute }, false],
    ["Monitor", { command: "tail -f log" }, true],
    ["Monitor", { ws: { url: "wss://example.test" } }, false],
    ["Read", { file_path: "a.txt" }, true],
    ["Edit", { file_path: absolute }, false],
    ["NotebookEdit", { notebook_path: "a.ipynb" }, true],
    ["Grep", { pattern: "x" }, true],
    ["Glob", { pattern: "*", path: absolute }, false],
    ["apply_patch", { patch: "*** Begin Patch\n*** Add File: a.txt\n+x\n*** End Patch" }, true],
    ["apply_patch", { patch: `*** Begin Patch\n*** Add File: ${absolute}\n+x\n*** End Patch` }, false],
    ["Agent", { prompt: "look" }, true],
    ["WebFetch", { url: "https://example.test" }, false],
  ];
  for (const [name, input, expected] of rows) test(`${name} ${JSON.stringify(input).slice(0, 60)}: ${expected}`, () => expect(dependsOnWorkingFolder(name, input)).toBe(expected));
});
