// How long a conversation's prompt cache lives (`Query.promptCacheLife`).

export interface PromptCacheLife {
  /** The model it is about. */
  model?: string;
  /** The time to reckon with, in seconds after the cache's last use. */
  lifeSeconds: number;
  /** Whether the model's maker states it. `false`: `lifeSeconds` is a careful value of ours, never the maker's word. */
  stated: boolean;
  /** Where stated: a promise (`minimum`) or what is usual (`typical`). */
  basis?: "minimum" | "typical";
  /** Whether each use starts the time again. Absent: not stated. */
  renewedByRead?: boolean;
  /** The longest an entry is kept, where stated. Not something to count on. */
  atMostSeconds?: number;
  /** The shortest prompt that is cached, in tokens, where stated. */
  minPrefixTokens?: number;
  /** The longer life the requests ask for, in the maker's word, and the field that does. Absent: the maker's default. */
  asked?: { id: string; by: string };
}
