// What every adapter on Google Cloud's Agent Platform (Vertex AI) shares: the host of a place, the checked
// project and place in its path, and the bearer token of the connection's credential. `vertex.ts` (Gemini) and
// `../anthropic/vertex.ts` (Claude) both stand on it, so the sign-in to Google is the same one.
import type { CredentialMaterial, ProviderContext } from "../../types.ts";
import { ProviderRequestError } from "../../http.ts";
import { connectionEndpointOptions, createEndpointPolicy, type EndpointPolicy } from "../../endpoint-policy.ts";
import { createAccessTokenSource, type AccessTokenSource, type AccessTokenSourceOptions } from "./adc.ts";

/**
 * `project` and `location` as they may appear in a URL path.
 *
 * A GCP project id is lowercase letters, digits and hyphens; a location is the same shape
 * (`us-central1`, `europe-west4`). Anything else -- a slash, a dot-dot, a percent escape, a space --
 * is refused rather than encoded, because a value that needs escaping to be safe in a path is a
 * value the host got wrong, and encoding it would send the request somewhere plausible-looking
 * instead of failing.
 */
const GCP_PATH_SEGMENT = /^[a-z0-9][a-z0-9-]{0,62}$/;

export function googleCloudRefusal(reason: string): ProviderRequestError {
  return new ProviderRequestError({ code: "capability", message: reason, retryable: false });
}

export function requireSegment(value: string | undefined, field: string): string {
  if (value === undefined || value.length === 0) {
    throw googleCloudRefusal(`the Vertex connection needs a "${field}"; the location endpoint cannot be composed without it`);
  }
  if (!GCP_PATH_SEGMENT.test(value)) {
    throw googleCloudRefusal(`the Vertex connection's "${field}" is not a valid Google Cloud identifier (lowercase letters, digits and hyphens); Winter refuses to interpolate it into a request URL`);
  }
  return value;
}

/**
 * The endpoint of a place: `global`, a multi-region (`us`, `eu`) or a single region. Three forms of host, not one,
 * for Google's own models and its partners' alike (read 2026-12-27:
 * https://docs.cloud.google.com/gemini-enterprise-agent-platform/resources/locations and
 * https://docs.cloud.google.com/gemini/platform/models/partner-models/use-partner-models).
 */
export function vertexEndpointUrl(location: string): string {
  if (location === "global") return "https://aiplatform.googleapis.com";
  if (location === "us" || location === "eu") return `https://aiplatform.${location}.rep.googleapis.com`;
  return `https://${location}-aiplatform.googleapis.com`;
}

/** The connection's endpoint: the place's own (reviewed), or the `baseUrl` its host gave (a user endpoint). */
export function googleCloudEndpoint(ctx: Pick<ProviderContext, "connection">): { base: string; policy: EndpointPolicy } {
  const userBase = ctx.connection.baseUrl;
  if (userBase !== undefined) {
    const base = userBase.replace(/\/+$/, "");
    // P7a: the profile's own `endpointOrigin` decides (`connectionEndpointOptions`).
    const built = createEndpointPolicy(base, connectionEndpointOptions(ctx.connection));
    if (!built.ok) throw googleCloudRefusal(built.reason);
    return { base, policy: built.policy };
  }
  const location = requireSegment(ctx.connection.location, "location");
  requireSegment(ctx.connection.project, "project");
  const base = vertexEndpointUrl(location);
  const built = createEndpointPolicy(base, { generated: true });
  if (!built.ok) throw googleCloudRefusal(built.reason);
  return { base, policy: built.policy };
}

function sourceKey(ctx: ProviderContext): string {
  const ref = ctx.authRef;
  switch (ref.kind) {
    case "keychain":
      return `keychain:${ref.service ?? ""}:${ref.account}`;
    case "env":
      return `env:${ref.name}`;
    case "file":
      return `file:${ref.path}:${ref.profile ?? ""}`;
    case "inline":
      // The VALUE is never part of the key: a cache key reaches memory dumps and, if it ever grew
      // a log line, a log. The kind alone is enough for a single-inline-credential session.
      return "inline";
    default:
      return ref.kind;
  }
}

function sameMaterial(a: CredentialMaterial, b: CredentialMaterial): boolean {
  if (a.kind === "gcp-access-token") return b.kind === a.kind && a.token === b.token;
  return a.kind === "gcp-service-account" && b.kind === a.kind && a.clientEmail === b.clientEmail && a.privateKeyPem === b.privateKeyPem && a.tokenUri === b.tokenUri;
}

/**
 * The connection's bearer token, exchanged where the credential is a service account.
 *
 * One source per credential REF, kept for the life of the adapter: a token exchange per turn would triple the
 * request count of every conversation, and the source itself keeps the token until it expires. A ref whose material
 * CHANGED gets a new source: an access token its host renews every hour would otherwise be sent long after it ended.
 */
export function googleAccessTokens(opts: AccessTokenSourceOptions = {}): (ctx: ProviderContext) => Promise<string> {
  const sources = new Map<string, { material: CredentialMaterial; source: AccessTokenSource }>();
  return async (ctx) => {
    const material = await ctx.credentials.get(ctx.authRef);
    if (material === null) throw googleCloudRefusal("no Google Cloud credential is configured for this Vertex connection");
    const key = sourceKey(ctx);
    let held = sources.get(key);
    if (held === undefined || !sameMaterial(held.material, material)) {
      const source = createAccessTokenSource(material, { ...(opts.now !== undefined ? { now: opts.now } : {}), ...(ctx.connection.local === true ? { local: true } : {}) });
      if (source === undefined) {
        throw googleCloudRefusal(
          `the Vertex adapter cannot authenticate with credential material of kind "${material.kind}"; it needs a service-account JSON file ({ kind: "file", format: "gcp-service-account-json" }) or an explicit { kind: "gcp-access-token" }`,
        );
      }
      held = { material, source };
      sources.set(key, held);
    }
    return await held.source.token();
  };
}
