// What a maker's own error codes mean, where the HTTP status alone says something else. `normalizeHttpError` reads the
// common dialects; these makers put an empty account, a used-up quota window or a too-long prompt behind codes of their
// own, mostly on 429 or 400. Gated by provider id: the same code means nothing on another maker's API. Pages read
// 2026-12-29; only what a page lists is here.
import type { ProviderError } from "../types.ts";

type Verdict = "billing" | "window" | "throttle" | "overflow" | "auth";

interface Refusal {
  /** The envelope's `code` and `type`, those that are strings. */
  codes: readonly string[];
  message: string;
}

const ZAI = new Set(["zai", "zai-anthropic", "zai-coding", "zai-coding-anthropic", "zhipu", "zhipu-anthropic", "zhipu-coding", "zhipu-coding-anthropic"]);
const KIMI = new Set(["moonshot", "moonshot-anthropic", "moonshot-cn", "moonshot-cn-anthropic", "kimi-coding", "kimi-coding-intl", "kimi-coding-openai", "kimi-coding-intl-openai"]);
const ALIBABA = new Set(["alibaba", "alibaba-us", "alibaba-anthropic", "alibaba-cn", "alibaba-cn-anthropic", "qwen-cloud", "qwen-cloud-token-plan", "qwen-coding", "qwen-coding-anthropic", "qwen-coding-cn", "qwen-coding-cn-anthropic", "qwen-token-plan-anthropic"]);

// https://docs.z.ai/api-reference/api-code and https://docs.bigmodel.cn/cn/api/api-code (one table): the business code,
// whatever the status. 1302 and 1305 (too fast, overloaded) stay ordinary rate limits.
const ZAI_CODES: Readonly<Record<string, Verdict>> = {
  "1113": "billing", // no balance or resource package
  "1261": "overflow", // prompt too long
  "1308": "window", // usage limit, resets at a stated time
  "1309": "billing", // Coding Plan expired
  "1310": "window", // weekly or monthly limit
  "1311": "billing", // the plan doesn't include the model
  "1313": "window", // fair-use restriction
  "1314": "billing", // enterprise plan expired
  "1315": "auth", // a key for the enterprise coding plan only
  "1316": "billing", // 1316-1321: a usage window used up and no balance or spend left beyond it
  "1317": "billing",
  "1318": "billing",
  "1319": "billing",
  "1320": "billing",
  "1321": "billing",
};

function zai({ codes }: Refusal): Verdict | undefined {
  for (const code of codes) if (Object.hasOwn(ZAI_CODES, code)) return ZAI_CODES[code];
  return undefined;
}

// https://platform.kimi.ai/docs/api/errors
function kimi({ codes, message }: Refusal): Verdict | undefined {
  if (codes.includes("exceeded_current_quota_error")) return "billing";
  return /input token length too long/i.test(message) ? "overflow" : undefined;
}

// https://www.alibabacloud.com/help/en/model-studio/error-code
const ALIBABA_BILLING = new Set(["Arrearage", "CommodityNotPurchased", "PrepaidBillOverdue", "PostpaidBillOverdue", "BudgetLimitExceeded", "AllocationQuota.FreeTierOnly"]);
function alibaba({ codes, message }: Refusal): Verdict | undefined {
  if (codes.some((code) => ALIBABA_BILLING.has(code))) return "billing";
  // The Coding Plan's windows: "hour allocated quota exceeded", "week ...", "month ...".
  if (/\b(hour|week|month) allocated quota exceeded/i.test(message)) return "window";
  if (/free allocated quota exceeded/i.test(message)) return "billing";
  // `insufficient_quota` on this API is the per-second or per-minute token limit, under either message.
  if (codes.some((code) => code === "insufficient_quota" || code === "Throttling.AllocationQuota") && /allocated quota exceeded|exceeded your current quota/i.test(message)) return "throttle";
  return /range of input length should be/i.test(message) ? "overflow" : undefined;
}

function refusalIn(body: string): Refusal | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body) as unknown;
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const nested = (parsed as { error?: unknown }).error;
  const envelope = (nested !== null && typeof nested === "object" ? nested : parsed) as { code?: unknown; type?: unknown; message?: unknown };
  return {
    codes: [envelope.code, envelope.type].filter((c): c is string => typeof c === "string" && c.length > 0),
    message: typeof envelope.message === "string" ? envelope.message : "",
  };
}

