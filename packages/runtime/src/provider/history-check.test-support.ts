// An independent reader of the JSON at the transport, never an input to a serializer.
// Scope and sources: docs/request-histories.md. No response or credentials leave this process.
import { strict as assert } from "node:assert";
import {
  createAnthropicMessagesAdapter, createBedrockConverseAdapter, createChatCompletionsAdapter, createGoogleGenerateContentAdapter,
  createLocalEngineAdapter, createResponsesAdapter, createVertexGeminiAdapter, createAzureOpenAIAdapter, createCodexOauthAdapter,
  runWithProviderTransport, type ProviderAdapter, type TurnRequest, type ProviderContext,
} from "@waifucave/clover-provider-runtime";
import { testContext } from "@waifucave/clover-provider-runtime/testing";
import { parseImageDimensions } from "../tools/image-prep.ts";

const options = { descriptors: () => undefined };
export const wires = {
  messages: createAnthropicMessagesAdapter(),
  responses: createResponsesAdapter(options),
  chat: createChatCompletionsAdapter(options),
  google: createGoogleGenerateContentAdapter(),
  vertex: createVertexGeminiAdapter(),
  bedrock: createBedrockConverseAdapter(options),
  azure: createAzureOpenAIAdapter(options),
  local: createLocalEngineAdapter(options),
  codex: createCodexOauthAdapter(options),
  xai: createResponsesAdapter(options),
} satisfies Record<string, ProviderAdapter>;
export type Wire = keyof typeof wires;
export const wireNames = Object.keys(wires) as Wire[];
export const providerIds: Record<Wire, string> = {
  messages: "anthropic", responses: "openai", chat: "openai-chat", google: "google", vertex: "google-vertex",
  bedrock: "bedrock", azure: "azure-openai", local: "local", codex: "codex-oauth", xai: "xai",
};
export function wireContext(wire: Wire, logs: { kind: string; providerId: string }[] = []): ProviderContext {
  const ctx = testContext({ providerId: providerIds[wire], baseUrl: "http://127.0.0.1:1", local: true, logs });
  Object.assign(ctx.connection, { region: "us-west-2", project: "fixture", location: "us-central1", deployment: "fixture", apiVersion: "preview" });
  if (wire === "bedrock") ctx.credentials.get = async () => ({ kind: "aws", accessKeyId: "fixture", secretAccessKey: "fixture" });
  if (wire === "vertex") ctx.credentials.get = async () => ({ kind: "gcp-access-token", token: "fixture" });
  if (wire === "codex") ctx.credentials.get = async () => ({ kind: "oauth", accessToken: "fixture", accountId: "fixture" });
  return ctx;
}

type Row = Record<string, unknown>;
function record(x: unknown): Row {
  assert(x && typeof x === "object" && !Array.isArray(x), "expected an object");
  return x as Row;
}
function list(x: unknown, min = 1): Row[] {
  assert(Array.isArray(x) && x.length >= min, "missing or short list");
  return x.map(record);
}
function string(x: unknown): string {
  assert(typeof x === "string" && x.length, "empty or absent string");
  return x;
}
function name(x: unknown, wire: Wire): string {
  const s = string(x);
  assert.match(s, wire === "vertex" ? /^[A-Za-z_][\w.-]{0,63}$/ : wire === "google" ? /^[\w.:-]{1,128}$/ : wire === "messages" ? /^[\w-]{1,128}$/ : /^[\w-]{1,64}$/);
  return s;
}
function schema(x: unknown) {
  const s = record(x);
  assert.equal(s.type, "object");
  if (s.properties !== undefined) record(s.properties);
  if (s.required !== undefined) assert(Array.isArray(s.required) && s.required.every((k) => Object.hasOwn(record(s.properties), string(k))));
}
function tools(body: Row, wire: Wire) {
  const seen = new Set<string>();
  const declare = (t: Row, key: string) => {
    const n = name(t.name, wire);
    assert(!seen.has(n), "duplicate tool");
    seen.add(n);
    schema(t[key]);
  };
  if (body.toolConfig && wire === "bedrock") {
    for (const t of list(record(body.toolConfig).tools)) {
      if (t.cachePoint) continue;
      const spec = record(t.toolSpec);
      declare({ name: spec.name, schema: record(spec.inputSchema).json }, "schema");
    }
  }
  if (body.tools === undefined) return;
  const ts = list(body.tools, 0);
  for (const t of ts) {
    if (wire === "messages") declare(t, "input_schema");
    else if (wire === "google" || wire === "vertex") {
      for (const fn of list(t.functionDeclarations)) declare(fn, fn.parametersJsonSchema ? "parametersJsonSchema" : "parameters");
    } else if (wire === "chat" || wire === "local") {
      assert.equal(t.type, "function");
      declare(record(t.function), "parameters");
    } else if (t.type === "namespace") {
      name(t.name, wire);
      for (const fn of list(t.tools)) schema(fn.parameters);
    } else if (t.type !== "tool_search") {
      assert.equal(t.type, "function");
      declare(t, "parameters");
    }
  }
}

