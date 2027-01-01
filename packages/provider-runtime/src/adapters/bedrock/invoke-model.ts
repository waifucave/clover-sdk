// Claude on Amazon Bedrock through `InvokeModelWithResponseStream`: the Messages dialect inside AWS's envelope.
//
// A TRANSPORT, NOT A SECOND SERIALIZER, as `../anthropic/vertex.ts` is for Google Cloud: `../anthropic/messages.ts` owns
// the body, the stream, retries, cache marks and usage. Converse stays what it was for every other maker's models, and
// this file holds what decides between the two.
//
// WHY: what keeps the cached beginning of a conversation (tools declared but withheld, tools added or withdrawn later,
// an effort change, a later instruction) exists on InvokeModel and not on Converse. All read 2027-01-01:
//   - https://docs.aws.amazon.com/bedrock/latest/userguide/model-parameters-anthropic-claude-messages-tool-use.html:
//     "Tool search is available through the InvokeModel and InvokeModelWithResponseStream APIs ... It is not available
//     through the Converse API";
//   - https://platform.claude.com/docs/en/build-with-claude/claude-on-amazon-bedrock-legacy: "To add system instructions
//     mid-conversation, use the InvokeModel API".
//
// THE ENVELOPE, from that page and Anthropic's own client (anthropic-sdk-typescript, packages/bedrock-sdk/src/client.ts):
// the model is in the path, `model` and `stream` leave the body, `anthropic_version` and the betas (`anthropic_beta`, a
// list) are in it. AWS: the version "must be `bedrock-2023-05-31`", which every model takes. The answer is AWS's event
// stream, each `chunk` one Messages event (base64).
import { bedrockUsesInvokeModel, type WinterModelDescriptor } from "@waifucave/clover-provider-catalog";
import type { ContentBlockLike, ProviderContext, ProviderError, ProviderMessageLike, TurnRequest } from "../../types.ts";
import type { EndpointPolicy } from "../../endpoint-policy.ts";
import { ProviderRequestError } from "../../http.ts";
import { parseSse, type SseEvent } from "../../sse.ts";
import { INTERLEAVED_THINKING_BETA, type MessagesTransport } from "../anthropic/messages.ts";
import { createEventStreamDecoder, jsonPayload, messageType, stringHeader, type EventStreamMessage } from "./eventstream.ts";

/** `anthropic_version`, in the body of every request. */
export const BEDROCK_ANTHROPIC_VERSION = "bedrock-2023-05-31";

/** AWS: "To use this feature you must pass the beta header effort-2025-11-24", for Claude Opus 4.5 alone
 *  (https://docs.aws.amazon.com/bedrock/latest/userguide/model-parameters-anthropic-claude-messages-request-response.html). */
const OPUS_45_EFFORT_BETA = "effort-2025-11-24";

// `interleaved-thinking-2025-05-14`: AWS has it for "Claude 4+ models", and Anthropic's table for Bedrock for Opus 4.5 and Haiku 4.5
// (https://platform.claude.com/docs/en/build-with-claude/thinking/interleaved, read 2027-01-01). Sonnet 4.5 isn't in that one, so it goes without.

/** What this transport takes from the adapter that owns the connection: the same endpoint, signature and error reading Converse has. */
export interface InvokeModelDeps {
  descriptor(model: string, providerId: string): WinterModelDescriptor | undefined;
  endpoint(ctx: ProviderContext): { base: string; policy: EndpointPolicy };
  /** The model id as it goes into the path: a saved short id completed for the connection's Region. */
  wireModel(ctx: ProviderContext, model: string): string;
  sign(ctx: ProviderContext, policy: EndpointPolicy, url: string, body: Uint8Array): Promise<{ headers: Record<string, string>; secrets: string[] }>;
  refusal(status: number, headers: Headers, body: string, secrets: readonly string[]): ProviderError;
  exception(type: string, detail: string): ProviderError;
  read<T>(read: Promise<T>, stallTimeoutMs: number, signal: AbortSignal | undefined): Promise<T>;
}

