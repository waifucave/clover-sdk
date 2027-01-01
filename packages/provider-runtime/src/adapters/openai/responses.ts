// `openai-responses@1` — the OpenAI Responses API.
//
// Ported from Norma's `packages/core/src/providers/{openai-compatible.ts,responses-sse.ts}` and
// conformed to the Winter seam. The request shape's required-field set is Norma's LIVE-VERIFIED
// finding (2026-06-13 against the codex backend: `tools`, `tool_choice`, `parallel_tool_calls`,
// `store`, `include` are all required — omitting any of them is an HTTP 400), and it is carried over
// intact rather than re-derived from documentation — FOR THAT BACKEND. Since WS-23 (fix round 1, M2)
// the tool trio is omitted on a tool-less request everywhere else, where the public Responses API
// makes all three optional; `store` and `include` are still always sent. See `buildResponsesBody`.
//
// Three things this file does that the port did not, each because a Winter ruling requires it:
//
//   THE COMPLETED REASONING ITEM IS COLLECTED, THEN EMITTED ONCE. Norma emitted a `reasoning_item`
//     event per `response.output_item.done`. Winter's `native_state` is a WHOLE-TURN value the fold
//     takes "last one wins" from, so items are accumulated BY OUTPUT INDEX and emitted as a single
//     `native_state` at `response.completed` — in output order, which is the order §5.3 requires
//     them to be replayed in. `response.output_item.added` is never a source (its encrypted content
//     may be incomplete), and that is the brief's own hard rule.
//
//   TOOL ARGUMENTS STREAM. Norma ignored `response.function_call_arguments.delta` and used the final
//     item's `arguments`. Winter's fold accumulates deltas, so the deltas are forwarded — and the
//     final item is used ONLY when no delta was seen for that call, which is what keeps a provider
//     that sends the complete item and nothing else working identically.
//
//   AN UNREPRESENTABLE CALL IS AN ERROR. A `computer_call` / `mcp_call` / `custom_tool_call` arriving
//     in the output stream is a tool the model invoked that this adapter cannot express as a
//     `tool_call_*` triple. WS-13 §9 forbids dropping it silently, so it is a typed refusal.

import { withHistoryRecovery } from "../history-recovery.ts";
import { completeToolRounds } from "../tool-rounds.ts";
import { withReadablePictures } from "../content-blocks.ts";
import { completeToolInput } from "../tool-input.ts";
import { streamFailure, toSdkAssistantMessageError } from "../../errors.ts";
import type { RetryPolicy } from "../../retry.ts";
import type { WinterModelDescriptor } from "@waifucave/clover-provider-catalog";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { parseSse } from "../../sse.ts";
import { isWinterBookkeepingItem } from "../../continuity/reasoning-blocks.ts";
import { ProviderRequestError } from "../../http.ts";
import { reportedCostUsd } from "../../reported-cost.ts";
import { wireConversationId } from "../../identity.ts";
import { socketTurnFor, type ResponsesSocketTurn, type ResponsesWebSocketOptions } from "./responses-websocket.ts";
import { FAST_RETRY_MAX_MS, sleepFor, speedDowngradeNote, speedLimitNote, variantOf, wireModelIdFor } from "../speed.ts";
import type { ContentBlockLike, CredentialRef, CredentialStatus, DiscoveryContext, ModelCatalogResult, ProviderAdapter, ProviderContext, ProviderError, ProviderEvent, ProviderMessageLike, TurnRequest } from "../../types.ts";
import {
  EventQueue,
  asBlocks,
  assertRepresentableTools,
  assertWithinLimits,
  buildHeaders,
  capabilitiesFrom,
  capabilityRefusal,
  errorEvent,
  fetchOpenAiModels,
  identityFor,
  identityForTurn,
  imageDataUrl,
  isEncryptedContentRejection,
  reasoningSummaryRejection,
  makeRetryPolicy,
  mapEffortAgainst,
  pumpOpenStream,
  parseSseJson,
  resolveAuth,
  resolveEndpoint,
  resolveReasoning,
  decorationText,
  prefixToolResult,
  toolResultImageCaption,
  toolResultImages,
  toolResultText,
  validateViaModels,
  type OpenAiAdapterOptions,
  type ReasoningPlan,
  type ResolvedEndpoint,
  promptCacheOptionsField,
  promptUsageOf,
  outputTokensOf,
  DEFAULT_HEADER_TIMEOUT_MS,
  DEFAULT_STREAM_BODY_BYTES,
} from "./shared.ts";

export const OPENAI_API_BASE_URL = "https://api.openai.com/v1";

/**
 * The adapter's compiled-in vendor endpoint, for THIS turn's provider — which is only ever OpenAI's.
 *
 * WS-23: `winter.openai-responses` serves more than one provider now (`openai`, `xai`), so
 * "the adapter's own default" stopped meaning "the provider's own endpoint". `api.openai.com` is
 * OpenAI's host; handing it to an `xai` connection with no `baseUrl` sent an xAI key to OpenAI,
 * silently, which is the no-silent-fallback rule broken at its most expensive. Every other provider
 * gets NO fallback: its endpoint comes from its own catalog row (`generatedBaseUrls`, wired by
 * `createShippedAdapters`) or its connection profile, and with neither the turn is refused typed.
 */
function vendorFallbackFor(ctx: ProviderContext): string | undefined {
  return ctx.connection.providerId === "openai" ? OPENAI_API_BASE_URL : undefined;
}

/**
 * The adapter's options for THIS turn's provider: OpenAI's account identifiers only for `openai`
 * (WS-23 fix round 1, M5).
 *
 * `organization`/`project` are construction options, so on an adapter shared by two vendors they
 * were one value for both: a host that configured them for OpenAI would send `OpenAI-Organization`
 * and `OpenAI-Project` — its OpenAI account topology — to `api.x.ai` on every xAI turn. The endpoint
 * gate (`applyPrivilegedHeaders`) cannot catch that, because xAI's endpoint is a REVIEWED one. Same
 * rule `xai-oauth.ts` applies by stripping them at construction; here it is per turn, because the
 * provider is only known per turn.
 */
function optionsForProvider(options: OpenAiAdapterOptions, ctx: ProviderContext): OpenAiAdapterOptions {
  if (ctx.connection.providerId === "openai") return options;
  const { organization: _organization, project: _project, ...rest } = options;
  return rest;
}

// --- request mapping --------------------------------------------------------------------------------

/**
 * `ProviderMessageLike[]` -> the Responses `input` array.
 *
 * The STRUCTURED content form is mandatory, and that is a live finding rather than a style choice:
 * the flat `{ role, content: "string" }` form was rejected with an HTTP 400 by the codex backend
 * (Norma, 2026-06-13). Assistant content is `output_text`, everything else `input_text`.
 *
 * NATIVE STATE LEADS ITS MESSAGE. §5.3 requires the provider's completed output items to be replayed
 * in their original order among messages and tool calls; a turn's real order is reasoning item(s)
 * first, then the message / function_call it produced. The renderer has already dropped any state
 * from a foreign continuation domain before this sees it, so what arrives here is replayable by
 * construction.
 */
export function mapResponsesInput(messages: readonly ProviderMessageLike[], opts: ResponsesInputOptions = {}): unknown[] {
  const out: unknown[] = [];
  const placement = opts.configurationUpdatePlacement ?? CONFIGURATION_UPDATE_PLACEMENT;
  // WS-23 (midconv): an update waiting for the user message it must follow ("after-user" only).
  let pendingUpdate: Record<string, unknown> | undefined;
  /** Appends one `configuration_update`, never next to another one ("the API rejects adjacent updates"). */
  const pushUpdate = (update: Record<string, unknown>): void => {
    const last = out[out.length - 1] as { type?: unknown } | undefined;
    // The later update wins: both would apply from the same point, so the earlier one says nothing. A
    // LOCAL decision (only the two items involved), so replaying the same history coalesces it the
    // same way and the input stays byte-stable from request to request.
    if (last?.type === "configuration_update") out[out.length - 1] = update;
    else out.push(update);
  };
  const search = opts.clientToolSearch === true ? toolSearchIndex(opts.tools) : undefined;
  const imageOutputs = opts.toolResultImages ?? "follow-up";
  // The ToolSearch calls seen so far, so their results become `tool_search_output` items.
  const searchCalls = new Set<string>();
  // Review I-2: each loaded tool's namespace AS THE HISTORY RECORDED IT (a search result's stored
  // definitions), built as the input is walked -- a call renders with the namespace its load gave it,
  // never with whatever the live tool list says now.
  const namespaceOf = new Map<string, string>();
  // Code-mode images: trailing user content of a tool-result message whose NEXT message also carries tool
  // results (claude writes a parallel batch's results as one entry each, so a resumed history splits
  // them) waits for the end of the run, so no `message` item lands between two outputs of one batch.
  let carried: unknown[] = [];
  for (const [messageIndex, message] of messages.entries()) {
    // WS-23 (midconv): a tool-change message is an `additional_tools` developer item -- the tools
    // "become available only after that item appears in the input", so it is replayed right here.
    if (message.role === "system" && message.toolChanges !== undefined) {
      const definitions = message.toolChanges.add.flatMap((a) => (a.type === "definition" ? [{ type: "function", name: a.name, description: a.description, parameters: a.inputSchema, strict: false }] : []));
      if (definitions.length > 0) out.push({ type: "additional_tools", role: "developer", tools: definitions });
      continue;
    }
    // WS-23 (midconv): the engine's effort-only `system` marker IS a `configuration_update` on this
    // surface -- never a system message (see `CONFIGURATION_UPDATE_PLACEMENT`).
    if (message.role === "system" && message.outputConfig !== undefined) {
      const update = { type: "configuration_update", reasoning: { effort: message.outputConfig.effort } };
      if (placement === "after-user") pendingUpdate = update;
      else pushUpdate(update);
      if (typeof message.content === "string" ? message.content.length === 0 : message.content.length === 0) continue;
    }
    const outBefore = out.length;
    // WS-23 (reasoning-state, defect a): the turn's output layout, when it recorded one -- the reasoning
    // items then go back BETWEEN the turn's own items (below, after they are mapped), not ahead of them.
    const layout = message.role === "assistant" ? message.nativeState?.items.find(isResponsesLayoutItem) : undefined;
    // Replayed VERBATIM and never inspected: these are the provider's own completed items, and `items`
    // is `unknown[]` precisely so nothing here is tempted to look inside -- except to leave out Winter's
    // own bookkeeping (`winter.`-typed), which is never a vendor item.
    const vendorItems = message.role === "assistant" && message.nativeState !== undefined ? message.nativeState.items.filter((item) => !isWinterBookkeepingItem(item)) : [];
    if (layout === undefined) for (const item of vendorItems) out.push(item);
    const ownStart = out.length;
    // The Responses `input` has NO "tool" role — a tool result is a standalone
    // `function_call_output` item, and any residual text on such a message rides as a user message.
    // Emitting `role: "tool"` is a 400 (minor 4).
    const wireRole = message.role === "tool" ? "user" : message.role === "system" && opts.developerMessages ? "developer" : message.role;
    const partType = wireRole === "assistant" ? "output_text" : "input_text";
    const blocks = asBlocks(message.content);
    const contentParts: unknown[] = [];
    // A Winter annotation LEADS its message, so the model reads it before the content it annotates —
    // EXCEPT on a message carrying tool results, where it prefixes the first result's own output
    // instead. A `message` item between a `function_call` and its `function_call_output` breaks the
    // pairing the surface requires (round 3), and an annotation that fails the turn is worse than
    // one that is dropped.
    const decoration = decorationText(message);
    const carriesToolResults = blocks.some((block) => block.type === "tool_result");
    /** Code-mode images: the parts of the follow-up user message a "follow-up" surface sends after this message's outputs. */
    const followUpImages: unknown[] = [];
    if (decoration !== undefined && !carriesToolResults) contentParts.push({ type: partType, text: decoration });
    let resultPrefix = carriesToolResults ? decoration : undefined;
    for (const block of blocks) {
      switch (block.type) {
        case "text":
          if (block.text.length > 0) contentParts.push({ type: partType, text: block.text });
          break;
        case "image":
          // The Responses shape is `input_image` + `image_url` as a PLAIN data-URL string — not the
          // chat-completions `{ image_url: { url } }` object. Verified live by Norma's CU spike.
          contentParts.push({ type: "input_image", image_url: imageDataUrl(block) });
          break;
        case "tool_use":
          // Flushed before the call so the assistant's own text keeps its position ahead of it.
          if (contentParts.length > 0) {
            out.push({ type: "message", role: wireRole, content: [...contentParts] });
            contentParts.length = 0;
          }
          if (search !== undefined && block.name === search.name) {
            // WS-23 (midconv): Winter's ToolSearch call, replayed as the item the model emitted
            // (codex-rs's own round-trip fixture: `arguments` is an OBJECT here, not a JSON string).
            searchCalls.add(block.id);
            out.push({ type: "tool_search_call", call_id: block.id, execution: "client", status: "completed", arguments: block.input ?? {} });
            break;
          }
          {
            const namespace = (search !== undefined ? namespaceOf.get(block.name) : undefined) ?? opts.groups?.get(block.name);
            out.push({
              type: "function_call",
              call_id: block.id,
              // A namespaced tool is called by its short name INSIDE its namespace (the vendor's
              // `{namespace, name}`), the way the model emitted it.
              name: namespace !== undefined ? block.name.slice(namespace.length + 2) : block.name,
              ...(namespace !== undefined ? { namespace } : {}),
              arguments: typeof block.input === "string" ? block.input : JSON.stringify(block.input ?? {}),
            });
          }
          break;
        case "tool_result":
          // NO FLUSH HERE (Lane A r3 carry). Emitting the pending parts as a `message` first is what
          // the `tool_use` case above must do — the text precedes the call it introduces — but doing
          // it before an OUTPUT inserts an item between a `function_call` and the
          // `function_call_output` that answers it, which the surface rejects outright and the fake
          // now 400s. A message carrying `[tool_use, text, tool_result]` produced exactly that.
          //
          // The pending parts stay buffered and ride the trailing flush below, so they land AFTER
          // the outputs — the same trade the chat mapper already makes for trailing non-result
          // content ("nothing is inserted between a call and its reply"), and the same answer for a
          // host-supplied history that puts text ahead of a result on one message.
          if (search !== undefined && searchCalls.has(block.tool_use_id)) {
            // WS-23 (midconv): the ToolSearch result is a `tool_search_output` carrying the loaded tools'
            // definitions -- "Deferred functions in tool_search_output.tools retain defer_loading: true"
            // -- grouped by namespace. The loaded tools are "loaded at the end of the model's context
            // window", so `tools` never changes. Its own text (the listing, any MCP server still
            // connecting) follows as ordinary user text, like every trailing part of a tool message.
            const definitions = storedDefinitions(block);
            for (const d of definitions) if (d.namespace !== undefined) namespaceOf.set(d.name, d.namespace);
            out.push({ type: "tool_search_output", call_id: block.tool_use_id, execution: "client", status: "completed", tools: loadedToolsOutput(definitions) });
            const text = prefixToolResult(resultPrefix, toolResultText(block.content));
            if (text.length > 0) contentParts.push({ type: partType, text });
            resultPrefix = undefined;
            break;
          }
          {
            // Code-mode images. Two shapes, by surface:
            //   "array": OpenAI's own Responses API takes `output` as "string or array of
            //   ResponseInputTextContent or ResponseInputImageContent or ResponseInputFileContent" -- "An array
            //   of content outputs (text, image, file) for the function tool call"
            //   (https://developers.openai.com/api/reference/resources/responses/methods/create) -- and the
            //   Codex backend takes the same array (codex-rs sends `FunctionCallOutputContentItem::InputImage`
            //   items itself, github.com/openai/codex/pull/10567). The image rides INSIDE its result.
            //   "follow-up" (every other Responses-shaped surface -- xAI, Azure, the local runners -- none of
            //   which documents the array): the result says the image follows, and the image rides the
            //   buffered user message flushed after this message's outputs, captioned with the call id.
            // A result with no image is the plain string either way, byte-identical to before.
            const images = toolResultImages(block.content);
            if (images.length > 0 && imageOutputs === "array") {
              const parts: unknown[] = [];
              if (resultPrefix !== undefined) parts.push({ type: "input_text", text: resultPrefix });
              for (const inner of block.content as ContentBlockLike[]) {
                if (inner.type === "text" && inner.text.length > 0) parts.push({ type: "input_text", text: inner.text });
                else if (inner.type === "image") parts.push({ type: "input_image", image_url: imageDataUrl(inner) });
              }
              out.push({ type: "function_call_output", call_id: block.tool_use_id, output: parts });
            } else {
              out.push({ type: "function_call_output", call_id: block.tool_use_id, output: prefixToolResult(resultPrefix, toolResultText(block.content)) });
              if (images.length > 0) {
                followUpImages.push({ type: partType, text: toolResultImageCaption(block.tool_use_id, images.length) });
                for (const image of images) followUpImages.push({ type: "input_image", image_url: imageDataUrl(image) });
              }
            }
          }
          // The FIRST result carries it; a message with several results annotates the set once.
          resultPrefix = undefined;
          break;
        default:
          // `thinking` / `redacted_thinking` / `tool_reference` are Anthropic-family or Winter-side
          // shapes with no Responses representation. They never originate here; across a family
          // switch Lane C's renderer strips them, and carrying a fabricated equivalent would be
          // exactly the impersonation R6-8 forbids.
          break;
      }
    }
    // Code-mode images ("follow-up" surfaces): the results' images lead the trailing user message, after
    // EVERY output of this message -- never between a `function_call` and its output.
    if (followUpImages.length > 0) contentParts.unshift(...followUpImages);
    if (carried.length > 0) {
      contentParts.unshift(...carried);
      carried = [];
    }
    if (carriesToolResults && contentParts.length > 0 && carriesToolResultsAt(messages, messageIndex + 1)) carried = [...contentParts];
    else if (contentParts.length > 0) out.push({ type: "message", role: wireRole, content: contentParts });
    // A turn cut after reasoning but before its message or call has no
    // following item to replay. It cannot borrow one from a later turn.
    // Keep the sidecar (and all complete turns) intact.
    if (out.length === ownStart && vendorItems.length && vendorItems.every((item) => (item as { type?: string } | null)?.type === "reasoning")) {
      out.length = outBefore;
      opts.onOrphanReasoning?.();
    } else if (layout !== undefined) out.push(...interleaveWithLayout(vendorItems, out.splice(ownStart), layout));
    // "after-user": the waiting update lands right after the user message it was placed before --
    // Codex's position (the tail of `input`, behind the prompt). Only a HUMAN message counts, never a
    // tool output.
    if (pendingUpdate !== undefined && message.role === "user" && out.length > outBefore) {
      pushUpdate(pendingUpdate);
      pendingUpdate = undefined;
    }
  }
  if (pendingUpdate !== undefined) pushUpdate(pendingUpdate);
  if (carried.length > 0) out.push({ type: "message", role: "user", content: carried });
  return out;
}

