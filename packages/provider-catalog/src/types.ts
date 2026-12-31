// The Winter provider catalog's inert data shapes — WS-13 §4, Winter-named (D17).
//
// FROZEN BETWEEN PHASES (R6-12): only a phase's SPINE task edits this file (P6.6's did, WS-13c
// §1); lanes ADD files, never edit this one. Everything
// here is *data*: no function, no class, no Bun API, no `fetch`, no filesystem. WS-13 §4's own MUST
// is that descriptors are "safe inert data, decodable in Bun and Swift without executing upstream
// code", which is why this package is inside tsconfig.sdk-fence.json (type-checked with Node's
// ambient globals only — see that file's header).
//
// The evidence wrapper is the point of the whole schema: WS-13 §4 requires "capability claims carry
// evidence + date, never timeless booleans". A bare `contextWindow: 200000` is a claim nobody can
// audit; `CapabilityEvidence<number>` records where the number came from, when it was observed, and
// how much the reader should trust it.

/** The wire dialect an adapter speaks. One adapter family per protocol (WS-13 §5) — never one ported executor per upstream row. */
export type ProviderProtocol =
  | "openai-responses"
  | "openai-chat-completions"
  | "anthropic-messages"
  | "google-generate-content"
  | "bedrock-converse"
  | "azure-openai"
  | "custom";

/** How a provider is authenticated. `local-none` is a real, first-class kind — a local endpoint with no key is not a degenerate api-key case (WS-13 §6). */
export type ProviderAuthKind = "api-key" | "oauth-approved" | "cloud-credential-chain" | "local-none" | "custom" | "console-profile";

/**
 * Where a capability claim came from. Ordered loosely from most to least durable.
 *
 * The last two are WINTER'S OWN, and they exist because the alternative was a false label. The
 * upstream mapper has to stamp `outputModalities` on every row, upstream's `RegistryModel` declares
 * no output modality for ANY model, and the only members available were provider-shaped -- so
 * `["text"]`, which is Winter's inference for a chat registry, shipped as `source: "upstream-static"`
 * with the caveat pushed into a `sourceRef` sentence nothing reads programmatically. A reader
 * filtering for "what upstream said" got a Winter guess (whole-branch review, Lane X r1 carry).
 *
 *   `winter-default` — a value WINTER chose in the absence of any upstream or vendor statement. Not
 *     a normalization of anything: the field is required and something has to be in it.
 *   `local-override` — a value from a LOCAL, non-vendor declaration: an operator's own configuration
 *     for a local endpoint, which is neither a vendor document nor a probe of one.
 *
 * Both are strictly less durable than `user-override` (a deliberate human statement about a specific
 * row), so they sort last. Neither may ever carry `confidence: "verified"`; the validator enforces it.
 */
export type EvidenceSource = "official-doc" | "live-discovery" | "live-probe" | "upstream-static" | "user-override" | "local-override" | "winter-default";

/** How much the reader should trust the claim. `unknown` is a legitimate, recordable state — never a reason to omit the evidence wrapper and assert a bare value. */
export type EvidenceConfidence = "verified" | "declared" | "inferred" | "unknown";

/** A capability claim with its provenance. `observedAt` is an ISO-8601 instant when present. */
export interface CapabilityEvidence<T> {
  value: T;
  source: EvidenceSource;
  sourceRef?: string;
  observedAt?: string;
  confidence: EvidenceConfidence;
}

/**
 * WS-13 §8.1's three-state tool capability. `native` becomes agent-eligible only after schema/
 * streaming proof; `emulated` is DISABLED BY DEFAULT for agent modes; `none` fails capability
 * negotiation when the mode requires tools. Silently dropping tools and continuing as plain chat is
 * prohibited — which is why this is three states and not a boolean.
 *
 * Disclosed divergence (derived-shapes-p6.md item (d), OQ-P6-3): the pinned `ModelInfo` has NO
 * tool-capability field at all, so this three-state model is a Winter extension with no pinned
 * counterpart, not a mirror of one.
 */
export type ToolCalling = "native" | "emulated" | "none";

/**
 * A row's promotion state. Every row a lane adds starts `candidate`; promotion to `supported`
 * requires the behavioural corpus (WS-13 §13). `blocked` is the only value the registry refuses to
 * resolve — a `candidate` row is resolvable (that is what makes a lane's own fixtures runnable).
 */
export type ModelStatus = "candidate" | "experimental" | "supported" | "deprecated" | "blocked";

/**
 * WS-13 §8.2, amended 2026-09-02 from the reasoning-continuity report. "Provider" is NOT the
 * capability unit here — the exact endpoint+model is: same-provider does not imply same
 * continuation domain (Anthropic strips thinking across Claude models), so `continuationDomain`
 * lists the models PROVEN to accept this endpoint's native continuation object.
 */
/** WS-23: how a row takes a per-message effort change -- see `ReasoningCapabilities.perMessageEffort`. */
export type PerMessageEffortMechanism = { beta: "mid-conversation-output-config-2026-07-01" } | { item: "configuration_update" };

/** A Gemini `ThinkingLevel` enum name, as `generateContent`'s `GenerationConfig.thinkingConfig.thinkingLevel` takes it. */
export type GeminiThinkingLevel = "MINIMAL" | "LOW" | "MEDIUM" | "HIGH" | "XHIGH";