function apply(verdict: Verdict, error: ProviderError): ProviderError {
  switch (verdict) {
    case "billing":
      return { ...error, code: "billing", retryable: false };
    case "auth":
      return { ...error, code: "auth", retryable: false };
    case "window":
      return { ...error, code: "rate_limit", retryable: false };
    case "throttle":
      return { ...error, code: "rate_limit", retryable: true };
    case "overflow":
      return { ...error, code: "bad_request", retryable: false, contextOverflow: true };
  }
}

/** `error`, as `normalizeHttpError` read it, corrected by what this provider's own code or message says. */
export function refineVendorError(providerId: string, body: string, error: ProviderError): ProviderError {
  const rules = ZAI.has(providerId) ? zai : KIMI.has(providerId) ? kimi : ALIBABA.has(providerId) ? alibaba : undefined;
  if (rules === undefined) return error;
  const refusal = refusalIn(body);
  const verdict = refusal === undefined ? undefined : rules(refusal);
  return verdict === undefined ? error : apply(verdict, error);
}

// The codes: https://platform.minimax.io/docs/api-reference/errorcode. That an HTTP 200 can carry one: the Chat
// Completion response's own schema (https://platform.minimax.io/docs/api-reference/text-chat-openai.md, read 2026-12-29),
// and MiniMax's published client, which raises on a nonzero code after a successful status
// (https://github.com/MiniMax-AI/MiniMax-MCP, minimax_mcp/client.py). The streamed chunk's schema does not list the
// field, so reading it in a stream is for safety; it is read on MiniMax's own answers and no other maker's.
const BASE_RESP_CODES: Readonly<Record<number, ProviderError["code"]>> = {
  1002: "rate_limit",
  1004: "auth",
  1008: "billing",
  1039: "rate_limit",
  2013: "bad_request",
  2049: "auth",
  2053: "billing",
  2056: "rate_limit",
  2062: "rate_limit",
  2067: "billing",
};

/**
 * MiniMax answers carry `base_resp: {status_code, status_msg}`, 0 for success; a refusal can come with no HTTP error
 * and no `error` object. `undefined` for a frame that carries none, or 0. Never retryable: it arrived in a stream.
 */
function baseRespError(frame: Record<string, unknown>): ProviderError | undefined {
  const base = frame["base_resp"] as { status_code?: unknown; status_msg?: unknown } | null | undefined;
  if (base === null || typeof base !== "object" || typeof base.status_code !== "number" || base.status_code === 0) return undefined;
  const text = typeof base.status_msg === "string" && base.status_msg.length > 0 ? base.status_msg.slice(0, 200) : "the provider refused the request";
  return { code: BASE_RESP_CODES[base.status_code] ?? "server", message: `${text} (${base.status_code})`, retryable: false, providerCode: String(base.status_code) };
}

// https://www.xfyun.cn/doc/spark/HTTP%E8%B0%83%E7%94%A8%E6%96%87%E6%A1%A3.html: every frame carries `code` (0 for success), `message`, `sid`.
const SPARK_CODES: Readonly<Record<number, ProviderError["code"]>> = {
  10007: "rate_limit", // wait for the running answer first
  10013: "bad_request", // the input failed moderation
  10014: "bad_request",
  10019: "bad_request",
  10907: "bad_request", // history and question too long
  11200: "auth", // no right to the model, or past the quota
  11201: "rate_limit",
  11202: "rate_limit",
  11203: "rate_limit",
};

function sparkError(frame: Record<string, unknown>): ProviderError | undefined {
  const code = frame["code"];
  if (typeof code !== "number" || code === 0 || typeof frame["sid"] !== "string") return undefined;
  const text = typeof frame["message"] === "string" && frame["message"].length > 0 ? frame["message"].slice(0, 200) : "the provider refused the request";
  return { code: SPARK_CODES[code] ?? "server", message: `${text} (${code})`, retryable: false, providerCode: String(code), ...(code === 10907 ? { contextOverflow: true as const } : {}) };
}

/**
 * A refusal a maker puts in the frame itself, with no HTTP error and no `error` object: the reader for this provider,
 * or `undefined` where no such envelope exists. Gated by id, so no other maker's fields can read as one.
 */
export function frameRefusalFor(providerId: string): ((frame: Record<string, unknown>) => ProviderError | undefined) | undefined {
  if (providerId === "iflytek" || providerId === "sparkdesk") return sparkError;
  return providerId.startsWith("minimax") ? baseRespError : undefined;
}
