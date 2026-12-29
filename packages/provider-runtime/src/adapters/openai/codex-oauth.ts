// `codex-oauth@1` — the Responses API over the ChatGPT Codex backend, on a ChatGPT subscription.
//
// Ported from Norma's `packages/core/src/providers/codex-oauth.ts`. The wire mapping is the
// family's own (`responses.ts`) rather than a second copy — that is the whole point of R6-16's "one
// adapter family per protocol": what makes this a distinct ADAPTER is its credential lifecycle, its
// privileged headers, and the fact that its rate limit is a SUBSCRIPTION state rather than an HTTP
// condition.
//
// Four things worth stating, because each is a rule rather than an implementation detail:
//
//   THE LOGIN FLOW IS HOST-INVOKED. `startCodexLogin(store, { openUrl })` is called by the host, not
//     by a turn. A turn that finds no credential REFUSES with `auth` and says what to run; it never
//     opens a browser on its own behalf, which would be a UI action taken by a library.
//
//   TOKENS LIVE UNDER `codex-oauth:<accountId>`. One Keychain record per provider/account (R6-10),
//     written through the `CredentialStore` — this file never touches `Bun.secrets`, and cannot: the
//     Keychain-backed store is a runtime-side deliverable, deliberately outside this package.
//
//   A 401 REFRESHES EXACTLY ONCE, OUTSIDE THE RETRY BUDGET. It is not a retry — the request was
//     answered, and what changes is the credential, not the timing. `openStream`'s `recover` hook is
//     that door, and it fires once per attempt.
//
//   THE QUOTA MANAGER IS THE ONE PRODUCER OF `rate_limit` (R6-B). An HTTP 429 from this backend is
//     still an `api_retry` with `error_status: 429` like everywhere else; what the quota manager
//     ADDS is the subscription-shaped state the pinned frame actually describes.

import { withHistoryRecovery } from "../history-recovery.ts";
import { completeToolRounds } from "../tool-rounds.ts";
import type { WinterModelDescriptor } from "@waifucave/clover-provider-catalog";
import type { CredentialMaterial, CredentialRef, CredentialStatus, CredentialStore, DiscoveryContext, ModelCatalogResult, ProviderAdapter, ProviderContext, ProviderEvent, TurnRequest } from "../../types.ts";
import { retryDelayFromHeaders } from "../../errors.ts";
import { CODEX, CODEX_MODELS, CODEX_MODELS_CLIENT_VERSION, codexCredentialAccount } from "./codex-config.ts";
import { fetchDocument } from "../../http.ts";
import { speedListUnreadNote, speedNotListedNote, variantOf } from "../speed.ts";
import { refreshTokens, runLoginFlow, type OAuthTokens } from "./pkce.ts";
import { refreshOauthMaterial } from "../oauth/refresh.ts";
import { QuotaManager, quotaEvent } from "./quota.ts";
import { assertConfigurationUpdates, assertResponsesToolFeatures, buildResponsesBody, privilegedHeaders, responsesSocketFor, responsesStreamTools, streamResponsesTurn, toolResultImagesFor, type ResponsesInputOptions, type ResponsesTurnPlan } from "./responses.ts";
import type { ResponsesWebSocketOptions } from "./responses-websocket.ts";
import { identityFor } from "./shared.ts";
import { activeWinterIdentity, PRODUCT_TOKEN_RE } from "../../identity.ts";
import { FIRST_PARTY_ORIGINATORS } from "../../winter-defaults.ts";
import {
  EventQueue,
  assertRepresentableTools,
  assertWithinLimits,
  buildHeaders,
  capabilitiesFrom,
  capabilityRefusal,
  errorEvent,
  mapEffortAgainst,
  resolveAuth,
  resolveEndpoint,
  resolveReasoning,
  type OpenAiAdapterOptions,
} from "./shared.ts";

