// Claude on Google Cloud (provider `vertex-anthropic`): the Messages dialect at Vertex AI's endpoint.
//
// A TRANSPORT, NOT A SECOND ADAPTER, as `../google/vertex.ts` is for Gemini. `messages.ts` owns the request body, the
// stream, retries, refusals, cache marks and usage; the sign-in and the hosts are the ones Gemini on Vertex uses
// (`../google/cloud.ts`). What this file adds is what the two makers' pages name as different (read 2026-12-27:
// https://platform.claude.com/docs/en/build-with-claude/claude-on-vertex-ai, "Making requests", and Anthropic's own
// client, packages/vertex-sdk/src/client.ts):
//
//   - the URL names the model, so the body doesn't: `.../publishers/anthropic/models/<id>:streamRawPredict`;
//   - the API version is a field of the body, not a header;
//   - tokens are counted at a model of their own, `count-tokens:rawPredict`, whose body does name the model.
//
// THE VERSION is `vertex-2023-10-16`, the twin of the `2023-06-01` that `messages.ts` is written against. Google also
// takes `2026-10-21`, which refuses more (https://platform.claude.com/docs/en/api/versioning): the day this package
// moves, both move.
//
// NO `x-goog-user-project`. Gemini's transport sends it; the documented request here doesn't, and Google asks a
// permission of its own for it (`serviceusage.services.use`) that the role the page names (Agent Platform User) is not
// said to hold. The project is in the path already.
//
// WHAT GOOGLE DOESN'T OFFER IS LEFT OUT BY THE ROWS, as everywhere in this dialect: no inline tool definitions, no
// message threads, no cache diagnostics (`messages.ts` sends each only where the catalog or the provider says so). The
// one thing a row can't say is WHERE it is served, so the place is checked here before anything is sent.
import { vertexClaudeRefusal } from "@waifucave/clover-provider-catalog";
import type { ProviderAdapter } from "../../types.ts";
import type { AccessTokenSourceOptions } from "../google/adc.ts";
import { googleAccessTokens, googleCloudEndpoint, googleCloudRefusal, requireSegment } from "../google/cloud.ts";
import { createAnthropicMessagesAdapter, type AnthropicAdapterOptions, type MessagesTransport } from "./messages.ts";

export const VERTEX_ANTHROPIC_ADAPTER_ID = "winter.vertex-anthropic";
/** `anthropic_version`, in the body of every request. */
export const VERTEX_ANTHROPIC_VERSION = "vertex-2023-10-16";
/** Where Google counts tokens for Claude (https://docs.cloud.google.com/gemini/platform/models/partner-models/claude/count-tokens, "Supported regions"). */
const COUNT_TOKENS_LOCATIONS: ReadonlySet<string> = new Set(["global", "us", "eu", "asia-southeast1"]);

export interface VertexAnthropicAdapterOptions extends Omit<AnthropicAdapterOptions, "transport">, AccessTokenSourceOptions {}

/** Composes a call's path. Exported so a fixture can assert the exact one, without reaching the network. */
export function vertexAnthropicPath(project: string, location: string, model: string, method: "streamRawPredict" | "rawPredict"): string {
  // `@` starts a snapshot in Google's ids (`claude-haiku-4-5@20251001`) and is legal in a path: it goes as it is written, as Anthropic's client sends it.
  return `/v1/projects/${project}/locations/${location}/publishers/anthropic/models/${encodeURIComponent(model).replaceAll("%40", "@")}:${method}`;
}

export function vertexAnthropicTransport(opts: AccessTokenSourceOptions = {}): MessagesTransport {
  const accessToken = googleAccessTokens(opts);
  return {
    id: VERTEX_ANTHROPIC_ADAPTER_ID,
    version: "1",
    credentialKinds: ["gcp-service-account", "gcp-access-token"],

    endpoint(ctx, descriptor) {
      const location = requireSegment(ctx.connection.location, "location");
      requireSegment(ctx.connection.project, "project");
      const refused = descriptor === undefined ? undefined : vertexClaudeRefusal(descriptor, location);
      if (refused !== undefined) throw googleCloudRefusal(refused);
      return googleCloudEndpoint(ctx);
    },

    call(ctx, kind, body) {
      const project = requireSegment(ctx.connection.project, "project");
      const location = requireSegment(ctx.connection.location, "location");
      if (kind === "count_tokens") {
        if (!COUNT_TOKENS_LOCATIONS.has(location)) throw googleCloudRefusal(`Google counts Claude's tokens in ${[...COUNT_TOKENS_LOCATIONS].join(", ")} only, not in "${location}"`);
        return { path: vertexAnthropicPath(project, location, "count-tokens", "rawPredict"), body: { anthropic_version: VERTEX_ANTHROPIC_VERSION, ...body } };
      }
      const { model, ...rest } = body;
      return { path: vertexAnthropicPath(project, location, String(model), "streamRawPredict"), body: { anthropic_version: VERTEX_ANTHROPIC_VERSION, ...rest } };
    },

    authorization: async (ctx) => ({ authorization: `Bearer ${await accessToken(ctx)}` }),
  };
}

/** Claude on Vertex: the shared Messages code over the Vertex transport. */
export function createVertexAnthropicAdapter(opts: VertexAnthropicAdapterOptions = {}): ProviderAdapter {
  return createAnthropicMessagesAdapter({ ...opts, transport: vertexAnthropicTransport(opts) });
}
