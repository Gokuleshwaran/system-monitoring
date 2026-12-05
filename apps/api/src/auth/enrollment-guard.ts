// The guard of A1 (E6-3). Enrollment has no credential to check: the one-time token in the body IS the
// authentication, and it is redeemed in one database transaction by the handler. The guard exists so that the route
// registry can say every route has an explicit guard, and it is the place where the pre-body checks of E6-10 (rate
// limits by source address) and E6-11 (HTTPS only) are attached; today it lets the request through.
import type { RequestHandler } from 'express';

export function enrollmentGuard(): RequestHandler {
  return (_req, _res, next) => {
    next();
  };
}
