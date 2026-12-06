import { describe, expect, it } from 'vitest';
import { averageBuckets, carryBuckets, decide, maxCarryMs } from './series.js';

const starts = [0, 15_000, 30_000];

describe('averageBuckets', () => {
  it('averages the samples inside each bucket', () => {
    const out = averageBuckets(
      [
        { at: 1000, value: 10 },
        { at: 2000, value: 20 },
        { at: 16_000, value: 50 },
      ],
      starts,
    );
    expect(out).toEqual([15, 50, null]);
  });
  it('treats an empty bucket as missing, never 0', () => {
    expect(averageBuckets([], starts)).toEqual([null, null, null]);
  });
  it('puts a sample on the boundary into the later bucket', () => {
    expect(averageBuckets([{ at: 15_000, value: 7 }], starts)).toEqual([
      null,
      7,
      null,
    ]);
  });
});

describe('carryBuckets', () => {
  it('carries the latest sample no older than the limit', () => {
    const out = carryBuckets([{ at: 5000, value: 40 }], starts, 40_000);
    expect(out).toEqual([40, 40, 40]);
  });
  it('is missing when the latest sample is too old', () => {
    const out = carryBuckets([{ at: 5000, value: 40 }], starts, 15_000);
    expect(out).toEqual([40, null, null]);
  });
  it('ignores samples after the bucket end and accepts unordered input', () => {
    const out = carryBuckets(
      [
        { at: 20_000, value: 2 },
        { at: 1000, value: 1 },
      ],
      starts,
      60_000,
    );
    expect(out).toEqual([1, 2, 2]);
  });
  it('has a limit of 1.5 times the interval, at least one bucket', () => {
    expect(maxCarryMs(5)).toBe(15_000);
    expect(maxCarryMs(30)).toBe(45_000);
  });
});

describe('decide', () => {
  const t = { warning: 85, critical: 95 };
  it('breaches at critical only when every bucket of the window reaches it', () => {
    expect(decide([96, 97, 95], t, 3, 5)).toEqual({
      kind: 'breach',
      severity: 'critical',
    });
  });
  it('breaches at warning when the lowest bucket is between the levels', () => {
    expect(decide([99, 90, 96], t, 3, 5)).toEqual({
      kind: 'breach',
      severity: 'warning',
    });
  });
  it('does not breach when one bucket of the window is below', () => {
    expect(decide([99, 80, 99], t, 3, 5).kind).not.toBe('breach');
  });
  it('holds when a bucket of the window is missing', () => {
    expect(decide([99, null, 99], t, 3, 5)).toEqual({ kind: 'hold' });
  });
  it('holds when the series is shorter than the window', () => {
    expect(decide([99, 99], t, 3, 5)).toEqual({ kind: 'hold' });
  });
  it('clears after clearPoints buckets below the lowest threshold', () => {
    expect(decide([90, 10, 20, 30, 40, 50], t, 3, 5)).toEqual({
      kind: 'clear',
    });
  });
  it('does not clear when a clear bucket is missing', () => {
    expect(decide([10, 20, null, 30, 40], t, 3, 5)).toEqual({ kind: 'hold' });
  });
  it('treats a value equal to the threshold as a breach, not a clear', () => {
    expect(decide([85], { warning: 85, critical: null }, 1, 1)).toEqual({
      kind: 'breach',
      severity: 'warning',
    });
  });
  it('works with a warning-only rule such as the GPU rule', () => {
    expect(decide([99, 99], { warning: 90, critical: null }, 2, 5)).toEqual({
      kind: 'breach',
      severity: 'warning',
    });
  });
  it('works with a critical-only rule such as the offline rule', () => {
    expect(decide([50], { warning: null, critical: 45 }, 1, 1)).toEqual({
      kind: 'breach',
      severity: 'critical',
    });
  });
});
