import { describe, expect, it } from 'vitest';
import { BACKOFF_CAP_MS, Backoff, backoffCeilingMs } from './backoff.js';

describe('the exponential ceiling (AC1)', () => {
  it('doubles from one second and stops at five minutes', () => {
    const delays = Array.from({ length: 12 }, (_, index) =>
      backoffCeilingMs(index + 1),
    );
    expect(delays).toEqual([
      1000, 2000, 4000, 8000, 16_000, 32_000, 64_000, 128_000, 256_000, 300_000,
      300_000, 300_000,
    ]);
    expect(BACKOFF_CAP_MS).toBe(300_000);
  });

  it('never overflows for a very long outage', () => {
    expect(backoffCeilingMs(10_000)).toBe(300_000);
    expect(backoffCeilingMs(Number.MAX_SAFE_INTEGER)).toBe(300_000);
  });

  it('rejects a count that is not a positive integer', () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() => backoffCeilingMs(bad)).toThrow(RangeError);
    }
  });
});

describe('jitter (AC1)', () => {
  it('stays between 50% and 100% of the ceiling', () => {
    const low = new Backoff({ random: () => 0 });
    const high = new Backoff({ random: () => 0.999999 });
    for (let failure = 1; failure <= 12; failure += 1) {
      const ceiling = backoffCeilingMs(failure);
      expect(low.next()).toBe(Math.round(ceiling * 0.5));
      expect(high.next()).toBeLessThanOrEqual(ceiling);
      expect(high.next.bind(high)).toBeTypeOf('function');
    }
  });

  it('spreads agents: different random draws give different delays', () => {
    const delays = new Set<number>();
    for (let agent = 0; agent < 50; agent += 1) {
      const backoff = new Backoff({ random: () => agent / 50 });
      backoff.next();
      backoff.next();
      delays.add(backoff.next());
    }
    expect(delays.size).toBeGreaterThan(40);
  });

  it('with the real random source never leaves its bounds', () => {
    for (let run = 0; run < 200; run += 1) {
      const backoff = new Backoff();
      for (let failure = 1; failure <= 14; failure += 1) {
        const delay = backoff.next();
        const ceiling = backoffCeilingMs(failure);
        expect(delay).toBeGreaterThanOrEqual(Math.round(ceiling * 0.5));
        expect(delay).toBeLessThanOrEqual(ceiling);
      }
    }
  });
});

describe('reset and Retry-After (AC1)', () => {
  it('starts again from the base delay after a success', () => {
    const backoff = new Backoff({ random: () => 0.999999 });
    backoff.next();
    backoff.next();
    backoff.next();
    expect(backoff.failures).toBe(3);
    backoff.reset();
    expect(backoff.failures).toBe(0);
    expect(backoff.next()).toBeLessThanOrEqual(1000);
  });

  it('is never shorter than Retry-After, and Retry-After never makes it shorter', () => {
    const backoff = new Backoff({ random: () => 0 });
    expect(backoff.next(42_000)).toBe(42_000);
    const later = new Backoff({ random: () => 0.999999 });
    expect(later.next(10)).toBeGreaterThan(900);
  });

  it('may exceed the five-minute cap when the server asks for it', () => {
    expect(new Backoff().next(20 * 60_000)).toBe(20 * 60_000);
  });
});
