// The guard of A1 (E6-3, E6-10). Enrollment has no credential to check: the one-time token in the body IS the
// authentication, and it is redeemed in one database transaction by the handler. The guard is where the limits that
// must apply BEFORE the body is read are enforced: enrollment attempts per source address (10 a minute and 100 an
// hour). Attempts per token are limited in the handler, once the token is known. A refused request is a 429 with
// Retry-After, and is audited in aggregated form.
import type { RequestHandler } from 'express';
import { ApiError } from '../http/errors.js';
import type { RateLimits } from '../security/limits.js';
import type { SecurityAudit } from '../security/security-audit.js';

export function sourceOf(req: { ip?: string | undefined }): string {
  return req.ip ?? 'unknown';
}

export function enrollmentGuard(deps: {
  readonly limits: RateLimits;
  readonly audit: SecurityAudit;
}): RequestHandler {
  return (req, _res, next) => {
    const source = sourceOf(req);
    let wait = 0;
    for (const limiter of deps.limits.enrollmentSource) {
      const result = limiter.hit(source);
      if (result.exceeded) wait = Math.max(wait, result.retryAfterSeconds);
    }
    if (wait > 0) {
      deps.audit.note('enrollment.throttled', {
        sourceIp: source,
        requestId: req.id,
      });
      next(new ApiError('rate_limited', { retryAfterSeconds: wait }));
      return;
    }
    next();
  };
}
