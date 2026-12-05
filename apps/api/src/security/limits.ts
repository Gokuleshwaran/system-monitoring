// The abuse limits of release 1 (docs/security/enrollment-credentials-design.md section 6). A normal agent at the
// default intervals sends about 0.5 requests a second and at most 4 a second while draining a backlog, so the
// per-agent limit (5 a second sustained, burst 40) never throttles it. Everything else only bounds attackers.
import { WindowLimiter, TokenBucket } from './rate-limit.js';
import type { Clock } from './rate-limit.js';

export const RATE_LIMITS = {
  agentRequests: { ratePerSecond: 5, burst: 40 },
  enrollmentPerSource: [
    { limit: 10, windowMs: 60_000 },
    { limit: 100, windowMs: 3_600_000 },
  ],
  /** Failed attempts on one token, then the token is refused for the same time. */
  enrollmentPerToken: { limit: 5, windowMs: 600_000, blockMs: 600_000 },
  /** Authentication failures per (source address, agent id): then 429 for 30 seconds. */
  authFailuresPerPair: { limit: 10, windowMs: 60_000, blockMs: 30_000 },
  /** Authentication failures per source address. */
  authFailuresPerSource: { limit: 30, windowMs: 60_000, blockMs: 30_000 },
} as const;

export interface RateLimits {
  readonly enrollmentSource: readonly WindowLimiter[];
  readonly enrollmentToken: WindowLimiter;
  readonly authFailuresPair: WindowLimiter;
  readonly authFailuresSource: WindowLimiter;
  readonly agentRequests: TokenBucket;
}

export function createRateLimits(options: { now?: Clock } = {}): RateLimits {
  const now = options.now === undefined ? {} : { now: options.now };
  return {
    enrollmentSource: RATE_LIMITS.enrollmentPerSource.map(
      (spec) => new WindowLimiter({ ...spec, ...now }),
    ),
    enrollmentToken: new WindowLimiter({
      ...RATE_LIMITS.enrollmentPerToken,
      ...now,
    }),
    authFailuresPair: new WindowLimiter({
      ...RATE_LIMITS.authFailuresPerPair,
      ...now,
    }),
    authFailuresSource: new WindowLimiter({
      ...RATE_LIMITS.authFailuresPerSource,
      ...now,
    }),
    agentRequests: new TokenBucket({ ...RATE_LIMITS.agentRequests, ...now }),
  };
}
