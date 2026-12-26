/** Elapsed time in model answers. Preserve sub-second limits and omit zero units. */
export function durationWords(ms: number): string {
  if (ms < 0) return `${ms / 1000} s`;
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor(ms / 60_000) % 60;
  const seconds = (ms % 60_000) / 1000;
  return [hours && `${hours} h`, minutes && `${minutes} min`, (seconds || !ms) && `${seconds} s`].filter(Boolean).join(" ");
}

export function timeLimitWords(ms: number): string {
  return `stopped after ${durationWords(ms)}, its time limit`;
}