function dataUrl(url: unknown) {
  assert.match(string(url), /^data:image\/(jpeg|png|gif|webp);base64,.+/);
}

// Keep vendor limits independent of the runtime's (usually smaller) budgets.
// Only the documented endpoints inherit a limit. See docs/request-histories.md.
const MiB = 1024 ** 2;
const limits: Partial<Record<Wire, { images?: number; bytes?: number; source: string }>> = {
  messages: { images: 600, bytes: 128 * MiB, source: "https://platform.claude.com/docs/en/build-with-claude/vision" },
  responses: { images: 1500, bytes: 512 * MiB, source: "https://developers.openai.com/api/docs/guides/images-vision" },
  chat: { images: 1500, bytes: 512 * MiB, source: "https://developers.openai.com/api/docs/guides/images-vision" },
  azure: { images: 50, source: "https://learn.microsoft.com/en-us/azure/foundry/openai/quotas-limits" },
  google: { images: 3600, bytes: 100 * MiB, source: "https://ai.google.dev/gemini-api/docs/image-understanding" },
  vertex: { images: 3000, source: "https://cloud.google.com/vertex-ai/generative-ai/docs/multimodal/image-understanding" },
};

/** Walk content only. A function input or JSON result may itself contain keys like "image" or "cache_control". */
function combinations(wire: Wire, body: Row, contextWindow?: number) {
  const rule = limits[wire];
  if (rule?.bytes) assert(Buffer.byteLength(JSON.stringify(body)) <= rule.bytes, rule.source);
  const bedrock = wire === "bedrock";
  const claude = wire === "messages";
  // https://platform.claude.com/docs/en/build-with-claude/thinking/reference/tool-use
  const thinking = bedrock && body.additionalModelRequestFields ? record(body.additionalModelRequestFields).thinking : body.thinking;
  const choice = bedrock && body.toolConfig ? record(body.toolConfig).toolChoice : body.tool_choice;
  if (thinking && record(thinking).type === "enabled") {
    const budget = record(thinking).budget_tokens;
    const max = bedrock ? (body.inferenceConfig && record(body.inferenceConfig).maxTokens) : body.max_tokens;
    assert(typeof budget === "number" && Number.isInteger(budget) && budget >= 1024 && (max === undefined || budget < Number(max)), "thinking budget");
    if (choice) assert(bedrock ? !!record(choice).auto : record(choice).type === "auto", "forced tool with extended thinking");
  }
  // https://platform.claude.com/docs/en/build-with-claude/prompt-caching
  // https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html
  let marks = 0, short = false;
  function cache(part: Row, nested = false) {
    const marker = part.cache_control ?? part.cachePoint;
    if (!marker) return;
    assert(!nested && part.type !== "thinking" && part.type !== "redacted_thinking" && part.text !== "", "uncacheable block");
    assert(++marks <= 4, "cache breakpoint count");
    if (record(marker).ttl === "1h") assert(!short, "long cache lifetime follows short");
    else short = true;
  }
  if (Array.isArray(body.tools)) for (const t of list(body.tools, 0)) cache(t);
  if (bedrock && body.toolConfig) for (const t of list(record(body.toolConfig).tools)) cache(t);
  if (Array.isArray(body.system)) for (const p of list(body.system, 0)) cache(p);
  let images = 0, documents = 0, longest = 0, fileBytes = 0;
  const rows = list(body.messages ?? body.contents ?? body.input);
  for (const m of rows) {
    const start = images, before = documents;
    const visual = (data: unknown, mime: unknown) => {
      images++;
      const encoded = string(data);
      if (claude || bedrock) {
        assert.equal(m.role, "user");
        assert(encoded.length <= (bedrock ? 5 : 10) * MiB, "image size");
        const size = parseImageDimensions(string(mime), Buffer.from(encoded, "base64"));
        if (size) longest = Math.max(longest, size.width, size.height);
      }
    };
    const content = m.parts ?? m.content ?? m.output;
    if (!Array.isArray(content)) continue;
    const parts = list(content, 0);
    function inspect(p: Row, nested: boolean) {
      cache(p, nested);
      if (p.type === "image") {
        const src = record(p.source);
        visual(src.data, src.media_type);
      } else if (p.image) {
        const image = record(p.image);
        visual(record(image.source).bytes, "image/" + string(image.format));
      } else if (p.inlineData) {
        const inline = record(p.inlineData);
        // https://ai.google.dev/gemini-api/docs/files
        if (inline.mimeType === "application/pdf") {
          documents++;
          if (wire === "google") assert(Buffer.byteLength(string(inline.data), "base64") <= 50 * MiB);
        }
        else visual(inline.data, inline.mimeType);
      } else if (p.type === "input_image" || p.type === "image_url") images++;
      else if (p.type === "input_file" && typeof p.file_data === "string" && wire === "responses") {
        // https://developers.openai.com/api/docs/guides/file-inputs
        const bytes = Buffer.byteLength(p.file_data.slice(p.file_data.indexOf(",") + 1), "base64");
        fileBytes += bytes;
        assert(bytes < 50 * MiB && fileBytes <= 50 * MiB, "file input budget");
      }
      else if (p.type === "document" || p.document) {
        assert.equal(m.role, "user");
        documents++;
        if (bedrock) assert(Buffer.byteLength(string(record(record(p.document).source).bytes), "base64") <= 4.5 * MiB, "document size");
      }
      const result = p.toolResult ?? p.functionResponse ?? (p.type === "tool_result" ? p : undefined);
      if (!result) return;
      const r = record(result);
      const inner = r.parts ?? r.content;
      if (Array.isArray(inner)) for (const child of list(inner)) {
        // Client tool failures, including failed screenshots. The Messages
        // restriction is also pinned by the observed validation in 2d5d46d4.
        if (r.is_error === true) assert.equal(child.type, "text", "failed result must be text");
        if (r.status === "error") assert(typeof child.text === "string" && !child.image && !child.document, "failed result must be text");
        inspect(child, true);
      }
    }
    for (const p of parts) inspect(p, false);
    // https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_Message.html
    if (bedrock) {
      assert(images - start <= 20 && documents - before <= 5, "Converse message media count");
      if (documents > before) assert(parts.some(p => typeof p.text === "string" && p.text.trim().length), "document needs accompanying text");
    }
  }
  cache(body);
  const count = wire === "vertex" ? images + documents : images;
  const ceiling = claude && contextWindow !== undefined && contextWindow <= 200_000 ? 100 : rule?.images;
  if (ceiling !== undefined) assert(count <= ceiling, rule!.source);
  if (claude || bedrock) assert(longest <= (images + (bedrock ? documents : 0) > 20 ? 3000 : 8000), "image dimensions");
}
function openAI(body: Row, wire: Wire) {
  const chat = wire === "chat" || wire === "local";
  const pending = new Map<string, string>();
  let reasoning = false;
  let outputs = false;
  const items = list(chat ? body.messages : body.input);
  for (const [i, item] of items.entries()) {
    const call = (id: unknown, fn: Row, kind: string) => {
      assert(!outputs && !pending.has(string(id)), "duplicate call or incomplete batch");
      if (kind === "tool_search_call") record(fn.arguments);
      else {
        name(fn.name, wire);
        record(JSON.parse(string(fn.arguments)));
      }
      pending.set(string(id), kind);
      reasoning = false;
    };
    const result = (id: unknown, kind: string) => {
      assert.equal(pending.get(string(id)), kind, "no matching call");
      pending.delete(string(id));
      outputs = pending.size > 0;
    };
    if (chat && item.role === "tool") {
      result(item.tool_call_id, "function_call");
      if (typeof item.content !== "string") for (const p of list(item.content)) {
        assert.equal(p.type, "text");
        string(p.text);
      }
    } else if (chat) {
      assert(!pending.size, "interrupted chat batch");
      assert(["system", "developer", "user", "assistant"].includes(string(item.role)));
      if (item.tool_calls !== undefined) {
        assert.equal(item.role, "assistant");
        for (const t of list(item.tool_calls)) {
          assert.equal(t.type, "function");
          call(t.id, record(t.function), "function_call");
        }
      } else if (typeof item.content === "string") string(item.content);
      else for (const p of list(item.content)) {
        if (p.type === "text") string(p.text);
        else {
          assert.equal(item.role, "user");
          assert.equal(p.type, "image_url");
          dataUrl(record(p.image_url).url);
        }
      }
    } else if (item.type === "function_call" || item.type === "tool_search_call") call(item.call_id, item, item.type);
    else if (item.type === "function_call_output" || item.type === "tool_search_output") {
      assert(!reasoning, "reasoning without its following item");
      result(item.call_id, item.type === "tool_search_output" ? "tool_search_call" : "function_call");
      if (item.type === "tool_search_output") list(item.tools, 0);
      else if (typeof item.output !== "string") for (const p of list(item.output)) {
        if (p.type === "input_text") string(p.text);
        else if (p.type === "input_image") dataUrl(p.image_url);
        else {
          assert.equal(p.type, "input_file");
          string(p.file_id ?? p.file_data ?? p.file_url);
        }
      }
    } else if (item.type === "reasoning") {
      assert(!outputs);
      list(item.summary, 0);
      reasoning = true;
    } else if (item.type === "configuration_update" || item.type === "additional_tools") {
      assert(!pending.size && !reasoning);
      if (item.type === "configuration_update") assert.notEqual(items[i - 1]?.type, item.type);
      else list(item.tools);
    } else {
      assert.equal(item.type, "message");
      assert(["user", "system", "developer", "assistant"].includes(string(item.role)));
      if (item.role !== "assistant") assert(!pending.size && !reasoning, "unanswered call or reasoning");
      assert(!outputs);
      reasoning = false;
      for (const p of list(item.content)) {
        if (p.type === "input_image") dataUrl(p.image_url);
        else {
          assert.equal(p.type, item.role === "assistant" ? "output_text" : "input_text");
          string(p.text);
        }
      }
    }
  }
  assert(!pending.size && !reasoning, "unanswered call or reasoning at end");
}

