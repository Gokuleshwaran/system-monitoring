// The Express application (E7-2): request id, security headers, request logging, the contract-declared routes
// behind their guards, a problem+json 404 and the central error handler. Built from injected parts, so a test can
// run the real app with fakes and the server file only has to listen.
import express from 'express';
import type { Express, RequestHandler } from 'express';
import { corsFor } from './http/cors.js';
import { errorHandler, notFound, sendApiError } from './http/errors.js';
import { requestId } from './http/request-id.js';
import { RouteRegistry } from './http/routes.js';
import type { Guards, RouteDefinition, RouteInfo } from './http/routes.js';
import type { Logger } from './logging/logger.js';

export interface AppDeps {
  readonly logger: Logger;
  /** Exact browser origins allowed to call the dashboard routes (`WEB_ORIGINS`). */
  readonly webOrigins: readonly string[];
  readonly routes: readonly RouteDefinition[];
  /** Guard implementations; `public` is always available. Mounting fails when a route needs one that is missing. */
  readonly guards?: Guards;
  /** Refuse plain HTTP (`426 https_required`), except the health probes. Default false; `index.ts` sets it from env. */
  readonly requireHttps?: boolean;
  /** Proxies whose `X-Forwarded-Proto` and `X-Forwarded-For` are believed. Empty trusts none (the default). */
  readonly trustedProxies?: readonly string[];
}

export interface BuiltApp {
  readonly app: Express;
  /** Every route that is served and the guard in front of it. */
  readonly routes: readonly RouteInfo[];
}

const publicGuard: RequestHandler = (_req, _res, next) => {
  next();
};

// Headers of an API that only ever answers JSON: nothing may be sniffed, framed, cached, or used as a referrer.
const securityHeaders: RequestHandler = (req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; frame-ancestors 'none'",
  );
  // HSTS is only meaningful (and only sent) on a secure connection.
  if (req.secure) {
    res.setHeader(
      'Strict-Transport-Security',
      'max-age=31536000; includeSubDomains',
    );
  }
  next();
};

/** The health probes of a load balancer or orchestrator are plain HTTP inside the network and carry no data. */
const HTTP_ALLOWED_PATHS = new Set(['/api/v1/health', '/api/v1/ready']);

function httpsOnly(): RequestHandler {
  return (req, res, next) => {
    if (req.secure || HTTP_ALLOWED_PATHS.has(req.path)) {
      next();
      return;
    }
    // Nothing was read or processed: the request, a credential in it included, was already exposed.
    sendApiError(req, res, 'https_required');
  };
}

function requestLogger(logger: Logger): RequestHandler {
  return (req, res, next) => {
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
      const fields = {
        request_id: req.id,
        method: req.method,
        // The route pattern, never the raw path or the query: a scanner's URL is not ours to log.
        route:
          typeof req.route?.path === 'string' ? req.route.path : 'unmatched',
        status: res.statusCode,
        duration_ms: Math.round(durationMs * 10) / 10,
      };
      if (res.statusCode >= 500) logger.error(fields, 'Request completed');
      else logger.info(fields, 'Request completed');
    });
    next();
  };
}

export function createApp(deps: AppDeps): BuiltApp {
  const app = express();
  app.disable('x-powered-by');
  app.disable('etag');
  // Only the listed proxies are believed about the protocol and the client address. With none listed, `req.secure`
  // is true only for a connection the server itself terminated with TLS, and `req.ip` is the socket's peer.
  app.set('trust proxy', [...(deps.trustedProxies ?? [])]);

  app.use(requestId());
  app.use(securityHeaders);
  app.use(requestLogger(deps.logger));
  if (deps.requireHttps === true) app.use(httpsOnly());

  const registry = new RouteRegistry();
  for (const route of deps.routes) registry.add(route);
  registry.mount(app, {
    guards: { public: publicGuard, ...deps.guards },
    cors: corsFor(deps.webOrigins),
  });

  app.use(notFound());
  app.use(errorHandler(deps.logger));
  return { app, routes: registry.list() };
}