/**
 * WS-23 (midconv): where a `configuration_update` goes relative to the user message it applies to.
 *
 * `"before-user"` is the DOCUMENTED placement: "place it before the next user message in the `input`
 * array" (https://developers.openai.com/api/docs/guides/reasoning, retrieved 2026-09-26) -- the same
 * slot the engine gives Anthropic's effort-only markers, so the engine lays out one list for both.
 * Codex does the opposite: it appends the item AFTER the user message, at the tail of `input`
 * (codex-rs `core/tests/suite/reasoning_effort_override.rs:458-488`, `core/src/session/turn.rs:509-511`).
 * Winter follows the docs; the live probe (`scripts/probe-openai-midconv.ts`) sends both and this one
 * constant is what flips if the endpoints disagree with their own page.
 */
export const CONFIGURATION_UPDATE_PLACEMENT: "before-user" | "after-user" = "before-user";

/** WS-23 (midconv): request-mapping knobs the probe script (and tests) can override. */
export interface ResponsesInputOptions {
  /** Render the engine's opted-in system reminders as developer input items. */
  developerMessages?: boolean;
  onOrphanReasoning?: () => void;
  /** Defaults to `CONFIGURATION_UPDATE_PLACEMENT`. */
  configurationUpdatePlacement?: "before-user" | "after-user";
  /** The row documents client tool search: ToolSearch calls and results take the native items (needs `tools`). */
  clientToolSearch?: boolean;
  /** The request's tools -- where the ToolSearch name, the namespaces and the loaded definitions come from. */
  tools?: TurnRequest["tools"];
  /** Clover E1c: each grouped top-level tool's group by its full `group__tool` name (`wireGroupsFor`). */
  groups?: ReadonlyMap<string, string>;
  /**
   * Code-mode images: how a tool result's images reach the model. `"array"` -- inside the
   * `function_call_output` as `input_image` items (documented for OpenAI's own API and used by the Codex
   * backend's own client); `"follow-up"` (the default, for a surface that does not document the array) --
   * the output says the image follows and a user message after the outputs carries it. See
   * `toolResultImagesFor`.
   */
  toolResultImages?: "array" | "follow-up";
  /** The body's `model`, where the surface names it by something other than the model's id (an Azure deployment). */
  wireModel?: string;
}

/** Whether `messages[index]` exists and carries a tool result (the next message of a split tool-result run). */
export function carriesToolResultsAt(messages: readonly ProviderMessageLike[], index: number): boolean {
  const next = messages[index];
  return next !== undefined && next.role !== "assistant" && next.role !== "system" && typeof next.content !== "string" && next.content.some((b) => b.type === "tool_result");
}

/** The providers whose Responses surface documents an image inside `function_call_output.output` (see `ResponsesInputOptions.toolResultImages`). */
export function toolResultImagesFor(providerId: string): "array" | "follow-up" {
  return providerId === "openai" || providerId === "codex-oauth" ? "array" : "follow-up";
}

/**
 * WS-23 (midconv): the per-message effort gate for this surface. A `system` marker carrying
 * `outputConfig` is sent as a `configuration_update` only where the row's own
 * `reasoning.perMessageEffort` evidence names that item, and only at a level from the row's own
 * `reasoning.efforts`; anything else is refused before the request -- a model without the item (GPT-5.6,
 * any non-OpenAI row) would 400 upstream (a proxy's answer: "Invalid value: 'configuration_update'",
 * github.com/can1357/oh-my-pi/issues/11121). The engine only emits a marker for a row with the evidence,
 * so this fires on a wiring bug, never on an ordinary session.
 */
export function assertConfigurationUpdates(req: TurnRequest, descriptor: WinterModelDescriptor | undefined): void {
  for (const message of req.messages) {
    if (message.role !== "system" || message.outputConfig === undefined) continue;
    const mechanism = descriptor?.reasoning?.perMessageEffort?.value;
    if (mechanism === undefined || !("item" in mechanism) || mechanism.item !== "configuration_update") {
      throw capabilityRefusal(`model "${descriptor?.key ?? req.model}" does not document the Responses \`configuration_update\` item (no \`reasoning.perMessageEffort: {item: "configuration_update"}\` evidence), so a mid-conversation effort change is refused before the request rather than sent and rejected upstream`);
    }
    const efforts = descriptor?.reasoning?.efforts ?? [];
    if (!efforts.includes(message.outputConfig.effort)) {
      throw capabilityRefusal(`per-message effort "${message.outputConfig.effort}" is not in model "${descriptor?.key ?? req.model}"'s verified vocabulary (${efforts.join(", ")})`);
    }
  }
}

export function mapResponsesTools(tools: TurnRequest["tools"], opts: { clientToolSearch?: boolean; groups?: ReadonlyMap<string, string> } = {}): unknown[] {
  const mapped = mapResponsesToolsFlat(tools, opts);
  return opts.groups === undefined || opts.groups.size === 0 ? mapped : groupFunctions(mapped, opts.groups);
}

/**
 * Clover E1c: the request's function tools whose `group__tool` names carry a group, sent inside a `namespace` object of
 * that group under the short name (the group sits where its first tool was). A call comes back as `{namespace, name}`
 * and is joined to the full name again (`responsesStreamTools`).
 */
function groupFunctions(mapped: unknown[], groups: ReadonlyMap<string, string>): unknown[] {
  const out: unknown[] = [];
  const byGroup = new Map<string, unknown[]>();
  for (const entry of mapped) {
    const fn = entry as { type?: string; name?: string };
    const group = fn.type === "function" && typeof fn.name === "string" ? groups.get(fn.name) : undefined;
    if (group === undefined) {
      out.push(entry);
      continue;
    }
    let members = byGroup.get(group);
    if (members === undefined) {
      members = [];
      byGroup.set(group, members);
      out.push({ type: "namespace", name: group, description: `Tools in the "${group}" group.`, tools: members });
    }
    members.push({ ...(entry as Record<string, unknown>), name: fn.name!.slice(group.length + 2) });
  }
  return out;
}

/**
 * Clover E1c: which tools of this request go inside a group, by full name. Only on a row whose evidence documents tool
 * groups -- the `namespace` capability that also carries client tool search (`clientToolSearch`, whose source is the
 * vendor's own client turning both on together) -- and never on a request that forces one tool or restricts the
 * callable set (those name functions by their flat name), so such a request sends every name flat.
 */
export function wireGroupsFor(req: TurnRequest, descriptor: WinterModelDescriptor | undefined): ReadonlyMap<string, string> | undefined {
  if (descriptor?.clientToolSearch?.value !== true || req.toolChoice?.type === "tool") return undefined;
  // Keep the original namespaces when the choice is "none" or the restriction
  // cannot be sent at all. Only a function allowlist needs flattened names.
  if (req.allowedTools?.length && allowedToolsChoice(req) !== undefined) return undefined;
  const groups = new Map<string, string>();
  for (const tool of req.tools ?? []) {
    const group = tool.wireGroup;
    if (group === undefined || tool.deferLoading === true || tool.toolSearch === true || tool.namespace !== undefined) continue;
    if (tool.name.startsWith(`${group}__`) && tool.name.length > group.length + 2) groups.set(tool.name, group);
  }
  return groups.size > 0 ? groups : undefined;
}

function mapResponsesToolsFlat(tools: TurnRequest["tools"], opts: { clientToolSearch?: boolean }): unknown[] {
  if (opts.clientToolSearch !== true) return (tools ?? []).map((tool) => ({ type: "function", name: tool.name, description: tool.description, parameters: tool.inputSchema, strict: false }));
  // WS-23 (midconv): client tool search. ToolSearch is the native tool; a deferred tool is NOT declared
  // -- it reaches the model only in a `tool_search_output`, the vendor's own client-search shape (codex-rs
  // declares none either), so loading one never changes `tools`.
  return (tools ?? [])
    .filter((tool) => tool.deferLoading !== true)
    .map((tool) =>
      tool.toolSearch === true
        ? { type: "tool_search", execution: "client", description: tool.description, parameters: tool.inputSchema }
        : { type: "function", name: tool.name, description: tool.description, parameters: tool.inputSchema, strict: false },
    );
}

/**
 * WS-23 (midconv): what the client tool search needs to know about THIS request's tools -- ToolSearch's
 * name, each namespaced tool's namespace, and how to render the loaded tools of one search.
 */
interface ToolSearchIndex {
  name: string;
}

