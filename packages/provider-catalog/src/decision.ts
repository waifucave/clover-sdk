// Decision models: small models that answer a question with one of a few bounded answers and how likely each is, instead of writing text. The sister of
// `image.ts`, `speech.ts` and `conversation.ts`: a list of its own beside the language models', whose rows never reach a session's model picker.
//
// Every fact is the maker's own, or the host's own for a model it serves: from its documentation pages (`sources`) as a web search quoted them on `readOn`. No
// page was opened itself. What a page doesn't state, or states in two ways, is left out here, never guessed. No row has been run against a real account by this
// repository.

/** How a request is made and answered. */
export type DecisionProtocol =
  /** OpenAI's `/v1/decisions`: `input` and a list of questions (`predicate`, `choice`, `score`). */
  | "openai-decisions"
  /** Google's `/decisions`: `input` and questions by name (`noul`, `choice`, `score`). */
  | "google-decisions"
  /** TypeSafe's System One, which most others speak: `state` and questions by name (`noul`, `choice`, `score`). */
  | "system-one";

export type DecisionInput = "text" | "image" | "audio" | "video" | "pdf";

/** US dollars per million tokens read; none of them bills an answer. */
export interface DecisionPrice {
  usdPerMillion: number;
  /** The first day it holds (ISO date, UTC). Absent: from the start. */
  from?: string;
}

export interface DecisionModelDescriptor {
  /** `<provider>/<upstream id>`. */
  id: string;
  /** The provider a person connects: a `providers.json` id, except those of `DECISION_ONLY_PROVIDERS`. */
  provider: string;
  upstreamId: string;
  displayName: string;
  /** Who made it, where that isn't the provider. */
  maker?: string;
  /** Absent: the address is the account's own, and `ownAddress` says what it looks like. */
  endpoint?: string;
  ownAddress?: string;
  /** What comes after the address. */
  path: string;
  protocol: DecisionProtocol;
  /** `access-token`: a sign-in's short-lived token, not a key. `none`: a server on the person's own machine. */
  authKinds: readonly ("api-key" | "access-token" | "none")[];
  /** The header the key goes in; in `authorization` it stands after `Bearer`. */
  keyHeader?: "authorization" | "x-goog-api-key" | "api-key";
  /** The name a request says for it, where that isn't its id. */
  requestName?: string;
  /** Its answer lies under this field. */
  envelope?: "result";
  /** A person names it themselves where they set it up: that name is what a request says. */
  deployed?: true;
  /** What can be asked: whether something is so, one of several, a place on an ordered scale. */
  kinds: readonly ("yesno" | "choice" | "score")[];
  /** What the maker says it reads. */
  inputs: readonly DecisionInput[];
  /** Which of those `decide` sends. */
  sends: readonly ("text" | "image")[];
  maxImages?: number;
  maxChoices?: number;
  maxLevels?: number;
  /** All a request may hold. */
  maxInputTokens?: number;
  /** What was read together with one question. */
  maxQuestionTokens?: number;
  /** Absent: the maker lists none. */
  languages?: readonly string[];
  /** In the order they came into force. Empty: not stated, or nothing is paid (`authKinds: none`). */
  price: readonly DecisionPrice[];
  /** The price holds for requests of at most so many tokens. */
  priceUpToTokens?: number;
  /** The answer says what the request cost (`usage.cost`, in US dollars). */
  saysCost?: true;
  /** Whether this package's sister asks it (`decide`). */
  built: boolean;
  /** The first day it is no longer served, as the provider announced it (ISO date, UTC). */
  endsOn?: string;
  successor?: string;
  sources: readonly string[];
  readOn: string;
  $comment?: string;
}

/** Providers that serve decision models and have no language model here. */
export const DECISION_ONLY_PROVIDERS: readonly string[] = ["typesafe", "strands-decider"];

const READ = "2026-12-29";
const ALL = { kinds: ["yesno", "choice", "score"], sends: ["text"], built: true, readOn: READ } as const satisfies Partial<DecisionModelDescriptor>;
const KEY = { authKinds: ["api-key"], keyHeader: "authorization" } as const satisfies Partial<DecisionModelDescriptor>;

const LUNA = {
  ...ALL, upstreamId: "gpt-6-luna", protocol: "openai-decisions", authKinds: ["api-key"], inputs: ["text", "image"], sends: ["text", "image"], maxChoices: 255, maxLevels: 10,
  price: [{ usdPerMillion: 0.1 }], priceUpToTokens: 272_000,
} as const satisfies Partial<DecisionModelDescriptor>;
const LUNA_NOTE = "The language model of this name, asked through a call of its own, and the only one that call takes. A question can be refused by itself, and then holds no probability.";

