// What the post readers share: the context a host passes, the one request a reader makes, and the bounded read of
// its answer. A reader only ever asks the site's own public address for a post (no account, no key); every address
// goes through the same checks as any media address (`checkAddress`: https, the unfetchable list, the blocked
// domains) and then through the host's own fetch, which keeps the host's network guard.
import { checkAddress, MediaError, type CoreFetch } from "../media.ts";
import type { MediaWords } from "../contract.ts";
import type { WebDocument } from "../document.ts";
import type { SignInSeam } from "../extract/seam.ts";

export interface PostCtx {
  /** The host's fetch (it must refuse private addresses on every hop). */
  fetch: CoreFetch;
  signal: AbortSignal;
  /** The host's blocked domains; the shipped list is added to them. */
  blocked: () => readonly string[];
  words?: Partial<MediaWords>;
  /** The host's sign-in seam: after a site refused without the person's sign-in (never before), a reader that can use
   *  their cookies asks `cookies` once and retries through `cookieFetch`. Absent, or without `cookieFetch`: never asked. */
  signIn?: Pick<SignInSeam, "cookies" | "cookieFetch">;
  /** The clock, in seconds, for a jar's expiry (a test's fixed one). */
  nowSec?: () => number;
}

/** A post reader: `match` says whether an address is a post it reads; `read` makes its document. */
export interface PostReader {
  site: string;
  match(url: URL): boolean;
  read(ctx: PostCtx, url: URL): Promise<WebDocument>;
}

/** The most a reader reads of one answer: a post's thread with its first page of replies is far below it. */
export const POST_ANSWER_MAX_BYTES = 16 * 1024 * 1024;

/** One GET of a site's public address, its answer read up to `POST_ANSWER_MAX_BYTES`. With `cookie` (a header made from
 *  the jar the seam gave), the GET goes through the seam's `cookieFetch` instead of the public fetch. `retryAfterMs`: the
 *  wait the site asks for, when it names one in seconds. */
export async function getText(ctx: PostCtx, raw: string, cookie?: string, more: Record<string, string> = {}): Promise<{ status: number; text: string; type: string; retryAfterMs?: number }> {
  const c = checkAddress(raw, raw, ctx.blocked(), ctx.words);
  if (!c.ok) throw new MediaError(`${raw} ${c.reason}`);
  const fetchFn = cookie === undefined ? ctx.fetch : ctx.signIn?.cookieFetch;
  if (fetchFn === undefined) throw new MediaError("no fetch for a request with the person's cookies was given");
  const headers: Record<string, string> = { accept: "application/json, text/html;q=0.9, */*;q=0.5", ...more, ...(cookie === undefined ? {} : { cookie }) };
  const res = await fetchFn(c.url.href, { signal: ctx.signal, headers });
  const type = res.headers.get("content-type") ?? "";
  const after = Number(res.headers.get("retry-after") ?? NaN);
  const wait = Number.isFinite(after) && after >= 0 ? { retryAfterMs: after * 1000 } : {};
  if (res.body === null) return { status: res.status, text: "", type, ...wait };
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    got += value.byteLength;
    if (got > POST_ANSWER_MAX_BYTES) {
      await reader.cancel().catch(() => {});
      throw new MediaError(`${c.url.host} answered with more than ${POST_ANSWER_MAX_BYTES} bytes for one post`);
    }
    parts.push(value);
  }
  const all = new Uint8Array(got);
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.byteLength; }
  return { status: res.status, text: new TextDecoder().decode(all), type, ...wait };
}

/** A JSON answer, or `undefined` when the text is not JSON. */
export function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
export const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
export const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