function toolSearchIndex(tools: TurnRequest["tools"]): ToolSearchIndex | undefined {
  const search = (tools ?? []).find((t) => t.toolSearch === true);
  return search === undefined ? undefined : { name: search.name };
}

/** One loaded tool's definition as the engine stored it at load time (`tool_result.loadedToolDefinitions`). */
interface StoredDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  namespace?: string;
}

/**
 * Review I-2: the definitions a ToolSearch result STORED when it loaded its tools. The history is replayed
 * from these and nothing else, so a server that disconnected since, or a tool whose description changed,
 * leaves every earlier `tool_search_output` byte-identical (rewriting one would bust the cache from there,
 * and misstate what the model was shown). A result with none renders an empty output.
 */
function storedDefinitions(block: ContentBlockLike): StoredDefinition[] {
  const raw = (block as { loadedToolDefinitions?: unknown }).loadedToolDefinitions;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((d) => {
    if (d === null || typeof d !== "object") return [];
    const { name, description, inputSchema, namespace } = d as Record<string, unknown>;
    if (typeof name !== "string" || typeof description !== "string" || inputSchema === null || typeof inputSchema !== "object") return [];
    return [{ name, description, inputSchema: inputSchema as Record<string, unknown>, ...(typeof namespace === "string" && name.startsWith(`${namespace}__`) ? { namespace } : {}) }];
  });
}

/** A `tool_search_output`'s `tools`: the loaded definitions, `defer_loading` kept, MCP tools grouped in their namespace. */
function loadedToolsOutput(definitions: readonly StoredDefinition[]): unknown[] {
  const out: unknown[] = [];
  const groups = new Map<string, unknown[]>();
  const seen = new Set<string>();
  for (const d of definitions) {
    if (seen.has(d.name)) continue;
    seen.add(d.name);
    const fn = { type: "function", name: d.namespace !== undefined ? d.name.slice(d.namespace.length + 2) : d.name, description: d.description, parameters: d.inputSchema, strict: false, defer_loading: true };
    if (d.namespace === undefined) {
      out.push(fn);
      continue;
    }
    let group = groups.get(d.namespace);
    if (group === undefined) {
      group = [];
      groups.set(d.namespace, group);
      out.push({ type: "namespace", name: d.namespace, description: namespaceDescription(d.namespace), tools: group });
    }
    group.push(fn);
  }
  return out;
}

/** A namespace's description, which the shape requires: Winter's own words, deterministic per server. */
function namespaceDescription(namespace: string): string {
  return `Tools from the MCP server "${namespace.slice("mcp__".length)}".`;
}

/**
 * WS-23 (midconv): `tool_choice: allowed_tools` for a request whose callable set is a strict subset of
 * `tools` -- the engine's `allowedTools`, or `undefined` when it cannot be expressed (below; the caller then
 * sends the ordinary choice). A FORCED choice (the classifier, structured output) outranks it: the model
 * must call that one tool either way.
 *
 * ONLY FUNCTION ENTRIES, AND ONLY FUNCTIONS `tools` DECLARES (live L1, then the fix-round-3 live probe).
 * The API and the Codex backend refused a `{"type": "tool_search"}` entry ("Supported values are:
 * 'file_search', ... 'function', 'mcp', ... 'custom', 'apply_patch'" -- no `namespace` either), and then
 * refused a function a search had loaded into a namespace: `{"type": "function", "name": "lookup_order"}`
 * -> 400 "Tool choice 'lookup_order' not found in 'tools' parameter." (param `tool_choice`). A
 * search-loaded tool is never in `tools` (it arrives in a `tool_search_output`), and neither the
 * function-calling nor the tool-search guide shows any way to name one there. So when a search has
 * loaded ANY tool, this request sends NO `allowed_tools` at all (`undefined`): restricting the declared
 * functions would also withdraw the loaded ones. The engine's own permission layer still enforces the
 * live mode at dispatch; only the restriction's cache-friendly form is lost for such a session.
 */
function allowedToolsChoice(req: TurnRequest): unknown {
  // An empty allowed_tools array is not a callable subset. Disable tools explicitly,
  // even when a previous search has loaded functions outside the top-level list.
  if (req.allowedTools?.length === 0) return "none";
  // Only names `tools` declares AS FUNCTIONS: ToolSearch is the native `tool_search` (unlisted), and a
  // deferred tool is not declared at all.
  const declared = new Map((req.tools ?? []).map((t) => [t.name, t] as const));
  for (const message of req.messages) {
    if (typeof message.content === "string") continue;
    for (const block of message.content) {
      if (block.type !== "tool_result") continue;
      const loaded = (block as { loadedTools?: unknown }).loadedTools;
      if (storedDefinitions(block).length > 0 || (Array.isArray(loaded) && loaded.length > 0)) return undefined;
    }
  }
  const functions = (req.allowedTools ?? []).filter((name) => {
    const tool = declared.get(name);
    return tool !== undefined && tool.deferLoading !== true && tool.toolSearch !== true;
  });
  if (functions.length === 0) return undefined;
  return { type: "allowed_tools", mode: req.toolChoice?.type === "any" ? "required" : "auto", tools: [...new Set(functions)].map((name) => ({ type: "function", name })) };
}

/**
 * WS-23 (midconv): the gate for the three mid-conversation tool mechanisms on this surface. Each is sent
 * only where the row's evidence documents it; anything else is refused before the request. The engine only
 * builds what a row can take, so this fires on a wiring bug, never on an ordinary session.
 */
export function assertResponsesToolFeatures(req: TurnRequest, descriptor: WinterModelDescriptor | undefined): void {
  const key = descriptor?.key ?? req.model;
  const searchShaped = (req.tools ?? []).some((t) => t.deferLoading === true || t.toolSearch === true || t.namespace !== undefined);
  if (searchShaped && descriptor?.clientToolSearch?.value !== true) {
    throw capabilityRefusal(`model "${key}" does not document OpenAI's client tool search (no \`clientToolSearch\` evidence), so a deferred or tool-search tool is refused before the request rather than sent and rejected upstream`);
  }
  for (const message of req.messages) {
    if (message.toolChanges === undefined) continue;
    if (descriptor?.additionalToolsItem?.value !== true) {
      throw capabilityRefusal(`model "${key}" does not document the \`additional_tools\` item (no \`additionalToolsItem\` evidence), so a mid-conversation tool addition is refused before the request`);
    }
    if (message.toolChanges.remove.length > 0 || message.toolChanges.add.some((a) => a.type !== "definition")) {
      throw capabilityRefusal("the Responses API adds tools mid-conversation by definition only; a withdrawal is an `allowed_tools` restriction, never a removal item");
    }
  }
  if (req.allowedTools !== undefined && descriptor?.allowedToolsChoice?.value !== true) {
    throw capabilityRefusal(`model "${key}" does not document \`tool_choice: allowed_tools\` (no \`allowedToolsChoice\` evidence), so a restricted callable set is refused before the request`);
  }
}

function mapToolChoice(choice: TurnRequest["toolChoice"]): unknown {
  if (choice === undefined) return "auto";
  if (choice.type === "auto") return "auto";
  if (choice.type === "any") return "required";
  return { type: "function", name: choice.name };
}

/**
 * The Responses request body.
 *
 * `instructions` is sent ONLY when the caller supplied a non-empty system prompt — a deliberate
 * deviation from the port, which sent a default string. Global Constraints forbid vendor prompt
 * text, and inventing a Winter one would put an instruction in front of the model that no caller
 * asked for; codex-rs itself skips the field when it is empty.
 *
 * THE TOOL TRIO (`tools`, `tool_choice`, `parallel_tool_calls`) IS OMITTED WHEN THE REQUEST HAS NO
 * TOOLS (WS-23 fix round 1, M2) — all three are optional on the public Responses API (OpenAI's and
 * xAI's reference alike), and a model that takes no client tools (xAI's multi-agent row) should not
 * be sent an empty tool surface it never documented accepting. The ONE exception is the codex
 * backend, where the trio is REQUIRED: omitting any of them was an HTTP 400 (Norma's live finding,
 * 2026-06-13, this file's header). `codex-oauth.ts` passes `requireToolFields: true`; nothing else
 * does.
 */
export function buildResponsesBody(
  req: TurnRequest,
  reasoning: ReasoningPlan,
  descriptor: WinterModelDescriptor | undefined,
  opts: { requireToolFields?: boolean } & ResponsesInputOptions = {},
): Record<string, unknown> {
  const reasoningObject =
    reasoning.enabled && (reasoning.effort !== undefined || reasoning.summary !== undefined)
      ? { ...(reasoning.effort !== undefined ? { effort: reasoning.effort } : {}), ...(reasoning.summary !== undefined ? { summary: reasoning.summary } : {}) }
      : undefined;
  const sendToolFields = opts.requireToolFields === true || (req.tools?.length ?? 0) > 0;
  // WS-23 (midconv): the row's client tool search, when this request carries the tool that uses it.
  const clientToolSearch = descriptor?.clientToolSearch?.value === true && (req.tools ?? []).some((t) => t.toolSearch === true);
  // Clover E1c: the request's grouped top-level tools, as `namespace` objects (see `wireGroupsFor`).
  const groups = wireGroupsFor(req, descriptor);
  // A forced choice outranks a restriction (see `allowedToolsChoice`).
  const toolChoice = (req.allowedTools !== undefined && req.toolChoice?.type !== "tool" ? allowedToolsChoice(req) : undefined) ?? mapToolChoice(req.toolChoice);
  // 0.0.108: a faster mode's row runs its BASE model with the mode's `service_tier` (OpenAI's "fast" / "ultrafast", the
  // Codex backend's own tier id); every other row sends its own id and no tier.
  const variant = variantOf(descriptor);
  const model = opts.wireModel ?? wireModelIdFor(req.model, descriptor);
  const cacheKey = req.cacheKey !== undefined && descriptor?.promptCacheKey?.value ? req.cacheGroup ?? req.cacheKey : undefined;
  const instructions = req.system || undefined;
  // From GPT-6.2 OpenAI appends top-level instructions beyond cache breakpoints.
  // Keep the session's reusable instructions in the initial developer message.
  // https://developers.openai.com/api/docs/guides/prompt-caching
  const developerMessages = descriptor?.midConversationSystem?.value === true;
  const cacheInstructions = developerMessages && descriptor.providerId === "openai" && /^gpt-6\.[23]-/.test(model);
  const input = mapResponsesInput(req.messages, {
    developerMessages,
    ...(opts.onOrphanReasoning !== undefined ? { onOrphanReasoning: opts.onOrphanReasoning } : {}),
    ...(opts.configurationUpdatePlacement !== undefined ? { configurationUpdatePlacement: opts.configurationUpdatePlacement } : {}),
    ...(opts.toolResultImages !== undefined ? { toolResultImages: opts.toolResultImages } : {}),
    ...(clientToolSearch ? { clientToolSearch: true, tools: req.tools } : {}),
    ...(groups !== undefined ? { groups } : {}),
  });
  if (cacheInstructions && instructions !== undefined) input.unshift({ type: "message", role: "developer", content: [{ type: "input_text", text: instructions }] });
  return {
    model,
    ...(variant?.field === "service_tier" ? { service_tier: variant.value } : {}),
    ...(instructions !== undefined && !cacheInstructions ? { instructions } : {}),
    input,
    ...(sendToolFields
      ? {
          tools: mapResponsesTools(req.tools, { clientToolSearch, ...(groups !== undefined ? { groups } : {}) }),
          tool_choice: toolChoice,
          parallel_tool_calls: descriptor?.parallelTools?.value === false ? false : true,
        }
      : {}),
    store: false,
    stream: true,
    include: reasoning.wantsEncryptedContent ? ["reasoning.encrypted_content"] : [],
    ...(reasoningObject !== undefined ? { reasoning: reasoningObject } : {}),
    ...(req.maxOutputTokens !== undefined ? { max_output_tokens: req.maxOutputTokens } : {}),
    // WS-23: one conversation's requests share a cache-routing key, where the row documents the field
    // ("Use a stable `prompt_cache_key` to optimize cache routing for requests that share a reusable
    // prefix", https://developers.openai.com/api/docs/guides/prompt-caching). The Codex backend takes
    // it too -- the vendor's own client sets it to the session id on every request. `store: false`
    // above is unchanged: this routes to a warm cache, it keeps nothing server-side.
    ...(cacheKey !== undefined ? { prompt_cache_key: descriptor?.providerId === "azure-openai" || descriptor?.providerId === "xai" ? wireConversationId(cacheKey) : cacheKey } : {}),
    ...promptCacheOptionsField(req),
  };
}

// --- stream mapping -----------------------------------------------------------------------------------

/** Output item types that are a TOOL INVOCATION this adapter cannot express. Seeing one is an error, never a skip (WS-13 §9). */
function isUnrepresentableCall(itemType: string): boolean {
  return itemType !== "function_call" && (itemType.endsWith("_call") || itemType === "custom_tool_call");
}

/**
 * WS-23 (midconv): how this request's tools come back from the stream -- the ToolSearch tool's name, for a
 * CLIENT `tool_search_call` (the one `*_call` item this adapter can express: it is Winter's own ToolSearch,
 * run by Winter), and each namespaced tool's full Winter name by `namespace` + short name. Built from the
 * request's tools, never by concatenating the two parts.
 */
export interface ResponsesStreamTools {
  toolSearchName?: string;
  namespaced?: ReadonlyMap<string, string>;
}