export function bedrockMessagesTransport(deps: InvokeModelDeps, identity: { id: string; version: string }): MessagesTransport {
  return {
    ...identity,
    credentialKinds: ["aws"],
    endpoint: (ctx) => deps.endpoint(ctx),
    call(ctx, _kind, body) {
      const { model, stream: _stream, ...rest } = body;
      return {
        path: `/model/${encodeURIComponent(deps.wireModel(ctx, String(model)))}/invoke-with-response-stream`,
        body: { anthropic_version: BEDROCK_ANTHROPIC_VERSION, ...rest },
      };
    },
    signed: {
      descriptor: deps.descriptor,
      betas: (named, body, descriptor) => [
        ...named.filter((beta) => beta !== INTERLEAVED_THINKING_BETA || descriptor?.canonicalModelId !== "claude-sonnet-4.5"),
        ...(body["output_config"] !== undefined && descriptor?.canonicalModelId === "claude-opus-4.5" ? [OPUS_45_EFFORT_BETA] : []),
      ],
      async sign(ctx, policy, url, body) {
        const { headers, secrets } = await deps.sign(ctx, policy, url, new TextEncoder().encode(body));
        return {
          headers,
          refusal(status, answered, text) {
            const error = deps.refusal(status, answered, text, secrets);
            // "Not implemented" is no outage: asking ten times over changes nothing.
            return status === 501 ? { ...error, retryable: false } : error;
          },
        };
      },
      events: (response, options) => invokeModelEvents(response, options, deps),
    },
  };
}

