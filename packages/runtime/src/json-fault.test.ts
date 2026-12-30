import { expect, test } from "bun:test";
import { jsonFault } from "./json-fault.ts";

test("a JSON fault names the kind of mistake and nothing of the file", () => {
  const faultOf = (text: string): string => {
    try {
      JSON.parse(text);
    } catch (err) {
      return jsonFault(err);
    }
    throw new Error("it parsed");
  };
  for (const text of ['{"token": tok_live_1234567890}', '{"token": "tok_live_1234567890', "{'token': 'tok_live_1234567890'}", "tok_live_1234567890=1"]) {
    expect(faultOf(text)).toStartWith("JSON Parse error: ");
    expect(faultOf(text)).not.toContain("tok_");
  }
  expect(jsonFault(new SyntaxError("Unexpected token 't', ...\"token\": tok_live_12\"... is not valid JSON"))).toBe("Unexpected token");
});