/**
 * Where a row takes its effort on the wire (see `ReasoningCapabilities.effortRequest`):
 *   - `output_config.effort`: Anthropic's top-level effort parameter;
 *   - `thinkingConfig.thinkingLevel`: Gemini's named thinking level, `levels` mapping each of the row's `efforts` to
 *     the enum name sent for it. On such a row the Google adapter sends that level and NEVER a `thinkingBudget`
 *     (Vertex, 2026-11-24: a budget on Gemini 4 is a 400, and a budget beside a level is an error).
 */
export type EffortRequest = { field: "output_config.effort" } | { field: "thinkingConfig.thinkingLevel"; levels: Readonly<Record<string, GeminiThinkingLevel>> };

export interface ReasoningCapabilities {
  supported: CapabilityEvidence<boolean>;
  /** The model's own effort vocabulary, verbatim. Vocabularies are NOT interchangeable across providers (WS-13 §8.2). */
  efforts: string[];
  defaultEffort?: string;
  continuation: "none" | "plaintext" | "opaque-provider-state" | "server-response-handle";
  readableState?: CapabilityEvidence<"none" | "summary" | "full-exposed">;
  /** e.g. Anthropic `display: "summarized"`, OpenAI `reasoning.summary`, Gemini `includeThoughts`. */
  summaryRequest?: CapabilityEvidence<{ field: string; values: string[] }>;
  replayScope?: CapabilityEvidence<"current-tool-loop" | "current-turn" | "selected-turns" | "all-turns">;
  continuationDomain?: CapabilityEvidence<string[]>;
  /** The stream/final event from which the COMPLETE replay object must be captured — never an earlier partial copy. */
  completionEvent?: CapabilityEvidence<string>;
  /** What missing reasoning state costs mid-tool-loop (DeepSeek with tools: a 400). */
  toolLoopRequirement?: CapabilityEvidence<"hard-error" | "silent-degradation" | "not-required">;
  /**
   * WHERE the model takes its effort on the wire, when that is a documented request field of its own
   * rather than the adapter's default mapping (2026-09-25). `output_config.effort`: Anthropic's
   * top-level effort parameter, which the model steers adaptive thinking with — Claude 4.7 and later
   * reject a manual `thinking.budget_tokens` outright, so an Anthropic-dialect adapter maps effort
   * HERE for such a row. ABSENT keeps the adapter's own mapping (the budget ladder on the Anthropic
   * dialect). A closed vocabulary (`CATALOG_VOCABULARIES.effortRequestFields`). The Gemini level form
   * (`thinkingConfig.thinkingLevel` + `levels`, 2026-11-24) is the same claim for Google's `generateContent`.
   */
  effortRequest?: CapabilityEvidence<EffortRequest>;
  /**
   * The vendor BINDS a replayed thinking block to the conversation prefix it was produced under
   * (2026-09-25; Claude Opus 5.5 and Fable 5.1). A block replayed after the `system` prompt, the `tools`
   * array or an earlier message changed is rejected with a 400 unless the request opts into the named
   * beta and asks for the block to be dropped (`thinking.block_binding.prefix_mismatch_behavior:
   * "drop_block"`). An engine whose tool list legitimately grows mid-session (MCP servers connecting,
   * deferred tools loading) must send both on such a row. `beta` is the header value, a closed
   * vocabulary (`CATALOG_VOCABULARIES.blockBindingBetas`).
   */
  blockBinding?: CapabilityEvidence<{ beta: "thinking-binding-controls-2026-08-01" }>;
  /**
   * The model takes a PER-MESSAGE effort change (WS-23, 2026-09-25): a `role: "system"` message with
   * empty `content` and `output_config.effort` inside `messages`, applied "from the next `user` turn"
   * while the top-level `output_config.effort` stays fixed, so the cached prefix survives the switch
   * (https://platform.claude.com/docs/en/build-with-claude/effort#change-effort-mid-conversation-beta).
   * Documented for Claude Fable 5.1, Mythos 5.1, Opus 5.5 and Opus 5; Claude Fable 5 returns a 400.
   * ABSENT means a change is a new top-level value, which restarts the cache. `beta` is the header
   * value, a closed vocabulary (`CATALOG_VOCABULARIES.perMessageEffortBetas`).
   *
   * WS-23 (midconv lane): the value names the row's MECHANISM, because two vendors document one:
   *   - `{ beta }` -- Anthropic's effort-only `system` message above, behind that beta header;
   *   - `{ item: "configuration_update" }` -- OpenAI's Responses input item
   *     `{"type":"configuration_update","reasoning":{"effort":…}}`, placed "before the next user
   *     message", with the top-level `reasoning.effort` kept fixed ("Configuration updates are
   *     supported by the GPT-6 model family in standard, single-agent mode. They change only reasoning
   *     effort.", https://developers.openai.com/api/docs/guides/reasoning). A closed vocabulary
   *     (`CATALOG_VOCABULARIES.perMessageEffortItems`).
   * The engine keys only on PRESENCE (either mechanism lays out the same markers); each adapter
   * refuses, typed, a row whose mechanism is not its own.
   */
  perMessageEffort?: CapabilityEvidence<PerMessageEffortMechanism>;
}