/** AWS's event stream as the events the Messages code reads. An exception frame, or a damaged one, ends the turn as on Converse: bytes were read, so nothing is sent again. */
async function* invokeModelEvents(
  response: Response,
  options: { stallTimeoutMs: number; signal?: AbortSignal; onBytes?: (n: number) => void },
  deps: Pick<InvokeModelDeps, "exception" | "read">,
): AsyncGenerator<SseEvent> {
  // A gateway in front of AWS may have unpacked the stream already. Anthropic's client passes that through as it is too.
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    yield* parseSse(response.body!, options);
    return;
  }
  const reader = response.body!.getReader();
  const decoder = createEventStreamDecoder();
  try {
    for (;;) {
      if (options.signal?.aborted) throw Object.assign(new Error("Bedrock stream aborted by the caller"), { name: "AbortError" });
      const chunk = await deps.read(reader.read(), options.stallTimeoutMs, options.signal);
      if (chunk.done) return;
      options.onBytes?.(chunk.value.byteLength);
      let messages: EventStreamMessage[];
      try {
        messages = decoder.push(chunk.value);
      } catch (err) {
        throw new ProviderRequestError({ code: "bad_request", message: err instanceof Error ? err.message : String(err), retryable: false });
      }
      for (const message of messages) {
        if (messageType(message) !== "event") {
          const type = stringHeader(message, ":exception-type") ?? stringHeader(message, ":error-code") ?? "UnknownException";
          const detail = (jsonPayload(message)?.["message"] as string | undefined) ?? stringHeader(message, ":error-message") ?? "";
          throw new ProviderRequestError(deps.exception(type, detail));
        }
        const bytes = jsonPayload(message)?.["bytes"];
        if (typeof bytes !== "string") continue;
        const data = Buffer.from(bytes, "base64").toString("utf8");
        const event = eventName(data);
        // A frame that is JSON and names no event is a gateway's keep-alive; one that is not JSON is the Messages code's to judge.
        if (event === null) continue;
        yield { ...(event !== undefined ? { event } : {}), data };
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

/** The event's `type`; `null` for JSON without one; `undefined` for what is not JSON. */
function eventName(data: string): string | null | undefined {
  try {
    const type = (JSON.parse(data) as { type?: unknown } | null)?.type;
    return typeof type === "string" ? type : null;
  } catch {
    return undefined;
  }
}

// --- which of the two a request takes ---------------------------------------------------------------

/** Whether this request goes through InvokeModel: a row that says so, answered as a stream. */
export function takesInvokeModel(descriptor: WinterModelDescriptor | undefined, streaming: boolean): descriptor is WinterModelDescriptor {
  return streaming && descriptor !== undefined && bedrockUsesInvokeModel(descriptor);
}

/**
 * Claude 4.x: "On Claude Opus 4.8 and earlier models, the same request [without `thinking`] runs without thinking"
 * (https://docs.aws.amazon.com/bedrock/latest/userguide/claude-messages-adaptive-thinking.html, read 2027-01-01). The Messages
 * code would take an effort alone as a wish to think; on Bedrock an effort alone has always been just that.
 */
export function thinksOnlyWhenAsked(row: WinterModelDescriptor): boolean {
  return /^claude-(?:opus|sonnet|haiku)-4(?:\.|$)/.test(row.canonicalModelId);
}

/**
 * Whether a refusal says that this CONNECTION doesn't take InvokeModel as it was asked, so the same turn may go through
 * Converse: the operation isn't there (a gateway built for Converse), or a beta name isn't known in this place. Nothing
 * else: a model the account can't use, a limit or a bad request would be refused by Converse just the same.
 */
export function refusesInvokeModel(error: ProviderError, ownEndpoint: boolean): boolean {
  const { status, providerCode, message } = error;
  if (status === 405 || status === 501) return true;
  if (status === 404) return providerCode === undefined || providerCode === "UnknownOperationException";
  // What Amazon API Gateway answers for a route it doesn't have. AWS's own endpoint means the signature by it.
  if (status === 403) return !ownEndpoint && (providerCode === "MissingAuthenticationTokenException" || /missing authentication token/i.test(message));
  return status === 400 && /invalid beta flag|\banthropic_beta\b|\bblock_binding\b/i.test(message);
}

/**
 * A request composed for InvokeModel, in what Converse can express: the tools the model may call right now and no others,
 * a later instruction as the user text it is for a model without them, the effort in force at the top. The cached
 * beginning is lost; nothing the model was told is. A request with none of it is returned as it is.
 */
export function forConverse(req: TurnRequest): TurnRequest {
  if (!req.tools?.some((t) => t.deferLoading === true) && !req.messages.some((m) => m.role === "system")) return req;
  type Tool = NonNullable<TurnRequest["tools"]>[number];
  const declared = new Map<string, Tool>((req.tools ?? []).map((t) => [t.name, t]));
  const callable = new Map<string, Tool>((req.tools ?? []).filter((t) => t.deferLoading !== true).map((t) => [t.name, t]));
  const load = (names: unknown): void => {
    if (Array.isArray(names)) for (const name of names) if (typeof name === "string" && declared.has(name)) callable.set(name, declared.get(name)!);
  };
  let effort = req.effort;
  const plain = (content: ContentBlockLike[]): ContentBlockLike[] =>
    content.flatMap((block): ContentBlockLike[] => {
      if (block.type === "tool_reference") {
        load(block.tool_names);
        load([(block as { tool_name?: unknown }).tool_name]);
        return [];
      }
      if (block.type !== "tool_result") return [block];
      load(block["loadedTools"]);
      return [Array.isArray(block.content) ? { ...block, content: plain(block.content) } : block];
    });
  const messages: ProviderMessageLike[] = [];
  for (const message of req.messages) {
    if (message.role !== "system") {
      messages.push(typeof message.content === "string" ? message : { ...message, content: plain(message.content) });
      continue;
    }
    if (message.outputConfig !== undefined) effort = message.outputConfig.effort as TurnRequest["effort"];
    for (const name of message.toolChanges?.remove ?? []) callable.delete(name);
    for (const added of message.toolChanges?.add ?? []) {
      if (added.type === "reference") load([added.name]);
      else callable.set(added.name, { name: added.name, description: added.description, inputSchema: added.inputSchema });
    }
    if (message.content.length > 0) messages.push({ role: "user", content: message.content });
  }
  const { tools: _tools, effort: _effort, ...rest } = req;
  return { ...rest, messages, ...(callable.size > 0 ? { tools: [...callable.values()] } : {}), ...(effort !== undefined ? { effort } : {}) };
}

/** What the Messages dialect calls each picture format Converse's table takes, `image/jpg` included. */
const PICTURES: ReadonlyMap<string, string> = new Map([["image/png", "image/png"], ["image/jpeg", "image/jpeg"], ["image/jpg", "image/jpeg"], ["image/gif", "image/gif"], ["image/webp", "image/webp"]]);

/** The same pictures Converse takes, under the Messages dialect's names; another format is refused before a request, as there. */
export function withMessagesPictures(messages: ProviderMessageLike[]): ProviderMessageLike[] {
  const named = (content: ContentBlockLike[]): ContentBlockLike[] =>
    content.map((b) => {
      if (b.type === "tool_result" && Array.isArray(b.content)) return { ...b, content: named(b.content) };
      if (b.type !== "image") return b;
      const type = PICTURES.get(b.source.media_type.toLowerCase());
      if (type === undefined) throw new ProviderRequestError({ code: "capability", message: `Claude on Bedrock accepts image formats png, jpeg, gif, webp, and this turn carries an image of media type "${b.source.media_type}"`, retryable: false });
      return type === b.source.media_type ? b : { ...b, source: { ...b.source, media_type: type } };
    });
  return messages.map((m) => (typeof m.content === "string" ? m : { ...m, content: named(m.content) }));
}
