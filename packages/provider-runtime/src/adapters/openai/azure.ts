// `azure-openai@1` (R6-16 / ruling R6-A) — Azure OpenAI as a CONNECTION-PROFILE VARIANT over this
// lane's own Responses and Chat adapters, never a third wire mapping.
//
// That framing is the ruling, and it is also what the code does: the request bodies, the stream
// mappers, the effort and thinking rules and the refusals are all the family's. What Azure changes
// is addressing and auth, which is exactly the shape a connection profile describes:
//
//   TWO SURFACES, CHOSEN BY `apiVersion`. The classic one is the DEPLOYMENT PATH —
//     `{base}/openai/deployments/<deployment>/chat/completions?api-version=<v>` — where the model is
//     named by the deployment rather than in the body. `apiVersion: "preview"` selects the newer
//     `/openai/v1` surface, which speaks Responses and takes the model in the body like every other
//     OpenAI endpoint.
//
//   The general availability v1 endpoint is versioned by its path. Dated and preview endpoints
//     still take an api-version query. https://learn.microsoft.com/azure/ai-foundry/openai/api-version-lifecycle
//
//   AUTH IS EITHER A KEY OR AN ENTRA BEARER. A resource key rides Azure's own `api-key` header; a
//     Microsoft Entra token arrives as `{ kind: "bearer" }` and rides `Authorization`. Both are
//     PROTOCOL headers (an endpoint cannot be spoken to without one), so neither goes through
//     `applyPrivilegedHeaders` — and neither is a reason to relax the origin-change rule, which
//     `stripCredentialHeaders` still owns.
//
//   THE ENDPOINT IS ALWAYS THE HOST'S. Every Azure resource is its own hostname, so there is no
//     generated default and therefore no privileged header on this surface at all. The catalog row
//     is `experimental` (R6-A); promoting it is Lane X's, on the corpus.

import { withHistoryRecovery } from "../history-recovery.ts";
import type { WinterModelDescriptor } from "@waifucave/clover-provider-catalog";
import type { CredentialRef, CredentialStatus, DiscoveryContext, ModelCatalogResult, ProviderAdapter, ProviderContext, ProviderEvent, TurnRequest } from "../../types.ts";
import { chatTurn } from "./chat-completions.ts";
import { responsesTurn } from "./responses.ts";
import type { ResponsesWebSocketOptions } from "./responses-websocket.ts";
import { buildHeaders, capabilitiesFrom, capabilityRefusal, errorEvent, fetchOpenAiModels, identityFor, mapEffortAgainst, resolveAuth, resolveEndpoint, validateViaModels, type OpenAiAdapterOptions } from "./shared.ts";

/** The `apiVersion` that selects the `/openai/v1` Responses surface rather than the deployment path. */
export const AZURE_PREVIEW_API_VERSION = "preview";

export interface AzureAdapterOptions extends OpenAiAdapterOptions {
  /** Used when the connection profile names none and the endpoint does not already specify v1. */
  defaultApiVersion?: string;
  /**
   * 2026-12-11: the Responses WebSocket mode on the PREVIEW surface only (`apiVersion: "preview"`): the socket goes to
   * the `wss:` form of the turn URL (`wss://<resource>/openai/v1/responses?api-version=preview`), on when the
   * `azure-openai` row takes it (its endpoint is the user's own). `enabled: false` turns it off. The classic
   * deployment path (Chat Completions) has no socket.
   */
  websocket?: ResponsesWebSocketOptions;
}

interface AzureRouting {
  apiVersion: string;
  preview: boolean;
  deployment?: string;
}

/**
 * Reads the routing facts off the connection profile, refusing rather than defaulting.
 *
 * A full /openai/v1 base explicitly selects that surface. A resource root still requires a
 * version. A missing deployment is a refusal only on the classic path, where it is the address.
 */