export interface CodexAdapterOptions extends OpenAiAdapterOptions {
  /** The token endpoint. Injectable for a fixture; the production value is `CODEX.tokenUrl`. */
  tokenUrl?: string;
  /** Shared across turns so the subscription state survives one. A fixture may inject its own clock. */
  quota?: QuotaManager;
  /**
   * Clover A-M2: the `originator` this adapter sends, whatever identity its process has: Clover's Codex model
   * plugin sets `"clover"` (spec §3.3), since a plugin host process is not the core's. Never a first party
   * (`FIRST_PARTY_ORIGINATORS`): such a value refuses construction. Absent: the running product's identity.
   */
  originator?: string;
  /**
   * 2026-12-11: the Responses WebSocket mode (`responses-websocket.ts`), on when the `codex-oauth` row takes it
   * (`websocket: "responses"`); `enabled: false` turns it off. The handshake carries `CODEX.socketHeaders` in place of
   * the HTTP request's `OpenAI-Beta`.
   */
  websocket?: ResponsesWebSocketOptions;
}

/** How a codex credential is stored: one `oauth` material under `codex-oauth:<accountId>`. */
export function codexCredentialRef(accountId: string, service?: string): Extract<CredentialRef, { kind: "keychain" }> {
  return { kind: "keychain", account: codexCredentialAccount(accountId), ...(service !== undefined ? { service } : {}) };
}

export interface CodexLoginOptions {
  openUrl: (url: string) => Promise<void>;
  /** Overridden by a fixture; production uses `CODEX`'s own values. */
  authorizeUrl?: string;
  tokenUrl?: string;
  callbackPort?: number;
  fallbackCallbackPort?: number;
  timeoutMs?: number;
  /** The Keychain service the record lands in — `config.keychainService` from the host. */
  service?: string;
  onAuthStatus?: (status: { isAuthenticating: boolean; output?: string[]; error?: string }) => void;
}

export interface CodexLoginResult {
  ref: Extract<CredentialRef, { kind: "keychain" }>;
  accountId: string;
  expiresAt: number;
}

/**
 * The host-invoked login. Runs the PKCE loopback flow and PERSISTS the result through the
 * credential store, returning the ref a session should be configured with.
 *
 * An account id is required to name the record: without one there is no per-account slot, and R6-10
 * is explicit that a credential occupies one record per provider/account rather than a shared global
 * slot. A token exchange that returned no id token is therefore a refusal, not a fallback to some
 * default name.
 */
export async function startCodexLogin(store: CredentialStore, options: CodexLoginOptions): Promise<CodexLoginResult> {
  const tokens = await runLoginFlow({
    // P7a pre-publish (N1): the DEVELOPER-facing identifier for `BunRequiredError.functionName`.
    // Round 3 wrote it into `label` instead, which `LoginConfig.label`'s own doc reserves for
    // USER-FACING prose -- so a codex user reading a timeout was told "the startCodexLogin login
    // timed out": a function name where a product name goes. `label` is left DEFAULTED to `"codex"`
    // here, so every user-facing string is byte-identical to before round 3.
    functionName: "startCodexLogin",
    clientId: CODEX.clientId,
    authorizeUrl: options.authorizeUrl ?? CODEX.authorizeUrl,
    tokenUrl: options.tokenUrl ?? CODEX.tokenUrl,
    callbackPort: options.callbackPort ?? CODEX.callbackPort,
    ...(options.callbackPort === 0 ? {} : { fallbackCallbackPort: options.fallbackCallbackPort ?? CODEX.fallbackCallbackPort }),
    scope: CODEX.scope,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    openUrl: options.openUrl,
    ...(options.onAuthStatus !== undefined ? { onAuthStatus: options.onAuthStatus } : {}),
  });
  if (tokens.accountId === undefined) {
    throw capabilityRefusal("the codex token exchange returned no ChatGPT account id, so the credential has no per-account record to occupy (R6-10)");
  }
  const ref = codexCredentialRef(tokens.accountId, options.service);
  await store.set(ref, materialFor(tokens));
  return { ref, accountId: tokens.accountId, expiresAt: tokens.expiresAt };
}

function materialFor(tokens: OAuthTokens): Extract<CredentialMaterial, { kind: "oauth" }> {
  return {
    kind: "oauth",
    accessToken: tokens.accessToken,
    ...(tokens.refreshToken !== undefined ? { refreshToken: tokens.refreshToken } : {}),
    ...(tokens.idToken !== undefined ? { idToken: tokens.idToken } : {}),
    ...(tokens.accountId !== undefined ? { accountId: tokens.accountId } : {}),
    expiresAt: tokens.expiresAt,
  };
}