/**
 * 0.0.108: what makes a row a faster mode of another (`WinterModelDescriptor.variant`).
 *
 *   - `of`: the base row's `upstreamId` (same provider) -- the model id sent on the wire;
 *   - `label`: the PROVIDER's own word for the mode, which is also the row id's ending (a closed vocabulary,
 *     `CATALOG_VOCABULARIES.variantLabels`: Anthropic's and OpenAI's "fast", OpenAI's "ultrafast");
 *   - `field` / `value`: the request knob (`.variantFields`, `.variantValues`): Anthropic's body `speed: "fast"`;
 *     OpenAI's body `service_tier: "fast"` / `"ultrafast"`; the Codex backend's `service_tier` as its own model
 *     list names the tier (`"priority"` for Fast, as codex-rs sends it; `"ultrafast"`);
 *   - `beta`: an `anthropic-beta` header the mode needs on this model (`.variantBetas`);
 *   - `accountListed`: the mode is offered only where the provider's OWN model list shows the tier for the
 *     signed-in account (the Codex backend's per-plan tiers); otherwise the request runs at standard speed.
 */
export interface ModelVariant {
  of: string;
  label: string;
  field: "speed" | "service_tier";
  value: string;
  beta?: string;
  accountListed?: true;
}

/** The rates of a price: the base ones and the prompt-length tiers. */
export interface PricingRates {
  inputPerMTokUsd: number;
  outputPerMTokUsd: number;
  cacheReadPerMTokUsd?: number;
  cacheWritePerMTokUsd?: number;
  /**
   * 0.0.56 (W4): PROMPT-LENGTH price tiers, for a vendor that charges more for a longer prompt (Claude
   * Haiku 5.5: "a request whose prompt is over 100,000 tokens pays higher prices",
   * https://platform.claude.com/docs/en/about-claude/pricing#long-context-pricing; OpenRouter's
   * `pricing.overrides[].min_prompt_tokens`). ABSENT on a flat-priced row, which is every row before
   * 0.0.56 and stays valid unchanged.
   *
   * The rates above are the BASE tier. A request whose prompt -- input + cache reads + cache writes, the
   * whole prompt, counted once -- is at least a tier's `minPromptTokens` is priced ENTIRELY at the
   * highest such tier (per request, not per token: Anthropic's own rule, and OpenRouter's override
   * replaces the rates). Tiers are listed in strictly ascending `minPromptTokens`.
   */
  longContextTiers?: PricingTier[];
}

/** List prices, USD per million tokens. R6-H: the ONLY price source Winter reckons from (what a provider says a request cost is its own, `usage.reportedCostUsd`) — an unpriced model reports `0` / `costBasis: "unknown"`, never an invented number. */
export interface ModelPricing extends PricingRates {
  /**
   * A dated (promotional) price: the ISO-8601 instant at which these rates STOP applying (exclusive). What follows is in
   * `changes`, when the maker has announced it. ABSENT on an undated price.
   */
  validUntil?: string;
  /**
   * Rates the maker has announced, each from its own instant on (earliest first), each stated whole. The rates beside this
   * field are the ones before the first: read a price through `pricingAt`, so an announced change needs no release on its day.
   */
  changes?: Array<PricingRates & { from: string }>;
}

/**
 * 0.0.56 (W4): one prompt-length price tier -- see `ModelPricing.longContextTiers`.
 *
 * `minPromptTokens` is INCLUSIVE, so each vendor's own threshold is written in the vendor's own terms:
 * Anthropic's "over 100,000 tokens" is `100001`, OpenRouter's `min_prompt_tokens: 100000` is `100000`.
 * A cache rate the tier does not state falls back to the tier's own input rate, as on the base tier.
 */
export interface PricingTier {
  minPromptTokens: number;
  inputPerMTokUsd: number;
  outputPerMTokUsd: number;
  cacheReadPerMTokUsd?: number;
  cacheWritePerMTokUsd?: number;
}

/** How long a prompt cache lives, as the maker states it. A field that is absent is "not stated", never a guess. */
export interface PromptCacheLife {
  /** The stated life in seconds: what a caller may count on (`basis: "minimum"`) or will usually find (`"typical"`). ABSENT when the maker states neither. */
  seconds?: number;
  /** Present exactly with `seconds`. */
  basis?: "minimum" | "typical";
  /** The longest an entry is kept, where the maker states one. Never something to count on. */
  atMostSeconds?: number;
  /** Whether reading an entry starts its life again. */
  renewedByRead?: boolean;
  /** What writing the cache costs, as a multiple of the plain input price. Absent: `pricing` says it, or there is no charge. */
  writeInputMultiplier?: number;
}

/** A longer life a request can ask for. */
export interface PromptCacheChoice extends PromptCacheLife {
  seconds: number;
  basis: "minimum" | "typical";
  /** The maker's own word for it, sent as it stands. */
  id: "5m" | "30m" | "1h" | "12h";
  /** The request field that asks for it. */
  ask: "cache_control.ttl" | "cachePoint.ttl" | "prompt_cache_options.ttl";
}

export interface PromptCacheTerms {
  /** `automatic`: the maker finds the prefix itself. `marks`: only what the request marks is kept. */
  how: "automatic" | "marks";
  /** What a request gets that asks for nothing. */
  life: PromptCacheLife;
  /** Lives a request can ask for on this row's own wire, shortest first. */
  longer?: PromptCacheChoice[];
  /** The shortest prompt prefix that is cached, in tokens. */
  minPrefixTokens?: number;
}

/**
 * What a row's prompt cache is. `changes` holds terms the maker has announced, each from its own instant on (earliest
 * first): `promptCacheTermsAt` picks the ones in force, so an announced change needs no new release on its day.
 */
