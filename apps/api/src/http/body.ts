// JSON request bodies (E7-2): a size limit that is enforced while reading, a content-type check, and a clear
// answer for every malformed case. Use it AFTER authentication on agent routes, so an unauthenticated caller can
// never make the API read or parse a large body (docs/api/backend-design.md section 5).
import {
  MAX_INVENTORY_BODY_BYTES,
  MAX_REQUEST_BODY_BYTES,
} from '@smd/shared-types';
import express from 'express';
import type { RequestHandler } from 'express';
import { ApiError } from './errors.js';

export const DEFAULT_BODY_LIMIT_BYTES = MAX_REQUEST_BODY_BYTES;
export const INVENTORY_BODY_LIMIT_BYTES = MAX_INVENTORY_BODY_BYTES;

const JSON_TYPE = /^application\/json\s*(;|$)/i;

/**
 * Reads a JSON object body of at most `limitBytes`. `415` when the content type is not `application/json`,
 * `413` when the body is larger, `400 invalid_json` when it is not JSON or not an object.
 */
export function jsonBody(
  limitBytes = DEFAULT_BODY_LIMIT_BYTES,
): RequestHandler[] {
  const parse = express.json({
    limit: limitBytes,
    type: () => true,
    strict: true,
    // Called only when there are bytes to verify: a body that never reaches here was empty.
    verify: (req, _res, buffer) => {
      if (buffer.length > 0) (req as { bodyRead?: boolean }).bodyRead = true;
    },
  });
  const requireJson: RequestHandler = (req, _res, next) => {
    const type = req.header('content-type');
    if (type === undefined || !JSON_TYPE.test(type)) {
      next(new ApiError('unsupported_media_type'));
      return;
    }
    next();
  };
  const requireObject: RequestHandler = (req, _res, next) => {
    const body: unknown = req.body;
    const hadBody = (req as { bodyRead?: boolean }).bodyRead === true;
    if (
      !hadBody ||
      typeof body !== 'object' ||
      body === null ||
      Array.isArray(body)
    ) {
      next(new ApiError('invalid_json'));
      return;
    }
    next();
  };
  return [requireJson, parse, requireObject];
}
