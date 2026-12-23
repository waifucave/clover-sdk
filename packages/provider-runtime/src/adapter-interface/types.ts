// THE MODEL ADAPTER INTERFACE (Clover spec §3.3, §5.2, §5.4): what a model plugin's adapter implements.
//
// It replaces `ProviderAdapter`'s one assumption that cannot survive plugins: that an adapter holds the
// key. `ProviderAdapter` is handed a `ProviderContext` with a `CredentialStore` and an `authRef`, reads
// the material and writes it into a header itself. A model plugin's adapter runs in the shared plugin
// host, whose workers are not isolated from each other's memory (§5.2), so it is handed a KEYED FETCH
// instead: `ctx.fetch(url, init, { auth })` goes out through the core, which adds the named `auth`
// entry's key or token, reaches only the plugin's `network:` hosts, refuses a redirect elsewhere,
// streams both ways with no time limit while data flows, and after a 401 gets a newer token and
// retries once (§5.4). The adapter never sees a key, a token or a refresh token.
//
// THE ONE EXCEPTION is an adapter that must SIGN with the secret (AWS SigV4 for Bedrock): it runs in a
// process of its own (`own-process/`), where `ctx.secrets.get(name)` reads the plugin's own secret
// (§5.4). `secrets` is absent everywhere else, by construction: a worker's context has no such member.
//
// Everything an adapter is handed and returns is structured-clone data except `fetch`, `signal`,
// `log` and the streamed `Response`, so the plugin host can carry a call across its IPC (§5.2).
//
// VERSIONED. `MODEL_ADAPTER_INTERFACE_VERSION` is the contract number; a change that is not purely
// additive bumps it, and `interface.test.ts` pins the shape (member names and kinds) so an accidental
// change fails a test before it reaches a plugin.
import type { CatalogRow, ProviderProtocol, ToolCalling } from "@waifucave/clover-provider-catalog";
import type { KeyedFetchError } from "./keyed-rules.ts";
import type { ConnectionProfile, CredentialMaterial, CredentialStatus, DiscoveryContext, ModelCatalogResult, ProviderContext, ProviderEvent, ProviderFamily, TurnRequest } from "../types.ts";

/** The contract number of this interface. A plugin states the one it was built against. */
export const MODEL_ADAPTER_INTERFACE_VERSION = 1 as const;

/**
 * What a keyed request carries. A deliberate SUBSET of `RequestInit`: headers are a plain record (data
 * that crosses IPC), and the body is a string, bytes, or a stream (which the keyed fetch streams out as
 * it is read, with no time limit while data flows). No `redirect` (the keyed fetch decides) and no
 * `credentials`/`mode`/`cache` (browser concepts with no meaning here).
 */
export interface KeyedFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array | ReadableStream<Uint8Array> | null;
  signal?: AbortSignal;
}

/**
 * A request names WHICH key, never where it goes: an `auth` entry's placement is declared once, in the
 * plugin's manifest, held by the core, and taken from a closed list of headers (`KEY_HEADERS`).
 */
export interface KeyedFetchOptions {
  /**
   * Which of the plugin's `auth` entries to add, by its `secret` name. ABSENT: the plugin's only one
   * (a refusal when it has several, `ambiguous_auth`; nothing when it has none). `false`: no key at all,
   * for a public endpoint of a plugin that has one.
   */
  auth?: string | false;
  /**
   * How long silence (no data either way) may last before `idle_timeout`. Held to 1 s - 30 min
   * (`MIN_KEYED_IDLE_TIMEOUT_MS`, `MAX_KEYED_IDLE_TIMEOUT_MS`): a shorter one is raised, a longer one
   * lowered. Absent: the host's limit, five minutes by default.
   */
  idleTimeoutMs?: number;
}

/** Spec §5.4's `net.fetch(url, init, { auth })`: the only door an adapter has to the network. */
export type KeyedFetch = (url: string, init?: KeyedFetchInit, options?: KeyedFetchOptions) => Promise<Response>;

/**
 * What a keyed socket's handshake carries: headers as a plain record (the key is added by the door, as for the
 * keyed fetch), the sub-protocols offered, and an abort for the OPEN only (an open socket ends with `close`).
 */
export interface KeyedSocketInit {
  headers?: Record<string, string>;
  protocols?: string[];
  signal?: AbortSignal;
}

/**
 * As `KeyedFetchOptions`: which `auth` entry, and how long silence (no data message either way) may last. `bytes`: the
 * socket carries binary messages too (additive); a host that can't refuses it or opens one without `sendBytes`.
 */
