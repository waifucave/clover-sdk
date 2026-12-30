// What each decision protocol's call looks like, and what it answers: one small form each, from the makers' own references (the catalogue's `sources`). Nothing
// here sends anything.
import type { DecisionModelDescriptor, DecisionProtocol } from "@waifucave/clover-provider-catalog";

export interface GivenPicture {
  bytes: Uint8Array;
  format: "png" | "jpeg" | "webp" | "gif";
}
/** One of the answers there are: `name` is what comes back, `means` is for the model to read. */
export interface Option {
  name: string;
  means?: string;
}
export type Asked = { kind: "yesno" } | { kind: "choice"; options: readonly Option[] } | { kind: "score"; levels: readonly Option[] };

export interface WireAnswer {
  /** It was refused. */
  refused?: true;
  /** How likely yes is; or how likely each option or level is, in the order asked. */
  yes?: number;
  each?: (number | undefined)[];
  /** The option it picked, by its place. */
  picked?: number;
  /** The place on the scale, from 0, between two levels too. */
  score?: number;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
}
export interface DecisionWire {
  body(m: DecisionModelDescriptor, name: string, asked: Asked, question: string, input: string, pictures: readonly GivenPicture[]): Record<string, unknown>;
  /** `undefined`: that isn't an answer of this protocol's. */
  answer(json: Record<string, unknown>, asked: Asked): WireAnswer | undefined;
}

type Json = Record<string, unknown>;
const NAME = "q";
const record = (v: unknown): Json | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : undefined);
const likely = (v: unknown): number | undefined => (typeof v === "number" && v >= 0 && v <= 1 ? v : undefined);
const count = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
const read = (o: Option): string => o.means ?? o.name;

function used(u: Json | undefined): Pick<WireAnswer, "inputTokens" | "outputTokens" | "costUsd"> {
  const [input, output, cost] = [count(u?.["input_tokens"] ?? u?.["total_input_tokens"]), count(u?.["output_tokens"] ?? u?.["total_output_tokens"]), u?.["is_byok"] === true ? undefined : count(u?.["cost"])];
  return { ...(input !== undefined ? { inputTokens: input } : {}), ...(output !== undefined ? { outputTokens: output } : {}), ...(cost !== undefined ? { costUsd: cost } : {}) };
}

/** A pick or a place, checked against what was asked: an answer that wasn't among them is none. */
function bounded(asked: Asked, a: { yes: unknown; choice: unknown; score: unknown; each: (o: Option, i: number) => unknown }): WireAnswer | undefined {
  if (asked.kind === "yesno") { const yes = likely(a.yes); return yes === undefined ? undefined : { yes }; }
  const all = asked.kind === "choice" ? asked.options : asked.levels;
  const each = all.map((o, i) => likely(a.each(o, i)));
  if (asked.kind === "choice") {
    const picked = all.findIndex((o) => o.name === a.choice);
    return picked < 0 ? undefined : { picked, each };
  }
  const score = count(a.score);
  return score === undefined || score > all.length - 1 + 1e-6 ? undefined : { score, each };
}

const openai: DecisionWire = {
  body: (_m, name, asked, question, input, pictures) => ({
    model: name,
    input: pictures.length === 0 ? input : [{
      role: "user",
      content: [{ type: "input_text", text: input }, ...pictures.map((p) => ({ type: "input_image", image_url: `data:image/${p.format};base64,${Buffer.from(p.bytes.buffer, p.bytes.byteOffset, p.bytes.byteLength).toString("base64")}` }))],
    }],
    questions: [{
      type: asked.kind === "yesno" ? "predicate" : asked.kind, name: NAME, instructions: question,
      ...(asked.kind === "choice" ? { choices: asked.options.map((o) => ({ value: o.name, description: read(o) })) } : {}),
      ...(asked.kind === "score" ? { levels: asked.levels.map((o) => ({ label: o.name, description: read(o) })) } : {}),
    }],
  }),
  answer(j, asked) {
    const usage = used(record(j["usage"]));
    const a = Array.isArray(j["answers"]) ? record(j["answers"][0]) : undefined;
    if (a === undefined) return undefined;
    if (a["type"] === "refusal") return { refused: true, ...usage };
    const list = Array.isArray(a["probabilities"]) ? a["probabilities"].map(record) : [];
    const got = bounded(asked, {
      yes: a["probability"], choice: a["choice"], score: a["score"],
      each: (o) => list.find((p) => (asked.kind === "score" ? p?.["label"] : p?.["value"]) === o.name)?.["probability"],
    });
    return got === undefined ? undefined : { ...got, ...usage };
  },
};

/** Questions by name, their answers under the same name: Google's and System One's share it. */
function byName(more: { input: "input" | "state"; empty: "refused" | "unreadable" }): DecisionWire {
  return {
    body: (_m, name, asked, question, input) => ({
      model: name, [more.input]: input,
      questions: {
        [NAME]: {
          type: asked.kind === "yesno" ? "noul" : asked.kind, instructions: question,
          ...(asked.kind === "choice" ? { criteria: Object.fromEntries(asked.options.map((o) => [o.name, read(o)])) } : {}),
          ...(asked.kind === "score" ? { criteria: asked.levels.map(read) } : {}),
        },
      },
    }),
    answer(j, asked) {
      const usage = used(record(j["usage"]));
      if (record(j["prompt_feedback"])?.["block_reason"] !== undefined) return { refused: true, ...usage };
      const a = record(record(j["answers"])?.[NAME]);
      if (a === undefined) return more.empty === "refused" && (j["answers"] === undefined || record(j["answers"]) !== undefined) ? { refused: true, ...usage } : undefined;
      if (a["type"] === "refusal") return { refused: true, ...usage };
      const p = a["probabilities"];
      const got = bounded(asked, {
        yes: a["noul"], choice: a["choice"], score: a["score"],
        each: (o, i) => (Array.isArray(p) ? p[i] : record(p)?.[asked.kind === "score" ? String(i) : o.name]),
      });
      return got === undefined ? undefined : { ...got, ...usage };
    },
  };
}

export const DECISION_WIRES: Readonly<Record<DecisionProtocol, DecisionWire>> = {
  "openai-decisions": openai,
  "google-decisions": byName({ input: "input", empty: "refused" }),
  "system-one": byName({ input: "state", empty: "unreadable" }),
};
