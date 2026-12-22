import { describe, expect, test } from "bun:test";
import { withToolWords } from "./tool-words.ts";

const spec = {
  name: "Bash", description: "a very long text",
  inputSchema: { type: "object", additionalProperties: false, properties: { command: { type: "string", description: "long" }, timeout: { type: "number", description: "long" }, cwd: { type: "string", description: "long" } }, required: ["command"] },
};

describe("a built-in tool in the host's own words", () => {
  test("the description is replaced, and only the inputs it names and the required ones are shown", () => {
    expect(withToolWords<{ name: string; description: string; inputSchema: Record<string, unknown> }>(spec, { description: "Runs a command.", properties: { timeout: "Milliseconds" } })).toEqual({
      name: "Bash", description: "Runs a command.",
      inputSchema: { type: "object", additionalProperties: false, properties: { command: { type: "string", description: "long" }, timeout: { type: "number", description: "Milliseconds" } }, required: ["command"] },
    });
  });
  test("with no inputs named, only the description changes, and the tool's own schema is never written to", () => {
    const out = withToolWords(spec, { description: "Runs a command." });
    expect(out.inputSchema).toBe(spec.inputSchema);
    withToolWords(spec, { description: "x", properties: { command: "y" } });
    expect(spec.inputSchema.properties.command.description).toBe("long");
  });
});