export function createCodexOauthAdapter(options: CodexAdapterOptions): ProviderAdapter {
  // 0.0.65 (A-M2 review): the same rule an identity's `codexOriginator` is held to (identity.ts): a lowercase token,
  // so a spelling of a first party ("Codex", "codex_cli_rs ") can't slip past the first-party list.
  if (options.originator !== undefined && (!PRODUCT_TOKEN_RE.test(options.originator) || FIRST_PARTY_ORIGINATORS.includes(options.originator))) {
    throw new TypeError(`the codex originator ${JSON.stringify(options.originator)} must be a lowercase token of 1-32 chars that names no first party`);
  }
  const quota = options.quota ?? new QuotaManager();
  // 0.0.108: the account's service tiers per model, from the backend's own model list, kept a short while per account.
  const tierCache: TierCache = new Map();

  return {
    id: "winter.codex-oauth",
    version: "1",
    family: "openai",
    protocol: "openai-responses",

    async validateCredential(_ref: CredentialRef, ctx: ProviderContext): Promise<CredentialStatus> {
      // Validated LOCALLY rather than by a probe request: this backend has no cheap validation
      // endpoint, and spending a turn's quota to answer "is my login still good" is a real cost to
      // the user. What can be checked without a request is checked.
      const material = await ctx.credentials.get(ctx.authRef);
      if (material === null) return { ok: false, code: "missing", message: "no codex credential is configured — run the host's codex sign-in" };
      if (material.kind !== "oauth") return { ok: false, code: "unsupported", message: `codex-oauth needs an oauth credential, not "${material.kind}"` };
      if (material.expiresAt !== undefined && material.expiresAt <= Date.now() && material.refreshToken === undefined) {
        return { ok: false, code: "expired", message: "the codex credential has expired and carries no refresh token — sign in again" };
      }
      return { ok: true, ...(material.accountId !== undefined ? { accountId: material.accountId } : {}) };
    },

    async listModels(ctx: DiscoveryContext): Promise<ModelCatalogResult> {
      // A STATIC set, and `partial: false` is the honest value: the backend answers only these slugs
      // for a ChatGPT account, so this is the whole catalog for this credential rather than a page
      // of it. Its date lives in `codex-config.ts` beside the numbers it certifies.
      //
      // 0.0.108: each model also carries the service tiers the ACCOUNT's own model list shows for it
      // (`serviceTiers`), read live when the sign-in is at hand: what decides which faster-mode rows (the catalog's
      // `variant` rows, matched by their `of` and `value`) this account is offered. Unread: no `serviceTiers`.
      const tiers = await accountTiersFor(ctx, options, tierCache).catch(() => undefined);
      return {
        models: CODEX_MODELS.map((model) => ({
          id: model.id,
          contextWindow: model.contextWindow,
          inputModalities: model.supportsVision ? ["text", "image"] : ["text"],
          ...(tiers?.get(model.id) !== undefined ? { serviceTiers: [...tiers.get(model.id)!] } : {}),
        })),
        partial: false,
        cached: false,
        warnings: tiers === undefined ? ["the account's model list (its service tiers) could not be read"] : [],
      };
    },

    streamTurn: withHistoryRecovery("openai", (req, ctx) => {
      return codexTurn(req, ctx, options, quota, tierCache);
    }),

    mapEffort(effort: TurnRequest["effort"], model: WinterModelDescriptor) {
      const mapped = mapEffortAgainst(effort, model);
      return mapped.ok ? { ok: true as const, value: mapped.value } : mapped;
    },

    capabilities: capabilitiesFrom,
  };
}