/** The stream-side tool facts for a request (see `ResponsesStreamTools`). */
export function responsesStreamTools(req: TurnRequest, descriptor: WinterModelDescriptor | undefined): ResponsesStreamTools {
  if (descriptor?.clientToolSearch?.value !== true) return {};
  const search = (req.tools ?? []).find((t) => t.toolSearch === true);
  const namespaced = new Map((req.tools ?? []).flatMap((t) => (t.namespace !== undefined ? [[namespacedKey(t.namespace, t.name.slice(t.namespace.length + 2)), t.name] as const] : [])));
  // Clover E1c: a grouped top-level tool comes back as `{namespace: group, name: short}`.
  for (const [name, group] of wireGroupsFor(req, descriptor) ?? []) namespaced.set(namespacedKey(group, name.slice(group.length + 2)), name);
  // Plus every namespaced tool a search in the history LOADED (its stored definition): the model may call
  // one it already has in context even if the live list no longer groups it the same way.
  for (const message of req.messages) {
    if (typeof message.content === "string") continue;
    for (const block of message.content) {
      if (block.type !== "tool_result") continue;
      for (const d of storedDefinitions(block)) if (d.namespace !== undefined) namespaced.set(namespacedKey(d.namespace, d.name.slice(d.namespace.length + 2)), d.name);
    }
  }
  return { ...(search !== undefined ? { toolSearchName: search.name } : {}), ...(namespaced.size > 0 ? { namespaced } : {}) };
}

function namespacedKey(namespace: string, name: string): string {
  return `${namespace}\u0000${name}`;
}

/**
 * Responses SSE frames -> Winter's normalized `ProviderEvent`s.
 *
 * One instance per turn: the reasoning-item accumulator, the seen-a-call flag and the
 * did-this-call-stream-its-arguments map are all per-turn state.
 */
/**
 * Which stream event this family treats as COMPLETING, from the descriptor's own `completionEvent`
 * evidence (review round 1, C — ledger line 36).
 *
 * Lane B's pattern, applied here: `anthropicCaptureEvent` and the Google resolver both read this
 * field, and this family hard-coded `"response.completed"` — so a catalog row that DECLARED a
 * different terminator was silently ignored, and the evidence existed for two families out of four.
 *
 * MATCHED LENIENTLY BY MENTION, for the same reason those two are: the field is a prose-ish
 * `CapabilityEvidence<string>`, not an enum. `"response.completed"` stays as the fallback and is the
 * conservative answer — the pinned terminator for this surface, and the one every unlisted row means.
 *
 * `response.incomplete` is always ALSO treated as terminal and is deliberately not configurable: it
 * is a truncation, not a completion, and a row that named some other event would still have to end
 * its stream somewhere.
 */
export function responsesCompletionEvent(descriptor: WinterModelDescriptor | undefined): string {
  const declared = descriptor?.reasoning?.completionEvent?.value;
  return typeof declared === "string" && declared.trim().length > 0 ? declared.trim() : "response.completed";
}

/**
 * WS-23 (reasoning-state, defect a): where a turn's reasoning items sat AMONG its other output items.
 *
 * A Responses turn's output is an ordered list -- `[reasoning, message, reasoning, function_call]` on a
 * multi-agent xAI row, `[reasoning, function_call, reasoning, function_call]` on an interleaved tool
 * loop -- and the vendor asks for "the provider's completed output items ... in their original order".
 * The engine keeps a turn as text plus calls, so the reasoning items used to be replayed all together
 * AHEAD of the turn: `[r, m, r]` went back as `[r, r, m]`, the leading suspect for xAI's intermittent
 * "Could not decrypt the provided encrypted_content" on multi-agent replays. This item records the order
 * -- `{r: k}` the k-th reasoning item, `{m: true}` a message, `{c: callId}` a call -- and rides the
 * turn's `nativeState` beside the reasoning items. It is Winter BOOKKEEPING (`winter.` type): never
 * replayed itself, and persisted apart from the vendor items so an older runtime never sees it.
 * Emitted only when the order is not already reasoning-first.
 */
export const RESPONSES_LAYOUT_ITEM_TYPE = "winter.responses_layout" as const;
export type ResponsesLayoutEntry = { r: number } | { m: true } | { c: string };
export interface ResponsesLayoutItem {
  type: typeof RESPONSES_LAYOUT_ITEM_TYPE;
  order: ResponsesLayoutEntry[];
}

function isResponsesLayoutItem(item: unknown): item is ResponsesLayoutItem {
  return typeof item === "object" && item !== null && (item as { type?: unknown }).type === RESPONSES_LAYOUT_ITEM_TYPE && Array.isArray((item as { order?: unknown }).order);
}

/**
 * WS-23 (defect a): one assistant turn's own items (`own`, as the mapper produced them: messages and
 * calls in the engine's order) and its reasoning items, merged into the response's original output
 * order. Anything the layout does not place keeps the pre-layout behaviour: unplaced reasoning items
 * lead, unplaced own items follow in their own order.
 */
function interleaveWithLayout(reasoning: readonly unknown[], own: readonly unknown[], layout: ResponsesLayoutItem): unknown[] {
  const placedReasoning = new Set<number>();
  const placedOwn = new Set<number>();
  const merged: unknown[] = [];
  const takeOwn = (match: (item: { type?: unknown; call_id?: unknown }) => boolean): void => {
    const i = own.findIndex((item, n) => !placedOwn.has(n) && match(item as { type?: unknown; call_id?: unknown }));
    if (i === -1) return;
    placedOwn.add(i);
    merged.push(own[i]);
  };
  for (const entry of layout.order) {
    if ("r" in entry) {
      if (typeof entry.r === "number" && entry.r >= 0 && entry.r < reasoning.length && !placedReasoning.has(entry.r)) {
        placedReasoning.add(entry.r);
        merged.push(reasoning[entry.r]);
      }
    } else if ("c" in entry) takeOwn((item) => (item.type === "function_call" || item.type === "tool_search_call") && item.call_id === entry.c);
    else takeOwn((item) => item.type === "message");
  }
  return [...reasoning.filter((_, r) => !placedReasoning.has(r)), ...merged, ...own.filter((_, n) => !placedOwn.has(n))];
}

/** WS-23: which reasoning part a summary/reasoning-text delta belongs to -- its item and its index within it. */
function partKey(payload: Record<string, unknown>, indexField: "summary_index" | "content_index"): string {
  const item = typeof payload.item_id === "string" ? payload.item_id : typeof payload.output_index === "number" ? `#${payload.output_index}` : "";
  const index = typeof payload[indexField] === "number" ? payload[indexField] : 0;
  return `${item}:${index}`;
}

// A shorter, damaged final copy is not evidence against intact deltas.
// Two complete objects, however, must agree regardless of key order.
function conflictingInput(streamed: string, final: string): boolean {
  if (streamed === final || !completeToolInput(streamed) || !completeToolInput(final)) return false;
  return !isDeepStrictEqual(JSON.parse(streamed), JSON.parse(final));
}

export class ResponsesStreamMapper {
  /** 0.0.108: the completed response's own `service_tier`, when it carried one. */
  serviceTier: string | undefined;
  /**
   * `completionEvent`: the event this stream's descriptor says completes a response. `readableState`:
   * the descriptor's own reading of what the model's reasoning TEXT is (WS-23 fix round 1, M1) — it
   * decides whether `response.reasoning_text.delta` is raw exposed reasoning or a summary. Both are
   * injected so the mapper never reaches for a catalog itself.
   */
  constructor(
    private readonly completionEvent: string = "response.completed",
    private readonly readableState: "none" | "summary" | "full-exposed" = "none",
    private readonly tools: ResponsesStreamTools = {},
    /** The connection, for what it says a response cost (`../../reported-cost.ts`). */
    private readonly costFrom: string = "",
  ) {}

  /**
   * WS-23 (reasoning-state, defect d): the summary part the last summary delta belonged to. A response's
   * reasoning summary arrives as SEPARATE parts (one per `summary_index`, per reasoning item), each a
   * paragraph of its own, and the fold concatenates every delta it is handed -- two parts of 51 and 47
   * characters became one 98-character run-on. A blank line goes between parts, here, where the part
   * boundary is still visible.
   */
  private lastSummaryPart: string | undefined;

  private summaryDelta(part: string, delta: string): ProviderEvent[] {
    const separate = this.lastSummaryPart !== undefined && this.lastSummaryPart !== part;
    this.lastSummaryPart = part;
    return separate ? [{ type: "thinking_summary_delta", text: "\n\n" }, { type: "thinking_summary_delta", text: delta }] : [{ type: "thinking_summary_delta", text: delta }];
  }

  /**
   * 0.0.47: each reasoning item's adapter-local key for `reasoning_progress`. `output_item.added` names
   * the item by `item.id`, a delta by `item_id`, and both carry `output_index` -- but a compatible backend
   * may drop either. So an item is remembered under EVERY name an event gave it, its id preferred: the
   * opening, the deltas and the close name ONE block whichever ids each event happened to carry, and two
   * items that carry neither never collapse onto one key (each gets its own counter).
   */
  private readonly reasoningKeysById = new Map<string, string>();
  private readonly reasoningKeysByIndex = new Map<number, string>();
  /** The reasoning item named last: the block a delta naming neither its item nor its position belongs to. */
  private lastReasoningKey: string | undefined;
  private anonymousReasoningItems = 0;

  private reasoningKey(payload: Record<string, unknown>, id: unknown, opening = false): string {
    const named = typeof id === "string" && id.length > 0 ? id : undefined;
    const index = typeof payload.output_index === "number" ? payload.output_index : undefined;
    let key = (named !== undefined ? this.reasoningKeysById.get(named) : undefined) ?? (index !== undefined ? this.reasoningKeysByIndex.get(index) : undefined);
    if (key === undefined) {
      if (named !== undefined) key = named;
      else if (index !== undefined) key = `#${index}`;
      // A delta or close naming nothing at all belongs to the item opened last; an OPENING naming nothing
      // is a new item, never the previous one.
      else if (!opening && this.lastReasoningKey !== undefined) key = this.lastReasoningKey;
      else key = `#anonymous:${this.anonymousReasoningItems++}`;
      this.lastReasoningKey = key;
    }
    if (named !== undefined) this.reasoningKeysById.set(named, key);
    if (index !== undefined) this.reasoningKeysByIndex.set(index, key);
    if (opening) this.lastReasoningKey = key;
    return key;
  }

  /**
   * 0.0.47: the live `part` numbers, per block. A reasoning item has TWO numbered channels -- its summary
   * (`summary_index`) and its reasoning text (`content_index`) -- and both count from 0, so the raw
   * indices would give two different parts the same number and the host would run them together. Each
   * distinct (channel, index) of a block gets its own number instead, in the order the parts first
   * appear: the common summary-only item keeps its own `summary_index` values exactly.
   */
  private readonly partNumbers = new Map<string, Map<string, number>>();

  private partNumber(block: string, channel: "summary" | "text", payload: Record<string, unknown>): number {
    const raw = payload[channel === "summary" ? "summary_index" : "content_index"];
    const id = `${channel}:${typeof raw === "number" ? raw : 0}`;
    let parts = this.partNumbers.get(block);
    if (parts === undefined) this.partNumbers.set(block, (parts = new Map()));
    let part = parts.get(id);
    if (part === undefined) parts.set(id, (part = parts.size));
    return part;
  }

  /**
   * 0.0.47: one live step of a reasoning item, beside the summary/exposed delta the fold accumulates.
   * The RAW delta, never the blank line `summaryDelta` puts between parts for the complete summary: the
   * live frame carries the part number instead, and the host joins parts itself.
   */
  private progressDelta(payload: Record<string, unknown>, kind: "summary" | "exposed", channel: "summary" | "text", delta: string): ProviderEvent {
    const block = this.reasoningKey(payload, payload.item_id);
    return { type: "reasoning_progress", block, phase: "delta", kind, text: delta, part: this.partNumber(block, channel, payload) };
  }

  /** WS-23 (midconv): a client `tool_search_call` this request's ToolSearch answers. */
  private isClientToolSearch(itemType: string, item: Record<string, unknown>): boolean {
    return itemType === "tool_search_call" && item.execution === "client" && this.tools.toolSearchName !== undefined;
  }

  /** call ids of client tool-search calls already opened (`added`), so `done` does not open them twice. */
  private readonly openedSearches = new Set<string>();

  private sawToolCall = false;
  private sawRefusal = false;
  private started = false;
  /**
   * The completed reasoning items, ordered by the response's OWN `output_index` and, for anything
   * that carried none, by arrival after everything that did.
   *
   * A list rather than a `Map<number, unknown>` keyed on `output_index ?? 0` (minor 6): that default
   * made every indexless item collide on key 0, so a stream carrying two of them replayed ONE — a
   * silently truncated continuation whose next turn fails at the provider, far from here.
   */
  private readonly reasoningItems: Array<{ index: number; arrival: number; item: unknown }> = [];
  private arrivals = 0;
  /**
   * WS-23 (reasoning-state, defect a): where the response put its OTHER output items -- each message and
   * each call, by `output_index` -- so the replay can put the reasoning items back BETWEEN them rather
   * than all ahead of the turn. See `RESPONSES_LAYOUT_ITEM_TYPE`.
   */
  private readonly otherItems: Array<{ index: number; arrival: number; entry: ResponsesLayoutEntry }> = [];
  /** Item ids already reported as unrepresentable, so `added` + `done` for one call is ONE error (minor 5). */
  private readonly reportedUnrepresentable = new Set<string>();
  /** item_id -> call_id, so an arguments delta (which carries only the item id) can name its call. */
  private readonly callIdByItem = new Map<string, string>();
  private readonly callIdByIndex = new Map<number, string>();
  private readonly calls = new Map<string, { name?: string; args: string; closed: boolean; damaged?: boolean }>();
  private readonly finishedItems = new Set<string>();
  private readonly textItems = new Map<string | number, Map<number, string>>();
  private completed = false;

