// Rate limits and an audit for tests. Most tests exercise one process that sends many requests from one address, so
// they use generous limits (the same classes as production, only with huge numbers) and a silent audit; the tests
// about throttling use `createRateLimits()` with the real defaults and a fake clock.
import type { RateLimits } from '../security/limits.js';
import { TokenBucket, WindowLimiter } from '../security/rate-limit.js';
import type { Clock } from '../security/rate-limit.js';
import type { SecurityAudit } from '../security/security-audit.js';

export const noSecurityAudit: SecurityAudit = {
  note: () => undefined,
  flush: () => Promise.resolve(),
};

const HUGE = 1_000_000_000;

export function generousLimits(): RateLimits {
  const window = () => new WindowLimiter({ limit: HUGE, windowMs: 60_000 });
  return {
    enrollmentSource: [window()],
    // Failed attempts on one token stay limited as in production: tests about one token rely on it being the real rule.
    enrollmentToken: new WindowLimiter({
      limit: 5,
      windowMs: 600_000,
      blockMs: 600_000,
    }),
    authFailuresPair: window(),
    authFailuresSource: window(),
    agentRequests: new TokenBucket({ ratePerSecond: HUGE, burst: HUGE }),
  };
}

export function testSecurity(options: { now?: Clock } = {}) {
  void options;
  return { limits: generousLimits(), audit: noSecurityAudit };
}
