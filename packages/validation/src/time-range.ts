// The shared time-range model of history queries and its bucket rule (story E3-5, docs/api/contracts.md 2.7).
// Browser-safe. Query parameters are `range` (a preset) or `from` and `to` (UTC), never both.
import {
  CHART_RANGES,
  CHART_RANGE_SECONDS,
  MAX_CHART_POINTS,
  MAX_WINDOW_AGE_SECONDS,
  MAX_WINDOW_SECONDS,
  RAW_BUCKET_SECONDS,
  RAW_MAX_WINDOW_SECONDS,
  ROLLUP_BUCKET_SECONDS,
} from '@smd/shared-types';
import type { ChartRange, TimeRangeErrorCode } from '@smd/shared-types';
import { z } from 'zod';
import { parseUtcTimestamp, utcTimestampSchema } from './timestamp.js';

export type TimeRangeQuery = {
  range?: ChartRange | undefined;
  from?: z.infer<typeof utcTimestampSchema> | undefined;
  to?: z.infer<typeof utcTimestampSchema> | undefined;
};

export interface ResolvedTimeRange {
  readonly from: Date;
  readonly to: Date;
  /** Bucket size in seconds: always at least 5, so a raw 2-second sample is never returned. */
  readonly bucketSeconds: number;
  /** Windows up to 24 hours are downsampled from raw samples, longer ones come from hourly rollups. */
  readonly source: 'raw' | 'rollup';
  readonly preset: ChartRange | null;
}

/** Smallest allowed bucket that keeps the window within the point limit (docs/api/contracts.md 2.7). */
export function chooseBucketSeconds(windowSeconds: number): number {
  const candidates =
    windowSeconds > RAW_MAX_WINDOW_SECONDS
      ? ROLLUP_BUCKET_SECONDS
      : RAW_BUCKET_SECONDS;
  for (const bucket of candidates) {
    if (Math.ceil(windowSeconds / bucket) <= MAX_CHART_POINTS) return bucket;
  }
  return candidates[candidates.length - 1] as number;
}

/**
 * The query schema. `now` is injected so tests (and the API) control the clock. An invalid combination fails
 * with `params.code` set to `time_range_invalid` or `window_too_large`.
 */
export function createTimeRangeQuerySchema(now: () => Date = () => new Date()) {
  return z
    .strictObject({
      range: z.enum(CHART_RANGES).optional(),
      from: utcTimestampSchema.optional(),
      to: utcTimestampSchema.optional(),
    })
    .superRefine((query, ctx) => {
      const fail = (
        code: TimeRangeErrorCode,
        path: string[],
        message: string,
      ): void => {
        ctx.addIssue({ code: 'custom', path, message, params: { code } });
      };

      if (query.range !== undefined) {
        if (query.from !== undefined || query.to !== undefined) {
          fail(
            'time_range_invalid',
            ['range'],
            'Use either range or from and to, not both.',
          );
        }
        return;
      }
      if (query.from === undefined || query.to === undefined) {
        fail(
          'time_range_invalid',
          query.from === undefined ? ['from'] : ['to'],
          'Provide range, or both from and to.',
        );
        return;
      }

      const from = parseUtcTimestamp(query.from);
      const to = parseUtcTimestamp(query.to);
      if (from === null || to === null) return;
      if (from.getTime() >= to.getTime()) {
        fail('time_range_invalid', ['from'], 'from must be before to.');
      } else if (to.getTime() - from.getTime() > MAX_WINDOW_SECONDS * 1000) {
        fail('window_too_large', ['to'], 'The window is longer than 30 days.');
      } else if (
        from.getTime() <
        now().getTime() - MAX_WINDOW_AGE_SECONDS * 1000
      ) {
        fail('window_too_large', ['from'], 'from is more than 30 days ago.');
      }
    });
}

/** The schema with the real clock. */
export const timeRangeQuerySchema = createTimeRangeQuerySchema();

/** Turns a validated query into the window, the bucket size and where the data comes from. */
export function resolveTimeRange(
  query: TimeRangeQuery,
  now: Date = new Date(),
): ResolvedTimeRange {
  let from: Date;
  let to: Date;
  let preset: ChartRange | null = null;
  if (query.range !== undefined) {
    preset = query.range;
    to = now;
    from = new Date(now.getTime() - CHART_RANGE_SECONDS[query.range] * 1000);
  } else {
    const parsedFrom = parseUtcTimestamp(query.from);
    const parsedTo = parseUtcTimestamp(query.to);
    if (parsedFrom === null || parsedTo === null) {
      throw new TypeError('resolveTimeRange needs a validated query');
    }
    from = parsedFrom;
    to = parsedTo;
  }
  const windowSeconds = (to.getTime() - from.getTime()) / 1000;
  return {
    from,
    to,
    bucketSeconds: chooseBucketSeconds(windowSeconds),
    source: windowSeconds > RAW_MAX_WINDOW_SECONDS ? 'rollup' : 'raw',
    preset,
  };
}
