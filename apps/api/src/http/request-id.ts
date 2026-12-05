// The request id (E7-2): one per request, sent back in `X-Request-Id`, present in every log line and every
// error body (docs/api/contracts.md 2.4). A caller's own id is only accepted if it is short and made of safe
// characters, so a caller cannot inject new log lines or forge structure through it.
import { randomUUID } from 'node:crypto';
import { REQUEST_ID_HEADER } from '@smd/api-contracts';
import type { RequestHandler } from 'express';

const ACCEPTED = /^[A-Za-z0-9._-]{8,64}$/;

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Set by `requestId()` on every request. */
      id: string;
    }
  }
}

export function requestId(): RequestHandler {
  return (req, res, next) => {
    const supplied = req.header(REQUEST_ID_HEADER);
    req.id =
      supplied !== undefined && ACCEPTED.test(supplied)
        ? supplied
        : randomUUID();
    res.setHeader(REQUEST_ID_HEADER, req.id);
    next();
  };
}