export interface PromptCache extends PromptCacheTerms {
  changes?: Array<PromptCacheTerms & { from: string }>;
}

/**
 * WS-13c §2: where a slot's ranking and its description came from.
 *
 * `user-ruling` carries the user's own framing verbatim (or a faithful one-sentence condensation
 * that keeps the user's key phrase); `vendor-doc` cites the vendor's model page; `winter-curated` is
 * Winter's own editorial judgement and enters `candidate` until the user reviews it (§9).
 */
/** 0.0.80: a model's class for the file tools' read-before-edit rule (`WinterModelDescriptor.strength`). */
export type ModelStrength = "strong" | "medium" | "weak";

/** The classes, strongest first. */
export const MODEL_STRENGTHS: readonly ModelStrength[] = ["strong", "medium", "weak"];

export type SlotBasis = "user-ruling" | "vendor-doc" | "winter-curated";

/** A slot's promotion state, mirroring `ModelStatus`'s two reviewed values (WS-13c §2/§9). */
export type SlotStatus = "candidate" | "supported";

/**
 * One ranked option in a family's lineup (WS-13c §2).
 *
 * POSITION IN THE ARRAY IS THE OPTION ORDER, NOT A STRENGTH CLAIM (D26): the Gemini case is the
 * whole reason the two text fields are required and separate — 3.8 Flash is documented as the
 * strongest while 3.1 Pro still leads the list on breadth. `description` says what it is good for
 * and `reason` says why it holds this position; neither may carry a currency amount, because pricing
 * lives on model rows with its own evidence wrapper and a price copied into prose is a price nobody
 * can audit or update.
 */
export interface FamilySlot {
  /** The facing enum token people know (`astra`, `flash`, `grok-4.6`). Matches `^[a-z0-9][a-z0-9.-]{0,31}$`; never a version number alone. */
  name: string;
  /** Resolves to at least one model row's `canonicalModelId` — the integrity suite refuses a slot on a missing row, so no id is invented into `generated/`. */
  canonicalModelId: string;
  /** Pins a serving provider id (WS-13c §4 step 4). Optional; it must survive the credential/enablement filter or the slot is unservable. */
  provider?: string;
  /** What this option is for. No currency amounts. */
  description: string;
  /** Why it holds this position in the lineup. */
  reason: string;
  basis: SlotBasis;
  citation: string;
  status: SlotStatus;
}

/**
 * A vendor lineup, independent of the provider that serves it (WS-13c §1).
 *
 * `matchers` are anchored RegExp SOURCES evaluated over `canonicalModelId`, first match wins. They
 * are authored DISJOINT (`^gpt-(?!oss)` beside `^gpt-oss-`) so the pipeline's sort-by-id can never
 * change a row's stamp; `catalog-integrity.test.ts` asserts that order independence over the real
 * catalog rather than trusting the authoring.
 *
 * `vendorProviders` is ORDERED and is step 3-i of slot resolution: the vendor's own rows first, a
 * configured SUBSCRIPTION row before a token row of the same vendor.
 */
export interface ModelFamilyDescriptor {
  /** `^[a-z0-9][a-z0-9-]{0,31}$`. `other` is the reserved id for a row no matcher claims. */
  id: string;
  displayName: string;
  vendor: string;
  /** Ordered provider ids, subscription row before token row of the same vendor (WS-13c §4 step 3-i). */
  vendorProviders: string[];
  /** Anchored RegExp sources over `canonicalModelId`; first match wins. Authored disjoint. */
  matchers: Array<{ pattern: string; note: string }>;
  /** 0..4, unique names. A family with zero slots is legal — it is listed under "more options" only. */
  slots: FamilySlot[];
  status: "candidate" | "supported";
  citation: string;
}