function blocks(body: Row, wire: Wire, paused: boolean) {
  const google = wire === "google" || wire === "vertex";
  const bedrock = wire === "bedrock";
  const rows = list(google ? body.contents : body.messages);
  if (wire === "messages") assert(rows.length <= 100_000);
  const model = google ? "model" : "assistant";
  let previous: string | undefined;
  let systemContent = false;
  let calls: string[] = [];
  for (const m of rows) {
    const role = string(m.role);
    if (role === "system") {
      assert.equal(wire, "messages");
      if (list(m.content, 0).length === 0) string(record(m.output_config).effort);
      else {
        assert.equal(previous, "user");
        systemContent = true;
      }
      continue;
    }
    if (systemContent) assert.equal(role, model);
    systemContent = false;
    assert.equal(role, previous === "user" ? model : "user", "unexpected turn");
    previous = role;
    const parts = list(google ? m.parts : m.content);
    const answers: string[] = [];
    const media = (p: Row) => {
      if (p.text !== undefined) {
        if (p.text === "" && google) string(p.thoughtSignature);
        else string(p.text);
      } else if (bedrock && p.document) {
        const doc = record(p.document);
        string(doc.name);
        string(doc.format);
        string(record(doc.source).bytes);
      } else if (bedrock) {
        const image = record(p.image);
        assert(["jpeg", "png", "gif", "webp"].includes(string(image.format)));
        assert(Buffer.byteLength(string(record(image.source).bytes), "base64") <= 3.75 * 1024 ** 2);
      } else if (google) {
        const data = record(p.inlineData);
        assert.match(string(data.mimeType), /^(image\/(jpeg|png|webp|heic|heif)|application\/pdf)$/);
        string(data.data);
      } else if (p.type === "document") {
        const src = record(p.source);
        assert.equal(src.media_type, "application/pdf");
        assert.equal(src.type, "base64");
        string(src.data);
      } else {
        assert.equal(p.type, "image");
        const src = record(p.source);
        assert.equal(src.type, "base64");
        assert.match(string(src.media_type), /^image\/(jpeg|png|webp|gif)$/);
        string(src.data);
      }
    };
    for (const [i, p] of parts.entries()) {
      if (p.cachePoint) continue;
      const call = google ? p.functionCall : bedrock ? p.toolUse : p.type === "tool_use" ? p : undefined;
      const result = google ? p.functionResponse : bedrock ? p.toolResult : p.type === "tool_result" ? p : undefined;
      if (call) {
        assert.equal(role, model);
        const c = record(call);
        const fn = name(c.name, wire);
        record(google ? c.args : c.input);
        const id = google ? fn : string(bedrock ? c.toolUseId : c.id);
        if (!google) {
          assert.match(id, bedrock ? /^[\w.:-]{1,64}$/ : /^[\w-]+$/);
          assert(!calls.includes(id), "duplicate call");
        }
        calls.push(id);
      } else if (result) {
        assert.equal(role, "user");
        assert.equal(i, answers.length, "results must lead");
        const r = record(result);
        answers.push(string(google ? r.name : bedrock ? r.toolUseId : r.tool_use_id));
        if (google) {
          record(r.response);
          if (r.parts) for (const part of list(r.parts)) media(part);
        } else if (typeof r.content !== "string") {
          const content = list(r.content);
          // https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool
          if (content.some((b) => b.type === "tool_reference")) for (const b of content) {
            assert.equal(b.type, "tool_reference");
            name(b.tool_name, wire);
            assert(list(body.tools).some(t => t.name === b.tool_name), "undeclared reference");
          }
          else for (const b of content) media(b);
        } else assert(!bedrock);
      } else if (p.type === "thinking" || p.type === "redacted_thinking") {
        assert.equal(wire, "messages");
        assert.equal(role, model);
        if (p.type === "thinking") assert(typeof p.signature === "string" && typeof p.thinking === "string");
        else string(p.data);
      } else if (bedrock && p.reasoningContent) {
        assert.equal(role, model);
        const r = record(p.reasoningContent);
        if (!r.redactedContent) string(record(r.reasoningText).signature);
      } else media(p);
    }
    if (role === "user") {
      assert.deepEqual(answers, calls, "missing, misplaced or out-of-order results");
      calls = [];
    }
  }
  assert(!calls.length, "missing final result");
  if (!paused) assert.equal(previous, "user");
}

