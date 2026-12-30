// One question with a bounded answer, over the models of the decision catalogue: `decide({ model, question, input, ... })`.
//
//   (nothing more)   whether it is so: `true` or `false`
//   choices          one of them, by its name
//   score            a number on a scale, between two whole ones too
//   rubric           one of its levels, which stand in order, by its name
//
// An answer is an answer only when it is one. `how` says so: a question that was refused, or that came out undecided, has no `answer`, so that nobody can take
// it for a yes. A probability is the maker's own estimate, passed on as it came and absent where none came; that it is right as often as it says is the maker's
// claim. An answer allows nothing by itself: what may be done is decided elsewhere.
//
// The key: as for `transcribe` (`../speech/transcribe.ts`). A call is made once and never again by itself: it costs money, and one whose answer was lost may be
// paid for. Nothing of the question or the input is kept, logged or put into an error.
import { DECISION_MODELS, decisionPriceAt, type DecisionModelDescriptor } from "@waifucave/clover-provider-catalog";
import { createEndpointPolicy } from "../endpoint-policy.ts";
import { normalizeHttpError } from "../errors.ts";
import { ProviderRequestError, callerStopped, fetchDocument, providerTransportActive, readRefusalBody } from "../http.ts";
import { DECISION_WIRES, type Asked, type GivenPicture, type Option } from "./wire.ts";

/** An answer there is: its name, or its name and what it means. */
export type DecisionOption = string | { name: string; means?: string };

export interface DecideRequest {
  /** A decision model's id (`DECISION_MODELS`) whose `built` is true. */
  model: string;
  question: string;
  /** What the question is about: a text, or data, which goes as JSON. */
  input: string | Readonly<Record<string, unknown>> | readonly unknown[];
  /** Pictures beside it, for a model whose row `sends` them. */
  pictures?: readonly GivenPicture[];
  choices?: readonly DecisionOption[];
  /** Whole numbers, both ends counted. `means`: what a number stands for, by the number. */
  score?: { from: number; to: number; means?: Readonly<Record<string, string>> };
  /** Its levels, lowest first. */
  rubric?: readonly DecisionOption[];
  /** The least probability that makes an answer one: what lies below is `unsure`. Absent: only an answer that is as likely as another is. */
  sure?: number;
  /** The name the account gave the model, for a row that is `deployed`; its own name when absent. */
  deployment?: string;
  /** The key, or the placeholder the host's transport puts it in place of. */
  apiKey?: string;
  /** The account's own address, for a row with `ownAddress`; or another one for the same API, such as a test's. */
  baseUrl?: string;
  signal?: AbortSignal;
  /** How long the provider may take: 30 seconds when absent. */
  timeoutMs?: number;
}

export interface Decision {
  /** `unsure`: undecided, or less likely than was asked for. `refused`: the provider didn't answer the question. */
  how: "answered" | "unsure" | "refused";
  /** Only of an answered one. */
  answer?: boolean | string | number;
  /** How likely the answer is; of an unsure one, how likely the likeliest is. Of a score, which is a mean, there is none. Absent where the provider gave none. */
  probability?: number;
  /** How likely each answer is, by its name (`yes` and `no`, the choices, the numbers, the levels), as far as the provider says. */
  all?: Record<string, number>;
  usage?: { inputTokens?: number; outputTokens?: number };
  /** What the provider says it cost, else what it read at the catalogue's price of the day. Absent when neither is known. */
  costUsd?: number;
}

const refused = (message: string): ProviderRequestError => new ProviderRequestError({ code: "capability", message, retryable: false });
export const decisionModel = (id: string): DecisionModelDescriptor | undefined => DECISION_MODELS.find((m) => m.id === id);

const options = (list: readonly DecisionOption[]): Option[] => list.map((o) => (typeof o === "string" ? { name: o } : { name: o.name, ...(o.means !== undefined ? { means: o.means } : {}) }));
/** Below this difference two probabilities are the same one. */
const SAME = 1e-9;

