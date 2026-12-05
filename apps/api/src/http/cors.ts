// CORS for the dashboard routes (E7-2): an exact-origin allowlist from `WEB_ORIGINS`, no wildcard, no credentials
// mode (the access token is a header, never a cookie). A request from any other origin gets no CORS headers, so
// the browser blocks it. Agent routes never use this: browsers have no business calling them.
import cors from 'cors';
import type { RequestHandler } from 'express';

const PREFLIGHT_MAX_AGE_SECONDS = 600;

export function corsFor(allowedOrigins: readonly string[]): RequestHandler {
  const allowed = new Set(allowedOrigins);
  return cors({
    origin: (origin, callback) => {
      callback(
        null,
        origin !== undefined && allowed.has(origin) ? origin : false,
      );
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH'],
    allowedHeaders: ['Authorization', 'Content-Type', 'X-Request-Id'],
    exposedHeaders: ['X-Request-Id', 'Retry-After'],
    credentials: false,
    maxAge: PREFLIGHT_MAX_AGE_SECONDS,
    optionsSuccessStatus: 204,
  });
}