async function* codexTurn(req: TurnRequest, ctx: ProviderContext, options: CodexAdapterOptions, quota: QuotaManager, tierCache: TierCache): AsyncIterable<ProviderEvent> {
  const queue = new EventQueue();
  let plan: ResponsesTurnPlan;
  let tokens: Extract<CredentialMaterial, { kind: "oauth" }>;
  /** The window the LAST refusal named, or `undefined` when it named none. */
  let retryAfterMs: number | undefined;
  try {
    req = completeToolRounds(req, ctx);
    const descriptor = options.descriptors?.(req.model, ctx.connection.providerId);
    assertRepresentableTools(req.tools);
    // WS-23 (midconv): the same per-message effort gate as `responsesTurn`. No codex-oauth row records
    // the item yet (the live probe decides), so an effort marker here is refused before the request.
    assertConfigurationUpdates(req, descriptor);
    assertResponsesToolFeatures(req, descriptor);
    const reasoning = resolveReasoning(req, descriptor);
    // The SAME set `responsesTurn` declares (minor 7): this adapter sends the identical body, so a
    // model that lists `include` or `tools` as unsupported must be refused here too.
    assertWithinLimits(req, descriptor, [
      ...(reasoning.enabled && reasoning.effort !== undefined ? ["reasoning", "reasoning.effort"] : []),
      ...(reasoning.summary !== undefined ? ["reasoning.summary"] : []),
      ...(reasoning.wantsEncryptedContent ? ["include"] : []),
      ...(req.maxOutputTokens !== undefined ? ["max_output_tokens"] : []),
      ...((req.tools?.length ?? 0) > 0 ? ["tools"] : []),
    ]);
    const endpoint = resolveEndpoint(ctx, options, CODEX.backendUrl);
    const auth = await resolveAuth(ctx, "bearer");
    if (auth.material === null) throw new CodexAuthRefusal("not signed in to a ChatGPT account — run the host's codex sign-in");
    if (auth.material.kind !== "oauth") throw new CodexAuthRefusal(`codex-oauth needs an oauth credential, not "${auth.material.kind}"`);
    tokens = auth.material;
    const inputOptions: ResponsesInputOptions = {
      toolResultImages: toolResultImagesFor("codex-oauth"),
      onOrphanReasoning: () => ctx.log({ kind: "provider.request.orphan-reasoning", providerId: ctx.connection.providerId }),
    };
    // 0.0.154: which cache a request belongs to, as the vendor's own client says it: every agent under a conversation goes
    // under the MAIN one's id, in the header and in the body, with a thread of its own (codex-rs `core/src/client.rs` at
    // f8cc658d46: `responses_session_id`, `session_derived_cache_key`). A lifetime is never asked of this backend.
    const cacheShared = req.cacheSession ?? req.cacheGroup;
    const { promptCacheOption: _life, ...cached } = { ...req, ...(cacheShared !== undefined ? { cacheGroup: cacheShared } : {}) };
    const body = buildResponsesBody(cached, reasoning, descriptor, { requireToolFields: true, ...inputOptions });
    // 0.0.108: a faster mode's tier goes out only where THIS account's own model list shows it for the model; otherwise
    // the request runs at standard speed and its usage says why.
    let speedNote: string | undefined;
    const variant = variantOf(descriptor);
    if (variant?.accountListed === true && body["service_tier"] !== undefined) {
      const tiers = await accountTiers(ctx, options, tierCache, endpoint, tokens, req.signal).catch(() => undefined);
      if (tiers?.get(variant.of)?.has(variant.value) !== true) {
        delete body["service_tier"];
        speedNote = tiers === undefined ? speedListUnreadNote(variant.label) : speedNotListedNote(variant.label);
      }
    }
    plan = {
      model: req.model,
      url: `${endpoint.baseUrl}/responses`,
      headers: codexHeaders(endpoint.policy, tokens, ctx, options, req.cacheKey, cacheShared),
      endpoint,
      ctx,
      options,
      // The codex backend REQUIRES the tool trio even with no tools (a live 400 otherwise, `responses.ts`
      // header) — the one surface `buildResponsesBody` does not omit it for.
      // Code-mode images: the Codex backend takes a tool result's image inside `function_call_output`
      // (`toolResultImagesFor`).
      body: JSON.stringify(body),
      ...(speedNote !== undefined ? { speedNote } : {}),
      streamTools: responsesStreamTools(req, descriptor),
      queue,
      beforeAttempt: async () => {
        // A known subscription window is waited out BEFORE the request rather than discovered by
        // being refused again — which is the whole value of tracking the state at all.
        await quota.waitIfLimited(req.signal);
      },
      recover: async (status) => {
        if (status !== 401 || tokens.refreshToken === undefined) return undefined;
        queue.push({ type: "auth_status", isAuthenticating: true, output: ["refreshing the codex token"] });
        try {
          const tokenUrl = options.tokenUrl ?? CODEX.tokenUrl;
          if (ctx.authRef.kind === "keychain") {
            // P6.5: the exchange, the MERGE and the write-back now live in the shared helper
            // (`adapters/oauth/refresh.ts`). The merge rule below is this file's own finding --
            // "a refresh grant usually returns no id token and may not rotate the refresh token, so
            // a missing field must NEVER clobber a known-good one" -- MOVED there rather than
            // copied, so the three OAuth rows P6.5 adds inherit it instead of rediscovering it.
            tokens = await refreshOauthMaterial({ store: ctx.credentials, ref: ctx.authRef, tokenUrl, clientId: CODEX.clientId });
          } else {
            // A host store answering `oauth` for a NON-keychain ref has nowhere durable to write
            // (R6-10 puts tokens in one Keychain record per provider/account), so this refresh stays
            // in memory for the life of the turn -- unchanged from before the extraction.
            const fresh = await refreshTokens(tokenUrl, CODEX.clientId, tokens.refreshToken);
            tokens = {
              ...tokens,
              accessToken: fresh.accessToken,
              expiresAt: fresh.expiresAt,
              ...(fresh.refreshToken !== undefined ? { refreshToken: fresh.refreshToken } : {}),
              ...(fresh.idToken !== undefined ? { idToken: fresh.idToken } : {}),
              ...(fresh.accountId !== undefined ? { accountId: fresh.accountId } : {}),
            };
          }
          queue.push({ type: "auth_status", isAuthenticating: false, output: ["codex token refreshed"] });
          return codexHeaders(endpoint.policy, tokens, ctx, options, req.cacheKey, cacheShared);
        } catch (err) {
          queue.push({ type: "auth_status", isAuthenticating: false, error: err instanceof Error ? err.message : String(err) });
          return undefined;
        }
      },
      // The window comes off the REFUSED RESPONSE'S OWN HEADER (finding I1), never off
      // `retry.retryDelayMs` — that value is `Retry-After` only when the backend sent one, and
      // Winter's full-jitter backoff otherwise, which would put local jitter on the pinned
      // `SDKRateLimitInfo.resetsAt` as a claim about when the subscription resumes. Absent header ->
      // `undefined` -> "limited, window unknown", with `resetsAt` omitted.
      onRefused: (response) => {
        if (response.status !== 429) return;
        retryAfterMs = retryDelayFromHeaders(response.headers);
      },
      onRateLimited: (_retry, q) => {
        // R6-B: the retry itself is the pinned 429 path. What this ADDS is the subscription state,
        // which is the only thing `rate_limit` is allowed to describe.
        quota.noteRateLimit(retryAfterMs);
        // Spent: a limit told inside a stream has no header of its own, and must not borrow this one.
        retryAfterMs = undefined;
        q.push(quotaEvent(quota.state()));
      },
      onSuccess: () => {
        // `hasPendingLimit()`, NOT `state()` (finding I2): by the time a retried turn completes the
        // backoff has slept the whole window, so `state()` reads `ok` and the recovery event became
        // unreachable under a real clock — visible only because both sleeps were mocked to 1 ms.
        const wasLimited = quota.hasPendingLimit();
        quota.noteRecovered();
        if (wasLimited) queue.push(quotaEvent({ kind: "ok" }));
      },
    };
    // 2026-12-11: the conversation's socket, LAST (it holds the conversation until the stream finishes it). Its
    // handshake carries the socket's beta value in place of the HTTP request's; `plan.headers` stays as it is, so a
    // turn that falls back to HTTP sends exactly what an HTTP-only turn sends.
    const socket = responsesSocketFor(options.websocket ?? {}, { req, ctx, options, descriptor, endpoint, url: plan.url, headers: withSocketBeta(plan.headers), inputOptions });
    if (socket !== undefined) plan.socket = socket;
  } catch (err) {
    yield errorEvent(err);
    return;
  }

  try {
    await quota.acquire(req.signal);
  } catch (err) {
    plan.socket?.finish();
    yield errorEvent(err);
    return;
  }
  try {
    for await (const event of streamResponsesTurn(plan, req.signal)) {
      // Review r1 finding 5: the seam's `inputTokens` is now the NON-cached part only, so the whole
      // prompt -- what this quota ledger always counted -- is the sum of the three.
      if (event.type === "usage") quota.accumulate(event.inputTokens + (event.cacheReadTokens ?? 0) + (event.cacheWriteTokens ?? 0), event.outputTokens);
      yield event;
    }
  } finally {
    quota.release();
  }
}