const GOOGLE = {
  ...ALL, protocol: "google-decisions", maxChoices: 255, maxLevels: 255, price: [{ usdPerMillion: 0.1 }],
} as const satisfies Partial<DecisionModelDescriptor>;
const GOOGLE_NOTE = "The call is a preview. A request its safety rules stop is answered without an error and without answers.";

const TYPESAFE = {
  ...ALL, ...KEY, provider: "typesafe", endpoint: "https://api.typesafe.ai", path: "/v1/systemone", protocol: "system-one", inputs: ["text", "image"], maxInputTokens: 64_000, maxQuestionTokens: 32_000,
} as const satisfies Partial<DecisionModelDescriptor>;
const TYPESAFE_PAGES = ["https://docs.typesafe.ai/api/system-one", "https://docs.typesafe.ai/models", "https://docs.typesafe.ai/api/errors", "https://typesafe.ai/pricing"];

const LIQUID = {
  ...ALL, ...KEY, provider: "liquid", endpoint: "https://api.liquid.ai", path: "/decisions/v1/systemone", protocol: "system-one", inputs: ["text", "image", "audio"], maxChoices: 255, maxLevels: 10, saysCost: true,
} as const satisfies Partial<DecisionModelDescriptor>;
const LIQUID_PAGES = ["https://docs.liquid.ai/api/reference/decision-models/make-decisions", "https://docs.liquid.ai/lfm/models/d1", "https://www.liquid.ai/pricing"];

const CLOUDFLARE = {
  ...ALL, ...KEY, provider: "cloudflare-workers-ai", ownAddress: "https://api.cloudflare.com/client/v4/accounts/<account id>", protocol: "system-one", envelope: "result",
} as const satisfies Partial<DecisionModelDescriptor>;
const CLOUDFLARE_PAGES = ["https://developers.cloudflare.com/workers-ai/platform/pricing/", "https://developers.cloudflare.com/changelog/post/2026-10-09-clef-omni-workers-ai/"];

const DEEPINFRA = {
  ...ALL, ...KEY, provider: "deepinfra", endpoint: "https://api.deepinfra.com", path: "/v1/decisions", protocol: "system-one",
} as const satisfies Partial<DecisionModelDescriptor>;
const DEEPINFRA_PAGES = ["https://docs.deepinfra.com/integrations/clef", "https://deepinfra.com/models/decision"];

const OPENROUTER = {
  ...ALL, ...KEY, provider: "openrouter", endpoint: "https://openrouter.ai", path: "/api/v1/decisions", protocol: "system-one", saysCost: true,
} as const satisfies Partial<DecisionModelDescriptor>;
const OPENROUTER_PAGES = ["https://openrouter.ai/docs/guides/features/decisions-v1", "https://openrouter.ai/docs/guides/features/decisions-schema"];
const OPENROUTER_NOTE = "One of those its public list names (GET /api/v1/models?output_modalities=decisions). A question can be refused by itself.";

const STRANDS = {
  ...ALL, provider: "strands-decider", maker: "Strands Agents (AWS)", endpoint: "http://127.0.0.1:8000", path: "/v1/systemone", protocol: "system-one", authKinds: ["none"], inputs: ["text", "image"], price: [],
  sources: ["https://strandsagents.com/docs/labs/strands-decider/deployment/local/", "https://strandsagents.com/docs/labs/strands-decider/inference/", "https://strandsagents.com/blog/introducing-strands-decider-v2/"],
} as const satisfies Partial<DecisionModelDescriptor>;
const STRANDS_NOTE = "Open weights (Apache 2.0) on the person's own machine: `strands-decider serve` with the model and `--port 8000`, as its pages show it. It has no sign-in and listens to this machine alone. No page says that Bedrock serves it.";

