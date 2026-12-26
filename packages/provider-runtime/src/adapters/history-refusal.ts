import type { ProviderError } from "../types.ts";
import { ProviderRequestError } from "../http.ts";

// Only the non-2xx generation paths put an error here. A frame in a 200, even
// the very first frame with the very same status and text, has no such proof.
// Neither the provider's text nor the request is retained or copied into logs.
export interface HistoryRefusal {
  rule: "pairing" | "reasoning" | "media" | "structure";
  place: string;
  index?: number;
  call?: number;
}
export const historyRefusals = new WeakMap<ProviderError, HistoryRefusal>();

// Provider codes are not necessarily identifiers (some gateways put a whole
// sentence in this field). Only report well-known codes; otherwise use HTTP.
const codes = new Set([
  "invalid_request_error", "invalid_request", "invalid_argument", "INVALID_ARGUMENT", "ValidationException",
  "invalid_value", "invalid_type", "missing_required_parameter", "invalid_message", "invalid_prompt",
  "invalid_tool_call", "invalid_tool_result", "invalid_messages", "bad_request", "BadRequestError",
  "invalid_function_call", "invalid_image", "invalid_image_format", "tool_reference_unresolved",
  "unprocessable_entity", "invalid_signature", "invalid_chat_format", "invalid_role",
]);
export function diagnosticCode(error: ProviderError): string | number {
  return error.providerCode && codes.has(error.providerCode) ? error.providerCode : error.status!;
}

// The same generic invalid_request_error can mean any of these. Never use
// status, "invalid request", or the word "message" by itself as a reason.
const exclusions = [
  /authenticat|authori[sz]|api[ _-]?key|credential|access[ _-]?denied|permission|forbidden|sign[ _-]?in|log[ _-]?in|account|organi[sz]ation/i,
  /billing|balance|payment|credit|quota|spend|rate[ _-]?limit|throttl|overload|resource[ _-]?exhausted/i,
  /too[ _-](?:large|long|many|big)|exceed|maximum|at most|up to \d|limit(?:ed|s)?\b|context[ _-]?(?:length|window|overflow)|tokens?\b|payload[ _-]?size|dimensions?|megabytes?|\d\s*(?:mb|mib|bytes|pixels)\b|\bmax[ _-](?:size|length|images|tokens|bytes)/i,
  /safety|policy|policies|moderat|content[ _-]?(?:filter|management)|harmful|prohibited|violat|blocked|guardrail|responsible[ _-]?ai|jailbreak|unsafe|inappropriate|restricted|disallowed content/i,
  /model[ _-]?(?:not|does|is |unavailable|unknown|invalid)|(?:invalid|unknown|unsupported|nonexistent) model|model.{0,120}(?:not found|does not exist|not available)|not supported by (?:this|the) model|deployment|no such model/i,
];
const location = /\b(messages|contents|input)(?:\.|\[)(\d{1,7})\]?(?:(?:\.)(content|parts|tool_calls|output)(?:\.|\[)(\d{1,7})\]?)?/i;
const malformed = /invalid|malformed|not (?:allowed|permitted|valid)|cannot|can't|must|expected|required|missing|no (?:tool|call|matching)|without|empty|mismatch|unsupported|only (?:text|allowed)|should (?:be|have|follow)|unexpected|unmatched|duplicate|not (?:immediately )?followed|needs? to|not match|could not parse|different conversation|extra inputs/i;

type Row = Record<string, unknown>;
const record = (x: unknown): Row => x && typeof x === "object" && !Array.isArray(x) ? x as Row : {};
const str = (x: unknown): string => typeof x === "string" ? x : "";

/** Read the validation fields, never a gateway's echoed request or a validation error's 'input'. */
function diagnostic(body: string): string {
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { return /^\s*</.test(body) ? "" : body; }
  const root = record(Array.isArray(parsed) ? parsed[0] : parsed);
  const fields = typeof root.error === "object" ? record(root.error) : root;
  const detail = fields.detail;
  const parts = [root.error, fields.code, fields.type, fields.status, fields.param, fields.message, detail, record(detail).message].map(str);
  if (Array.isArray(root.errors)) for (const e of root.errors) parts.push(str(record(e).message));
  const metadata = record(fields.metadata);
  parts.push(str(metadata.error_type), str(metadata.provider_code), str(metadata.raw));
  if (Array.isArray(detail)) for (const entry of detail) {
    const { loc, msg, type } = record(entry);
    if (Array.isArray(loc)) parts.push(loc.filter((s) => typeof s === "string" || typeof s === "number").join("."));
    parts.push(str(msg), str(type));
  }
  if (Array.isArray(fields.details)) for (const entry of fields.details) {
    const { fieldViolations, reason } = record(entry);
    parts.push(str(reason));
    if (Array.isArray(fieldViolations)) for (const v of fieldViolations) parts.push(str(record(v).field), str(record(v).description));
  }
  return parts.join(" ");
}

