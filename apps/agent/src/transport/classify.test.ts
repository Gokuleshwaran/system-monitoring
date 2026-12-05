// Response classification without a network: the rule that data is only dropped on a recognized,
// validation-class API error (E5-4). The same cases run end to end against a local HTTPS server in
// transport.test.ts.
import { PROBLEM_CONTENT_TYPE, createProblem } from '@smd/api-contracts';
import { ERROR_CATALOG, ERROR_CODES } from '@smd/shared-types';
import type { ErrorCode } from '@smd/shared-types';
import { describe, expect, it } from 'vitest';
import { classifyFailure, parseProblem } from './classify.js';

const problem = (code: ErrorCode, retryAfterSeconds?: number) =>
  createProblem({
    code,
    requestId: 'req-1',
    instance: '/api/v1/agent/metrics',
    ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
  });
const classify = (code: ErrorCode, retryAfterSeconds?: number) => {
  const body = problem(code, retryAfterSeconds);
  return classifyFailure({ status: body.status, json: body, requestId: 'r' });
};

describe('recognized API errors', () => {
  it.each([
    ['validation_failed', 'rejected'],
    ['payload_too_large', 'rejected'],
    ['empty_batch', 'rejected'],
    ['batch_too_large', 'rejected'],
    ['credential_revoked', 'revoked'],
    ['credential_invalid', 'paused'],
    ['credential_missing', 'paused'],
    ['ip_already_claimed', 'paused'],
    ['ip_not_allowed', 'paused'],
    ['agent_ip_mismatch', 'retry'],
    ['rate_limited', 'retry'],
    ['storage_unavailable', 'retry'],
    ['internal_error', 'retry'],
  ] as const)('%s is %s', (code, kind) => {
    expect(classify(code).kind).toBe(kind);
  });

  it('only a 400 or 413 with a non-retryable code is ever "rejected" (data dropped)', () => {
    for (const code of ERROR_CODES) {
      const outcome = classify(code);
      if (outcome.kind === 'rejected') {
        expect([400, 413], code).toContain(ERROR_CATALOG[code].status);
        expect(ERROR_CATALOG[code].retryable, code).toBe(false);
      }
    }
  });

  it('keeps a retryable code retryable whatever its status', () => {
    for (const code of ERROR_CODES) {
      if (ERROR_CATALOG[code].retryable) {
        const kind = classify(code).kind;
        expect(['retry', 'paused', 'revoked'], code).toContain(kind);
      }
    }
  });

  it('carries retry_after_seconds as milliseconds and caps it at one hour', () => {
    expect(classify('rate_limited', 42)).toMatchObject({
      kind: 'retry',
      reason: 'rate_limited',
      retryAfterMs: 42_000,
    });
    expect(classify('rate_limited', 999_999)).toMatchObject({
      retryAfterMs: 3_600_000,
    });
  });
});

describe('responses the agent does not recognize are retried, never dropped', () => {
  const retry = (status: number, json: unknown, header?: string) =>
    classifyFailure({ status, json, retryAfterHeader: header, requestId: 'r' });

  it.each([400, 401, 403, 404, 409, 410, 413, 418, 422])(
    'a %i without a problem document',
    (status) => {
      expect(retry(status, undefined).kind).toBe('retry');
      expect(retry(status, '<html>proxy</html>').kind).toBe('retry');
    },
  );

  it('maps 5xx to server_error, 429 to rate_limited with the header, 3xx to redirect', () => {
    expect(retry(503, undefined)).toMatchObject({ reason: 'server_error' });
    expect(retry(429, undefined, '17')).toMatchObject({
      reason: 'rate_limited',
      retryAfterMs: 17_000,
    });
    expect(
      retry(429, undefined, 'Wed, 21 Oct 2026 07:28:00 GMT'),
    ).toMatchObject({
      reason: 'rate_limited',
    });
    expect(retry(307, undefined)).toMatchObject({ reason: 'redirect' });
  });

  it('keeps data when the code is unknown or the document is malformed', () => {
    const base = {
      type: 'urn:smd:problem:x',
      title: 't',
      status: 400,
      detail: 'd',
      instance: '/x',
      request_id: 'r',
      retryable: false,
    };
    expect(retry(400, { ...base, code: 'brand_new_code' }).kind).toBe('retry');
    expect(
      retry(400, { ...base, code: 'validation_failed', status: 200 }).kind,
    ).toBe('retry');
    expect(retry(400, { code: 'validation_failed' }).kind).toBe('retry');
  });

  it('keeps data on a non-retryable code outside 400 and 413', () => {
    for (const code of [
      'forbidden',
      'machine_not_found',
      'enrollment_token_used',
    ] as const) {
      expect(classify(code).kind, code).toBe('retry');
    }
  });
});

describe('parseProblem', () => {
  it('accepts only a full problem document', () => {
    expect(parseProblem(problem('validation_failed'))?.code).toBe(
      'validation_failed',
    );
    expect(parseProblem({ code: 'validation_failed' })).toBeNull();
    expect(parseProblem(null)).toBeNull();
    expect(PROBLEM_CONTENT_TYPE).toBe('application/problem+json');
  });
});
