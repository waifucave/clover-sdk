// How long a conversation's prompt cache lives: the ONE reading of a row's `promptCache` record.
//
// The requests, the engine, the cost and a host all ask here, so what a host is told is what a request asks for.
import type { PromptCache, PromptCacheChoice, PromptCacheTerms, WinterModelDescriptor } from "./types.ts";

/** What a host reckons with where the maker states no life. Short on purpose: a cache believed alive that is gone costs more than the other way round. */
export const CAREFUL_PROMPT_CACHE_LIFE_SECONDS = 5 * 60;

/**
 * OUR ASSUMPTION, not the maker's word: a ChatGPT plan's page states no life for its cache. Its models are the ones the
 * API keeps for at least 30 minutes (https://developers.openai.com/api/docs/guides/prompt-caching), so that is reckoned
 * with. The answer still says `stated: false`.
 */
export const ASSUMED_CHATGPT_PLAN_CACHE_LIFE_SECONDS = 30 * 60;

export interface PromptCacheLifeAnswer {
  /** The time to reckon with, in seconds after the last use. */
  lifeSeconds: number;
  /** Whether the maker states it. `false`: `lifeSeconds` is this package's own careful value. */
  stated: boolean;
  /** Where stated: a promise (`minimum`) or what is usual (`typical`). */
  basis?: "minimum" | "typical";
  renewedByRead?: boolean;
  atMostSeconds?: number;
  minPrefixTokens?: number;
  /** The longer life the requests ask for, and the field that does. Absent: they ask for nothing. */
  asked?: { id: PromptCacheChoice["id"]; by: PromptCacheChoice["ask"] };
}

type CacheRow = Pick<WinterModelDescriptor, "providerId" | "promptCache">;

/** The terms in force at an instant (now, unless given). */
export function promptCacheTermsAt(cache: PromptCache, at: Date = new Date()): PromptCacheTerms {
  let terms: PromptCacheTerms = cache;
  for (const change of cache.changes ?? []) if (Date.parse(change.from) <= at.getTime()) terms = change;
  return terms;
}

/** The longest life the row offers up to a given time, or `undefined` when nothing is to be asked for (no time given: the maker's default). */
export function promptCacheChoiceFor(row: CacheRow | undefined, upToSeconds: number | undefined, at?: Date): PromptCacheChoice | undefined {
  if (row?.promptCache === undefined || upToSeconds === undefined) return undefined;
  return promptCacheTermsAt(row.promptCache.value, at).longer?.filter((choice) => choice.seconds <= upToSeconds).at(-1);
}

/** How long the cache of a conversation on this row lives. Answers for every row, `undefined` included. */
export function promptCacheLifeOf(row: CacheRow | undefined, opts: { upToSeconds?: number; at?: Date } = {}): PromptCacheLifeAnswer {
  const terms = row?.promptCache === undefined ? undefined : promptCacheTermsAt(row.promptCache.value, opts.at);
  const choice = promptCacheChoiceFor(row, opts.upToSeconds, opts.at);
  const life = choice ?? terms?.life;
  const careful = row?.providerId === "codex-oauth" ? ASSUMED_CHATGPT_PLAN_CACHE_LIFE_SECONDS : CAREFUL_PROMPT_CACHE_LIFE_SECONDS;
  return {
    lifeSeconds: life?.seconds ?? careful,
    stated: life?.seconds !== undefined,
    ...(life?.basis !== undefined ? { basis: life.basis } : {}),
    ...(life?.renewedByRead !== undefined ? { renewedByRead: life.renewedByRead } : {}),
    ...(life?.atMostSeconds !== undefined ? { atMostSeconds: life.atMostSeconds } : {}),
    ...(terms?.minPrefixTokens !== undefined ? { minPrefixTokens: terms.minPrefixTokens } : {}),
    ...(choice !== undefined ? { asked: { id: choice.id, by: choice.ask } } : {}),
  };
}