/** What is asked, or why it can't be. */
function asking(m: DecisionModelDescriptor, r: DecideRequest): { asked: Asked } | { why: string } {
  if ([r.choices, r.score, r.rubric].filter((x) => x !== undefined).length > 1) return { why: "a question has choices, a score or a rubric, one of them" };
  if (r.choices === undefined && r.score === undefined && r.rubric === undefined) return { asked: { kind: "yesno" } };
  let list: Option[];
  if (r.score !== undefined) {
    const { from, to, means } = r.score;
    if (!Number.isInteger(from) || !Number.isInteger(to) || to <= from || to - from > 1_000) return { why: "a score goes from a whole number to a higher one" };
    list = Array.from({ length: to - from + 1 }, (_, i) => { const name = String(from + i), what = means?.[name]; return { name, ...(what !== undefined ? { means: what } : {}) }; });
  } else list = options((r.choices ?? r.rubric)!);
  const what = r.choices !== undefined ? "choices" : "levels", most = r.choices !== undefined ? m.maxChoices : m.maxLevels;
  if (list.length < 2) return { why: `there have to be at least two ${what}` };
  if (list.some((o) => typeof o.name !== "string" || o.name.trim() === "")) return { why: "a choice has no name" };
  if (new Set(list.map((o) => o.name)).size !== list.length) return { why: `two ${what} have the same name` };
  if (most !== undefined && list.length > most) return { why: `${m.displayName} takes at most ${most} ${what}` };
  return { asked: r.choices !== undefined ? { kind: "choice", options: list } : { kind: "score", levels: list } };
}

/** Why the model can't be asked that, or `undefined`. */
export function decisionTrouble(m: DecisionModelDescriptor, r: DecideRequest): string | undefined {
  const a = asking(m, r);
  if ("why" in a) return a.why;
  if (typeof r.question !== "string" || r.question.trim() === "") return "there is no question";
  if (typeof r.input === "string" ? r.input.trim() === "" : typeof r.input !== "object" || r.input === null) return "there is nothing the question is about";
  if (r.sure !== undefined && !(r.sure >= 0 && r.sure <= 1)) return "how sure an answer has to be is a number from 0 to 1";
  const pictures = r.pictures ?? [];
  if (pictures.length > 0 && !m.sends.includes("image")) return `no pictures are sent to ${m.displayName} here`;
  if (m.maxImages !== undefined && pictures.length > m.maxImages) return `${m.displayName} takes at most ${m.maxImages} pictures`;
  if (pictures.some((p) => !(p.bytes instanceof Uint8Array) || p.bytes.length === 0 || !["png", "jpeg", "webp", "gif"].includes(p.format))) return "a picture is empty or of an unknown kind";
  return undefined;
}

/** The likeliest of them, and whether another is as likely. */
function likeliest(each: readonly (number | undefined)[]): { at: number; p: number; tied: boolean } | undefined {
  let best: { at: number; p: number; tied: boolean } | undefined;
  each.forEach((p, at) => {
    if (p === undefined) return;
    if (best === undefined || p > best.p + SAME) best = { at, p, tied: false };
    else if (Math.abs(p - best.p) <= SAME) best.tied = true;
  });
  return best;
}

