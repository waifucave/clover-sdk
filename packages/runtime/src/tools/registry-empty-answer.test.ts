// A tool that answers with nothing at all: the model reads that there was no output; an `exec` script gets the empty text.
import { afterEach, expect, test } from "bun:test";
import { buildRegistryToolExecutor, getRegisteredTool, replaceExecutor, type RegistryToolExecutorDeps, type ToolResultPayload } from "./registry.ts";
import "./impl/index.ts";

const original = getRegisteredTool("Read")!.executor!;
afterEach(() => replaceExecutor("Read", original));

const deps = { sessionId: "s", home: "/tmp/h", getCwd: () => "/tmp", probeReadAccess: () => "silent", emitFrame: () => {}, getTempDir: () => "/tmp" } as unknown as RegistryToolExecutorDeps;
const answerTo = (payload: ToolResultPayload) => {
  replaceExecutor("Read", { execute: async () => payload });
  return buildRegistryToolExecutor(deps).execute({ id: "c1", name: "Read", input: { file_path: "/tmp/x" } });
};

test("an empty answer reads as no output, and stays empty for a script", async () => {
  expect(await answerTo({ output: "" })).toEqual({ output: "(no output)", structured: "" });
  expect(await answerTo({ output: "", isError: true })).toEqual({ output: "(no output)", isError: true, structured: "" });
});

test("an answer with text, or with an image and no text, is left as it is", async () => {
  expect(await answerTo({ output: "text" })).toEqual({ output: "text" });
  const blocks = [{ type: "text" as const, text: "x" }];
  expect(await answerTo({ output: "", blocks })).toEqual({ output: "", blocks });
});
