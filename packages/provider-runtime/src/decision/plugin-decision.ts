// A provider's decision models as the handlers a plugin that owns its key exports: `ready` (whether the person's key is there), `models` (what there is to
// choose from) and `decide` (one question, one answer). The sister of `speechSpeakerHandlers`.
//
// The key stays with the host, as there. What comes to nothing is answered as `{ failed }`, one plain sentence; a question is never asked twice.
import type { DecisionModelDescriptor } from "@waifucave/clover-provider-catalog";
import { decisionModelEnded, decisionPriceAt } from "@waifucave/clover-provider-catalog";
import { ProviderRequestError } from "../http.ts";
import { keyTrouble, whyNot, withHostKey, type SpeechHandlerContext } from "../speech/plugin-words.ts";
import { decide, decisionModel, decisionTrouble, type DecideRequest, type Decision } from "./decide.ts";

export type DecisionHandlerContext = SpeechHandlerContext;

export interface DecisionPluginOptions {
  /** Decision models' ids (`DECISION_MODELS`), all of one provider; the first is used where none is named. */
  models: readonly [string, ...string[]];
  /** The plugin's `auth` entry whose key the host adds. Absent: for a server on the person's own machine, which has none. */
  auth?: string;
  /** The provider, as the person knows it ("OpenAI"). */
  name: string;
  /** The account's own address, for models whose row has `ownAddress`. */
  baseUrl?: string;
  /** The names the account gave its models, by the model's id. */
  deployments?: Readonly<Record<string, string>>;
}

/** A model to choose, and what it can be asked. */
export interface DecisionChoice {
  id: string;
  title: string;
  /** Dollars for a million tokens read, where it is known. */
  usdPerMillion?: number;
  maxChoices?: number;
  maxLevels?: number;
  maxInputTokens?: number;
  pictures: boolean;
}

/** `billed: "maybe"`: the provider was asked, and nothing says that it doesn't bill this. */
export type DecisionAnswered = Decision | { failed: string; billed?: "maybe" };

export interface DecisionAsked {
  model?: unknown; question?: unknown; input?: unknown; pictures?: unknown; choices?: unknown; score?: unknown; rubric?: unknown; sure?: unknown;
}

/** A free request that asks for the key, where the provider's pages name one. Elsewhere the key's place is looked at, and the first question says whether it is good. */
const CHECK: Readonly<Record<string, string>> = { openai: "/v1/models", google: "/v1beta/models", openrouter: "/api/v1/key" };
const text = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

export function decisionHandlers(o: DecisionPluginOptions): {
  decide(args: DecisionAsked, ctx: DecisionHandlerContext): Promise<DecisionAnswered>;
  models(): DecisionChoice[];
  ready(args: unknown, ctx: DecisionHandlerContext): Promise<{ ready: boolean; why?: string }>;
} {
  const all = o.models.map((id) => {
    const m = decisionModel(id);
    if (m === undefined || !m.built) throw new TypeError(`"${id}" isn't a decision model this package asks`);
    if (m.endpoint === undefined && o.baseUrl === undefined) throw new TypeError(`${m.displayName} has an address of the account's own: ${m.ownAddress}`);
    if (o.auth === undefined && !m.authKinds.includes("none")) throw new TypeError(`${m.displayName} needs a key: name the plugin's auth entry`);
    return m;
  });
  if (new Set(all.map((m) => m.provider)).size !== 1) throw new TypeError("a plugin's decision models are one provider's");
  const rows = (): DecisionModelDescriptor[] => all.filter((m) => !decisionModelEnded(m));
  const doing = { name: o.name, aim: "To decide", what: "ask this model", it: "decide it" };

  return {
    async decide(args, ctx) {
      const m = text(args.model) === undefined ? rows()[0] : rows().find((x) => x.upstreamId === args.model || x.id === args.model);
      if (m === undefined) return { failed: `${o.name} has no decision model${args.model === undefined ? "" : ` "${String(args.model).slice(0, 80)}"`} here.` };
      const deployment = o.deployments?.[m.id];
      // What was asked goes on as it came: a value that makes no sense is refused below, never left out, since the question would then be another one.
      const req = {
        model: m.id, question: args.question, input: args.input,
        ...(args.pictures !== undefined ? { pictures: args.pictures } : {}), ...(args.choices !== undefined ? { choices: args.choices } : {}), ...(args.score !== undefined ? { score: args.score } : {}),
        ...(args.rubric !== undefined ? { rubric: args.rubric } : {}), ...(args.sure !== undefined ? { sure: args.sure } : {}),
        ...(o.baseUrl !== undefined ? { baseUrl: o.baseUrl } : {}), ...(deployment !== undefined ? { deployment } : {}), signal: ctx.signal,
      } as DecideRequest;
      let why: string | undefined;
      try { why = decisionTrouble(m, req); } catch { why = "the question isn't one that can be asked"; }
      if (why !== undefined) return { failed: `${why[0]!.toUpperCase()}${why.slice(1)}.` };
      try {
        return o.auth === undefined ? await decide(req) : await withHostKey(ctx, o.auth, (apiKey) => decide({ ...req, apiKey }));
      } catch (err) {
        if (ctx.signal.aborted) throw err;
        const e = err instanceof ProviderRequestError ? err : undefined;
        // What has no answer of the provider's broke off on the way: the request may have arrived.
        const maybe = e === undefined || e.code === "network" || e.code === "timeout" || e.code === "stall" || e.code === "server";
        return { failed: whyNot(err, doing), ...(maybe && !m.authKinds.includes("none") ? { billed: "maybe" as const } : {}) };
      }
    },

    models: () => rows().map((m) => {
      const usd = decisionPriceAt(m, new Date());
      return {
        id: m.id, title: m.displayName, ...(usd !== undefined ? { usdPerMillion: usd } : {}), ...(m.maxChoices !== undefined ? { maxChoices: m.maxChoices } : {}), ...(m.maxLevels !== undefined ? { maxLevels: m.maxLevels } : {}),
        ...(m.maxInputTokens !== undefined ? { maxInputTokens: m.maxInputTokens } : {}), pictures: m.sends.includes("image"),
      };
    }),

    async ready(_, ctx) {
      if (o.auth === undefined) return { ready: true };
      const m = all[0]!;
      const why = await keyTrouble(ctx, `${(o.baseUrl ?? m.endpoint!).replace(/\/+$/, "")}${CHECK[m.provider] ?? "/"}`, o.auth, o.name);
      return why === undefined ? { ready: true } : { ready: false, why };
    },
  };
}
