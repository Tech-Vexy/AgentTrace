/**
 * Exponential backoff with jitter (plan §8: retry with exponential backoff
 * and jitter). `consecutiveFailures` is 1-based: the first retry waits
 * roughly `baseMs`, doubling each subsequent failure up to `maxMs`.
 */
export function computeBackoffMs(
  consecutiveFailures: number,
  baseMs: number,
  maxMs: number,
): number {
  const failures = Math.max(1, Math.floor(consecutiveFailures));
  const ceiling = Math.min(maxMs, baseMs * 2 ** (failures - 1));
  // Equal-ish jitter: 50%-100% of the computed ceiling.
  return Math.floor(ceiling / 2 + Math.random() * (ceiling / 2));
}