export interface WinterModelDescriptor {
  /** The stable Winter key, `<providerId>/<model>` (WS-13 §8.3). Globally unique across the catalog. */
  key: string;
  providerId: string;
  /** The provider-local id sent on the wire. Unique within a provider, and never assumed unique across providers. */
  upstreamId: string;
  /**
   * WS-13c §1: the family id this row's model belongs to, or `"other"` when no matcher claims it.
   *
   * DERIVED AT BUILD by `stampFamilyFields`; an overlay row MAY set it as an override, and the
   * stamper never overwrites a value that is already there. Never `WinterProviderDescriptor.family`,
   * which is the ADAPTER family and keeps its own meaning (R13c-1).
   */
  modelFamily: string;
  /**
   * WS-13c §1: the vendor's model identity with the provider's spelling removed, so
   * `deepseek/deepseek-v4-pro`, `vertex/DeepSeek-V4-Pro` and `qwen-cloud/deepseek-v4-pro` are ONE
   * canonical model.
   *
   * DERIVED AT BUILD by `stampFamilyFields` (via `canonicalModelIdOf`); an overlay row MAY set it as
   * an override, which is how `kimi-coding/k3` — whose coding-plan id is just `k3` — reaches the
   * same canonical model as `moonshot/kimi-k3`.
   */
  canonicalModelId: string;
  /**
   * 0.0.80: how strong the model is, set BY HAND per canonical model (`model-strength.ts`, the owner's ruling) and
   * STAMPED AT BUILD by `stampFamilyFields`; a row that states its own (a third-party model plugin's) keeps it. The
   * runtime reads it for the file tools' read-before-edit rule: `strong` and `medium` may edit what they haven't read,
   * `weak` must have read the lines it edits. ABSENT is weak.
   */
  strength?: ModelStrength;
  displayName: string;
  aliases: string[];
  endpoints: Array<"chat" | "responses" | "embeddings" | "image" | "audio" | "video">;
  contextWindow?: CapabilityEvidence<number>;
  maxInputTokens?: CapabilityEvidence<number>;
  maxOutputTokens?: CapabilityEvidence<number>;
  inputModalities: CapabilityEvidence<string[]>;
  outputModalities: CapabilityEvidence<string[]>;
  toolCalling: CapabilityEvidence<ToolCalling>;
  nativeTools: CapabilityEvidence<boolean>;
  parallelTools?: CapabilityEvidence<boolean>;
  structuredOutput?: CapabilityEvidence<boolean>;
  promptCaching?: CapabilityEvidence<boolean>;
  /**
   * WS-23: the model takes tools declared with `defer_loading: true` and expands the `tool_reference`
   * blocks a client's own tool-search tool returns inside a `tool_result` -- Anthropic's "custom tool
   * search implementation" (https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool).
   * A deferred tool stays out of the rendered prompt prefix until it is referenced, so loading one no
   * longer changes `tools` and no longer invalidates the prompt cache. `true` is the only meaningful
   * value; absent keeps today's shape (a loaded deferred tool is appended to `tools`).
   */
  deferredToolLoading?: CapabilityEvidence<boolean>;
  /**
   * WS-23: the model takes a MID-CONVERSATION `role: "system"` message carrying text -- an operator
   * instruction appended at the point it becomes relevant instead of editing the top-level `system`
   * field, so the cached prefix survives it
   * (https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages; GA, no
   * beta header). `true` is the only meaningful value; absent keeps reminders as user-turn text.
   */
  midConversationSystem?: CapabilityEvidence<boolean>;
  /**
   * WS-23: the endpoint takes a `prompt_cache_key` that groups a caller's requests for cache routing
   * (OpenAI Responses: "Use a stable `prompt_cache_key` to optimize cache routing for requests that
   * share a reusable prefix", https://developers.openai.com/api/docs/guides/prompt-caching). `true` is
   * the only meaningful value; absent sends no key.
   */
  promptCacheKey?: CapabilityEvidence<boolean>;
  /**
   * 0.0.154: how this row's prompt cache works, how long it lives and what other lives a request can ask for. From the
   * maker's own page (`overlay/prompt-cache.json`). ABSENT: not looked up. Read it through `promptCacheLifeOf`.
   */
  promptCache?: CapabilityEvidence<PromptCache>;
  /**
   * WS-23 (midconv): the model takes MID-CONVERSATION TOOL CHANGES BY REFERENCE -- a `role: "system"`
   * message carrying `tool_addition` / `tool_removal` blocks that name a tool `tools` declares, so what
   * the model may call changes without editing `tools` and the cached prefix survives
   * (https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages). `beta`
   * is the header value, a closed vocabulary (`CATALOG_VOCABULARIES.midConversationToolChangeBetas`).
   * Documented for Claude Fable 5.1, Mythos 5.1, Fable 5, Mythos 5, Opus 5.5, Opus 4.8 and Opus 5 on
   * the Claude API, Amazon Bedrock and Google Cloud; "Not available on Claude Sonnet 5".
   */
  midConversationToolChanges?: CapabilityEvidence<{ beta: "mid-conversation-tool-changes-2026-07-01" }>;
  /**
   * WS-23 (midconv): the model also takes a tool DEFINED BY VALUE mid-conversation -- a `tool_addition`
   * whose `tool` is a `tool_definition` -- for a tool unknown at the first request, or a new definition
   * under an existing name ("The new definition replaces the earlier one from that position onward").
   * The header covers the reference changes too. Claude API only (same page). `beta` is a closed
   * vocabulary (`CATALOG_VOCABULARIES.inlineToolDefinitionBetas`).
   */
  inlineToolDefinitions?: CapabilityEvidence<{ beta: "inline-tools-2026-09-15" }>;
  /**
   * WS-23 (midconv): the model takes OpenAI's CLIENT-EXECUTED tool search -- a
   * `{"type": "tool_search", "execution": "client", description, parameters}` tool, `tool_search_call`
   * output items the client answers with `tool_search_output` (the loaded definitions, `defer_loading`
   * kept, optionally grouped in `namespace` entries), so deferred tools never sit in `tools`
   * (https://developers.openai.com/api/docs/guides/tools-tool-search: "Only gpt-5.4 and later models
   * support tool_search"). `true` is the only meaningful value.
   */
  clientToolSearch?: CapabilityEvidence<boolean>;
  /**
   * WS-23 (midconv): the model takes an `additional_tools` developer input item -- tools that "become
   * available only after that item appears in the input", replayed at their position -- so a tool can be
   * added mid-conversation without editing `tools` (same page). `true` is the only meaningful value.
   */
  additionalToolsItem?: CapabilityEvidence<boolean>;
  /**
   * WS-23 (midconv): the model takes `tool_choice: {"type": "allowed_tools", "mode": "auto" | "required",
   * "tools": [...]}` -- a callable subset of `tools` "but not modify the list of tools you pass in, so you
   * can maximize savings from prompt caching" (https://developers.openai.com/api/docs/guides/function-calling).
   * `true` is the only meaningful value.
   */
  allowedToolsChoice?: CapabilityEvidence<boolean>;
  /**
   * WS-24: the endpoint takes a call to a tool that is NOT in the request's `tools` -- the model called
   * it from a definition it was shown in a tool result -- and takes that call and its result in the
   * history of later requests. A fork of a session (whose `tools` is its parent's, frozen so the cached
   * prefix is shared) relies on it to run a tool it loads itself where the row documents no mechanism
   * that declares the tool (`deferredToolLoading`, `clientToolSearch`). No vendor documents this, so it is
   * LIVE-PROBE-PROVEN only (`scripts/probe-fork-undeclared-tool.ts`), never set from a page. `true` is the
   * only meaningful value; absent keeps such a call refused ("No such tool available").
   */
  undeclaredToolCalls?: CapabilityEvidence<boolean>;
  /**
   * WS-23 (midconv, live gate): whether the model takes an ASSISTANT PREFILL -- a request whose
   * `messages` ends with an assistant turn. `false` is the meaningful value: "Prefilling assistant
   * messages returns a 400 error on Claude Opus 4.6 and later Opus models, including Claude Opus 5.5"
   * and on Claude Sonnet 5 (https://platform.claude.com/docs/en/models/opus-5-5/migration-guide), and on
   * Claude Fable 5 / 5.1. An adapter refuses such a request typed instead of sending it. Absent = unknown.
   */
  assistantPrefill?: CapabilityEvidence<boolean>;
  /**
   * 0.0.108: this row is a FASTER MODE of another row of the same provider -- the same model run at the provider's
   * own faster setting (Anthropic's fast mode, https://platform.claude.com/docs/en/build-with-claude/fast-mode;
   * OpenAI's fast and ultrafast service tiers, https://developers.openai.com/api/docs/guides/fast-mode and
   * .../ultrafast-mode; the Codex backend's tiers). A session runs it like any model, and picking it is a model
   * switch (the provider's prompt cache splits by speed anyway). The row's id is the base row's id plus `-<label>`,
   * its `pricing` is the mode's own price, and an adapter sends the BASE row's id on the wire with the mode's knob.
   * ABSENT on every ordinary row.
   */
  variant?: CapabilityEvidence<ModelVariant>;
  reasoning?: ReasoningCapabilities;
  pricing?: CapabilityEvidence<ModelPricing>;
  /** R6-14: set only after the safety corpus passes live. A worker with no configured classifier route serves only when this is true AND `structuredOutput.confidence === "verified"`. */
  classifierEligible?: CapabilityEvidence<boolean>;
  /** Request parameters this model rejects. Adapters must not send them (WS-13 §8.2: reject the selection BEFORE sending). */
  unsupportedParameters: string[];
  /**
   * 0.0.128: the `upstreamId` of the row of the SAME provider that takes this model's place once it has ended, so a host can
   * move a session still set to it there and say so. Only on a `deprecated` row or one with `endsOn`. `declared` where the
   * vendor names it for this model, `inferred` where its pages only name what to use instead of it. Absent: no place to go is
   * known, and none is guessed.
   */
  successor?: CapabilityEvidence<string>;
  /**
   * 0.0.128: the day (`YYYY-MM-DD`) the vendor has announced the model ends, on a row it still serves. `declared`: that day it
   * has ended (`modelEnded`), whatever the catalog's age. `inferred`: the vendor gives only the earliest possible day.
   */
  endsOn?: CapabilityEvidence<string>;
  status: ModelStatus;
}

