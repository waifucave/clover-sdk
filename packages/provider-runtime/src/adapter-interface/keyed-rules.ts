// THE RULES THE KEYED DOORS SHARE: the keyed fetch (`keyed-fetch.ts`, spec §5.4's `net.fetch`) and the keyed
// socket (`keyed-socket.ts`, its WebSocket twin) add a plugin's key the same way, from the same `auth` entries,
// and fail with the same closed list of codes. What is here is what both read:
//
//   * an `auth` entry: its token source and its placement, the placement taken from a closed list of headers
//     (`KEY_HEADERS`) and declared once, in the plugin's manifest, never per request;
//   * which entry a request uses (`auth` absent: the only one; a name: that one; `false`: none);
//   * the current token, read with the caller's abort in force;
//   * a request's own idle limit, held to 1 s - 30 min;
//   * `KeyedFetchError`, every failure's one type, with a closed `code` and never a key, a token or a body.
//
// `keyed-fetch.ts` re-exports every name here, so a caller that imported them from there still does.

/** One key or token, with the generation the source gave it (a newer token has a higher one). */
export interface KeyedToken {
  value: string;
  generation: number;
}

/** Where one `auth` entry's key or token comes from: the core's secret store and refresher. */
export interface KeyedTokenSource {
  /** The current key or token, or `null` when nothing is stored. */
  current(): Promise<KeyedToken | null>;
  /** A token NEWER than `generation` (after a 401), or `null` when there is none. */
  newer(generation: number): Promise<KeyedToken | null>;
}

/** The only headers a key may go in (rule 2). */
export const KEY_HEADERS = ["authorization", "x-api-key", "api-key", "x-goog-api-key", "xi-api-key"] as const;
export type KeyHeader = (typeof KEY_HEADERS)[number];

/** Where an `auth` entry's key goes: declared once per entry, never per request. */
export type KeyPlacement = { header: "authorization"; scheme?: string } | { header: Exclude<KeyHeader, "authorization"> };

/** `Authorization: Bearer <key>`: the placement of an entry that declares none. */
export const DEFAULT_KEY_PLACEMENT: KeyPlacement = { header: "authorization", scheme: "Bearer" };

/** One `auth` entry as the core holds it: its token source and its declared placement. */
export interface KeyedAuthEntry {
  source: KeyedTokenSource;
  placement?: KeyPlacement;
}

export type KeyedFetchErrorCode =
  | "host_not_declared"
  | "insecure_url"
  | "redirect_refused"
  | "unknown_auth"
  | "ambiguous_auth"
  | "no_credential"
  | "credential_header"
  | "idle_timeout"
  | "aborted"
  | "network"
  | "refused";

export class KeyedFetchError extends Error {
  readonly code: KeyedFetchErrorCode;
  /**
   * The HTTP status of a refused WebSocket handshake (the keyed socket's `refused`), and nothing else of its
   * answer: no header, no body. Absent everywhere else.
   */
  declare readonly status?: number;
  constructor(code: KeyedFetchErrorCode, message: string, status?: number) {
    super(message);
    this.name = "KeyedFetchError";
    this.code = code;
    if (status !== undefined) Object.assign(this, { status });
  }
}

export const DEFAULT_KEYED_IDLE_TIMEOUT_MS = 300_000;
/** The shortest idle limit a request may ask for: below this, a request is held to it. */
export const MIN_KEYED_IDLE_TIMEOUT_MS = 1_000;
/** The longest idle limit a request may ask for: a silent server holds a socket no longer than this. */
export const MAX_KEYED_IDLE_TIMEOUT_MS = 1_800_000;

/**
 * A request's own `idleTimeoutMs`, held to `MIN_KEYED_IDLE_TIMEOUT_MS` - `MAX_KEYED_IDLE_TIMEOUT_MS` (1 s -
 * 30 min); anything that is not a number (NaN included) is the default, five minutes. Lane B's `net.fetch`
 * holds the option to the same bounds.
 */
export function clampKeyedIdleTimeoutMs(requested: unknown): number {
  if (typeof requested !== "number" || Number.isNaN(requested)) return DEFAULT_KEYED_IDLE_TIMEOUT_MS;
  return Math.min(MAX_KEYED_IDLE_TIMEOUT_MS, Math.max(MIN_KEYED_IDLE_TIMEOUT_MS, Math.round(requested)));
}

/** An HTTP auth scheme: an RFC 9110 token (the same rule as the core's `net.fetch`, lane B's plugin SDK). */
export const AUTH_SCHEME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,32}$/;

