import { describe, expect, it } from 'vitest';
import { createRateLimits, RATE_LIMITS } from './limits.js';
import { TokenBucket, WindowLimiter } from './rate-limit.js';

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe('WindowLimiter', () => {
  it('allows the limit, refuses beyond it, and tells how long to wait', () => {
    const c = clock();
    const limiter = new WindowLimiter({
      limit: 3,
      windowMs: 60_000,
      now: c.now,
    });
    expect([1, 2, 3].map(() => limiter.hit('k').exceeded)).toEqual([
      false,
      false,
      false,
    ]);
    const fourth = limiter.hit('k');
    expect(fourth.exceeded).toBe(true);
    expect(fourth.retryAfterSeconds).toBe(60);
    c.advance(45_000);
    expect(limiter.hit('k').retryAfterSeconds).toBe(15);
    c.advance(15_000);
    expect(limiter.hit('k').exceeded).toBe(false);
  });

  it('keeps keys apart', () => {
    const limiter = new WindowLimiter({
      limit: 1,
      windowMs: 1000,
      now: clock().now,
    });
    limiter.hit('a');
    expect(limiter.hit('a').exceeded).toBe(true);
    expect(limiter.hit('b').exceeded).toBe(false);
  });

  it('blocks a key for the block period once the limit is reached', () => {
    const c = clock();
    const limiter = new WindowLimiter({
      limit: 2,
      windowMs: 10_000,
      blockMs: 30_000,
      now: c.now,
    });
    limiter.hit('k');
    expect(limiter.blocked('k')).toBe(0);
    limiter.hit('k');
    expect(limiter.blocked('k')).toBe(30);
    c.advance(29_000);
    expect(limiter.blocked('k')).toBe(1);
    c.advance(1_000);
    expect(limiter.blocked('k')).toBe(0);
    expect(limiter.hit('k').exceeded).toBe(false);
  });

  it('forgets a key on reset', () => {
    const limiter = new WindowLimiter({
      limit: 1,
      windowMs: 60_000,
      blockMs: 60_000,
      now: clock().now,
    });
    limiter.hit('k');
    expect(limiter.blocked('k')).toBeGreaterThan(0);
    limiter.reset('k');
    expect(limiter.blocked('k')).toBe(0);
  });

  it('stays bounded under a flood of distinct keys', () => {
    const limiter = new WindowLimiter({
      limit: 5,
      windowMs: 60_000,
      maxKeys: 100,
      now: clock().now,
    });
    for (let i = 0; i < 10_000; i += 1) limiter.hit(`k${i}`);
    expect(limiter.size).toBeLessThanOrEqual(100);
  });
});

describe('TokenBucket', () => {
  it('allows a burst, then the sustained rate', () => {
    const c = clock();
    const bucket = new TokenBucket({ ratePerSecond: 5, burst: 40, now: c.now });
    const first = Array.from({ length: 40 }, () => bucket.take('a').allowed);
    expect(first.every(Boolean)).toBe(true);
    const refused = bucket.take('a');
    expect(refused.allowed).toBe(false);
    expect(refused.retryAfterSeconds).toBe(1);
    c.advance(1000);
    expect(
      Array.from({ length: 5 }, () => bucket.take('a').allowed).every(Boolean),
    ).toBe(true);
    expect(bucket.take('a').allowed).toBe(false);
  });

  it('keeps keys apart and stays bounded', () => {
    const bucket = new TokenBucket({
      ratePerSecond: 1,
      burst: 1,
      maxKeys: 50,
      now: clock().now,
    });
    expect(bucket.take('a').allowed).toBe(true);
    expect(bucket.take('a').allowed).toBe(false);
    expect(bucket.take('b').allowed).toBe(true);
    for (let i = 0; i < 5_000; i += 1) bucket.take(`k${i}`);
    expect(bucket.size).toBeLessThanOrEqual(50);
  });
});

describe('release 1 limits', () => {
  it('never throttle an agent at the default intervals or while draining', () => {
    // About 0.5 requests a second normally, at most 4 a second while draining a backlog (design section 6).
    const c = clock();
    const { agentRequests } = createRateLimits({ now: c.now });
    for (let second = 0; second < 600; second += 1) {
      for (let i = 0; i < 4; i += 1) {
        expect(agentRequests.take('agent').allowed, `second ${second}`).toBe(
          true,
        );
      }
      c.advance(1000);
    }
  });

  it('throttle a flood from one agent', () => {
    const { agentRequests } = createRateLimits({ now: clock().now });
    const results = Array.from(
      { length: 100 },
      () => agentRequests.take('agent').allowed,
    );
    expect(results.filter(Boolean)).toHaveLength(
      RATE_LIMITS.agentRequests.burst,
    );
  });

  it('bound enrollment per source address to 10 a minute and 100 an hour', () => {
    const c = clock();
    const { enrollmentSource } = createRateLimits({ now: c.now });
    const exceeded = () =>
      enrollmentSource.map((l) => l.hit('203.0.113.1').exceeded).some(Boolean);
    for (let i = 0; i < 10; i += 1)
      expect(exceeded(), `request ${i + 1}`).toBe(false);
    expect(exceeded()).toBe(true);
    // A minute later the per-minute window is open again, but the hour budget keeps counting.
    let allowedInHour = 10;
    for (let minute = 0; minute < 70; minute += 1) {
      c.advance(61_000);
      for (let i = 0; i < 10; i += 1) {
        if (!exceeded()) allowedInHour += 1;
      }
    }
    expect(allowedInHour).toBeLessThan(10 + 70 * 10);
  });

  it('refuse a token for 10 minutes after 5 failed attempts', () => {
    const c = clock();
    const { enrollmentToken } = createRateLimits({ now: c.now });
    for (let i = 0; i < 5; i += 1) {
      expect(enrollmentToken.blocked('h')).toBe(0);
      enrollmentToken.hit('h');
    }
    expect(enrollmentToken.blocked('h')).toBe(600);
    c.advance(600_000);
    expect(enrollmentToken.blocked('h')).toBe(0);
  });

  it('throttle authentication failures per pair and per source, so a known agent id cannot lock the real agent out from elsewhere', () => {
    const { authFailuresPair, authFailuresSource } = createRateLimits({
      now: clock().now,
    });
    for (let i = 0; i < 10; i += 1) authFailuresPair.hit('203.0.113.7|agent-a');
    expect(authFailuresPair.blocked('203.0.113.7|agent-a')).toBe(30);
    // The real agent, from its own address, is not affected by the attacker's failures.
    expect(authFailuresPair.blocked('10.0.0.5|agent-a')).toBe(0);
    for (let i = 0; i < 30; i += 1) authFailuresSource.hit('203.0.113.7');
    expect(authFailuresSource.blocked('203.0.113.7')).toBe(30);
    expect(authFailuresSource.blocked('10.0.0.5')).toBe(0);
  });
});
