// The refusals of the hosts and local servers, each in the shape and words that server answers with.
import { describe, expect, test } from "bun:test";
import { normalizeHttpError } from "./errors.ts";

const read = (status: number, body: unknown) => normalizeHttpError(status, new Headers(), JSON.stringify(body));
const openAiShaped = (message: string, more: Record<string, unknown> = {}) => ({ error: { message, type: "invalid_request_error", ...more } });

describe("a prompt that no longer fits asks for compaction", () => {
  const rows: Array<[string, number, unknown]> = [
    ["Fireworks", 400, { error: { object: "error", type: "invalid_request_error", code: "invalid_request_error", message: "The prompt is too long: 264613, model maximum context length: 262141" } }],
    ["Cerebras, whose body has no envelope", 400, { message: "Please reduce the length of the messages or completion. Current length is 70000 while limit is 65536", type: "invalid_request_error", param: "messages", code: "context_length_exceeded" }],
    ["Groq with the code stripped on the way", 400, openAiShaped("Please reduce the length of the messages or completion.")],
    ["text-generation-inference, behind Hugging Face", 422, { error: "Input validation error: `inputs` tokens + `max_new_tokens` must be <= 8193. Given: 7000 `inputs` tokens and 2048 `max_new_tokens`", error_type: "validation" }],
    ["text-generation-inference, input alone", 422, { error: "Input validation error: `inputs` must have less than 4096 tokens. Given: 5000", error_type: "validation" }],
    ["Together, which documents 403 for it", 403, openAiShaped("Input validation error: `inputs` tokens + `max_new_tokens` must be <= 32768. Given: 40000 `inputs` tokens and 512 `max_new_tokens`")],
    ["Cloudflare", 413, { errors: [{ message: "AiError: Ai: The estimated number of input and maximum output tokens (101276) exceeded this model context window limit (24000).", code: 5021 }], success: false, result: {}, messages: [] }],
    ["Ollama's cloud", 400, { error: "prompt too long; exceeded max context length by 668997 tokens" }],
    ["Ollama", 400, openAiShaped("the input length exceeds the context length")],
    ["LM Studio", 400, { error: "The number of tokens to keep from the initial prompt is greater than the context length." }],
    ["LM Studio, older engine", 400, { error: "Trying to keep the first 15857 tokens when context the overflows. However, the model is loaded with context length of only 4096 tokens, which is not enough." }],
    ["vLLM, older releases", 400, { object: "error", message: "The decoder prompt (length 40000) is longer than the maximum model length of 32768.", type: "BadRequestError", param: null, code: 400 }],
  ];
  for (const [who, status, body] of rows) {
    test(who, () => {
      expect(read(status, body)).toMatchObject({ code: "bad_request", retryable: false, contextOverflow: true });
    });
  }

  test("a body with no envelope still names its code", () => {
    expect(read(401, { message: "Wrong API Key", type: "invalid_request_error", param: "api_key", code: "wrong_api_key" })).toMatchObject({ code: "auth", providerCode: "wrong_api_key" });
  });

  test("an ordinary refusal asks for nothing of the kind", () => {
    expect(read(403, openAiShaped("This API key does not have access to the model."))).toMatchObject({ code: "auth" });
    expect(read(422, openAiShaped("messages: field required"))).toMatchObject({ code: "bad_request" });
    expect(read(403, openAiShaped("Please reduce the number of requests.")).contextOverflow).toBeUndefined();
  });
});
