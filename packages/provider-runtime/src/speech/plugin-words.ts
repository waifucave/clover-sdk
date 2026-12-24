// What the handlers of a speech plugin share: the person's key that stays with the host, and what went wrong in one plain sentence. A sentence holds neither the
// sound, nor the words, nor anything the provider sent.
import { randomUUID } from "node:crypto";
import { keyedSocketDoor, keyedTransport } from "../adapter-interface/keyed-bridge.ts";
import type { ModelHandlerContext } from "../adapter-interface/plugin-handlers.ts";
import type { KeyedFetch } from "../adapter-interface/types.ts";
import { ProviderRequestError, runWithProviderTransport } from "../http.ts";
import { runWithProviderSocket } from "../socket-transport.ts";

/** What these handlers use of the host's handler context. */
export type SpeechHandlerContext = { readonly signal: AbortSignal; readonly api: { readonly net: Pick<ModelHandlerContext["api"]["net"], "fetch"> } };
/** The same, for what is held over a socket: the host's keyed one. */
export type SpeechSocketContext = { readonly signal: AbortSignal; readonly api: { readonly net: Required<Pick<ModelHandlerContext["api"]["net"], "fetch" | "socket">> } };

/** How long `ready` waits for the provider before it takes the key as good: a slow network isn't the person's set-up. */
const READY_MS = 5_000;

export interface Doing {
  /** The provider, as the person knows it ("OpenAI"). */
  name: string;
  /** "To write down what you say", "To speak". */
  aim: string;
  /** What an account isn't let: "write down speech", "speak". */
  what: string;
  /** What didn't come about: "write it down", "speak it". */
  it: string;
}
export const keyless = (name: string): string => `add your ${name} key in Settings first`;

/** Why it came to nothing, as the person can act on it. */
export function whyNot(err: unknown, d: Doing): string {
  const e = err instanceof ProviderRequestError ? err : undefined;
  if (e?.code === "auth" && e.status === undefined) return `${d.aim}, ${keyless(d.name)}.`;
  if (e?.code === "billing") return `Your ${d.name} account has no credit left.`;
  if (e?.status === 401) return `${d.name} didn't take your key.`;
  if (e?.status === 403 || e?.status === 404) return `${d.name} doesn't let your account ${d.what}.`;
  if (e?.code === "rate_limit") return `${d.name} is busy. Try again in a moment.`;
  if (e?.code === "network" || e?.code === "timeout" || e?.code === "stall") return `${d.name} couldn't be reached.`;
  return `${d.name} couldn't ${d.it}.`;
}

/** Runs a call of this package's with the host's keyed fetch: it is given a placeholder, and the host puts the key where that stands. */
export function withHostKey<T>(ctx: SpeechHandlerContext, auth: string, call: (placeholder: string) => T): T {
  // Any text no request holds by itself.
  const placeholder = `speech-key-${randomUUID()}`;
  const fetch: KeyedFetch = (url, init, options) => ctx.api.net.fetch(url, init as RequestInit | undefined, options);
  return runWithProviderTransport(keyedTransport(fetch, placeholder, auth), () => call(placeholder));
}

/** The same for what opens a socket. */
export function withHostSocket<T>(ctx: SpeechSocketContext, auth: string, call: (placeholder: string) => T): T {
  return withHostKey(ctx, auth, (placeholder) => runWithProviderSocket(keyedSocketDoor((url, init, options) => ctx.api.net.socket(url, init, options), placeholder, auth), () => call(placeholder)));
}

/** Why the key isn't good, or `undefined`. A free request that asks for it: one that is refused is said here; anything else isn't the person's set-up, and the first real call says what it is. */
export async function keyTrouble(ctx: SpeechHandlerContext, url: string, auth: string, name: string): Promise<string | undefined> {
  try {
    const res = await ctx.api.net.fetch(url, { signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(READY_MS)]) }, { auth });
    await res.body?.cancel().catch(() => undefined);
    return res.status === 401 ? `${name} didn't take your key` : undefined;
  } catch (err) {
    return (err as { code?: unknown } | null)?.code === "no_credential" ? keyless(name) : undefined;
  }
}