export interface KeyedSocketOptions {
  auth?: string | false;
  idleTimeoutMs?: number;
  bytes?: boolean;
}

/**
 * An open keyed socket: text messages, and binary ones (`sendBytes`, `onbytes`) where it was opened with `bytes`, each
 * at most 16 MiB either way, or the host's lower limit. The handshake's answer is never
 * handed over (only the sub-protocol the server agreed, `""` for none). `send` is false when the socket is
 * closed or the text is over the limit (nothing is sent then). `onclose` runs once; its `error` says why when
 * the socket did not close cleanly (`idle_timeout`, `network`, `refused`). `time`: it was open as long as a socket may
 * be, and nothing is wrong: another can be opened. `waiting`: bytes sent that haven't left yet, for a sender that
 * would sooner drop some than fall behind.
 */
export interface KeyedSocket {
  readonly protocol: string;
  send(text: string): boolean;
  sendBytes?(bytes: Uint8Array): boolean;
  readonly waiting?: number;
  close(code?: number, reason?: string): void;
  onmessage?: ((text: string) => void) | undefined;
  onbytes?: ((bytes: Uint8Array) => void) | undefined;
  onclose?: ((info: { code: number; reason: string; error?: KeyedFetchError; time?: true }) => void) | undefined;
}

/**
 * The keyed fetch's WebSocket twin: a socket to one of the plugin's declared hosts (`wss:`, plain `ws:` only to
 * loopback) with the named `auth` entry's key on the handshake, where its manifest says. It resolves once the
 * handshake is accepted, and fails with a `KeyedFetchError` otherwise.
 */
export type KeyedSocketOpen = (url: string, init?: KeyedSocketInit, options?: KeyedSocketOptions) => Promise<KeyedSocket>;

/** Spec §5.4's `secrets.get(name)`: the plugin's own secret, by name. Only in a process of the plugin's own. */
export interface AdapterSecrets {
  get(name: string): Promise<CredentialMaterial | null>;
}

/** What every adapter call is handed. */
export interface AdapterContext {
  /** Non-secret connection metadata: region, project, deployment, a user endpoint (`baseUrl`). */
  connection: ConnectionProfile;
  /** The keyed fetch. Every request the adapter makes goes through it. */
  fetch: KeyedFetch;
  /**
   * The keyed socket, where the host offers one (an additive member: interface version 1 still). ABSENT: the
   * adapter makes every request over `fetch` (a Responses turn runs over HTTP).
   */
  socket?: KeyedSocketOpen;
  /**
   * PRESENT ONLY in a process of the plugin's own, for an adapter that must sign with its secret
   * (§5.2). A worker in the shared plugin host is never handed it.
   */
  secrets?: AdapterSecrets;
  /** Mid-stream silence longer than this is a typed stall (the adapter's own watchdog, as today). */
  stallTimeoutMs: number;
  /** Telemetry: identifiers and counts only, as `ProviderContext.log`. */
  log: ProviderContext["log"];
}

export interface AdapterDiscoveryContext extends AdapterContext {
  signal?: AbortSignal;
  /** Discovery responses MUST be size-, time- and item-bounded. Not advisory. */
  limits: DiscoveryContext["limits"];
}

/**
 * A model adapter. The same members as `ProviderAdapter`, with the credential arguments gone:
 * `validateCredential` checks the key or token behind the plugin's `auth` entry (a cheap
 * authenticated call through `ctx.fetch`), since the adapter has no reference to name.
 */
export interface ModelAdapter {
  readonly interfaceVersion: typeof MODEL_ADAPTER_INTERFACE_VERSION;
  readonly id: string;
  readonly version: string;
  readonly family: ProviderFamily;
  readonly protocol: ProviderProtocol;
  validateCredential(ctx: AdapterContext): Promise<CredentialStatus>;
  listModels(ctx: AdapterDiscoveryContext): Promise<ModelCatalogResult>;
  streamTurn(req: TurnRequest, ctx: AdapterContext): AsyncIterable<ProviderEvent>;
  /** Optional. A REAL count when the provider offers one; never an estimate. */
  countTokens?(req: TurnRequest, ctx: AdapterContext): Promise<number>;
  /** Map onto the model's VERIFIED effort vocabulary, or refuse BEFORE a request is sent. */
  mapEffort(effort: TurnRequest["effort"], model: CatalogRow): { ok: true; value: unknown } | { ok: false; reason: string };
  capabilities(model: CatalogRow): { toolCalling: ToolCalling; continuationDomain?: string; readableState: "none" | "summary" | "full-exposed" };
}