export interface WinterProviderDescriptor {
  id: string;
  displayName: string;
  protocols: ProviderProtocol[];
  authKinds: ProviderAuthKind[];
  /** Generated endpoints are IMMUTABLE (R6-11): a user override rides `ConnectionProfile.baseUrl` and goes through the endpoint policy instead. */
  defaultEndpoints: Record<string, string>;
  modelDiscovery: "none" | "openai-models" | "provider-native" | "local";
  /**
   * Whether the live catalog is the last word on which models exist. `authoritative` means an id
   * absent from live discovery does not exist; anything else means the compiled seed may still be
   * right — and, per R6-F, is the precondition for an `allowUnlisted` connection passing an
   * unlisted id straight through.
   */
  liveCatalogAuthority: "authoritative" | "partial" | "unknown";
  adapterId: string;
  /** The adapter FAMILY this provider's wire mapping belongs to; mirrors `ProviderFamily` in provider-runtime (kept a bare string here so the data package stays free of the runtime's unions). */
  family: string;
  /** `project: "winter"` marks a Winter-owned provider (codex-oauth per D11, and every local id) that no upstream extraction produced. */
  upstream: { project: "OmniRoute" | "winter"; commit: string; sourcePaths: string[] };
  risk: { class: "approved" | "review-required" | "blocked"; reasons: string[] };
  /** WS-13 §4: only `llm` rows feed the Agent SDK's model selection; the other scopes feed separate subsystems and must never reach the worker-model picker. */
  scope: "llm" | "stt" | "tts" | "embedding" | "image" | "video" | "search";
  /**
   * WS-13b §1: how the vendor charges for the credential Winter actually uses.
   *
   * DATA, not a derived guess, and it is the whole reason the field exists: R6-H prices a turn from
   * the model row's `pricing` evidence, and a subscription-priced backend (the ChatGPT Codex
   * entitlement, a "coding plan") has list prices published for its API twin that do NOT describe
   * what this credential is billed. `subscription`/`free` rows never feed `total_cost_usd`/
   * `modelUsage` — a per-token number for a seat is not a smaller error than no number, it is a
   * wrong one that reads as authoritative.
   */
  pricingBasis: "token" | "subscription" | "free";
  /**
   * WS-13b §1 (D21): the documented third-party path this row ships through, and the citation that
   * admits it.
   *
   * R6b-3 makes the citation load-bearing rather than decorative: `validateCatalog` refuses a row
   * whose `citation` is absent or empty (`admission-missing`), and refuses one that cites the
   * audit's own `unknown` evidence class (`admission-unknown`) — "the decisive document was not
   * found" is a disposition to EXCLUDE, so a row may not ship carrying it.
   *
   * `citation` forms, in order of strength: a URL to the vendor document; `audit:<section>` for the
   * third-party-access audit's evidence table; `spec:<section>` for a Winter spec ruling that admits
   * a class of rows (WS-13 §1's disposition table admits the reviewed api-key/cloud allowlist rows);
   * `local` for a `local-none` row, whose "vendor" is the operator's own machine.
   */
  admission: { basis: "api-key" | "oauth-documented" | "keyless-documented" | "local" | "cloud-credential"; citation: string; tier: AdmissionTier };
  /**
   * WS-13b §2/§7/§8.4 (fix-wave ruling R-FW-2): the SECOND identity field this vendor names, if it
   * names one.
   *
   * Winter's `User-Agent` is unconditional and lives in code (`identity.ts`). This is the per-row
   * half: AI Horde documents a `Client-Agent: <name>:<version>:<contact>` field, and the spec's own
   * words are "a truthful `Client-Agent`" — an obligation that fell between the row author (who
   * cited the header) and the adapter owner (whose lane was the live gate), and shipped as prose on
   * neither side. Making it DATA on the row is what stops that: the row that documents the header is
   * the row that carries it, and one seam applies every row's.
   *
   * WHAT MAY BE HERE, enforced by `validateCatalog` rather than by review:
   *   - the NAME must be one of a Winter-authored allowlist (`Client-Agent` today). A row may not
   *     invent a header name, and it may certainly not name a vendor's product-identity field —
   *     that is the exact thing WS-13 §5 and D21 forbid, and a free-text name field would be a hole
   *     straight through both.
   *   - the VALUE must begin with the `<product>` PLACEHOLDER. The running product names ITSELF in
   *     every identity field; a value naming an editor, a CLI or a first-party product is not a
   *     configuration mistake to fix later, it is impersonation. The literal Winter package name was
   *     accepted here until the P7a fix wave, for "rows written before the profile existed" — no row
   *     was ever written that way, and a hard-coded product token is precisely what this rule calls
   *     impersonation when somebody else does it.
   *   - THREE PLACEHOLDERS are substituted by the adapter at request time (provider-runtime's
   *     `renderIdentityHeaders`): `<version>` with this build's own version, so a release cannot
   *     leave a stale number on the wire; `<product>` (P7a, D19) with the running brand's
   *     `packageName`, so a REUSER's identity header names the reuser rather than Winter; and
   *     `<contact>` (P7a fix wave) with `brand.contactUrl`. The contact is the half of the
   *     `<name>:<version>:<contact>` triple a vendor actually acts on, so a row hard-coding a
   *     repository URL sends every reuser's traffic to whoever owns that repository — the same
   *     untruth as the product token, and less visible, because the row still LOOKS rebranded.
   *
   * NOT routed through `applyPrivilegedHeaders`. This is Winter's own identity, the same class as
   * the `User-Agent` beside it — it discloses nothing about the operator, and gating it on a
   * generated endpoint would silently drop it for every multi-provider row, whose reviewed endpoint
   * is COPIED into the connection profile and therefore evaluated as a user endpoint (seam 1c).
   * `aihorde` is exactly such a row, so a privileged reading would have delivered the header in a
   * fixture and never in production.
   */
  identityHeaders?: Record<string, string>;
  /**
   * 2026-11-18: the NAME of a request header that carries the conversation's stable id, for a vendor
   * whose docs ask a client for one (a routing/prompt-cache affinity header). The adapter sends
   * `<name>: <TurnRequest.cacheKey>` on a turn that has a cache key -- the session id, and for a
   * subagent the session id plus its agent id -- and nothing when it has none. The value is an
   * opaque id: nothing about the user or the content. A lowercase `x-` token; the validator refuses
   * a name that could carry a credential. Absent (the normal case) sends no such header.
   */
  conversationIdHeader?: string;
  /**
   * 2026-12-10: the provider's Responses API also takes the documented WebSocket mode, at the `wss:` form
   * of `defaultEndpoints.api` plus `/responses`. `"responses"` is the only value. The adapter derives
   * the socket URL from the same vetted https base it would POST to, never from anything else, and
   * falls back to plain HTTP when the handshake is refused. Absent (the normal case): HTTP only.
   * The validator requires the `openai-responses` protocol and an `https:` api endpoint, or none at all
   * (2026-12-11): a row whose endpoint is the user's own (`azure-openai`) takes the `wss:` form of that endpoint's
   * turn URL, and the adapter uses it only when the endpoint is a remote `https:` one.
   */
  websocket?: "responses";
  /**
   * 2026-12-10: how the adapter may send only the NEW input of a conversation's next turn instead of the
   * whole history.
   *   - `previous-response`: the Responses API's `previous_response_id`, resolved against the
   *     WebSocket connection's own in-memory cache, so `store: false` is kept. Requires
   *     `websocket: "responses"`.
   *   - `message-threads`: Anthropic's message threads. Requires the `anthropic-messages` protocol.
   * Any miss falls back to a full request. Absent (the normal case): every turn sends the whole input.
   */
  continuity?: "previous-response" | "message-threads";
  /**
   * P7a carry (Lane D): a PER-TENANT provider whose API endpoint is the customer's own resource, so
   * the row ships with NO usable `defaultEndpoints.api` at all (`azure-ai`, `oci`).
   *
   * `true` is the only value: absence means "the row's endpoint is usable as shipped", and a `false`
   * would be a claim no row needs to make. A session selecting such a row without supplying an
   * endpoint is a typed `endpoint-required` refusal — never a request sent to a placeholder host.
   *
   * DECLARED AT P7a'S SPINE, RULED ON BY LANE D: the validator ACCEPTS this field (shape only) so
   * both halves can land independently; the rules that bind it to `defaultEndpoints`, and the rows
   * that set it, are Lane D's.
   */
  requiresUserEndpoint?: true;
  /**
   * DOCUMENTATION ONLY, never sent: the shape a user's own endpoint takes for a
   * `requiresUserEndpoint` row, e.g. `"https://<resource>.services.ai.azure.com/models"`.
   *
   * It exists so a host can TELL the user what to paste. Nothing resolves it, nothing substitutes
   * into it, and no request is ever built from it — a template that reached the wire would be a
   * request to a literal `<resource>` host.
   */
  endpointTemplate?: string;
}