  // A final text part repeats the deltas. Only an exact prefix can be
  // extended without rewriting text already shown. Never deduplicate by
  // the words themselves: consecutive parts can have identical text.
  private outputText(id: unknown, index: unknown, part: unknown, text: unknown, final: boolean): ProviderEvent[] {
    if (typeof text !== "string" || !text) return [];
    const item = typeof id === "string" ? id : undefined;
    const position = typeof index === "number" ? index : undefined;
    const key = typeof part === "number" ? part : 0;
    const parts = (item !== undefined ? this.textItems.get(item) : undefined)
      ?? (position !== undefined ? this.textItems.get(position) : undefined)
      ?? this.textItems.get("anonymous") ?? new Map<number, string>();
    if (item !== undefined) this.textItems.set(item, parts);
    if (position !== undefined) this.textItems.set(position, parts);
    if (item === undefined && position === undefined) this.textItems.set("anonymous", parts);
    const prefix = parts.get(key) ?? "";
    if (final && !text.startsWith(prefix)) return [];
    const delta = final ? text.slice(prefix.length) : text;
    parts.set(key, prefix + delta);
    return delta ? [{ type: "text_delta", text: delta }] : [];
  }

  map(data: string): ProviderEvent[] {
    if (this.completed) return [];
    const payload = parseSseJson(data);
    if (payload === undefined) {
      if (data.trim()) for (const call of this.calls.values()) if (!call.closed) call.damaged = true;
      return [];
    }
    const type = typeof payload.type === "string" ? payload.type : "";
    if (payload.error != null || (payload.response as { error?: unknown } | null)?.error != null) {
      this.completed = true;
      return [{ type: "error", error: streamFailure(payload) }];
    }
    // The DESCRIPTOR's terminator, checked before the fixed table: a row that declares its own
    // completion event is honoured, and every row that declares none lands on the `"response.completed"`
    // default this resolver returns, which is the same literal the table used to hard-code.
    if (type === this.completionEvent) return this.onCompleted(payload);
    switch (type) {
      case "response.created":
        return this.onCreated(payload);
      case "response.output_text.delta":
        return this.outputText(payload.item_id, payload.output_index, payload.content_index, payload.delta, false);
      case "response.output_text.done":
        return this.outputText(payload.item_id, payload.output_index, payload.content_index, payload.text, true);
      case "response.refusal.delta":
      case "response.refusal.done":
        this.sawRefusal = true;
        return [];
      case "response.reasoning_summary_text.delta": {
        const delta = typeof payload.delta === "string" ? payload.delta : "";
        // A provider-produced SUMMARY. It rides the sidecar and the Winter-only frame, never
        // `assistant.message.content` (R6-8).
        return delta.length > 0 ? [...this.summaryDelta(`summary:${partKey(payload, "summary_index")}`, delta), this.progressDelta(payload, "summary", "summary", delta)] : [];
      }
      case "response.reasoning_text.delta": {
        // WS-23 fix round 1 (M1): the reasoning TEXT channel. OpenAI uses it for raw chain of thought
        // (its open-weight models); xAI's own streaming example reads it beside the summary event for
        // grok-4.7, whose page calls that text "summarizations of the model's internal reasoning". It
        // used to fall into the ignore branch, so a model that streamed its readable reasoning here
        // showed none. Where it lands is the ROW's claim, not this event's name: `full-exposed` is the
        // complete trace (which may suppress a switch warning downstream, so it is never assumed);
        // anything else is treated as a summary, the conservative reading. Same destination rule as
        // the summary: never `assistant.message.content` (R6-8).
        const delta = typeof payload.delta === "string" ? payload.delta : "";
        if (delta.length === 0) return [];
        return this.readableState === "full-exposed"
          ? [{ type: "thinking_exposed_delta", text: delta }, this.progressDelta(payload, "exposed", "text", delta)]
          : [...this.summaryDelta(`text:${partKey(payload, "content_index")}`, delta), this.progressDelta(payload, "summary", "text", delta)];
      }
      case "response.output_item.added":
        return this.onItemAdded(payload);
      case "response.function_call_arguments.delta":
      case "response.function_call_arguments.done":
        return this.onArguments(payload);
      case "response.output_item.done":
        return this.onItemDone(payload);
      case "response.incomplete":
        return this.onCompleted(payload);
      case "response.failed":
      case "error":
        this.completed = true;
        return [{ type: "error", error: streamFailure(payload) }];
      default:
        // Forward compatibility: an unknown event is ignored, exactly as the port did. The ONE
        // exception is an unrepresentable CALL, which arrives on `output_item.added`/`.done` and is
        // handled there.
        return [];
    }
  }

  /**
   * Called when the byte stream ended.
   *
   * A stream that stopped before `response.completed` is a TRUNCATED turn, and reporting it as a
   * finished one would hand the caller a partial answer as if it were whole. It becomes a
   * non-retryable `network` error: bytes flowed, so R6-6 forbids replaying it.
   */
  finish(): ProviderEvent[] {
    if (this.completed) return [];
    return [{ type: "error", error: { code: "network", message: "the provider's stream ended before `response.completed` — the turn is incomplete", retryable: false } }];
  }

  private onCreated(payload: Record<string, unknown>): ProviderEvent[] {
    if (this.started) return [];
    this.started = true;
    const response = payload.response;
    const record = response !== null && typeof response === "object" ? (response as { id?: unknown; model?: unknown }) : {};
    return [
      {
        type: "message_start",
        ...(typeof record.id === "string" ? { id: record.id } : {}),
        ...(typeof record.model === "string" ? { model: record.model } : {}),
      },
    ];
  }

  private onItemAdded(payload: Record<string, unknown>): ProviderEvent[] {
    const item = itemOf(payload);
    if (item === undefined) return [];
    const itemType = typeof item.type === "string" ? item.type : "";
    // 0.0.47: a reasoning item OPENS a live reasoning block. `hidden` until readable text arrives --
    // an encrypted-only item (no summary asked for, or none written) stays hidden to its close.
    if (itemType === "reasoning") return [{ type: "reasoning_progress", block: this.reasoningKey(payload, item.id, true), phase: "start", kind: "hidden" }];
    if (this.isClientToolSearch(itemType, item)) {
      // Opened here, its arguments (an OBJECT, complete only on `done`) handed over there.
      const callId = typeof item.call_id === "string" ? item.call_id : undefined;
      if (callId === undefined) return [];
      this.openedSearches.add(callId);
      this.sawToolCall = true;
      return [{ type: "tool_call_start", id: callId, name: this.tools.toolSearchName! }];
    }
    if (isUnrepresentableCall(itemType)) return this.unrepresentable(itemType, item);
    if (itemType !== "function_call") return [];
    return this.functionCall(payload, item, false);
  }

  private invalidCall(message: string): ProviderEvent[] {
    this.completed = true;
    return [{ type: "error", error: { code: "bad_request", message, retryable: false } }];
  }

  private functionCall(payload: Record<string, unknown>, item: Record<string, unknown>, done: boolean): ProviderEvent[] {
    const itemId = typeof item.id === "string" ? item.id : undefined;
    const index = typeof payload.output_index === "number" ? payload.output_index : undefined;
    const byItem = itemId ? this.callIdByItem.get(itemId) : undefined;
    const byIndex = index !== undefined ? this.callIdByIndex.get(index) : undefined;
    const id = typeof item.call_id === "string" && item.call_id ? item.call_id : byItem ?? byIndex ?? itemId;
    if (!id || (byItem && byItem !== id) || (byIndex && byIndex !== id)) return this.invalidCall("the response did not identify a unique function call");
    if (itemId) this.callIdByItem.set(itemId, id);
    if (index !== undefined) this.callIdByIndex.set(index, id);
    const call = this.calls.get(id) ?? { args: "", closed: false };
    const name = this.fullName(item);
    if (name && call.name && name !== call.name) return this.invalidCall("the function name changed during the response");
    const full = typeof item.arguments === "string" ? item.arguments : item.arguments != null ? JSON.stringify(item.arguments) : "";
    if (done && full && conflictingInput(call.args, full)) return this.invalidCall("the completed function arguments disagree with the streamed input");
    if (call.closed) return [];
    this.calls.set(id, call);
    const events: ProviderEvent[] = [];
    if (!call.name && name) {
      this.sawToolCall = true;
      call.name = name;
      events.push({ type: "tool_call_start", id, name });
      if (call.args) events.push({ type: "tool_call_delta", id, argumentsJsonDelta: call.args });
    }
    if (!done) return events;
    if (!call.name) return this.invalidCall("the response never named the function");
    if (full && !completeToolInput(call.args)) {
      const tail = remainingInput(call.args, full);
      if (tail === undefined) return this.invalidCall("the completed function arguments disagree with the streamed input");
      if (tail) events.push({ type: "tool_call_delta", id, argumentsJsonDelta: tail });
      call.args += tail;
    }
    if (call.damaged && !completeToolInput(call.args)) return this.invalidCall("a function argument frame was interrupted");
    call.closed = true;
    events.push({ type: "tool_call_end", id });
    return events;
  }

  private onArguments(payload: Record<string, unknown>): ProviderEvent[] {
    const byItem = typeof payload.item_id === "string" ? this.callIdByItem.get(payload.item_id) : undefined;
    const byIndex = typeof payload.output_index === "number" ? this.callIdByIndex.get(payload.output_index) : undefined;
    let id = byItem ?? byIndex;
    if (!id && payload.item_id == null && payload.output_index == null) {
      const open = [...this.calls].filter(([, call]) => !call.closed);
      if (open.length === 1) id = open[0]![0];
    }
    const call = id && this.calls.get(id);
    if (!id || !call || (byIndex && byIndex !== id)) return this.invalidCall("the response sent arguments without a matching function call");
    const full = typeof payload.arguments === "string" ? payload.arguments : undefined;
    if (full !== undefined && completeToolInput(call.args)) {
      return conflictingInput(call.args, full) ? this.invalidCall("the completed arguments disagree with the streamed input") : [];
    }
    const delta = full !== undefined ? remainingInput(call.args, full) : typeof payload.delta === "string" ? payload.delta : "";
    if (delta === undefined) return this.invalidCall("the completed arguments disagree with the streamed input");
    if (!delta) return [];
    if (call.closed) return this.invalidCall("the response sent more arguments after closing a function call");
    call.args += delta;
    return call.name ? [{ type: "tool_call_delta", id, argumentsJsonDelta: delta }] : [];
  }

  private onItemDone(payload: Record<string, unknown>): ProviderEvent[] {
    const item = itemOf(payload);
    if (item === undefined) return [];
    const itemType = typeof item.type === "string" ? item.type : "";
    // A final response often repeats the entire output array. Never replay a completed item.
    const key = typeof item.id === "string" ? item.id : typeof item.call_id === "string" ? item.call_id : typeof payload.output_index === "number" ? `#${payload.output_index}` : undefined;
    if (key !== undefined) {
      if (this.finishedItems.has(key)) {
        // Check the final snapshot against the closed call without emitting
        // another call or another entry in the reasoning layout.
        return itemType === "function_call" ? this.functionCall(payload, item, true) : [];
      }
      this.finishedItems.add(key);
    }

    if (itemType === "reasoning") {
      // ONLY items with non-empty `encrypted_content` are replayable — a summary-only reasoning item
      // (which is what arrives when `include` was not sent) would restore nothing on replay, so
      // capturing it would grow the next request for no benefit. `id` and `status` are stripped:
      // both are response-only fields the endpoint clears on a `store: false` replay.
      const encrypted = item.encrypted_content;
      if (typeof encrypted === "string" && encrypted.length > 0) {
        const { id: _id, status: _status, ...replayable } = item;
        // `Number.MAX_SAFE_INTEGER` for an item with no `output_index`: it sorts after everything
        // the response DID position, and the arrival counter keeps two such items distinct.
        const index = typeof payload.output_index === "number" ? payload.output_index : Number.MAX_SAFE_INTEGER;
        this.reasoningItems.push({ index, arrival: this.arrivals++, item: replayable });
      }
      // 0.0.47: the item is complete, so its live block closes (the encrypted content stays above, in
      // native state, and never rides the progress event).
      return [{ type: "reasoning_progress", block: this.reasoningKey(payload, item.id), phase: "end", kind: "hidden" }];
    }
    this.noteLayout(payload, itemType, item);

    if (this.isClientToolSearch(itemType, item)) {
      const callId = typeof item.call_id === "string" ? item.call_id : undefined;
      if (callId === undefined) {
        return [{ type: "error", error: { code: "bad_request", message: "the provider emitted a client tool_search_call with no call id, which cannot be answered", retryable: false } }];
      }
      const events: ProviderEvent[] = [];
      if (!this.openedSearches.has(callId)) {
        this.openedSearches.add(callId);
        this.sawToolCall = true;
        events.push({ type: "tool_call_start", id: callId, name: this.tools.toolSearchName! });
      }
      this.openedSearches.delete(callId);
      const args = typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {});
      if (args.length > 0) events.push({ type: "tool_call_delta", id: callId, argumentsJsonDelta: args });
      events.push({ type: "tool_call_end", id: callId });
      return events;
    }

    if (isUnrepresentableCall(itemType)) return this.unrepresentable(itemType, item);

    if (itemType === "function_call") return this.functionCall(payload, item, true);