/** 0.0.108: per account id, when its model list was read and the service tier ids it shows per model slug. */
type TierCache = Map<string, { at: number; tiers: Map<string, Set<string>> }>;

/** How long an account's tier list is kept before it is read again. */
const TIER_LIST_TTL_MS = 10 * 60_000;
/** The model list is small; anything larger is not read. */
const TIER_LIST_MAX_BYTES = 2 * 1024 * 1024;
const TIER_LIST_MAX_MODELS = 500;
const TIER_LIST_MAX_TIERS = 16;
const TIER_LIST_TIMEOUT_MS = 10_000;
/** The deprecated `additional_speed_tiers` entry for Fast, and the tier id it stands for (codex-rs `SPEED_TIER_FAST`, `ServiceTier::Fast.request_value()`). */
const LEGACY_FAST_SPEED_TIER = "fast";
const FAST_TIER_ID = "priority";

/**
 * 0.0.108: the service tier ids the backend's own model list shows for each model, for THIS account (codex-rs
 * `ModelsResponse { models: [ModelInfo { slug, service_tiers: [{ id }], additional_speed_tiers }] }`). Kept per account
 * for `TIER_LIST_TTL_MS`. Throws when the list can't be read; bounded in bytes, models and tiers.
 */
async function accountTiers(
  ctx: ProviderContext,
  options: CodexAdapterOptions,
  cache: TierCache,
  endpoint: ResponsesTurnPlan["endpoint"],
  tokens: Extract<CredentialMaterial, { kind: "oauth" }>,
  signal?: AbortSignal,
): Promise<Map<string, Set<string>>> {
  const account = tokens.accountId ?? "";
  const kept = cache.get(account);
  if (kept !== undefined && Date.now() - kept.at < TIER_LIST_TTL_MS) return kept.tiers;
  const headers = { ...codexHeaders(endpoint.policy, tokens, ctx, options), accept: "application/json" };
  const res = await fetchDocument(`${endpoint.baseUrl}/models?client_version=${encodeURIComponent(CODEX_MODELS_CLIENT_VERSION)}`, {
    method: "GET",
    headers,
    policy: endpoint.policy,
    maxBodyBytes: TIER_LIST_MAX_BYTES,
    timeoutMs: TIER_LIST_TIMEOUT_MS,
    ...(signal !== undefined ? { signal } : {}),
  });
  if (!res.ok) {
    void res.body?.cancel().catch(() => {});
    throw new Error(`the codex model list answered ${res.status}`);
  }
  const tiers = parseAccountTiers(await res.json());
  cache.set(account, { at: Date.now(), tiers });
  return tiers;
}

