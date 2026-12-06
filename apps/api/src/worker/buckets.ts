// Time buckets of the analytics worker (E9-4, decision V): 15-second buckets aligned to the epoch, so every worker
// instance and every restart cuts time at the same places. Pure functions, no clock of their own.

export const BUCKET_MS = 15_000;
/** A cycle evaluates only buckets that ended at least this long ago, so late batches have had time to arrive. */
export const SETTLE_MS = 15_000;

/** Start of the bucket that contains `ms`. */
export function bucketStart(ms: number): number {
  return Math.floor(ms / BUCKET_MS) * BUCKET_MS;
}

/** The start of the newest bucket a cycle at `nowMs` may evaluate (it ended at least `SETTLE_MS` ago). */
export function newestSettledBucket(nowMs: number): number {
  return bucketStart(nowMs - SETTLE_MS) - BUCKET_MS;
}

/**
 * The start times of the last `count` settled buckets at `nowMs`, oldest first. The result is a pure function of
 * the clock: the same instant always gives the same buckets.
 */
export function settledBuckets(nowMs: number, count: number): number[] {
  if (!Number.isInteger(count) || count < 1) {
    throw new RangeError('count must be a positive whole number');
  }
  const newest = newestSettledBucket(nowMs);
  const starts: number[] = [];
  for (let i = count - 1; i >= 0; i -= 1) starts.push(newest - i * BUCKET_MS);
  return starts;
}

/** Number of buckets a rule window covers: 0 seconds ("immediately") still looks at the latest bucket. */
export function windowBuckets(windowSeconds: number): number {
  return Math.max(1, Math.ceil((windowSeconds * 1000) / BUCKET_MS));
}
