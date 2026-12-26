import { expect, test } from "bun:test";
import { checkBody, checked } from "./history-check.test-support.ts";

const prompt = { type: "text", text: "read" };
const picture = { type: "image", source: { type: "base64", media_type: "image/png", data: "AQID" } } as const;
const document = { type: "document", source: { type: "base64", media_type: "application/pdf", data: "AQID" } };
const reference = { type: "tool_reference", tool_name: "Found" };
const tool = { name: "Found", input_schema: { type: "object" }, defer_loading: true };
const ask = (content: unknown[]) => ({ role: "user", content });
const batch = (content: unknown[], is_error = false) => ({
  tools: [tool],
  messages: [ask([prompt]), { role: "assistant", content: [{ type: "tool_use", id: "c", name: "Find", input: {} }] },
    ask([{ type: "tool_result", tool_use_id: "c", content, is_error }])],
});

test("Messages checks result combinations including failed searches and nested cache marks", () => {
  checkBody("messages", batch([picture, document, prompt]));
  checkBody("messages", batch([prompt], true));
  checkBody("messages", batch([reference]));
  for (const part of [picture, document, reference]) expect(() => checkBody("messages", batch([part], true))).toThrow(/failed result/);
  for (const part of [picture, document, prompt]) expect(() => checkBody("messages", batch([reference, part]))).toThrow();
  expect(() => checkBody("messages", { ...batch([reference]), tools: [] })).toThrow();
  expect(() => checkBody("messages", batch([{ ...prompt, cache_control: { type: "ephemeral" } }]))).toThrow(/uncacheable/);
});

test("thinking mode, tool choice, and prompt cache limits are checked together", () => {
  const request = { messages: [ask([prompt])], max_tokens: 2048, thinking: { type: "enabled", budget_tokens: 1024 } };
  checkBody("messages", request);
  for (const type of ["tool", "any"]) expect(() => checkBody("messages", { ...request, tool_choice: { type } })).toThrow(/forced tool/);
  expect(() => checkBody("messages", { ...request, max_tokens: 1024 })).toThrow(/budget/);
  const mark = { ...prompt, cache_control: { type: "ephemeral" } };
  checkBody("messages", { ...request, system: Array(4).fill(mark) });
  expect(() => checkBody("messages", { ...request, system: Array(5).fill(mark) })).toThrow(/count/);
  expect(() => checkBody("messages", { ...request, system: [mark, { ...mark, cache_control: { ttl: "1h" } }] })).toThrow(/lifetime/);
  expect(() => checkBody("messages", { ...request, system: [{ ...mark, text: "" }] })).toThrow(/uncacheable/);
});

test("request counts include earlier turns and nested results, including the many-image threshold", () => {
  const body = batch([picture]);
  const many = (n: number) => ({ ...body, messages: [ask(Array(n).fill(picture)), ...body.messages.slice(1)] });
  checkBody("messages", many(99), false, 200_000);
  expect(() => checkBody("messages", many(100), false, 200_000)).toThrow();
  checkBody("messages", many(599));
  expect(() => checkBody("messages", many(600))).toThrow();
  const png = Buffer.alloc(24);
  png.set([137, 80, 78, 71, 13, 10, 26, 10]);
  png.write("IHDR", 12);
  png.writeUInt32BE(3001, 16);
  png.writeUInt32BE(2000, 20);
  const large = { ...picture, source: { ...picture.source, data: png.toString("base64") } };
  checkBody("messages", batch([large]));
  const withLarge = batch([large, ...Array(20).fill(picture)]);
  expect(() => checkBody("messages", withLarge)).toThrow(/dimensions/);
  const input = (n: number) => ({ input: [{ type: "message", role: "user", content: Array(n).fill({ type: "input_image", image_url: "data:image/png;base64,AQID" }) }] });
  checkBody("responses", input(1500));
  expect(() => checkBody("responses", input(1501))).toThrow();
  expect(() => checkBody("azure", input(51))).toThrow();
  const google = { contents: [{ role: "user", parts: Array(3001).fill({ inlineData: { mimeType: "image/png", data: "AQID" } }) }] };
  checkBody("google", google);
  expect(() => checkBody("vertex", google)).toThrow();
});

test("Converse checks the whole user message, including documents and failed outputs", () => {
  const photo = { image: { format: "png", source: { bytes: "AQID" } } };
  const doc = { document: { format: "pdf", name: "example", source: { bytes: "AQID" } } };
  const validate = (...content: unknown[]) => checkBody("bedrock", { messages: [ask(content)] });
  validate({ text: "read" }, doc, photo);
  expect(() => validate(doc, photo)).toThrow(/accompanying/);
  expect(() => validate({ text: "read" }, ...Array(6).fill(doc))).toThrow(/media count/);
  expect(() => validate(...Array(21).fill(photo))).toThrow(/media count/);
  expect(() => checkBody("bedrock", { messages: [ask([{ text: "read" }]), { role: "assistant", content: [{ toolUse: { toolUseId: "c", name: "Read", input: {} } }] },
    ask([{ toolResult: { toolUseId: "c", status: "error", content: [photo] } }])] })).toThrow(/failed result/);
});

test("the Messages adapter keeps failed references out of a failed result and preserves the picture", async () => {
  const body = await checked("messages", {
    model: "claude-opus-5-5", tools: [{ name: "Find", description: "search", inputSchema: { type: "object" } },
      { name: "Found", description: "found", inputSchema: { type: "object" }, deferLoading: true }],
    messages: [{ role: "user", content: "find" }, { role: "assistant", content: [{ type: "tool_use", id: "c", name: "Find", input: {} }] },
      { role: "tool", content: [{ type: "tool_result", tool_use_id: "c", is_error: true, loadedTools: ["Found"], content: [
        { type: "tool_reference", tool_names: ["Found"] }, picture, { type: "text", text: "failed" },
      ] }] }],
  });
  const result = JSON.stringify(body);
  expect(result).toContain('"is_error":true');
  expect(result).toContain("AQID");
  expect(result).not.toContain('"type":"tool_reference"');
  expect(result).toContain("Tool references omitted");
});