// Thread negotiation has a fallback of its own. Do not let it resend an
// account, policy, model or size refusal before the history check runs.
export function terminalRefusal(error: ProviderError, body: string): boolean {
  return error.code !== "bad_request" || error.retryable || !!error.contextOverflow || !!error.imageOverflow ||
    error.retryAfterMs !== undefined || excluded(diagnostic(body), error.providerCode);
}

function excluded(detail: string, code?: string): boolean {
  return exclusions.some(re => re.test(detail) || (code !== undefined && re.test(code)));
}

function classifyHistory(error: ProviderError, body: string): HistoryRefusal | undefined {
  if ((error.status !== 400 && error.status !== 422) || error.code !== "bad_request" || error.retryable ||
      error.contextOverflow || error.imageOverflow || error.retryAfterMs !== undefined) return;
  const detail = diagnostic(body);
  if (excluded(detail, error.providerCode)) return;
  const at = location.exec(detail);
  // A generic envelope is not evidence that the conversation was malformed.
  const reason = detail.replace(/\b(?:invalid_request(?:_error)?|invalid_argument|invalid_prompt)\b/gi, "");
  if (!malformed.test(reason) && !(at && /validationexception|invalid_request_error|invalid_argument|unprocessable_entity/i.test(detail))) return;
  const pairing = /tool[ _-]?(?:use|result|call|reference)|function[ _-]?(?:call|response)|call_id|is_error|role ['"\x60]?tool/i.test(detail);
  const reasoning = /thinking.{0,50}(?:signature|block)|signature.{0,50}thinking|thought[ _-]?signature|reasoning (?:item|block)|encrypted_content/i.test(detail);
  const media = /image|document|inline[_ ]?data/i.test(detail);
  if (!at && !pairing && !reasoning && !/invalid_(?:message|chat_format|role)|tool_reference_unresolved/i.test(detail) &&
      !/\b(?:messages|contents|input items|message history|conversation history|assistant message|user message|content block|tool message)\b/i.test(detail)) return;
  const rule = reasoning ? "reasoning" : pairing ? "pairing" : media ? "media" : "structure";
  if (!at) return { rule, place: "history" };
  const index = Number(at[2]);
  return { rule, index, place: at[1]!.toLowerCase() + "." + index + (at[3] ? "." + at[3].toLowerCase() + "." + Number(at[4]) : "") };
}

// Responses has one item per call/output, possibly interleaved with reasoning.
// Chat has a system prefix and one message per reply. Count actual serialized
// calls or outputs, not message indexes or IDs (which can recur in later turns).
function openAIPosition(body: string, refusal: HistoryRefusal): void {
  if (refusal.index === undefined) return;
  const request = record(JSON.parse(body));
  const rows = request.input ?? request.messages;
  if (!Array.isArray(rows) || !rows[refusal.index]) return;
  const row = record(rows[refusal.index]);
  const output = (x: Row) => x.role === "tool" || x.type === "function_call_output" || x.type === "tool_search_output";
  const calls = (x: Row) => Array.isArray(x.tool_calls) ? x.tool_calls.length : Number(x.type === "function_call" || x.type === "tool_search_call");
  if (output(row) || calls(row) || row.type === "reasoning") {
    let n = 0;
    for (let i = 0; i < refusal.index; i++) n += output(row) ? Number(output(record(rows[i]))) : calls(record(rows[i]));
    refusal.call = n;
  } else if (request.messages && record(rows[0]).role === "system") refusal.index--;
}

/** Called only with the full bounded body of a refused generation, before the diagnostic cap. */
export function historyRequestError(error: ProviderError, body: string, openAIRequest?: string): ProviderRequestError {
  const err = new ProviderRequestError(error);
  const refusal = classifyHistory(error, body);
  if (refusal) {
    if (openAIRequest) openAIPosition(openAIRequest, refusal);
    historyRefusals.set(err, refusal);
  }
  return err;
}