    if (itemType === "message") {
      this.noteRefusal(item);
      if (Array.isArray(item.content)) {
        return item.content.flatMap((p, index) => p?.type === "output_text" ? this.outputText(item.id, payload.output_index, index, p.text, true) : []);
      }
    }
    return [];
  }

  /** WS-23 (defect a): one message or call's place in the output, for the layout. */
  private noteLayout(payload: Record<string, unknown>, itemType: string, item: Record<string, unknown>): void {
    const index = typeof payload.output_index === "number" ? payload.output_index : Number.MAX_SAFE_INTEGER;
    let entry: ResponsesLayoutEntry | undefined;
    if (itemType === "message") entry = { m: true };
    else if (itemType === "function_call" || itemType === "tool_search_call") {
      const callId = typeof item.call_id === "string" ? item.call_id : undefined;
      if (callId !== undefined) entry = { c: callId };
    }
    if (entry !== undefined) this.otherItems.push({ index, arrival: this.arrivals++, entry });
  }

  /**
   * WS-23 (defect a): the layout item, or `undefined` when every reasoning item already came before
   * every message and call -- the shape the replay produces without one (reasoning first), so the
   * common turn's native state and its replay stay byte-identical to before.
   */
  private layoutFor(sorted: ReadonlyArray<{ index: number; arrival: number }>): ResponsesLayoutItem | undefined {
    const all = [
      ...sorted.map((entry, r) => ({ index: entry.index, arrival: entry.arrival, entry: { r } as ResponsesLayoutEntry })),
      ...this.otherItems,
    ].sort((a, b) => a.index - b.index || a.arrival - b.arrival);
    const firstOther = all.findIndex((e) => !("r" in e.entry));
    const lastReasoning = all.map((e) => "r" in e.entry).lastIndexOf(true);
    if (firstOther === -1 || lastReasoning < firstOther) return undefined;
    return { type: RESPONSES_LAYOUT_ITEM_TYPE, order: all.map((e) => e.entry) };
  }

  private onCompleted(payload: Record<string, unknown>): ProviderEvent[] {
    if (this.completed) return [];
    this.completed = true;
    const events: ProviderEvent[] = [];
    const response = payload.response;
    const record = response !== null && typeof response === "object" ? (response as Record<string, unknown>) : {};

    if (Array.isArray(record.output)) {
      for (const [output_index, item] of record.output.entries()) {
        const tail = this.onItemDone({ output_index, item });
        if (tail.some((e) => e.type === "error")) return tail;
        events.push(...tail);
      }
    }
    const reason = (record.incomplete_details as { reason?: unknown } | undefined)?.reason;
    if (reason === "content_filter") this.sawRefusal = true;
    if (!this.sawRefusal && reason !== "max_output_tokens") {
      if (this.openedSearches.size) return this.invalidCall("the response ended with an unfinished tool search");
      for (const [id, call] of this.calls) {
        if (call.closed) continue;
        if (!call.name || !completeToolInput(call.args)) return this.invalidCall("the response ended with an unfinished tool call");
        call.closed = true;
        events.push({ type: "tool_call_end", id });
      }
    }

    // THE COMPLETION EVENT IS THE ONLY SOURCE OF NATIVE STATE. Emitted once, complete, in output
    // order — the order §5.3 requires them to be replayed in.
    if (this.reasoningItems.length > 0) {
      const sorted = [...this.reasoningItems].sort((a, b) => a.index - b.index || a.arrival - b.arrival);
      const layout = this.layoutFor(sorted);
      events.push({ type: "native_state", items: [...sorted.map((entry) => entry.item), ...(layout !== undefined ? [layout] : [])] });
    }

    // 0.0.108: the tier that really served the request ("When a request is downgraded, the response contains
    // `service_tier: \"default\"`", https://developers.openai.com/api/docs/guides/fast-mode).
    if (typeof record.service_tier === "string") this.serviceTier = record.service_tier;
    const usage = record.usage;
    if (usage !== null && typeof usage === "object") {
      const u = usage as { input_tokens?: unknown; output_tokens?: unknown; total_tokens?: unknown; input_tokens_details?: unknown; output_tokens_details?: unknown };
      // WS-24 (follow-up 1): `output_tokens_details.reasoning_tokens` -- shipped by every Responses
      // row (openai, codex-oauth and xai's API-key row, which all stream through this mapper), a
      // SUBSET of `output_tokens` on OpenAI and apart from it on xAI (`outputTokensOf`). Absent when the row omits it.
      const reasoning = u.output_tokens_details !== null && typeof u.output_tokens_details === "object" ? (u.output_tokens_details as { reasoning_tokens?: unknown }).reasoning_tokens : undefined;
      // Review r1 finding 5: `input_tokens` is the TOTAL prompt and `cached_tokens` a subset of it;
      // the seam's convention (types.ts) is Anthropic's -- non-cached input, cache read disjoint.
      const cost = reportedCostUsd(this.costFrom, u);
      events.push({
        type: "usage",
        // 0.0.154: and the tokens written to the cache, which the vendor bills at a rate of their own.
        ...promptUsageOf(typeof u.input_tokens === "number" ? u.input_tokens : 0, u.input_tokens_details),
        outputTokens: outputTokensOf(u.input_tokens, u.output_tokens, reasoning, u.total_tokens),
        ...(typeof reasoning === "number" ? { reasoningTokens: reasoning } : {}),
        ...(cost !== undefined ? { reportedCostUsd: cost } : {}),
      });
    }

    const stopReason = this.sawRefusal ? "refusal" : reason === "max_output_tokens" ? "max_tokens" : this.sawToolCall ? "tool_use" : "end_turn";
    events.push({ type: "done", stopReason });
    return events;
  }

  /** A function call's Winter name: a namespaced call (`{namespace, name}`) is looked up in this request's tools. */
  private fullName(item: Record<string, unknown>): string | undefined {
    const name = typeof item.name === "string" ? item.name : undefined;
    if (name === undefined || typeof item.namespace !== "string") return name;
    return this.tools.namespaced?.get(namespacedKey(item.namespace, name)) ?? name;
  }

  private noteRefusal(item: Record<string, unknown>): void {
    const content = item.content;
    if (!Array.isArray(content)) return;
    for (const part of content) {
      if (part !== null && typeof part === "object" && (part as { type?: unknown }).type === "refusal") this.sawRefusal = true;
    }
  }

  /**
   * ONE error per unrepresentable CALL, not one per lifecycle event (minor 5).
   *
   * A call appears twice in the stream (`output_item.added`, then `.done`), so reporting on both
   * emitted two errors for one refusal — which a consumer counting failures reads as two problems.
   */
  private unrepresentable(itemType: string, item: Record<string, unknown>): ProviderEvent[] {
    const id = typeof item.id === "string" ? item.id : itemType;
    if (this.reportedUnrepresentable.has(id)) return [];
    this.reportedUnrepresentable.add(id);
    return [this.unrepresentableError(itemType)];
  }

  private unrepresentableError(itemType: string): ProviderEvent {
    return {
      type: "error",
      error: {
        code: "capability",
        message: `the model invoked a "${itemType}", which this adapter cannot represent as a tool call — Winter fails the turn rather than dropping the call silently (WS-13 §9)`,
        retryable: false,
      },
    };
  }

}

// A complete streamed object already reached the host and wins over a reserialized copy.
// For an unfinished prefix only append a matching suffix. Whitespace inside strings matters.
function remainingInput(prefix: string, full: string): string | undefined {
  if (full.startsWith(prefix)) return full.slice(prefix.length);
  let j = 0, quoted = false, escaped = false;
  for (let i = 0; i < prefix.length; i++) {
    const ch = prefix[i]!;
    if (!quoted) {
      if (/\s/.test(ch)) continue;
      while (j < full.length && /\s/.test(full[j]!)) j++;
    }
    if (full[j++] !== ch) return undefined;
    if (escaped) escaped = false;
    else if (ch === "\\" && quoted) escaped = true;
    else if (ch === '"') quoted = !quoted;
  }
  const suffix = full.slice(j);
  return completeToolInput(prefix + suffix) ? suffix : undefined;
}

function itemOf(payload: Record<string, unknown>): Record<string, unknown> | undefined {
  const item = payload.item;
  return item !== null && typeof item === "object" ? (item as Record<string, unknown>) : undefined;
}

// --- the shared turn driver --------------------------------------------------------------------------------

/** What a Responses-speaking adapter (plain OpenAI, codex-oauth, Azure's preview surface) has to supply beyond the request body. */
export interface ResponsesTurnPlan {
  /** The provider-local model id this plan is for — the descriptor lookup's key (review round 1, C). */
  model: string;
  url: string;
  headers: Record<string, string>;
  endpoint: ResolvedEndpoint;
  ctx: ProviderContext;
  options: OpenAiAdapterOptions;
  body: string;
  beforeAttempt?: (attempt: number) => Promise<void>;
  recover?: (status: number, attempt: number) => Promise<Record<string, string> | undefined>;
  /** Observes the refused response before its body is read — the codex quota manager's only honest source for a limit window (finding I1). */
  onRefused?: (response: Response) => void;
  /** Observed after a successful turn — the codex quota manager's "we are no longer limited" hook. */
  onSuccess?: () => void;
  /** Observed on a rate-limited failure, BEFORE the retry sleeps. The one producer of `rate_limit` events (R6-B). */
  onRateLimited?: (retry: Extract<ProviderEvent, { type: "retry" }>, queue: EventQueue) => void;
  /** Pre-seeded observations (an `auth_status` from a token refresh that already happened). */
  queue?: EventQueue;
  /** WS-23 (midconv): how this request's tools come back from the stream (`responsesStreamTools`). */
  streamTools?: ResponsesStreamTools;
  /**
   * 0.0.108: set when a faster mode's request was built WITHOUT its tier before it went out (the Codex account's own
   * list does not show the tier): the words its usage then carries, and the request runs at standard speed.
   */
  speedNote?: string;
  /**
   * 2026-12-10: the conversation's Responses WebSocket for this turn (`responses-websocket.ts`), when the row
   * takes the mode. The turn is sent on it first; anything that fails before the first event runs over HTTP.
   */
  socket?: ResponsesSocketTurn;
}

/**
 * Opens the stream, consumes it, and yields the normalized events.
 *
 * `policy.commit()` fires on the FIRST SSE event, not at header time: WS-13 §13's line is the first
 * response byte consumed, and a 5xx that arrives with headers and an error body is still safely
 * retryable.
 */