export async function decide(req: DecideRequest): Promise<Decision> {
  const model = decisionModel(req.model);
  if (model === undefined || !model.built) throw refused(`"${String(req.model)}" isn't a decision model this package asks`);
  const local = model.authKinds.includes("none");
  if (!local && req.apiKey === undefined && !providerTransportActive()) throw new ProviderRequestError({ code: "auth", message: `no key for ${model.provider}`, retryable: false });
  const why = decisionTrouble(model, req);
  if (why !== undefined) throw refused(why);
  const { asked } = asking(model, req) as { asked: Asked };
  const base = req.baseUrl ?? model.endpoint;
  if (base === undefined) throw refused(`${model.displayName} has an address of the account's own: ${model.ownAddress}`);
  const at = base.replace(/\/+$/, "");
  const made = createEndpointPolicy(at, req.baseUrl === undefined ? { generated: true } : { generated: false, local: /^https?:\/\/(127\.0\.0\.1|\[::1\]|localhost)(:|\/|$)/.test(at) });
  if (!made.ok) throw refused(made.reason);

  const wire = DECISION_WIRES[model.protocol];
  const input = typeof req.input === "string" ? req.input : JSON.stringify(req.input);
  const body = JSON.stringify(wire.body(model, req.deployment ?? model.requestName ?? model.upstreamId, asked, req.question, input, req.pictures ?? []));
  const key: Record<string, string> = req.apiKey === undefined || model.keyHeader === undefined ? {} : { [model.keyHeader]: model.keyHeader === "authorization" ? `Bearer ${req.apiKey}` : req.apiKey };
  let got;
  try {
    const res = await fetchDocument(`${at}${model.path}`, {
      method: "POST", headers: { accept: "application/json", "content-type": "application/json", ...key }, body, policy: made.policy, timeoutMs: req.timeoutMs ?? 30_000, documentTimeoutMs: req.timeoutMs ?? 30_000, maxBodyBytes: 4 * 1024 * 1024,
      ...(req.signal !== undefined ? { signal: req.signal } : {}),
    });
    if (!res.ok) throw new ProviderRequestError(normalizeHttpError(res.status, res.headers, await readRefusalBody(res), req.apiKey !== undefined ? [req.apiKey] : [], model.provider));
    const text = await res.text();
    try {
      const all = JSON.parse(text) as Record<string, unknown>;
      got = wire.answer((model.envelope !== undefined ? all[model.envelope] : all) as Record<string, unknown>, asked);
    } catch {
      got = undefined;
    }
  } catch (err) {
    throw req.signal?.aborted === true ? callerStopped() : err;
  }
  // Its body could hold the input, so it isn't quoted.
  if (got === undefined) throw new ProviderRequestError({ code: "server", message: `${model.displayName} answered something that isn't one of the answers`, retryable: false });

  const price = decisionPriceAt(model, new Date()), tokens = got.inputTokens;
  const cost = model.saysCost === true && got.costUsd !== undefined ? got.costUsd
    : price !== undefined && tokens !== undefined && tokens <= (model.priceUpToTokens ?? Infinity) ? (tokens * price) / 1e6 : undefined;
  const paid = {
    ...(tokens !== undefined || got.outputTokens !== undefined ? { usage: { ...(tokens !== undefined ? { inputTokens: tokens } : {}), ...(got.outputTokens !== undefined ? { outputTokens: got.outputTokens } : {}) } } : {}),
    ...(cost !== undefined ? { costUsd: cost } : {}),
  };
  if (got.refused === true) return { how: "refused", ...paid };

  const names = asked.kind === "yesno" ? ["yes", "no"] : (asked.kind === "choice" ? asked.options : asked.levels).map((o) => o.name);
  const each = asked.kind === "yesno" ? [got.yes, 1 - got.yes!] : got.each!;
  const known = names.flatMap((n, i) => (each[i] === undefined ? [] : [[n, each[i]!] as const]));
  const all = known.length > 0 ? { all: Object.fromEntries(known) } : {};
  const top = likeliest(each);
  const least = req.sure ?? 0;
  // A mean lies between its levels even where the levels are split: it is unsure only against what was asked for.
  if (req.score !== undefined) {
    if (least > 0 && (top === undefined || top.p < least)) return { how: "unsure", ...(top !== undefined ? { probability: top.p } : {}), ...all, ...paid };
    return { how: "answered", answer: req.score.from + got.score!, ...all, ...paid };
  }
  // A choice is the provider's own pick; a level has to be found by how likely each is.
  const picked = asked.kind === "choice" ? got.picked! : top?.at;
  const probability = picked === undefined ? undefined : each[picked];
  const one = { ...(probability !== undefined ? { probability } : {}), ...all, ...paid };
  if (picked === undefined || top?.tied === true || (top !== undefined && probability !== undefined && probability < top.p - SAME) || (least > 0 && (probability === undefined || probability < least))) return { how: "unsure", ...one };
  return { how: "answered", answer: asked.kind === "yesno" ? picked === 0 : names[picked]!, ...one };
}
