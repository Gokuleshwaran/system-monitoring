// The central error path of the API (E7-2): every failure leaves as RFC 9457 `application/problem+json` built
// from the shared catalog (E3-4), with the request id in the header and the body. Nothing internal reaches a
// client: an unexpected error is a fixed `internal_error`, logged with its (redacted) message and the request id.
import {
  createProblem,
  problemResponse,
  validationProblem,
} from '@smd/api-contracts';
import type { FieldError } from '@smd/api-contracts';
import type { ErrorCode } from '@smd/shared-types';
import type {
  ErrorRequestHandler,
  Request,
  RequestHandler,
  Response,
} from 'express';
import { ZodError } from 'zod';
import { RequestValidationError } from './validate.js';
import {
  DatabaseError,
  DatabaseUnavailableError,
  QueryTimeoutError,
} from '../db/errors.js';
import type { Logger } from '../logging/logger.js';

export interface ApiErrorOptions {
  /** Used unless the code has a fixed detail (the shared builder decides). */
  readonly detail?: string;
  readonly errors?: readonly FieldError[];
  readonly retryAfterSeconds?: number;
  /** Extra response headers, for example `WWW-Authenticate` on a 401. */
  readonly headers?: Readonly<Record<string, string>>;
}

/** A failure the caller should see, with its catalog code. Throw it from a handler or a guard. */
export class ApiError extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly options: ApiErrorOptions = {},
  ) {
    super(code);
    this.name = 'ApiError';
  }
}

export function instanceOf(req: Request): string {
  const url = req.originalUrl;
  const query = url.indexOf('?');
  return query === -1 ? url : url.slice(0, query);
}

export function sendApiError(
  req: Request,
  res: Response,
  code: ErrorCode,
  options: ApiErrorOptions = {},
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  const problem = createProblem({
    code,
    requestId: req.id,
    instance: instanceOf(req),
    ...(options.detail === undefined ? {} : { detail: options.detail }),
    ...(options.errors === undefined ? {} : { errors: options.errors }),
    ...(options.retryAfterSeconds === undefined
      ? {}
      : { retryAfterSeconds: options.retryAfterSeconds }),
  });
  sendProblem(res, problem, extraHeaders);
}

function sendProblem(
  res: Response,
  problem: ReturnType<typeof createProblem>,
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  const response = problemResponse(problem);
  res.status(response.status);
  for (const [name, value] of Object.entries({
    ...response.headers,
    ...extraHeaders,
  })) {
    res.setHeader(name, value);
  }
  res.send(JSON.stringify(response.body));
}

/** Errors thrown by `express.json()` (body-parser), identified by their `type`. */
function bodyParserCode(error: unknown): ErrorCode | null {
  const type = (error as { type?: unknown } | null)?.type;
  switch (type) {
    case 'entity.too.large':
      return 'payload_too_large';
    case 'entity.parse.failed':
    case 'entity.verify.failed':
    case 'request.aborted':
    case 'request.size.invalid':
      return 'invalid_json';
    case 'encoding.unsupported':
    case 'charset.unsupported':
      return 'unsupported_media_type';
    default:
      return null;
  }
}

/** 404 for a path no route claims (the registry answers 405 itself when the path exists with other methods). */
export function notFound(): RequestHandler {
  return (req, res) => {
    sendApiError(req, res, 'route_not_found');
  };
}

export function errorHandler(logger: Logger): ErrorRequestHandler {
  return (error: unknown, req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    if (error instanceof ApiError) {
      sendApiError(req, res, error.code, error.options, error.options.headers);
      return;
    }
    if (error instanceof RequestValidationError) {
      sendProblem(
        res,
        validationProblem(error.issues, {
          requestId: req.id,
          instance: instanceOf(req),
        }),
      );
      return;
    }
    if (error instanceof ZodError) {
      // Not the caller's fault: something the server built (a response, a database row) broke its own contract.
      logger.error(
        {
          request_id: req.id,
          route: instanceOf(req),
          fields: error.issues.slice(0, 5).map((issue) => issue.path.join('.')),
        },
        'Server data failed its schema',
      );
      sendApiError(req, res, 'internal_error');
      return;
    }
    // The database could not be reached or timed out: nothing was committed, so the caller may try again.
    if (
      error instanceof DatabaseUnavailableError ||
      error instanceof QueryTimeoutError
    ) {
      logger.error(
        { request_id: req.id, route: instanceOf(req), error },
        'Database unavailable',
      );
      sendApiError(req, res, 'storage_unavailable', { retryAfterSeconds: 5 });
      return;
    }
    if (error instanceof DatabaseError) {
      logger.error(
        { request_id: req.id, route: instanceOf(req), error, code: error.code },
        'Database error',
      );
      sendApiError(req, res, 'internal_error');
      return;
    }
    const code = bodyParserCode(error);
    if (code !== null) {
      sendApiError(req, res, code);
      return;
    }
    logger.error(
      { request_id: req.id, route: instanceOf(req), error },
      'Unhandled error',
    );
    sendApiError(req, res, 'internal_error');
  };
}
