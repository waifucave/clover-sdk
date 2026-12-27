// Claude on Google Cloud: the Messages dialect's own corpus, over Vertex's URL and sign-in.
//
// The questions are `anthropic.ts`'s, asked through the same cases, because the conversation is the same code: what
// this file adds is the host. Its fake takes a turn only in the form Google documents (the model in the path and not
// in the body, `anthropic_version` in the body and not in a header, a Google bearer token) and then answers as the
// Messages fake does. The sign-in is `vertex.ts`'s: a keypair made in the test, and a token endpoint that checks the
// signature. No key material is committed.
import type { WinterCatalog } from "@waifucave/clover-provider-catalog";
import { VERTEX_ANTHROPIC_ADAPTER_ID, createVertexAnthropicAdapter, vertexAnthropicPath } from "@waifucave/clover-provider-runtime";
import type { ProviderAdapter, ProviderContext } from "@waifucave/clover-provider-runtime";
import { anthropicBody, anthropicError, assertAnthropicBody, type AnthropicRequestExpectation } from "../fakes/anthropic-messages.ts";
import type { FakeRoute, FakeServer, RecordedRequest } from "../fakes/server.ts";
import { VERTEX_TEST_ACCESS_TOKEN } from "../fakes/vertex.ts";
import { ANTHROPIC_MODELS, anthropicCorpusCases, anthropicCorpusRoutes, testAnthropicCatalog } from "./anthropic.ts";
import type { CorpusCaseId, CorpusCaseImpl } from "./runner.ts";
import { VERTEX_PROJECT, vertexContext, type VertexHarness } from "./vertex.ts";

export const VERTEX_ANTHROPIC_PLACE = "global";
const PREFIX = `/v1/projects/${VERTEX_PROJECT}/locations/`;

/** The Messages fixture catalog, as rows of `vertex-anthropic`. */
export function testVertexAnthropicCatalog(): WinterCatalog {
  const own = JSON.parse(JSON.stringify(testAnthropicCatalog()).replaceAll('"anthropic/', '"vertex-anthropic/')) as WinterCatalog;
  return {
    ...own,
    providers: own.providers.map((p) => ({ ...p, id: "vertex-anthropic", adapterId: VERTEX_ANTHROPIC_ADAPTER_ID, authKinds: ["cloud-credential-chain"], defaultEndpoints: {} })),
    models: own.models.map((m) => ({ ...m, providerId: "vertex-anthropic" })),
  };
}

/** A turn's request as the Messages API would have got it: the model back in the body, Google's version field out of it. */
export function asMessagesRequest(recorded: RecordedRequest): RecordedRequest {
  const { anthropic_version: _version, ...body } = anthropicBody(recorded);
  const model = decodeURIComponent(recorded.path.slice(recorded.path.lastIndexOf("/") + 1, recorded.path.lastIndexOf(":")));
  return { ...recorded, path: "/v1/messages", body: JSON.stringify({ ...body, model }) };
}

export function vertexAnthropicTurns(fake: FakeServer): RecordedRequest[] {
  return fake.requests.filter((r) => r.path.endsWith(":streamRawPredict")).map(asMessagesRequest);
}

/** What the two makers document of a request, or the reason it isn't one. */
function notAsDocumented(req: Request, recorded: RecordedRequest, token: string): string | undefined {
  const body = anthropicBody(recorded);
  if (req.headers.get("authorization") !== `Bearer ${token}`) return "the request is not signed in with the exchanged token";
  if (recorded.headers["x-api-key"] !== undefined) return "x-api-key is not Google's sign-in";
  if (recorded.headers["anthropic-version"] !== undefined) return "anthropic-version belongs in the body";
  if (body["anthropic_version"] !== "vertex-2023-10-16") return `anthropic_version: ${JSON.stringify(body["anthropic_version"])}`;
  if (recorded.path.endsWith("/count-tokens:rawPredict")) return typeof body["model"] === "string" ? undefined : "a count names its model in the body";
  if (!recorded.path.endsWith(":streamRawPredict")) return `no such method: ${recorded.path}`;
  if (body["model"] !== undefined) return "model: Extra inputs are not permitted";
  return body["stream"] === true ? undefined : "stream must be true";
}

/** The routes of Claude on Vertex over a set of Messages routes: Google's token endpoint, the turns and the count. */
export function vertexAnthropicRoutes(harness: VertexHarness, messages: FakeRoute[] = anthropicCorpusRoutes(), token: () => string = () => VERTEX_TEST_ACCESS_TOKEN): FakeRoute[] {
  const at = (path: string) => messages.find((r) => r.path === path)!;
  return [
    ...harness.routes.filter((r) => r.path === "/token"),
    {
      path: `${PREFIX}*`,
      method: "POST",
      handler: (req, recorded) => {
        const refused = notAsDocumented(req, recorded, token());
        if (refused !== undefined) return anthropicError(400, "invalid_request_error", refused);
        if (recorded.path.endsWith("/count-tokens:rawPredict")) return at("/v1/messages/count_tokens").handler(req, recorded);
        return at("/v1/messages").handler(req, asMessagesRequest(recorded));
      },
    },
  ];
}

export function vertexAnthropicContext(harness: VertexHarness, baseUrl: string, over: Partial<ProviderContext> = {}): ProviderContext {
  return vertexContext(harness, baseUrl, { connection: { providerId: "vertex-anthropic", baseUrl, local: true, project: VERTEX_PROJECT, location: VERTEX_ANTHROPIC_PLACE }, ...over });
}

export function testVertexAnthropicAdapter(over: Parameters<typeof createVertexAnthropicAdapter>[0] = {}): ProviderAdapter {
  return createVertexAnthropicAdapter({ catalog: testVertexAnthropicCatalog(), retry: { maxRetries: 3, random: () => 0.5, sleep: async () => {} }, requestTimeoutMs: 5_000, ...over });
}

export function assertVertexAnthropicRequest(recorded: RecordedRequest, expected: AnthropicRequestExpectation): void {
  if (recorded.headers["authorization"] !== "Bearer ***") throw new Error(`expected a bearer token, saw ${JSON.stringify(recorded.headers["authorization"])}`);
  assertAnthropicBody(recorded, expected);
}

/** The shared cases, configured for this host. */
export function vertexAnthropicCorpusCases(harness: VertexHarness, adapter: ProviderAdapter = testVertexAnthropicAdapter()): Partial<Record<CorpusCaseId, CorpusCaseImpl>> {
  return anthropicCorpusCases({
    adapter,
    context: (fake, over) => vertexAnthropicContext(harness, fake.url, over),
    catalog: testVertexAnthropicCatalog(),
    providerId: "vertex-anthropic",
    turns: vertexAnthropicTurns,
    isSignIn: (recorded) => recorded.path === "/token",
    assertRequest: assertVertexAnthropicRequest,
    discovery: "unsupported",
  });
}

export { ANTHROPIC_MODELS as VERTEX_ANTHROPIC_MODELS, vertexAnthropicPath };