/**
 * WS-13b §1 (fix-wave ruling R-FW-3): HOW GOOD the evidence behind `admission.citation` is, as DATA.
 *
 * The tiers were prose before this — a marker inside the citation STRING, explained in PROVENANCE.md
 * — and the one test that claimed to keep the fifteen reviewed rows out of the weakest tier could
 * not: it matched `^https?:\/\/`, which a pinned-upstream citation also satisfies. Nothing in the
 * validator, the live gate or the promotion path could key on a substring, so the label drifted from
 * the rows it described (`minimax` sat in the weak tier while its own sibling cited a fetched
 * MiniMax document naming the same base URL).
 *
 *   `fetched-document`  a page this repository's lane FETCHED and READ, quoted in the citation with
 *                       the date it was retrieved. The strongest tier and the only one a `supported`
 *                       model may sit on.
 *   `pinned-upstream`   the vendor's own site as OmniRoute's product catalog records it at the pin,
 *                       plus the pinned `RegistryEntry` (auth type, dialect, base URL). An admission
 *                       of the PATH and a placeholder for the DOCUMENT: honest, consequential
 *                       (`review-required`, models `candidate`), and never a claimed review that did
 *                       not happen.
 *   `spec-ruling`       a Winter spec ruling admits the row as a class (WS-13b §0 D20).
 *   `audit`             the third-party-access audit's own evidence table.
 *   `local`             the "vendor" is the operator's own machine.
 *
 * PROMOTION IS TWO-KEY (ruling (b)): a live-gate pass AND a fetched vendor document, with the
 * citation upgraded in the same reviewed commit. `catalog-integrity.test.ts` asserts the half a test
 * can hold — no `approved` row and no `supported` model on `pinned-upstream` — and the live gate's
 * report row prints the tier so a promotion cannot be made from a pinned row by habit.
 */