/** The discovery door's reading of the same list: the sign-in from the discovery context. */
async function accountTiersFor(ctx: DiscoveryContext, options: CodexAdapterOptions, cache: TierCache): Promise<Map<string, Set<string>> | undefined> {
  const auth = await resolveAuth(ctx, "bearer");
  if (auth.material === null || auth.material.kind !== "oauth") return undefined;
  const endpoint = resolveEndpoint(ctx, options, CODEX.backendUrl);
  return accountTiers(ctx, options, cache, endpoint, auth.material, ctx.signal);
}

/** Reads `{ models: [{ slug, service_tiers: [{ id }], additional_speed_tiers }] }` defensively, within the bounds. */
export function parseAccountTiers(json: unknown): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const models = json !== null && typeof json === "object" ? (json as { models?: unknown }).models : undefined;
  if (!Array.isArray(models)) return out;
  for (const model of models.slice(0, TIER_LIST_MAX_MODELS)) {
    if (model === null || typeof model !== "object") continue;
    const m = model as { slug?: unknown; service_tiers?: unknown; additional_speed_tiers?: unknown };
    if (typeof m.slug !== "string" || m.slug.length === 0 || m.slug.length > 200) continue;
    const ids = new Set<string>();
    if (Array.isArray(m.service_tiers)) {
      for (const tier of m.service_tiers.slice(0, TIER_LIST_MAX_TIERS)) {
        const id = tier !== null && typeof tier === "object" ? (tier as { id?: unknown }).id : undefined;
        if (typeof id === "string" && id.length > 0 && id.length <= 64) ids.add(id);
      }
    }
    if (Array.isArray(m.additional_speed_tiers) && m.additional_speed_tiers.includes(LEGACY_FAST_SPEED_TIER)) ids.add(FAST_TIER_ID);
    out.set(m.slug, ids);
  }
  return out;
}