/** An `auth` entry with its placement checked: the header (one of `KEY_HEADERS`) and the scheme, if any. */
export interface CheckedAuthEntry {
  source: KeyedTokenSource;
  header: KeyHeader;
  scheme: string | undefined;
}

/** The entry's placement, checked against the closed list; a placement off it refuses the config (TypeError). */
export function checkedPlacement(name: string, placement: KeyPlacement | undefined): { header: KeyHeader; scheme: string | undefined } {
  const p = placement ?? DEFAULT_KEY_PLACEMENT;
  const header = String(p.header).toLowerCase();
  if (!(KEY_HEADERS as readonly string[]).includes(header)) {
    throw new TypeError(`auth entry ${JSON.stringify(name)}: a key goes only in ${KEY_HEADERS.join(", ")}, not ${JSON.stringify(p.header)}`);
  }
  if (header !== "authorization") {
    if ("scheme" in p && (p as { scheme?: unknown }).scheme !== undefined) throw new TypeError(`auth entry ${JSON.stringify(name)}: only authorization takes a scheme`);
    return { header: header as KeyHeader, scheme: undefined };
  }
  const scheme = (p as { scheme?: string }).scheme ?? "Bearer";
  if (!AUTH_SCHEME_RE.test(scheme)) throw new TypeError(`auth entry ${JSON.stringify(name)}: ${JSON.stringify(scheme)} is not an auth scheme`);
  return { header: "authorization", scheme };
}

/** Every entry of a config, its placement checked (a bad one refuses the whole config). */
export function checkedAuthEntries(auth: Readonly<Record<string, KeyedAuthEntry>> | undefined): Map<string, CheckedAuthEntry> {
  const entries = new Map<string, CheckedAuthEntry>();
  for (const [name, entry] of Object.entries(auth ?? {})) entries.set(name, { source: entry.source, ...checkedPlacement(name, entry.placement) });
  return entries;
}

/**
 * The entry a request uses: `false` none; a name that entry (`unknown_auth` when there is none); absent the
 * only one, nothing when there are none, and `ambiguous_auth` when there are several.
 */
export function pickAuthEntry(entries: ReadonlyMap<string, CheckedAuthEntry>, auth: string | false | undefined): CheckedAuthEntry | undefined {
  if (auth === false) return undefined;
  if (typeof auth === "string") {
    const entry = entries.get(auth);
    if (entry === undefined) throw new KeyedFetchError("unknown_auth", `this plugin has no auth entry named ${JSON.stringify(auth)}`);
    return entry;
  }
  if (entries.size === 1) return [...entries.values()][0];
  if (entries.size > 1) throw new KeyedFetchError("ambiguous_auth", `this plugin has ${entries.size} auth entries; name the one to add`);
  return undefined;
}

/** The value the entry's header carries for `token`: the token, or `<scheme> <token>`. */
export function keyHeaderValue(entry: CheckedAuthEntry, token: KeyedToken): string {
  return entry.scheme === undefined ? token.value : `${entry.scheme} ${token.value}`;
}

/** The entry's current token, with the caller's abort in force; `no_credential` when there is none. */
export async function currentToken(entry: CheckedAuthEntry, signal: AbortSignal | undefined): Promise<KeyedToken> {
  let token: KeyedToken | null;
  try {
    token = await raceAbort(entry.source.current(), signal);
  } catch (err) {
    if (err instanceof KeyedFetchError) throw err;
    throw new KeyedFetchError("no_credential", "the key or token for this plugin's auth entry could not be read");
  }
  if (token === null) throw new KeyedFetchError("no_credential", "no key or token is stored for this plugin's auth entry; sign in first");
  return token;
}

/** A token newer than `token` (after a 401), or `null`; the caller's abort in force. */
export async function newerToken(entry: CheckedAuthEntry, token: KeyedToken, signal: AbortSignal | undefined): Promise<KeyedToken | null> {
  let next: KeyedToken | null;
  try {
    next = await raceAbort(entry.source.newer(token.generation), signal);
  } catch (err) {
    if (err instanceof KeyedFetchError) throw err;
    throw new KeyedFetchError("no_credential", "a newer key or token for this plugin's auth entry could not be read");
  }
  return next !== null && next.generation > token.generation ? next : null;
}

/** Rejects with `aborted` when `signal` fires first; never leaves a listener behind. */
export function raceAbort<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work;
  if (signal.aborted) return Promise.reject(new KeyedFetchError("aborted", "the request was aborted by the caller"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new KeyedFetchError("aborted", "the request was aborted by the caller"));
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}