export async function* streamResponsesTurn(plan: ResponsesTurnPlan, signal: AbortSignal | undefined): AsyncIterable<ProviderEvent> {
  const queue = plan.queue ?? new EventQueue();
  const policy = makeRetryPolicy(plan.options);
  const descriptor = plan.options.descriptors?.(plan.model, plan.ctx.connection.providerId);
  const mapper = new ResponsesStreamMapper(responsesCompletionEvent(descriptor), descriptor?.reasoning?.readableState?.value ?? "none", plan.streamTools ?? {}, plan.ctx.connection.providerId);
  let answer: AsyncIterable<string> | undefined;
  // WS-23 (reasoning-state, defect b): the body actually sent -- the plan's, or, after the endpoint
  // refused a replayed reasoning item's encrypted content, the same body without the replayed reasoning.
  // Review r1, M-2: items an endpoint already refused to decrypt are not replayed again -- a permanently
  // undecryptable item would otherwise cost one failed 400 on every later request of the session.
  // 0.0.48: a connection whose endpoint already refused `reasoning.summary` for this model is not asked
  // again -- every later request would otherwise pay one failed 400 first.
  const summaryKey = reasoningSummaryKey(plan);
  let body = withoutKnownUndecryptable(plan.body);
  if (summaryRefusedRecently(summaryKey)) body = withoutReasoningSummary(body) ?? body;
  let droppedReplay = false;
  let droppedSummary = false;
  // 0.0.108: a faster mode's row (`../speed.ts`). `tierSent` is whether the body still asks for the mode; a 429 on it
  // waits out ONE short `retry-after`, else the request goes again at once without the tier.
  const variant = variantOf(descriptor);
  let tierSent = variant?.field === "service_tier" && plan.speedNote === undefined;
  let speedNote = plan.speedNote;
  let waitedForSpeed = false;
  const onSpeedLimited = async (refusal: ProviderRequestError): Promise<string | undefined> => {
    if (variant === undefined || !tierSent) return undefined;
    if (!waitedForSpeed && !refusal.noResend && refusal.retryAfterMs !== undefined && refusal.retryAfterMs <= FAST_RETRY_MAX_MS) {
      waitedForSpeed = true;
      if (!(await sleepFor(refusal.retryAfterMs, signal))) throw new ProviderRequestError({ code: "aborted", message: "provider request aborted by the caller", retryable: false });
      return body;
    }
    const stripped = withoutServiceTier(body);
    if (stripped === undefined) return undefined;
    body = stripped;
    tierSent = false;
    speedNote = speedLimitNote(variant.label);
    plan.ctx.log({ kind: "provider.speed_fallback", providerId: plan.ctx.connection.providerId, model: plan.model, detail: { status: refusal.status ?? 0 } });
    return body;
  };
  /** The usage event, with what really ran on a faster mode's row. */
  const withSpeed = (event: ProviderEvent): ProviderEvent => {
    if (event.type !== "usage" || variant === undefined) return event;
    const servedStandard = tierSent && mapper.serviceTier !== undefined && STANDARD_SERVICE_TIERS.has(mapper.serviceTier);
    const ran = tierSent && !servedStandard ? variant.label : "standard";
    const note = speedNote ?? (servedStandard ? speedDowngradeNote(variant.label) : undefined);
    return { ...event, speed: ran, ...(note !== undefined ? { speedNote: note } : {}) };
  };
  // 2026-12-10: the WebSocket first, with the body exactly as the first HTTP attempt would send it. `false`
  // (nothing of the turn reached the caller) runs the turn over HTTP below, with every recovery it has.
  const socket = plan.socket;
  let socketFrames: AsyncIterable<string> | undefined;
  if (socket !== undefined) {
    let started = false;
    try {
      // What the first HTTP attempt waits for first (Codex's known subscription window, `beforeAttempt`) is waited for
      // before the socket's request too. A wait already served is not served again by the HTTP fallback (the window it
      // waited out is over).
      await plan.beforeAttempt?.(0);
      started = await socket.start(body);
    } catch {
      started = false;
    }
    if (started) socketFrames = socket.frames();
    else {
      socket.fellBack();
      socket.finish();
    }
  }
  // Retries already spent on this request before it went over HTTP.
  let spent = 0;
  if (socketFrames !== undefined) {
    let failure: ProviderError;
    try {
      // `start` came back with the answer's first event.
      yield { type: "request_sent" };
      const opened = await openResponsesAnswer(socketFrames);
      if (opened.failure === undefined || policy.maxRetries === 0) {
        yield* consumeResponsesFrames(opened.frames, plan, policy, mapper, queue, withSpeed, socket);
        return;
      }
      failure = opened.failure;
      socket!.fellBack();
      // Read to its end, so the finished response leaves its socket open.
      for await (const _frame of opened.frames);
    } catch (err) {
      socket!.finish();
      yield errorEvent(err);
      return;
    }
    socket!.finish();
    // Sent again as on HTTP, which runs the turn: told, after its wait, and counted in the same budget.
    spent = 1;
    const retryDelayMs = policy.delayMs(1, failure.retryAfterMs);
    const told: Extract<ProviderEvent, { type: "retry" }> = { type: "retry", attempt: 1, maxRetries: policy.maxRetries, retryDelayMs, ...(failure.code === "rate_limit" ? { errorStatus: 429 } : {}), error: toSdkAssistantMessageError(failure) };
    if (failure.code === "rate_limit") plan.onRateLimited?.(told, queue);
    yield told;
    for (const event of queue.drain()) yield event;
    try {
      await policy.sleep(retryDelayMs, signal);
    } catch (err) {
      yield errorEvent(err);
      return;
    }
  }
  const http: RetryPolicy = spent === 0 ? policy : {
    maxRetries: policy.maxRetries - spent,
    get committed() {
      return policy.committed;
    },
    commit: () => policy.commit(),
    delayMs: (attempt, retryAfterMs) => policy.delayMs(attempt + spent, retryAfterMs),
    sleep: (ms, abort) => policy.sleep(ms, abort),
  };
  for (;;) {
    try {
      yield* pumpOpenStream(
        queue,
        {
          url: plan.url,
          headers: plan.headers,
          body,
          policy: plan.endpoint.policy,
          ctx: plan.ctx,
          options: plan.options,
          ...(signal !== undefined ? { signal } : {}),
          ...(plan.beforeAttempt !== undefined ? { beforeAttempt: plan.beforeAttempt } : {}),
          ...(plan.recover !== undefined ? { recover: plan.recover } : {}),
          ...(plan.onRefused !== undefined ? { onRefused: plan.onRefused } : {}),
          ...(variant !== undefined ? { onSpeedLimited } : {}),
          onAnswer: async (accepted, attempt, live) => {
            if (accepted.body === null) return;
            const opened = await openResponsesAnswer(sseData(accepted.body, plan, live));
            if (opened.failure !== undefined && attempt <= http.maxRetries) {
              await opened.close();
              throw new ProviderRequestError({ ...opened.failure, retryable: true, ...(opened.failure.code === "rate_limit" ? { status: 429 } : {}) });
            }
            answer = opened.frames;
          },
        },
        http,
        (raw) => {
          const event = spent > 0 && raw.type === "retry" ? { ...raw, attempt: raw.attempt + spent, maxRetries: policy.maxRetries } : raw;
          // R6-B: the quota manager is the ONE producer of `rate_limit`. It observes the retry here
          // — before the backoff is taken — so a subscription-quota state reaches the host at the
          // same moment the retry does, never after the turn.
          if (event.type === "retry" && event.errorStatus === 429) plan.onRateLimited?.(event, queue);
          queue.push(event);
        },
      );
      break;
    } catch (err) {
      // WS-23 (reasoning-state, defect b): ONE retry of this request without the reasoning items it
      // replayed, when the endpoint refused their encrypted content. Pre-stream (a 400 carries no
      // stream), so no byte has been consumed and nothing is re-sent that already ran (R6-6). The turn
      // then continues without the model's prior reasoning -- the visible conversation is intact -- rather
      // than failing outright; the stored state is untouched, so a later request replays it again.
      // Never twice: `droppedReplay` ends the loop on the next refusal of any kind.
      //
      // 0.0.48: likewise ONE retry without `reasoning.summary` when the endpoint refused it. Pre-stream
      // for the same reason, so nothing is replayed; the turn runs without readable reasoning rather than
      // failing. An organization not verified for summaries (`"verification"`) is a fact about the
      // ACCOUNT: remembered for this connection and model for `SUMMARY_REFUSAL_TTL_MS`, so later turns pay
      // no failed request, and logged once per key. A refused VALUE (`"value"`: the model does not take
      // the value the catalog chose) is a catalog mistake: worked around for this request only, never
      // remembered, so it stays visible on every turn, and logged once per key under its own reason.
      const summaryRefusal = droppedSummary ? undefined : reasoningSummaryRejection(err);
      if (summaryRefusal !== undefined) {
        const stripped = withoutReasoningSummary(body);
        if (stripped !== undefined) {
          droppedSummary = true;
          body = stripped;
          const firstTime = summaryRefusal === "verification" ? rememberSummaryRefused(summaryKey) : firstValueRefusal(summaryKey);
          if (firstTime) {
            plan.ctx.log({
              kind: "provider.reasoning_summary_dropped",
              providerId: plan.ctx.connection.providerId,
              model: plan.model,
              detail: { reason: summaryRefusal === "verification" ? "reasoning_summary_refused" : "reasoning_summary_value_refused" },
            });
          }
          continue;
        }
      }
      if (!droppedReplay && isEncryptedContentRejection(err)) {
        const stripped = withoutReplayedReasoning(body);
        if (stripped !== undefined) {
          rememberUndecryptable(body);
          droppedReplay = true;
          body = stripped;
          plan.ctx.log({ kind: "provider.replay_dropped", providerId: plan.ctx.connection.providerId, model: plan.model, detail: { reason: "encrypted_content_rejected" } });
          continue;
        }
      }
      yield errorEvent(err);
      return;
    }
  }

  if (answer === undefined) {
    yield { type: "error", error: { code: "network", message: "the provider returned no response body", retryable: false } };
    return;
  }

  yield* consumeResponsesFrames(answer, plan, policy, mapper, queue, withSpeed, undefined);
}

async function* sseData(body: ReadableStream<Uint8Array>, plan: ResponsesTurnPlan, signal: AbortSignal | undefined): AsyncGenerator<string> {
  for await (const sse of parseSse(body, {
    stallTimeoutMs: plan.ctx.stallTimeoutMs,
    ...(signal !== undefined ? { signal } : {}),
    // Telemetry counts BYTES, never content (Global Constraints).
    onBytes: (n) => plan.ctx.log({ kind: "provider.stream", providerId: plan.ctx.connection.providerId, bytes: n }),
  })) {
    yield sse.data;
  }
}

/** The frames that carry none of an answer: it was taken, or is waiting its turn. */
const BEFORE_AN_ANSWER: ReadonlySet<string> = new Set(["response.created", "response.in_progress", "response.queued"]);
/**
 * Failures a wait mends (https://developers.openai.com/api/docs/guides/error-codes; OpenAI's Codex client sends these
 * again too): overloaded, slowed down, rate limited, or the provider's own fault.
 */
const SENT_AGAIN_CODES: ReadonlySet<string> = new Set(["server_is_overloaded", "slow_down", "rate_limit_exceeded", "server_error"]);

interface OpenedAnswer {
  /** The whole answer, the frames already read included. */
  frames: AsyncIterable<string>;
  /** Present when the answer failed before any of it arrived, for a reason a wait mends. */
  failure?: ProviderError;
  /** Lets go of the stream when the answer isn't wanted. */
  close: () => Promise<void>;
}

/** Reads an answer's stream up to the first frame that carries some of it. */
async function openResponsesAnswer(stream: AsyncIterable<string>): Promise<OpenedAnswer> {
  const iterator = stream[Symbol.asyncIterator]();
  const read: string[] = [];
  let failure: ProviderError | undefined;
  let torn: { err: unknown } | undefined;
  let done = false;
  try {
    for (;;) {
      const next = await iterator.next();
      if (next.done === true) {
        done = true;
        break;
      }
      read.push(next.value);
      const payload = parseSseJson(next.value);
      const type = typeof payload?.type === "string" ? payload.type : "";
      if (BEFORE_AN_ANSWER.has(type)) continue;
      if (payload !== undefined && (type === "response.failed" || type === "error")) {
        const error = streamFailure(payload);
        if (error.providerCode !== undefined && SENT_AGAIN_CODES.has(error.providerCode)) {
          // The wait is in the failure's own words ("Please try again in 11.054s"): no header came with a stream.
          const named = /try again in (\d+(?:\.\d+)?)\s*(ms|s\b|seconds?)/i.exec(error.message);
          failure = { ...error, ...(named ? { retryAfterMs: Math.ceil(Number(named[1]) * (named[2]!.toLowerCase() === "ms" ? 1 : 1000)) } : {}) };
        }
      }
      break;
    }
  } catch (err) {
    // A torn connection keeps its old reading: handed on, after what arrived, to fail the turn.
    torn = { err };
  }
  return {
    ...(failure !== undefined ? { failure } : {}),
    close: async () => {
      await iterator.return?.().catch(() => {});
    },
    frames: (async function* () {
      try {
        yield* read;
        if (torn !== undefined) throw torn.err;
        while (!done) {
          const next = await iterator.next();
          if (next.done === true) return;
          yield next.value;
        }
      } finally {
        await iterator.return?.().catch(() => {});
      }
    })(),
  };
}

/**
 * The stream's frames (the SSE `data` payloads, or the WebSocket's messages: the same JSON events) -> the
 * normalized events. `socket`, when the frames come from one, sees every event and is finished at the end.
 */
async function* consumeResponsesFrames(
  frames: AsyncIterable<string>,
  plan: ResponsesTurnPlan,
  policy: ReturnType<typeof makeRetryPolicy>,
  mapper: ResponsesStreamMapper,
  queue: EventQueue,
  withSpeed: (event: ProviderEvent) => ProviderEvent,
  socket: ResponsesSocketTurn | undefined,
): AsyncGenerator<ProviderEvent> {
  try {
    framesLoop: for await (const data of frames) {
      policy.commit();
      for (const event of mapper.map(data)) {
        socket?.observe(event);
        yield withSpeed(event);
        if (event.type === "error") return;
        if (event.type === "done" && !socket) break framesLoop;
      }
      // Anything an observer queued while the stream was running (a quota state change) gets out
      // HERE: `pumpEvents` only pumps while `openStream` is in flight, so a push after that point
      // has no other door.
      for (const event of queue.drain()) yield event;
    }
    for (const event of mapper.finish()) {
      socket?.observe(event);
      yield withSpeed(event);
      if (event.type === "error") return;
    }
    plan.onSuccess?.();
    // The recovery observation is pushed BY `onSuccess`, i.e. after the pump has already returned.
    // Without this drain it was queued and never yielded — the "your account is serving again"
    // event simply never reached a host, and a test asserting only the FIRST rate_limit event
    // passed anyway.
    for (const event of queue.drain()) yield event;
  } catch (err) {
    socket?.observe({ type: "error", error: { code: "network", message: "stream failed", retryable: false } });
    yield errorEvent(err);
  } finally {
    socket?.finish();
  }
}

/** 0.0.108: the `service_tier` values that mean the request was served at the provider's standard speed. */
const STANDARD_SERVICE_TIERS: ReadonlySet<string> = new Set(["default", "auto", "standard", "flex"]);

/** 0.0.108: the request body without its `service_tier` (a faster mode's fallback), or `undefined` when it has none. */
export function withoutServiceTier(body: string): string | undefined {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(body) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (parsed["service_tier"] === undefined) return undefined;
  delete parsed["service_tier"];
  return JSON.stringify(parsed);
}

/**
 * Review r1, M-2: the replayed reasoning items an endpoint refused to decrypt, by a hash of their
 * `encrypted_content` -- remembered for the process, bounded (oldest forgotten first). Adapters hold no
 * session identity (and the seam is frozen), so the memory is per ITEM rather than a per-session flag,
 * which is the same thing for the session that holds the item, and narrower: a later turn's own new
 * reasoning still replays. Every item of a refused request is suspect -- the 400 does not say which one.
 */
const UNDECRYPTABLE = new Set<string>();
const UNDECRYPTABLE_MAX = 4_096;

function encryptedHash(item: unknown): string | undefined {
  if (typeof item !== "object" || item === null || (item as { type?: unknown }).type !== "reasoning") return undefined;
  const enc = (item as { encrypted_content?: unknown }).encrypted_content;
  return typeof enc === "string" && enc.length > 0 ? createHash("sha256").update(enc).digest("hex") : undefined;
}

function rememberUndecryptable(body: string): void {
  let input: unknown;
  try {
    input = (JSON.parse(body) as { input?: unknown }).input;
  } catch {
    return;
  }
  if (!Array.isArray(input)) return;
  for (const item of input) {
    const hash = encryptedHash(item);
    if (hash === undefined) continue;
    UNDECRYPTABLE.delete(hash);
    UNDECRYPTABLE.add(hash);
    if (UNDECRYPTABLE.size > UNDECRYPTABLE_MAX) UNDECRYPTABLE.delete(UNDECRYPTABLE.values().next().value!);
  }
}

