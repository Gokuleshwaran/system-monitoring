// Turning samples into one value per bucket, and a series of buckets into a decision (E9-4, decision V).
// Pure functions. A bucket without data is `null` ("missing"), never 0: missing data holds the state.
import { BUCKET_MS } from './buckets.js';

export interface Sample {
  /** Sample time, epoch milliseconds (UTC). */
  readonly at: number;
  readonly value: number;
}

export type BucketValue = number | null;

/**
 * Fast sources (CPU, RAM): the bucket value is the average of the samples inside the bucket; an empty bucket is
 * missing.
 */
export function averageBuckets(
  samples: readonly Sample[],
  starts: readonly number[],
): BucketValue[] {
  return starts.map((start) => {
    let sum = 0;
    let count = 0;
    for (const sample of samples) {
      if (sample.at >= start && sample.at < start + BUCKET_MS) {
        sum += sample.value;
        count += 1;
      }
    }
    return count === 0 ? null : sum / count;
  });
}

/** How old a carried sample may be: 1.5 times the configured interval, at least one bucket. */
export function maxCarryMs(intervalSeconds: number): number {
  return Math.max(BUCKET_MS, intervalSeconds * 1500);
}

/**
 * Slower sources (GPU, per-device detail): a bucket takes the latest sample at or before its end that is no older
 * than `maxAgeMs`; otherwise it is missing.
 */
export function carryBuckets(
  samples: readonly Sample[],
  starts: readonly number[],
  maxAgeMs: number,
): BucketValue[] {
  const ordered = [...samples].sort((a, b) => a.at - b.at);
  return starts.map((start) => {
    const end = start + BUCKET_MS;
    let latest: Sample | undefined;
    for (const sample of ordered) {
      if (sample.at >= end) break;
      latest = sample;
    }
    return latest !== undefined && end - latest.at <= maxAgeMs
      ? latest.value
      : null;
  });
}

export interface Thresholds {
  readonly warning: number | null;
  readonly critical: number | null;
}

export type Decision =
  | { readonly kind: 'breach'; readonly severity: 'warning' | 'critical' }
  | { readonly kind: 'clear' }
  | { readonly kind: 'hold' };

/**
 * What a series says about one (machine, rule, subject), the newest bucket last.
 *  - breach: every bucket of the window is present and at or above a threshold; the severity is the highest level
 *    that every bucket of the window reaches ("sustained").
 *  - clear:  each of the last `clearPoints` buckets is present and below the lowest threshold.
 *  - hold:   anything else, including missing buckets: the state is neither opened nor cleared by absent data.
 */
export function decide(
  values: readonly BucketValue[],
  thresholds: Thresholds,
  windowBucketCount: number,
  clearPoints: number,
): Decision {
  const window = values.slice(-windowBucketCount);
  if (
    window.length === windowBucketCount &&
    window.every((v): v is number => v !== null)
  ) {
    const lowest = Math.min(...window);
    if (thresholds.critical !== null && lowest >= thresholds.critical) {
      return { kind: 'breach', severity: 'critical' };
    }
    if (thresholds.warning !== null && lowest >= thresholds.warning) {
      return { kind: 'breach', severity: 'warning' };
    }
  }
  const floor = thresholds.warning ?? thresholds.critical;
  if (floor !== null && values.length >= clearPoints) {
    const tail = values.slice(-clearPoints);
    if (tail.every((v): v is number => v !== null && v < floor)) {
      return { kind: 'clear' };
    }
  }
  return { kind: 'hold' };
}