export const DECISION_MODELS: readonly DecisionModelDescriptor[] = [
  {
    ...LUNA, id: "openai/gpt-6-luna", provider: "openai", displayName: "GPT-6 Luna", endpoint: "https://api.openai.com", path: "/v1/decisions", keyHeader: "authorization", maxInputTokens: 922_000,
    sources: ["https://developers.openai.com/api/docs/guides/decisions", "https://developers.openai.com/api/reference/resources/decisions/methods/create/", "https://developers.openai.com/api/docs/models/gpt-6-luna", "https://community.openai.com/t/decisions-api-is-now-available-in-public-beta/1403877"],
    $comment: `${LUNA_NOTE} That only what is read is billed is from OpenAI's announcement in its forum; its price page names the price of what is read, and twice that for a request over 272,000 tokens.`,
  },
  {
    ...LUNA, id: "azure-openai/gpt-6-luna", provider: "azure-openai", maker: "OpenAI", displayName: "GPT-6 Luna on Azure", ownAddress: "https://<resource>.openai.azure.com", path: "/openai/v1/decisions", keyHeader: "api-key", deployed: true,
    sources: ["https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/decisions", "https://techcommunity.microsoft.com/blog/azure-ai-foundry-blog/azure-openai-decisions-api-now-generally-available-in-microsoft-foundry/4567265"],
    $comment: `${LUNA_NOTE} The price is the one for global deployments.`,
  },
  {
    ...GOOGLE, id: "google/gemini-decision-2", provider: "google", upstreamId: "gemini-decision-2", displayName: "Gemini Decision 2", endpoint: "https://generativelanguage.googleapis.com", path: "/v1beta/decisions", authKinds: ["api-key"], keyHeader: "x-goog-api-key",
    inputs: ["text", "image", "video", "audio", "pdf"], maxInputTokens: 262_144,
    sources: ["https://aistudio.google.com/docs/models/gemini-decision-2", "https://aistudio.google.com/api-reference/decisions", "https://aistudio.google.com/docs/deprecations"], $comment: GOOGLE_NOTE,
  },
  {
    ...GOOGLE, id: "google/gemini-decision-1", provider: "google", upstreamId: "gemini-decision-1", displayName: "Gemini Decision 1", endpoint: "https://generativelanguage.googleapis.com", path: "/v1beta/decisions", authKinds: ["api-key"], keyHeader: "x-goog-api-key",
    inputs: ["text"], successor: "gemini-decision-2",
    sources: ["https://aistudio.google.com/docs/models/gemini-decision-1", "https://blog.google/innovation-and-ai/models-and-research/gemini-models/gemini-decision-2/", "https://aistudio.google.com/api-reference/decisions"],
    $comment: `${GOOGLE_NOTE} The newer one costs the same. What this one reads beside words wasn't found.`,
  },
  {
    ...GOOGLE, id: "vertex/gemini-decision-2", provider: "vertex", upstreamId: "gemini-decision-2", displayName: "Gemini Decision 2 on Google Cloud", ownAddress: "https://aiplatform.googleapis.com/v1/projects/<project>/locations/global", path: "/decisions", authKinds: ["access-token"], keyHeader: "authorization",
    inputs: ["text", "image", "video", "audio", "pdf"],
    sources: ["https://docs.cloud.google.com/gemini/platform/models/capabilities/decisions", "https://docs.cloud.google.com/gemini/platform/models/capabilities/decisions/developer-guide", "https://docs.cloud.google.com/vertex-ai/generative-ai/pricing"],
    $comment: `${GOOGLE_NOTE} The price is the one for the global location; elsewhere it is 0.11 USD. Projects bound to ITAR or IL5 can't use it.`,
  },
  {
    ...TYPESAFE, id: "typesafe/jev-1.16.0", upstreamId: "jev-1.16.0", displayName: "Jev 1.16", price: [{ usdPerMillion: 0.021 }, { usdPerMillion: 0.042, from: "2027-01-01" }],
    sources: [...TYPESAFE_PAGES, "https://typesafe.ai/blog/jev-1-16"], $comment: "Half its price until the end of 2026. Its maker promises twelve months' notice before its end.",
  },
  {
    ...TYPESAFE, id: "typesafe/jev-1.14.0", upstreamId: "jev-1.14.0", displayName: "Jev 1.14", price: [{ usdPerMillion: 0.042 }], successor: "jev-1.16.0",
    sources: [...TYPESAFE_PAGES, "https://typesafe.ai/blog/jev-1-14"], $comment: "Its maker says it gives thirty days' notice before this one's end; no day is named.",
  },
  { ...LIQUID, id: "liquid/d1.3", upstreamId: "d1.3", displayName: "d1.3", maxQuestionTokens: 65_536, price: [{ usdPerMillion: 0.02 }], sources: LIQUID_PAGES, $comment: "Each question reads the whole input again." },
  { ...LIQUID, id: "liquid/d1.3-ultra", upstreamId: "d1.3-ultra", displayName: "d1.3 Ultra", maxQuestionTokens: 65_536, price: [{ usdPerMillion: 0.042 }], sources: LIQUID_PAGES, $comment: "Each question reads the whole input again." },
  { ...LIQUID, id: "liquid/d1.2", upstreamId: "d1.2", displayName: "d1.2", price: [], sources: LIQUID_PAGES, successor: "d1.3", $comment: "The model before; its own price wasn't found, and the answer says what it cost." },
  {
    ...CLOUDFLARE, id: "cloudflare-workers-ai/@cf/cloudflare/clef", upstreamId: "@cf/cloudflare/clef", requestName: "clef", displayName: "Clef", path: "/ai/run/@cf/cloudflare/clef", inputs: ["text", "image", "video"], maxInputTokens: 65_536, price: [{ usdPerMillion: 0.24 }],
    sources: ["https://developers.cloudflare.com/workers-ai/models/clef/", ...CLOUDFLARE_PAGES], $comment: "Open weights.",
  },
  {
    ...CLOUDFLARE, id: "cloudflare-workers-ai/@cf/cloudflare/clef-flash", upstreamId: "@cf/cloudflare/clef-flash", requestName: "clef-flash", displayName: "Clef Flash", path: "/ai/run/@cf/cloudflare/clef-flash", inputs: ["text", "image", "video"], maxInputTokens: 24_576, price: [{ usdPerMillion: 0.038 }],
    sources: ["https://developers.cloudflare.com/workers-ai/models/clef-flash/", ...CLOUDFLARE_PAGES], $comment: "Open weights.",
  },
  {
    ...CLOUDFLARE, id: "cloudflare-workers-ai/@cf/cloudflare/clef-omni", upstreamId: "@cf/cloudflare/clef-omni", requestName: "clef-omni", displayName: "Clef Omni", path: "/ai/run/@cf/cloudflare/clef-omni", inputs: ["text", "image", "audio", "video"], price: [{ usdPerMillion: 0.15 }],
    sources: ["https://developers.cloudflare.com/workers-ai/models/clef-omni/", ...CLOUDFLARE_PAGES], $comment: "Open weights.",
  },
  { ...DEEPINFRA, id: "deepinfra/Cloudflare/clef", upstreamId: "Cloudflare/clef", maker: "Cloudflare", displayName: "Clef on DeepInfra", inputs: ["text", "image"], price: [{ usdPerMillion: 0.24 }], sources: ["https://deepinfra.com/Cloudflare/clef", ...DEEPINFRA_PAGES] },
  { ...DEEPINFRA, id: "deepinfra/Cloudflare/clef-flash", upstreamId: "Cloudflare/clef-flash", maker: "Cloudflare", displayName: "Clef Flash on DeepInfra", inputs: ["text", "image"], price: [{ usdPerMillion: 0.038 }], sources: ["https://deepinfra.com/Cloudflare/clef-flash", ...DEEPINFRA_PAGES], $comment: "Its page calls the price a reduced one and names no day it ends." },
  {
    ...DEEPINFRA, id: "deepinfra/nvidia/NVIDIA-Nemotron-3.5-Decision-8B-NVFP4", upstreamId: "nvidia/NVIDIA-Nemotron-3.5-Decision-8B-NVFP4", maker: "NVIDIA", displayName: "Nemotron 3.5 Decision 8B on DeepInfra", inputs: ["text"], price: [{ usdPerMillion: 0.042 }],
    sources: ["https://deepinfra.com/nvidia/NVIDIA-Nemotron-3.5-Decision-8B-NVFP4/api", "https://deepinfra.com/blog/nvidia-nemotron-3-5-decision-release", ...DEEPINFRA_PAGES],
  },
  {
    ...DEEPINFRA, id: "deepinfra/nace-ai/drex-max-v2", upstreamId: "nace-ai/drex-max-v2", maker: "Nace.AI", displayName: "Drex Max v2 on DeepInfra", inputs: ["text", "image"], maxInputTokens: 262_144, price: [{ usdPerMillion: 0.06 }],
    sources: ["https://deepinfra.com/nace-ai/drex-max-v2", "https://console.nace.ai/docs/drex/reference/models", ...DEEPINFRA_PAGES],
  },
  {
    ...ALL, id: "azure-ai/Microsoft-Decision-1.1", provider: "azure-ai", upstreamId: "Microsoft-Decision-1.1", maker: "Microsoft", displayName: "Microsoft Decision 1.1", ownAddress: "https://<resource>.services.ai.azure.com", path: "/providers/microsoft/v1/systemone", protocol: "system-one",
    authKinds: ["api-key"], keyHeader: "api-key", deployed: true, inputs: ["text", "image"], maxImages: 8, maxInputTokens: 32_767, price: [{ usdPerMillion: 0.042 }],
    sources: ["https://learn.microsoft.com/en-us/azure/foundry/foundry-models/how-to/use-foundry-models-microsoft-decision", "https://ai.azure.com/catalog/models/Microsoft-Decision-1.1", "https://techcommunity.microsoft.com/blog/azure-ai-foundry-blog/introducing-microsoft-decision-1-1-build-faster-more-efficient-ai-applications-w/4573877"],
    $comment: "The price is the one for global deployments: 0.046 USD in the US zone, 0.05 in the EU's and APAC's. Microsoft says it isn't deterministic: a close answer can differ the next time. The address is the resource's endpoint as its deployment page shows it.",
  },
  { ...OPENROUTER, id: "openrouter/typesafe/jev-1.16", upstreamId: "typesafe/jev-1.16", maker: "TypeSafe AI", displayName: "Jev 1.16 on OpenRouter", inputs: ["text", "image"], price: [], sources: ["https://openrouter.ai/typesafe/jev-1.16", ...OPENROUTER_PAGES], $comment: OPENROUTER_NOTE },
  { ...OPENROUTER, id: "openrouter/liquid/d1.3", upstreamId: "liquid/d1.3", maker: "Liquid AI", displayName: "d1.3 on OpenRouter", inputs: ["text", "image", "audio"], price: [], sources: ["https://openrouter.ai/liquid/d1.3/llms.txt", ...OPENROUTER_PAGES], $comment: OPENROUTER_NOTE },
  {
    ...ALL, id: "llama-cpp/d1-2B", provider: "llama-cpp", upstreamId: "d1-2B", maker: "Liquid AI", displayName: "d1 2B on llama.cpp", endpoint: "http://127.0.0.1:8080", path: "/v1/systemone", protocol: "system-one", authKinds: ["none"], deployed: true, inputs: ["text", "image", "video"], price: [],
    sources: ["https://docs.liquid.ai/lfm/models/d1-2b", "https://huggingface.co/blog/ggml-org/decision-models-in-llamacpp", "https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md"],
    $comment: "Open weights (LFM Open License) on the person's own machine. llama.cpp's server answers for the other decision models it reads (Clef and more) at the same address.",
  },
  { ...STRANDS, id: "strands-decider/StrandsAgents/strands-decider-E2B-gemma4-v2-2611", upstreamId: "StrandsAgents/strands-decider-E2B-gemma4-v2-2611", displayName: "Strands Decider v2 E2B", $comment: STRANDS_NOTE },
  { ...STRANDS, id: "strands-decider/StrandsAgents/strands-decider-E4B-gemma4-v2-2611", upstreamId: "StrandsAgents/strands-decider-E4B-gemma4-v2-2611", displayName: "Strands Decider v2 E4B", $comment: STRANDS_NOTE },
  {
    ...STRANDS, id: "strands-decider/StrandsAgents/strands-decider-31B-gemma4-v2-2611", upstreamId: "StrandsAgents/strands-decider-31B-gemma4-v2-2611", displayName: "Strands Decider v2 31B", maxQuestionTokens: 32_768,
    sources: [...STRANDS.sources, "https://huggingface.co/StrandsAgents/strands-decider-31B-gemma4-v2-2611"], $comment: STRANDS_NOTE,
  },
];

export const decisionModelsOf = (provider: string): DecisionModelDescriptor[] => DECISION_MODELS.filter((m) => m.provider === provider);
export const decisionModelEnded = (m: Pick<DecisionModelDescriptor, "endsOn">, at: Date = new Date()): boolean => m.endsOn !== undefined && at.toISOString().slice(0, 10) >= m.endsOn;
/** US dollars per million tokens read, on that day; none where it isn't stated. */
export function decisionPriceAt(m: Pick<DecisionModelDescriptor, "price">, at: Date): number | undefined {
  const day = at.toISOString().slice(0, 10);
  return m.price.filter((p) => p.from === undefined || p.from <= day).at(-1)?.usdPerMillion;
}
