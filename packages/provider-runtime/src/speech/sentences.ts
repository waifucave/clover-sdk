// A text that is still being written, cut into what is spoken in one go: each sentence as soon as the next one begins, so speech starts while the rest is
// written. The pieces joined are the text, to a character.

/** A sentence nobody ends is cut at a comma or a space once it is this long, or its sound would wait for all of it. */
const LONGEST = 400;
/** A stop after one of these ends no sentence, whatever stands after it. */
const SHORT = /(?:^|[\s("'„“])(?:dr|mr|mrs|ms|prof|st|jr|sr|vs|etc|approx|dept|fig|no|nr|vol|ca|bzw|usw|ggf|vgl|sog|evtl|inkl|e\.\s?g|i\.\s?e|z\.\s?b|d\.\s?h|u\.\s?a|p\.\s?ej|\p{Lu})\.\s*$/iu;

const segments = new Intl.Segmenter(undefined, { granularity: "sentence" });
/** Whether there is anything to say in it. */
export const sayable = (text: string): boolean => /[\p{L}\p{N}]/u.test(text);

export class Sentences {
  #rest = "";
  /** What no sentence was made of yet. */
  get rest(): string { return this.#rest; }

  /** More of the text, cut anywhere; the sentences that are whole now. */
  push(text: string): string[] {
    this.#rest += text;
    const out: string[] = [];
    let held = "";
    const all = [...segments.segment(this.#rest)].map((s) => s.segment);
    // The last one may go on.
    const last = all.pop() ?? "";
    for (const s of all) {
      held += s;
      if (SHORT.test(held) || !sayable(held)) continue;
      out.push(held);
      held = "";
    }
    this.#rest = held + last;
    return [...out.flatMap(short), ...this.#long()];
  }

  /** Nothing more comes, or a pause does: what is left. */
  end(): string[] {
    const rest = this.#rest;
    this.#rest = "";
    return rest === "" ? [] : short(rest);
  }

  /** What is long enough of a sentence that hasn't ended. */
  #long(): string[] {
    if (this.#rest.length <= LONGEST) return [];
    const parts = short(this.#rest);
    this.#rest = parts.pop() ?? "";
    return parts;
  }
}

function short(text: string): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > LONGEST) {
    const head = rest.slice(0, LONGEST);
    const comma = Math.max(...[", ", "; ", ": ", " – ", " — ", "、", "，", "；", "：", "\n"].map((c) => { const i = head.lastIndexOf(c); return i < 0 ? -1 : i + c.length; }));
    let at = comma > LONGEST / 4 ? comma : head.lastIndexOf(" ") + 1;
    // Nothing to cut at: not through a character of two halves.
    if (at <= 0) at = /[\uD800-\uDBFF]$/.test(head) ? LONGEST - 1 : LONGEST;
    out.push(rest.slice(0, at));
    rest = rest.slice(at);
  }
  if (rest !== "") out.push(rest);
  return out;
}
