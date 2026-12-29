// THE DIGEST PROMPT -- the exact request winter's WebFetch makes of its digest model after a fetch:
// one user message carrying the page (capped at 100,000 characters) and the caller's question, then
// the guidelines. There is no system prompt; `system` is `undefined` so the shape can be spread into
// a model call as is. The caller makes the model call.
import { cutText, WEB_FETCH_HTML_TRUNCATION_NOTICE } from "./html.ts";

/** The most page text a digest request carries. Longer text is cut and the truncation notice appended. */
export const WEB_FETCH_DIGEST_CONTENT_CAP = 100_000;

/** The guidelines for an ordinary page. */
export const WEB_FETCH_STRICT_GUIDELINES = `Provide a concise response based only on the content above. In your response:
 - Enforce a strict 125-character maximum for quotes from any source document. Open Source Software is ok as long as we respect the license.
 - Use quotation marks for exact language from articles; any language outside of the quotation should never be word-for-word the same.
 - You are not a lawyer and never comment on the legality of your own prompts and responses.
 - Never produce or reproduce exact song lyrics.`;

/** The guidelines winter uses for its preapproved documentation hosts. */
export const WEB_FETCH_PERMISSIVE_GUIDELINES = "Provide a concise response based on the content above. Include relevant details, code examples, and documentation excerpts as needed.";

export interface WebFetchDigestInput {
  /** The page text (markdown for HTML), e.g. `fetchWebPage`'s `text`. */
  text: string;
  /** What the caller wants to know about the page. */
  prompt: string;
  /** Accepted for symmetry with a fetch result; the prompt does not include it (winter's does not either). */
  url?: string;
  /** Default `"strict"`. */
  guidelines?: "strict" | "permissive";
}

export interface WebFetchDigestRequest {
  system: string | undefined;
  messages: [{ role: "user"; content: string }];
}

/** The page text as a digest request carries it: capped, with the notice appended when cut. */
export function cappedForDigest(text: string): string {
  return text.length > WEB_FETCH_DIGEST_CONTENT_CAP ? cutText(text, WEB_FETCH_DIGEST_CONTENT_CAP) + WEB_FETCH_HTML_TRUNCATION_NOTICE : text;
}

/** The digest pass's one user message, byte for byte. */
export function webFetchDigestPrompt(text: string, prompt: string, guidelines: "strict" | "permissive" = "strict"): string {
  const rules = guidelines === "permissive" ? WEB_FETCH_PERMISSIVE_GUIDELINES : WEB_FETCH_STRICT_GUIDELINES;
  return `\nWeb page content:\n---\n${cappedForDigest(text)}\n---\n\n${prompt}\n\n${rules}\n`;
}

export function buildWebFetchDigestRequest(input: WebFetchDigestInput): WebFetchDigestRequest {
  return { system: undefined, messages: [{ role: "user", content: webFetchDigestPrompt(input.text, input.prompt, input.guidelines ?? "strict") }] };
}

// --- several documents, one question ---------------------------------------------------------------------------------

/** One fetched document for a question asked over several. */
export interface WebFetchDigestDocument {
  url: string;
  title?: string;
  /** The document's text (markdown), whole: it is cut here only to its share of the request. */
  text: string;
}

export interface WebFetchMultiDigestInput {
  /** In the order they were asked for; the request numbers them in this order. */
  documents: readonly WebFetchDigestDocument[];
  /** The one question asked over all of them. */
  prompt: string;
  /** Default `"strict"`. */
  guidelines?: "strict" | "permissive";
}

/**
 * Each document's share of `WEB_FETCH_DIGEST_CONTENT_CAP`: an equal share, with what a shorter document does not use
 * handed on to the longer ones, so a document is cut only when the documents together are over the cap, and then the
 * longest are cut to the same length.
 */
export function digestShares(lengths: readonly number[], cap: number = WEB_FETCH_DIGEST_CONTENT_CAP): number[] {
  const shares = lengths.map(() => 0);
  let left = cap;
  let open = lengths.map((_, i) => i);
  while (open.length > 0) {
    const each = Math.floor(left / open.length);
    const fits = open.filter((i) => lengths[i]! <= each);
    if (fits.length === 0) {
      for (const i of open) shares[i] = each;
      break;
    }
    for (const i of fits) { shares[i] = lengths[i]!; left -= lengths[i]!; }
    open = open.filter((i) => lengths[i]! > each);
  }
  return shares;
}

/** The one user message for a question over several documents: each numbered, with its address and title, cut to its
 *  share with a note saying how much of it is there. */
export function webFetchMultiDigestPrompt(documents: readonly WebFetchDigestDocument[], prompt: string, guidelines: "strict" | "permissive" = "strict"): string {
  const rules = guidelines === "permissive" ? WEB_FETCH_PERMISSIVE_GUIDELINES : WEB_FETCH_STRICT_GUIDELINES;
  const shares = digestShares(documents.map((d) => d.text.length));
  const parts = documents.map((d, i) => {
    const share = shares[i]!;
    const cut = d.text.length > share;
    const head = `Document ${i + 1} of ${documents.length}: ${d.title === undefined || d.title === "" ? d.url : `${d.title} (${d.url})`}`;
    const body = cut ? `${cutText(d.text, share)}\n\n[This document was cut to its first ${share.toLocaleString("en-US")} of ${d.text.length.toLocaleString("en-US")} characters.]` : d.text;
    return `${head}\n\n${body}`;
  });
  return `\nWeb pages content:\n---\n${parts.join("\n---\n")}\n---\n\n${prompt}\n\n${rules}\n`;
}

/** The digest request for one question over several documents. One document gives exactly `buildWebFetchDigestRequest`'s request. */
export function buildWebFetchMultiDigestRequest(input: WebFetchMultiDigestInput): WebFetchDigestRequest {
  const [only] = input.documents;
  if (input.documents.length === 1 && only !== undefined) return buildWebFetchDigestRequest({ text: only.text, prompt: input.prompt, url: only.url, ...(input.guidelines === undefined ? {} : { guidelines: input.guidelines }) });
  return { system: undefined, messages: [{ role: "user", content: webFetchMultiDigestPrompt(input.documents, input.prompt, input.guidelines ?? "strict") }] };
}
