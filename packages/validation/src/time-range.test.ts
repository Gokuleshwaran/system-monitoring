import {
  CHART_RANGES,
  CHART_RANGE_SECONDS,
  MAX_CHART_POINTS,
} from '@smd/shared-types';
import { describe, expect, it } from 'vitest';
import {
  chooseBucketSeconds,
  createTimeRangeQuerySchema,
  formatUtcTimestamp,
  parseUtcTimestamp,
  resolveTimeRange,
  utcTimestampSchema,
} from './index.js';

const NOW = new Date('2026-12-03T12:00:00.000Z');
const schema = createTimeRangeQuerySchema(() => NOW);
const iso = (offsetSeconds: number): string =>
  formatUtcTimestamp(new Date(NOW.getTime() + offsetSeconds * 1000));
const codeOf = (input: unknown): string | undefined => {
  const result = schema.safeParse(input);
  if (result.success) return undefined;
  return (result.error.issues[0] as { params?: { code?: string } }).params
    ?.code;
};

describe('UTC timestamps (AC4)', () => {
  it('accepts RFC 3339 UTC with milliseconds and a Z', () => {
    expect(parseUtcTimestamp('2026-12-03T10:15:30.123Z')?.toISOString()).toBe(
      '2026-12-03T10:15:30.123Z',
    );
    expect(
      utcTimestampSchema.safeParse('2026-12-03T10:15:30.123Z').success,
    ).toBe(true);
  });

  it.each([
    '2026-12-03T10:15:30.123',
    '2026-12-03T10:15:30Z',
    '2026-12-03T10:15:30.1Z',
    '2026-12-03T10:15:30.123+00:00',
    '2026-12-03T10:15:30.123+05:30',
    '2026-12-03 10:15:30.123Z',
    '2026-12-03',
    '2026-02-30T10:15:30.123Z',
    '2026-13-01T10:15:30.123Z',
    '2026-12-03T25:00:00.000Z',
    '1796295330123',
    '',
  ])('rejects %j', (text) => {
    expect(parseUtcTimestamp(text)).toBeNull();
    expect(utcTimestampSchema.safeParse(text).success).toBe(false);
  });

  it('rejects values that are not strings', () => {
    for (const value of [null, undefined, 1796295330123, new Date()]) {
      expect(parseUtcTimestamp(value)).toBeNull();
    }
  });

  it('is rejected inside a time-range query too', () => {
    expect(
      schema.safeParse({ from: '2026-12-03T10:00:00.000', to: iso(0) }).success,
    ).toBe(false);
  });
});

describe('time-range query (AC3)', () => {
  it('accepts a preset, or an explicit from and to', () => {
    expect(schema.parse({ range: '24h' })).toEqual({ range: '24h' });
    expect(schema.safeParse({ from: iso(-3600), to: iso(0) }).success).toBe(
      true,
    );
  });

  it('rejects a preset that is not one of the six', () => {
    expect(schema.safeParse({ range: '2h' }).success).toBe(false);
    expect(schema.safeParse({ range: '90d' }).success).toBe(false);
  });

  it('rejects from equal to or later than to as time_range_invalid', () => {
    expect(codeOf({ from: iso(0), to: iso(-60) })).toBe('time_range_invalid');
    expect(codeOf({ from: iso(-60), to: iso(-60) })).toBe('time_range_invalid');
  });

  it('rejects a window longer than 30 days as window_too_large', () => {
    expect(codeOf({ from: iso(-31 * 86400), to: iso(0) })).toBe(
      'window_too_large',
    );
    expect(codeOf({ from: iso(-20 * 86400), to: iso(11 * 86400) })).toBe(
      'window_too_large',
    );
  });

  it('accepts a window of exactly 30 days', () => {
    expect(
      schema.safeParse({ from: iso(-30 * 86400), to: iso(0) }).success,
    ).toBe(true);
  });

  it('rejects a window that starts more than 30 days ago as window_too_large', () => {
    expect(codeOf({ from: iso(-40 * 86400), to: iso(-35 * 86400) })).toBe(
      'window_too_large',
    );
  });

  it('rejects mixing a preset with from or to, and a missing half', () => {
    expect(codeOf({ range: '1h', from: iso(-60), to: iso(0) })).toBe(
      'time_range_invalid',
    );
    expect(codeOf({})).toBe('time_range_invalid');
    expect(codeOf({ from: iso(-60) })).toBe('time_range_invalid');
    expect(codeOf({ to: iso(0) })).toBe('time_range_invalid');
  });

  it('rejects unknown parameters (strict)', () => {
    expect(schema.safeParse({ range: '1h', step: 5 }).success).toBe(false);
  });
});

describe('bucket rule (AC2)', () => {
  it('reproduces the approved range table for the presets', () => {
    const expected: Record<string, [number, 'raw' | 'rollup']> = {
      '15m': [5, 'raw'],
      '1h': [15, 'raw'],
      '6h': [60, 'raw'],
      '24h': [300, 'raw'],
      '7d': [3600, 'rollup'],
      '30d': [7200, 'rollup'],
    };
    for (const range of CHART_RANGES) {
      const resolved = resolveTimeRange({ range }, NOW);
      expect([resolved.bucketSeconds, resolved.source], range).toEqual(
        expected[range],
      );
      expect(resolved.preset).toBe(range);
      expect(resolved.to).toEqual(NOW);
      expect(resolved.from.getTime()).toBe(
        NOW.getTime() - CHART_RANGE_SECONDS[range] * 1000,
      );
    }
  });

  it('requires aggregated buckets for 30 days and never a 2-second raw sample', () => {
    const resolved = resolveTimeRange({ range: '30d' }, NOW);
    expect(resolved.bucketSeconds).toBeGreaterThanOrEqual(3600);
    expect(resolved.source).toBe('rollup');
  });

  it('keeps every window between one minute and 30 days within the point limit', () => {
    for (
      let seconds = 60;
      seconds <= 30 * 86400;
      seconds = Math.ceil(seconds * 1.07)
    ) {
      const bucket = chooseBucketSeconds(seconds);
      expect(bucket).toBeGreaterThanOrEqual(5);
      expect(Math.ceil(seconds / bucket)).toBeLessThanOrEqual(MAX_CHART_POINTS);
      if (seconds > 86400) expect(bucket).toBeGreaterThanOrEqual(3600);
    }
  });

  it('resolves an explicit window the same way', () => {
    const day = resolveTimeRange({
      from: iso(-86400) as never,
      to: iso(0) as never,
    });
    expect(day.bucketSeconds).toBe(300);
    expect(day.source).toBe('raw');
    const seventeenDays = resolveTimeRange({
      from: iso(-17 * 86400) as never,
      to: iso(0) as never,
    });
    expect(seventeenDays.bucketSeconds).toBe(7200);
    expect(seventeenDays.source).toBe('rollup');
    expect(seventeenDays.preset).toBeNull();
  });

  it('refuses a query that was not validated', () => {
    expect(() => resolveTimeRange({}, NOW)).toThrow(TypeError);
  });
});