export function azureRouting(ctx: ProviderContext, options: AzureAdapterOptions, model?: string): AzureRouting {
  const v1Base = /\/openai\/v1\/*$/.test(ctx.connection.baseUrl ?? "");
  const apiVersion = ctx.connection.apiVersion ?? (v1Base ? "v1" : options.defaultApiVersion);
  if (apiVersion === undefined || apiVersion.length === 0) {
    throw capabilityRefusal("azure-openai needs connection.apiVersion or an endpoint ending in /openai/v1");
  }
  const preview = apiVersion === AZURE_PREVIEW_API_VERSION;
  // A session that changes model keeps its connection, so each model's deployment is read from the connection's map.
  // The one `deployment` addresses the classic surface; on `/openai/v1` it could belong to any model, and is not used.
  const map = ctx.connection.deployments;
  const own = model !== undefined && map !== undefined && Object.hasOwn(map, model) ? map[model] : undefined;
  if (model !== undefined && map !== undefined && !own) {
    throw capabilityRefusal(`the Azure connection names no deployment for "${model}"; add it to the connection's \`deployments\``);
  }
  const classic = !preview && apiVersion !== "v1";
  const deployment = own ?? (classic ? ctx.connection.deployment : undefined);
  // Listing models takes no deployment, so a map serves it too.
  if (classic && (deployment === undefined || deployment.length === 0) && (model !== undefined || map === undefined)) {
    throw capabilityRefusal(`azure-openai needs \`connection.deployment\`: on the classic api-version surface the deployment name IS the address of the model`);
  }
  return { apiVersion, preview, ...(deployment !== undefined ? { deployment } : {}) };
}

/** The turn URL for a routing. `deployment` is percent-encoded: it is untrusted profile input going into a path. */
export function azureTurnUrl(baseUrl: string, routing: AzureRouting): string {
  const base = azureModelsBase(baseUrl, routing);
  const url = routing.preview || routing.apiVersion === "v1"
    ? new URL(`${base}/responses`)
    : new URL(`${base}/deployments/${encodeURIComponent(routing.deployment ?? "")}/chat/completions`);
  if (routing.apiVersion !== "v1") url.searchParams.set("api-version", routing.apiVersion);
  return url.toString();
}

export function createAzureOpenAIAdapter(options: AzureAdapterOptions): ProviderAdapter {
  // Azure's own header, unless the host configured an Entra bearer — which `resolveAuth` detects
  // from the MATERIAL's kind rather than from this setting, so both work under one style.
  const withAuthStyle: AzureAdapterOptions = { ...options, authStyle: options.authStyle ?? "azure-api-key" };

  return {
    id: "winter.azure-openai",
    version: "1",
    family: "openai",
    protocol: "azure-openai",

    async validateCredential(ref: CredentialRef, ctx: ProviderContext): Promise<CredentialStatus> {
      const routing = azureRouting(ctx, withAuthStyle);
      const endpoint = resolveEndpoint(ctx, withAuthStyle);
      const auth = await resolveAuth(ctx, withAuthStyle.authStyle ?? "azure-api-key");
      const headers = buildHeaders({ policy: endpoint.policy, protocol: { accept: "application/json", ...auth.headers }, identity: identityFor(options, ctx), userSupplied: ctx.connection.headers });
      return validateViaModels(ref, ctx, { ...endpoint, baseUrl: azureModelsBase(endpoint.baseUrl, routing) }, headers, withAuthStyle, auth.material !== null, azureQuery(routing));
    },

    async listModels(ctx: DiscoveryContext): Promise<ModelCatalogResult> {
      const routing = azureRouting(ctx, withAuthStyle);
      const endpoint = resolveEndpoint(ctx, withAuthStyle);
      const auth = await resolveAuth(ctx, withAuthStyle.authStyle ?? "azure-api-key");
      const headers = buildHeaders({ policy: endpoint.policy, protocol: { accept: "application/json", ...auth.headers }, identity: identityFor(options, ctx), userSupplied: ctx.connection.headers });
      return fetchOpenAiModels(ctx, { ...endpoint, baseUrl: azureModelsBase(endpoint.baseUrl, routing) }, headers, withAuthStyle, azureQuery(routing));
    },

    streamTurn: withHistoryRecovery("openai", (req, ctx) => {
      return azureTurn(req, ctx, withAuthStyle);
    }),

    mapEffort(effort: TurnRequest["effort"], model: WinterModelDescriptor) {
      const mapped = mapEffortAgainst(effort, model);
      return mapped.ok ? { ok: true as const, value: mapped.value } : mapped;
    },

    capabilities: capabilitiesFrom,
  };
}

function azureQuery(routing: AzureRouting): Record<string, string> {
  return routing.apiVersion === "v1" ? {} : { "api-version": routing.apiVersion };
}

/** Accept a resource root or the base URL copied from the provider's examples. */
function azureModelsBase(baseUrl: string, routing: AzureRouting): string {
  const root = baseUrl.replace(/\/+$/, "").replace(/\/openai(?:\/v1)?$/, "");
  return routing.preview || routing.apiVersion === "v1" ? `${root}/openai/v1` : `${root}/openai`;
}

/**
 * The turn, delegated to whichever of the lane's own adapters the routing selects.
 *
 * The routing is resolved FIRST and outside the delegate, so a misconfigured profile is a typed
 * refusal with zero requests on the wire rather than a 400 from Azure.
 */
async function* azureTurn(req: TurnRequest, ctx: ProviderContext, options: AzureAdapterOptions): AsyncIterable<ProviderEvent> {
  let routing: AzureRouting;
  try {
    routing = azureRouting(ctx, options, req.model);
    // Resolved here purely to surface an endpoint refusal before the delegate starts streaming.
    resolveEndpoint(ctx, options);
  } catch (err) {
    yield errorEvent(err);
    return;
  }
  if (routing.preview || routing.apiVersion === "v1") {
    // On this surface the body's `model` is the deployment's name; `req.model` still finds the model's row.
    const named = routing.deployment !== undefined && routing.deployment.length > 0 ? { ...options, wireModel: routing.deployment } : options;
    yield* responsesTurn(req, ctx, named, undefined, (baseUrl) => azureTurnUrl(baseUrl, routing), {}, options.websocket ?? {});
    return;
  }
  yield* chatTurn(req, ctx, options, undefined, (endpoint) => azureTurnUrl(endpoint.baseUrl, routing));
}

/** An Azure connection profile, so a host names the three facts in one place. */
export function azureProfile(opts: { baseUrl: string; deployment?: string; apiVersion: string; headers?: Record<string, string> }): {
  providerId: string;
  baseUrl: string;
  apiVersion: string;
  deployment?: string;
  headers?: Record<string, string>;
} {
  return {
    providerId: "azure-openai",
    baseUrl: opts.baseUrl,
    apiVersion: opts.apiVersion,
    ...(opts.deployment !== undefined ? { deployment: opts.deployment } : {}),
    ...(opts.headers !== undefined ? { headers: opts.headers } : {}),
  };
}
