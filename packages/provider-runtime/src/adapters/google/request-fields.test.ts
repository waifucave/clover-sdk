// What a `generateContent` request carries, against Google's own reference.
import { describe, expect, test } from "bun:test";
import { buildRequestBody } from "./generate-content.ts";
import { testContext } from "../openai/testing.ts";

const ctx = testContext({ providerId: "google" });
const ask = (extra: object) => buildRequestBody({ model: "gemini-x", messages: [{ role: "user", content: "go" }], ...extra }, undefined, {}, ctx);

describe("a tool's parameters", () => {
  // `parameters` is Google's own `Schema` object (a subset of OpenAPI, with no `additionalProperties`, `const` or
  // `oneOf`); a JSON Schema goes in `parametersJsonSchema` (https://ai.google.dev/api/caching#FunctionDeclaration).
  test("are the tool's JSON Schema, whole, in `parametersJsonSchema`", () => {
    const inputSchema = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      additionalProperties: false,
      required: ["mode"],
      properties: { mode: { oneOf: [{ const: "a" }, { const: "b" }] }, tags: { type: "object", additionalProperties: { type: "string" } } },
    };
    const body = ask({ tools: [{ name: "Pick", description: "Picks.", inputSchema }] });
    expect(body["tools"]).toEqual([{ functionDeclarations: [{ name: "Pick", description: "Picks.", parametersJsonSchema: inputSchema }] }]);
  });
});