/** The body without any replayed reasoning item already known undecryptable (the body unchanged when none is). */
function withoutKnownUndecryptable(body: string): string {
  if (UNDECRYPTABLE.size === 0) return body;
  let parsed: { input?: unknown };
  try {
    parsed = JSON.parse(body) as { input?: unknown };
  } catch {
    return body;
  }
  if (!Array.isArray(parsed.input)) return body;
  const kept = parsed.input.filter((item) => {
    const hash = encryptedHash(item);
    return hash === undefined || !UNDECRYPTABLE.has(hash);
  });
  return kept.length === parsed.input.length ? body : JSON.stringify({ ...parsed, input: kept });
}

/**
 * 0.0.48: the connections (provider, endpoint URL, model) whose ACCOUNT was refused reasoning summaries
 * (an organization not verified for them), each until its expiry -- bounded, oldest forgotten first.
 * The URL is part of the key because the refusal is the account's: two Azure resources, or an API key
 * and a proxy, can answer differently for the same model. The TTL means a user who verifies their
 * organization mid-process gets summaries back within the hour, with no restart.
 */
export const SUMMARY_REFUSAL_TTL_MS = 60 * 60 * 1000;
const SUMMARY_REFUSED = new Map<string, number>();
const SUMMARY_REFUSED_MAX = 1_024;
/** Value refusals already logged, per key: a log line, never a memory (the request still asks each turn). */
const SUMMARY_VALUE_LOGGED = new Set<string>();
let summaryClock: () => number = () => Date.now();

function reasoningSummaryKey(plan: ResponsesTurnPlan): string {
  return `${plan.ctx.connection.providerId}\u0000${plan.url}\u0000${plan.model}`;
}

/** Whether this key's account was refused summaries and the refusal has not yet expired. */
function summaryRefusedRecently(key: string): boolean {
  const expiresAt = SUMMARY_REFUSED.get(key);
  if (expiresAt === undefined) return false;
  if (summaryClock() < expiresAt) return true;
  SUMMARY_REFUSED.delete(key);
  return false;
}

/** Records an account refusal; true when the key had none in force (the time it is logged). */
function rememberSummaryRefused(key: string): boolean {
  const fresh = !summaryRefusedRecently(key);
  SUMMARY_REFUSED.delete(key);
  SUMMARY_REFUSED.set(key, summaryClock() + SUMMARY_REFUSAL_TTL_MS);
  if (SUMMARY_REFUSED.size > SUMMARY_REFUSED_MAX) SUMMARY_REFUSED.delete(SUMMARY_REFUSED.keys().next().value!);
  return fresh;
}

/** True the first time a value refusal is seen for a key (the one time it is logged). */
function firstValueRefusal(key: string): boolean {
  if (SUMMARY_VALUE_LOGGED.has(key)) return false;
  SUMMARY_VALUE_LOGGED.add(key);
  if (SUMMARY_VALUE_LOGGED.size > SUMMARY_REFUSED_MAX) SUMMARY_VALUE_LOGGED.delete(SUMMARY_VALUE_LOGGED.values().next().value!);
  return true;
}

/** Test-only: forgets every remembered refusal and restores the real clock, so tests never leak into each other. */
export function resetReasoningSummaryRefusalsForTest(clock?: () => number): void {
  SUMMARY_REFUSED.clear();
  SUMMARY_VALUE_LOGGED.clear();
  summaryClock = clock ?? (() => Date.now());
}

/**
 * The request body without `reasoning.summary` (and without the `reasoning` object, if that was all it
 * held), or `undefined` when the body asked for no summary -- then there is nothing a retry could change.
 */
function withoutReasoningSummary(body: string): string | undefined {
  let parsed: { reasoning?: unknown };
  try {
    parsed = JSON.parse(body) as { reasoning?: unknown };
  } catch {
    return undefined;
  }
  const reasoning = parsed.reasoning;
  if (reasoning === null || typeof reasoning !== "object" || !("summary" in reasoning)) return undefined;
  const { summary: _summary, ...rest } = reasoning as Record<string, unknown>;
  // Key order kept: the body is otherwise byte-identical to the one that was refused.
  const entries = Object.entries(parsed).flatMap(([key, value]): Array<[string, unknown]> => (key !== "reasoning" ? [[key, value]] : Object.keys(rest).length > 0 ? [[key, rest]] : []));
  return JSON.stringify(Object.fromEntries(entries));
}

/**
 * WS-23 (reasoning-state, defect b): the request body with every replayed `reasoning` input item removed,
 * or `undefined` when it replayed none (then there is nothing a retry could change). The body is Winter's
 * own serialization, so a parse failure is impossible in practice and reads as "nothing to strip".
 */
function withoutReplayedReasoning(body: string): string | undefined {
  let parsed: { input?: unknown };
  try {
    parsed = JSON.parse(body) as { input?: unknown };
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed.input)) return undefined;
  const kept = parsed.input.filter((item) => !(typeof item === "object" && item !== null && (item as { type?: unknown }).type === "reasoning"));
  return kept.length === parsed.input.length ? undefined : JSON.stringify({ ...parsed, input: kept });
}

// --- the adapter -------------------------------------------------------------------------------------------

/**
 * The plain Responses adapter's options: the family's, plus the WebSocket mode (2026-12-10). The mode is on for
 * every provider whose catalog row takes it (`responses-websocket.ts`); `websocket: { enabled: false }` turns it
 * off, and a test points it at a loopback fake with `rows`.
 */
export interface ResponsesAdapterOptions extends OpenAiAdapterOptions {
  websocket?: ResponsesWebSocketOptions;
}

export function createResponsesAdapter(options: ResponsesAdapterOptions): ProviderAdapter {
  return {
    id: "winter.openai-responses",
    version: "1",
    family: "openai",
    protocol: "openai-responses",

    async validateCredential(ref: CredentialRef, ctx: ProviderContext): Promise<CredentialStatus> {
      const endpoint = resolveEndpoint(ctx, options, vendorFallbackFor(ctx));
      const auth = await resolveAuth(ctx, "bearer");
      const headers = buildHeaders({ policy: endpoint.policy, protocol: { accept: "application/json", ...auth.headers }, privileged: privilegedHeaders(optionsForProvider(options, ctx)), identity: identityFor(options, ctx), userSupplied: ctx.connection.headers });
      return validateViaModels(ref, ctx, endpoint, headers, options, auth.material !== null);
    },

    async listModels(ctx: DiscoveryContext): Promise<ModelCatalogResult> {
      const endpoint = resolveEndpoint(ctx, options, vendorFallbackFor(ctx));
      const auth = await resolveAuth(ctx, "bearer");
      const headers = buildHeaders({ policy: endpoint.policy, protocol: { accept: "application/json", ...auth.headers }, privileged: privilegedHeaders(optionsForProvider(options, ctx)), identity: identityFor(options, ctx), userSupplied: ctx.connection.headers });
      return fetchOpenAiModels(ctx, endpoint, headers, options);
    },

    streamTurn: withHistoryRecovery("openai", (req, ctx) => {
      return responsesTurn(req, ctx, optionsForProvider(options, ctx), vendorFallbackFor(ctx), (base) => `${base}/responses`, {}, options.websocket ?? {});
    }),

    mapEffort(effort: TurnRequest["effort"], model: WinterModelDescriptor) {
      const mapped = mapEffortAgainst(effort, model);
      return mapped.ok ? { ok: true as const, value: mapped.value } : mapped;
    },

    capabilities: capabilitiesFrom,
  };
}

/** PRIVILEGED headers (R6-L): identifiers that only mean something at the reviewed endpoint they were minted for. `applyPrivilegedHeaders` drops them for a user endpoint. */
export function privilegedHeaders(options: OpenAiAdapterOptions): Record<string, string> {
  return {
    ...(options.organization !== undefined ? { "OpenAI-Organization": options.organization } : {}),
    ...(options.project !== undefined ? { "OpenAI-Project": options.project } : {}),
  };
}

/**
 * The conversation's Responses WebSocket for one turn (`responses-websocket.ts`), or `undefined` for HTTP. Shared by
 * every Responses-speaking adapter that takes the mode (plain Responses, Azure's preview surface, Codex), so each
 * renders the previous response exactly as its request renders history: `inputOptions` are the options its
 * `buildResponsesBody` got. `headers` are the socket handshake's (Codex's carry its socket beta value). CALL IT
 * LAST before streaming: the turn it returns holds the conversation until `streamResponsesTurn` finishes it.
 */
export function responsesSocketFor(
  websocket: ResponsesWebSocketOptions,
  turn: { req: TurnRequest; ctx: ProviderContext; options: OpenAiAdapterOptions; descriptor: WinterModelDescriptor | undefined; endpoint: ResolvedEndpoint; url: string; headers: Record<string, string>; inputOptions: ResponsesInputOptions },
): ResponsesSocketTurn | undefined {
  const { req, ctx, options, descriptor } = turn;
  // How this request renders an assistant message: the same options `buildResponsesBody` used.
  const clientToolSearch = descriptor?.clientToolSearch?.value === true && (req.tools ?? []).some((t) => t.toolSearch === true);
  const groups = wireGroupsFor(req, descriptor);
  const renderOptions: ResponsesInputOptions = { ...turn.inputOptions, ...(clientToolSearch ? { clientToolSearch: true, tools: req.tools } : {}), ...(groups !== undefined ? { groups } : {}) };
  const providerId = ctx.connection.providerId;
  return socketTurnFor(websocket, {
    providerId,
    log: ctx.log,
    cacheKey: req.cacheKey,
    endpoint: turn.endpoint,
    url: turn.url,
    headers: turn.headers,
    headerTimeoutMs: options.headerTimeoutMs ?? DEFAULT_HEADER_TIMEOUT_MS,
    stallTimeoutMs: ctx.stallTimeoutMs,
    maxBodyBytes: options.maxBodyBytes ?? DEFAULT_STREAM_BODY_BYTES,
    signal: req.signal,
    onBytes: (n) => ctx.log({ kind: "provider.stream", providerId, bytes: n }),
    render: (assistant) => mapResponsesInput([assistant], renderOptions),
    terminalEvents: new Set([responsesCompletionEvent(descriptor), "response.incomplete"]),
  });
}

/**
 * The plain-OpenAI (and Azure-preview) turn: resolve the endpoint and credential, validate the
 * SELECTION before anything is sent, then stream.
 *
 * Everything that can be refused is refused here, synchronously enough that the fake records ZERO
 * requests — which is what the effort-mapping and limit-rejection fixtures assert on.
 */
export async function* responsesTurn(
  req: TurnRequest,
  ctx: ProviderContext,
  options: OpenAiAdapterOptions,
  fallbackBaseUrl: string | undefined,
  urlFor: (baseUrl: string) => string,
  extraProtocolHeaders: Record<string, string> = {},
  /** 2026-12-10: the WebSocket mode (the plain Responses adapter, and Azure's preview surface since 2026-12-11). */
  websocket?: ResponsesWebSocketOptions,
): AsyncIterable<ProviderEvent> {
  let plan: ResponsesTurnPlan;
  try {
    req = withReadablePictures(completeToolRounds(req, ctx), ctx.connection.providerId);
    const descriptor = options.descriptors?.(req.model, ctx.connection.providerId);
    assertRepresentableTools(req.tools);
    assertConfigurationUpdates(req, descriptor);
    assertResponsesToolFeatures(req, descriptor);
    const reasoning = resolveReasoning(req, descriptor);
    const parametersInPlay = [
      ...(reasoning.enabled && reasoning.effort !== undefined ? ["reasoning", "reasoning.effort"] : []),
      ...(reasoning.summary !== undefined ? ["reasoning.summary"] : []),
      ...(reasoning.wantsEncryptedContent ? ["include"] : []),
      ...(req.maxOutputTokens !== undefined ? ["max_output_tokens"] : []),
      ...((req.tools?.length ?? 0) > 0 ? ["tools"] : []),
    ];
    assertWithinLimits(req, descriptor, parametersInPlay);
    const endpoint = resolveEndpoint(ctx, options, fallbackBaseUrl);
    const auth = await resolveAuth(ctx, options.authStyle ?? "bearer");
    if (auth.material === null && !endpoint.policy.local) {
      throw capabilityRefusal(`no credential is configured for provider "${ctx.connection.providerId}" — an OpenAI-family endpoint that is not a declared local installation needs one`);
    }
    const headers = buildHeaders({
      policy: endpoint.policy,
      protocol: { "content-type": "application/json", accept: "text/event-stream", ...extraProtocolHeaders, ...auth.headers },
      // NO `chatgpt-account-id` (fix-wave R-FW-1 / whole-branch review I-1) — the twin of the branch
      // removed from `chat-completions.ts`. The codex adapter builds its own headers
      // (`codexHeaders`) from its own credential material and is unaffected; this plain Responses
      // adapter serves any row on `winter.openai-responses`, none of which is the codex backend.
      privileged: privilegedHeaders(options),
      identity: identityForTurn(options, ctx, req.cacheKey),
      userSupplied: ctx.connection.headers,
    });
    const inputOptions: ResponsesInputOptions = {
      toolResultImages: toolResultImagesFor(ctx.connection.providerId),
      ...(options.wireModel !== undefined ? { wireModel: options.wireModel } : {}),
      onOrphanReasoning: () => ctx.log({ kind: "provider.request.orphan-reasoning", providerId: ctx.connection.providerId }),
    };
    plan = { model: req.model, url: urlFor(endpoint.baseUrl), headers, endpoint, ctx, options, body: JSON.stringify(buildResponsesBody(req, reasoning, descriptor, inputOptions)), streamTools: responsesStreamTools(req, descriptor) };
    if (websocket !== undefined) {
      const socket = responsesSocketFor(websocket, { req, ctx, options, descriptor, endpoint, url: plan.url, headers, inputOptions });
      if (socket !== undefined) plan.socket = socket;
    }
  } catch (err) {
    yield errorEvent(err);
    return;
  }
  yield* streamResponsesTurn(plan, req.signal);
}