export function checkBody(wire: Wire, body: Row, paused = false, contextWindow?: number): void {
  tools(body, wire);
  combinations(wire, body, contextWindow);
  if (["messages", "bedrock", "google", "vertex"].includes(wire)) blocks(body, wire, paused);
  else openAI(body, wire);
}

/** Intercept the actual serialized request. The synthetic 400 terminates the adapter with no stream to parse. */
export async function capture(wire: Wire, req: TurnRequest, ctx = wireContext(wire)): Promise<Row> {
  const bodies: Row[] = [];
  let refusal: string | undefined;
  await runWithProviderTransport(async (_, init) => {
    bodies.push(record(JSON.parse(await new Response(init.body).text())));
    return Response.json({ error: { message: "end of fixture" } }, { status: 400 });
  }, async () => {
    for await (const event of wires[wire].streamTurn(req, ctx)) if (event.type === "error") refusal = event.error.message;
  });
  assert.equal(bodies.length, 1, wire + " expected one request: " + refusal);
  return bodies[0]!;
}

export async function checked(wire: Wire, req: TurnRequest): Promise<Row> {
  const body = await capture(wire, req);
  checkBody(wire, body, req.resumesPausedTurn);
  if ((wire === "google" || wire === "vertex") && /gemini-(?:[3-9]|\d{2,}|helium)/i.test(req.model)) {
    for (const turn of list(body.contents).reverse()) {
      const parts = list(turn.parts);
      if (turn.role === "user" && !parts.some((p) => p.functionResponse)) break;
      const first = parts.find((p) => p.functionCall);
      if (first) string(first.thoughtSignature);
    }
  }
  return body;
}
