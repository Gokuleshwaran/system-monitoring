import { describe, expect, it } from 'vitest';
import {
  BUCKET_MS,
  bucketStart,
  newestSettledBucket,
  settledBuckets,
  windowBuckets,
} from './buckets.js';

describe('buckets', () => {
  it('aligns to the epoch', () => {
    expect(bucketStart(0)).toBe(0);
    expect(bucketStart(14_999)).toBe(0);
    expect(bucketStart(15_000)).toBe(15_000);
    expect(bucketStart(1_700_000_007_123) % BUCKET_MS).toBe(0);
  });
  it('evaluates only buckets that ended at least 15 s ago', () => {
    // now = 100 s: the bucket [60,75) ended at 75 <= 85; [75,90) ends at 90 > 85.
    expect(newestSettledBucket(100_000)).toBe(60_000);
    // exactly on the boundary: now = 105 s, [75,90) ended at 90 = 105 - 15.
    expect(newestSettledBucket(105_000)).toBe(75_000);
  });
  it('lists the last N settled buckets, oldest first', () => {
    expect(settledBuckets(100_000, 3)).toEqual([30_000, 45_000, 60_000]);
  });
  it('is a pure function of the clock', () => {
    expect(settledBuckets(123_456_789, 20)).toEqual(
      settledBuckets(123_456_789, 20),
    );
  });
  it('refuses a count that is not a positive whole number', () => {
    expect(() => settledBuckets(0, 0)).toThrow(RangeError);
    expect(() => settledBuckets(0, 1.5)).toThrow(RangeError);
  });
  it('converts a window to buckets, at least one', () => {
    expect(windowBuckets(300)).toBe(20);
    expect(windowBuckets(0)).toBe(1);
    expect(windowBuckets(20)).toBe(2);
  });
});
