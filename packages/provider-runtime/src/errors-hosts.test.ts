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
    ["Together, as it has answered with 403", 403, openAiShaped("Input validation error: `inputs` tokens + `max_new_tokens` must be <= 32768. Given: 40000 `inputs` tokens and 512 `max_new_tokens`")],
    ["Together, under the 400 its page lists", 400, openAiShaped("Input validation error: `inputs` tokens + `max_new_tokens` must be <= 32768. Given: 40000 `inputs` tokens and 512 `max_new_tokens`")],
    ["Cloudflare", 413, { errors: [{ message: "AiError: Ai: The estimated number of input and maximum output tokens (101276) exceeded this model context window limit (24000).", code: 5021 }], success: false, result: {}, messages: [] }],
    ["Ollama's cloud", 400, { error: "prompt too long; exceeded max context length by 668997 tokens" }],
    ["Ollama", 400, openAiShaped("the prompt is longer than the context length currently available to the model; shorten the prompt, adjust the context length in settings, or use a model with a longer context length")],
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

describe("a limit that waiting inside a turn can't lift", () => {
  const freeDaily = { error: { code: 429, message: "Rate limit exceeded: free-models-per-day", metadata: { error_type: "rate_limit_exceeded" } } };
  const at = (ms: number) => new Headers({ "x-ratelimit-reset": String(Date.now() + ms) });
  const openrouter = (headers: Headers, body: unknown = freeDaily) => normalizeHttpError(429, headers, JSON.stringify(body), [], "openrouter");

  test("another host's reset header is no retry instruction", () => {
    for (const providerId of ["groq", "cerebras", undefined]) {
      expect(normalizeHttpError(429, at(5 * 3_600_000), JSON.stringify(freeDaily), [], providerId)).toMatchObject({ retryable: true });
    }
  });

  test("OpenRouter's daily free limit is not retried, and says when it resets", () => {
    const error = openrouter(at(5 * 3_600_000));
    expect(error).toMatchObject({ code: "rate_limit", retryable: false });
    expect(error.message).toMatch(/resets at \d{4}-\d\d-\d\d \d\d:\d\d UTC/);
  });

  test("its per-minute limit is waited out", () => {
    const error = openrouter(at(30_000));
    expect(error.retryable).toBe(true);
    expect(error.retryAfterMs).toBeGreaterThan(25_000);
    expect(error.retryAfterMs).toBeLessThanOrEqual(30_000);
  });

  test("the reset is read where OpenRouter repeats it, inside the body", () => {
    const body = { error: { code: 429, message: "Rate limit exceeded: free-models-per-day.", metadata: { headers: { "X-RateLimit-Limit": "50", "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": String(Date.now() + 5 * 3_600_000) }, limit_source: "openrouter_free_tier_daily" } } };
    expect(openrouter(new Headers(), body)).toMatchObject({ code: "rate_limit", retryable: false });
  });

  test("a `Retry-After` still comes first, and a reset in another form is left alone", () => {
    expect(openrouter(new Headers({ "retry-after": "2", "x-ratelimit-reset": String(Date.now() + 5 * 3_600_000) }))).toMatchObject({ retryable: true, retryAfterMs: 2000 });
    expect(openrouter(new Headers({ "x-ratelimit-reset": "12" })).retryAfterMs).toBeUndefined();
  });

  test("Cloudflare's used-up daily allocation is an account matter", () => {
    expect(read(429, { errors: [{ message: "Daily free allocation of neurons is used up; upgrade to the Workers Paid plan", code: 3036 }], success: false })).toMatchObject({ code: "billing", retryable: false });
    // Out of capacity is the other 429, and is tried again.
    expect(read(429, { errors: [{ message: "AiError: Ai: Capacity temporarily exceeded, please try again.", code: 3040 }], success: false })).toMatchObject({ code: "rate_limit", retryable: true });
  });

  test("its published words are enough, whatever envelope they come in", () => {
    // The body's shape isn't published; the code, the status and these words are
    // (https://developers.cloudflare.com/workers-ai/platform/errors/).
    const words = "You have used up your daily free allocation of 10,000 neurons. Please upgrade to Cloudflare's Workers Paid plan if you would like to continue usage.";
    expect(read(429, openAiShaped(words))).toMatchObject({ code: "billing", retryable: false, mayFallBack: true });
  });

  test("Fireworks' suspended account is an account matter", () => {
    expect(read(412, openAiShaped("Account acme is suspended, possibly due to reaching the monthly spending limit."))).toMatchObject({ code: "billing", retryable: false });
  });

  test("OpenRouter's moderation flag is not a bad key", () => {
    const flagged = { error: { code: 403, message: "Your chosen model requires moderation and your input was flagged", metadata: { reasons: ["violence"], flagged_input: "...", provider_name: "OpenAI", model_slug: "openai/gpt-6" } } };
    expect(read(403, flagged)).toMatchObject({ code: "bad_request", retryable: false });
    expect(read(403, { error: { code: 403, message: "Key limit exceeded" } })).toMatchObject({ code: "auth" });
  });
});

describe("not sending it again is not the end: another model may answer", () => {
  const later = new Headers({ "x-ratelimit-reset": String(Date.now() + 5 * 3_600_000) });
  const daily = JSON.stringify({ error: { code: 429, message: "Rate limit exceeded: free-models-per-day" } });

  test("a used-up daily allowance and a server that can't serve the model leave the fallback open", () => {
    expect(normalizeHttpError(429, later, daily, [], "openrouter").mayFallBack).toBe(true);
    expect(read(429, { errors: [{ message: "Daily free allocation of neurons is used up", code: 3036 }], success: false }).mayFallBack).toBe(true);
    expect(read(500, { error: { code: 500, message: "tools param requires --jinja flag", type: "server_error" } }).mayFallBack).toBe(true);
  });

  test("an account that can't pay is not switched away from", () => {
    expect(read(402, openAiShaped("Insufficient credits")).mayFallBack).toBeUndefined();
  });
});

describe("a local server's refusal that asking again can't change", () => {
  const rows: Array<[string, unknown]> = [
    ["llama.cpp given a picture its model can't read", { error: { code: 500, message: "image input is not supported - hint: if this is unexpected, you may need to provide the mmproj", type: "server_error" } }],
    ["llama.cpp started without tool support", { error: { code: 500, message: "tools param requires --jinja flag", type: "server_error" } }],
    ["Ollama, a model too big for the memory (older releases)", { error: { message: "model requires more system memory (8.4 GiB) than is available (3.9 GiB)", type: "api_error" } }],
    ["Ollama, a model too big for the card", { error: { message: "unable to load full model on GPU", type: "api_error" } }],
    ["Ollama, a model its version can't run", { error: { message: "failed to load model: this model may be incompatible with your version of Ollama. If you previously pulled this model, try updating it by running `ollama pull x`", type: "api_error" } }],
  ];
  for (const [who, body] of rows) {
    test(who, () => {
      expect(read(500, body)).toMatchObject({ retryable: false });
    });
  }

  test("a model runner that stopped is tried again", () => {
    expect(read(500, { error: { message: "model runner has unexpectedly stopped, this may be due to resource limitations or an internal error", type: "api_error" } })).toMatchObject({ code: "server", retryable: true });
  });
});