/** A codex auth refusal, shaped so `normalizeThrown` classifies it as `auth` rather than a bare network error. */
class CodexAuthRefusal extends Error {
  readonly code = "auth" as const;
  readonly retryable = false;
  constructor(message: string) {
    super(message);
    this.name = "CodexAuthRefusal";
  }
}

/**
 * The codex request headers.
 *
 * `OpenAI-Beta` is PROTOCOL (the surface cannot be spoken to without it). `originator` and
 * `chatgpt-account-id` are PRIVILEGED (R6-L): the first identifies this client to the reviewed
 * backend and the second names the operator's ChatGPT account, and neither has any business at a
 * base URL the reviewed catalog never named.
 */
/**
 * WS-23 (midconv, fix round 1, live L3): the Codex backend's CACHE AFFINITY rides a header, not the body.
 * The live probe read `cached_tokens: 0` on every turn of every chatgpt.com request -- plain repeat turns
 * included -- while api.openai.com cached normally with the same `prompt_cache_key`. codex-rs says why:
 * "ChatGPT derives cache affinity from the Responses session-id header" (`core/src/client.rs:599-600`),
 * and every request it sends carries `session-id` (its `prompt_cache_key` for a root session,
 * `core/src/client.rs:585-607`), `thread-id` and `x-client-request-id` (`codex-api/src/requests/headers.rs:5-13`,
 * `codex-api/src/endpoint/responses.rs:86-90`; asserted in `core/tests/suite/client.rs:1412-1466`). Winter
 * sends the same three, all the conversation's cache key (`TurnRequest.cacheKey`): opaque session/agent
 * ids, nothing about the account. Absent without a key, as before.
 */
/** A copy of `headers` with the WebSocket handshake's `OpenAI-Beta` value (`CODEX.socketHeaders`) in place of the HTTP one. */
function withSocketBeta(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) if (name.toLowerCase() !== "openai-beta") out[name] = value;
  return { ...out, ...CODEX.socketHeaders };
}

function codexCacheHeaders(cacheKey: string | undefined, cacheGroup?: string): Record<string, string> {
  if (cacheKey === undefined || cacheKey.length === 0) return {};
  // A subagent goes under its main conversation, a fork under its parent's cache; the thread is always its own.
  return { "session-id": cacheGroup ?? cacheKey, "thread-id": cacheKey, "x-client-request-id": cacheKey };
}

function codexHeaders(policy: ResponsesTurnPlan["endpoint"]["policy"], tokens: Extract<CredentialMaterial, { kind: "oauth" }>, ctx: ProviderContext, options: CodexAdapterOptions, cacheKey?: string, cacheGroup?: string): Record<string, string> {
  return buildHeaders({
    policy,
    protocol: { "content-type": "application/json", accept: "text/event-stream", "OpenAI-Beta": CODEX.headers["OpenAI-Beta"]!, authorization: `Bearer ${tokens.accessToken}`, ...codexCacheHeaders(cacheKey, cacheGroup) },
    // P7a (D19): the RUNNING product's originator, not the frozen table's — `CODEX.headers.originator`
    // is the default profile's value, evaluated at module load before any brand exists.
    privileged: { ...privilegedHeaders(options), originator: options.originator ?? activeWinterIdentity().codexOriginator, ...(tokens.accountId !== undefined ? { "chatgpt-account-id": tokens.accountId } : {}) },
    identity: identityFor(options, ctx),
    userSupplied: ctx.connection.headers,
  });
}