export type AdmissionTier = "fetched-document" | "pinned-upstream" | "spec-ruling" | "local" | "audit";

export interface WinterCatalog {
  /** 2 since WS-13c: every model row carries `modelFamily`/`canonicalModelId` and the document carries `families`. */
  schemaVersion: 2;
  catalogVersion: string;
  /** The upstream pin the generated layer came from. All-empty on the hand-authored SEED (`catalogVersion: "0.0.0-seed"`) — that emptiness is what says "not extracted". */
  upstream: { tag: string; tagObject: string; commit: string; extractorVersion: string; overlayVersion: string };
  providers: WinterProviderDescriptor[];
  models: WinterModelDescriptor[];
  /** WS-13c §1: the vendor lineups, generated from `overlay/families.json` and sorted by `id`. May be empty (a layer validated standalone has no families). */
  families: ModelFamilyDescriptor[];
}

/**
 * One validation failure.
 *
 * `message` is the whole human sentence, `path`-prefixed — byte-identical to the strings this
 * result used to be an array of, so every existing consumer (`loadCatalog`'s throw, the two
 * scripts' stderr, the tests' `includes` helper) reads the same text it always did.
 *
 * `code` is P6.5's addition and the reason the shape changed at all: R6b-3 is a rule a GATE has to
 * key on ("a row without an admission citation fails validation"), and keying a gate on prose is
 * how a reworded message silently disarms it. Codes are opt-in — every pre-existing check reports
 * the generic `invalid`, and only the rules something else keys on carry a specific one. Widening
 * that is a later, deliberate edit, not a prerequisite for this one.
 */
export interface CatalogValidationError {
  code: string;
  /** JSON-pointer-ish location of the offending value, e.g. `providers[3].admission.citation`. */
  path: string;
  /** `${path}: ${reason}` — the complete sentence. */
  message: string;
}

/** The result of `validateCatalog`. A failure carries EVERY error found, not just the first — a generator run wants the whole list. */
export type CatalogValidationResult = { ok: true; catalog: WinterCatalog } | { ok: false; errors: CatalogValidationError[] };
