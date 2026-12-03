import { ERROR_CATALOG, ERROR_CODES } from '@smd/shared-types';
import { ipAddressSchema } from '@smd/validation';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  createProblem,
  formatFieldPath,
  problemDetailsSchema,
  problemResponse,
  validationProblem,
  zodErrorToFieldErrors,
} from './index.js';

const REQUEST_ID = '5b0f6a1e-3c1c-4a52-9c52-2d3e0a8b7f10';
const ctx = { requestId: REQUEST_ID, instance: '/api/v1/agent/metrics' };

describe('validation errors (AC1)', () => {
  const schema = z.strictObject({
    fast: z.array(z.strictObject({ cpu_pct: z.number().max(100) })),
    reported_ip: ipAddressSchema,
  });

  it('are a 400 problem+json with a code, a request id and every invalid field path', () => {
    const parsed = schema.safeParse({
      fast: [{ cpu_pct: 120 }],
      reported_ip: '127.0.0.1',
      command_line: 'rm -rf /',
    });
    expect(parsed.success).toBe(false);
    if (parsed.success) return;

    const response = problemResponse(validationProblem(parsed.error, ctx));
    expect(response.status).toBe(400);
    expect(response.headers['Content-Type']).toBe('application/problem+json');
    expect(response.body.code).toBe('validation_failed');
    expect(response.body.request_id).toBe(REQUEST_ID);

    const paths = (response.body.errors ?? []).map((e) => e.path);
    expect(paths).toContain('fast[0].cpu_pct');
    expect(paths).toContain('reported_ip');
    expect(paths).toContain('command_line');
    expect(response.body.errors).toContainEqual({
      path: 'reported_ip',
      code: 'ip_loopback',
      message: 'A loopback address (127.0.0.0/8) cannot be a machine address.',
    });
    expect(
      response.body.errors?.find((e) => e.path === 'command_line'),
    ).toMatchObject({
      code: 'unrecognized_key',
      message: 'Unknown field.',
    });
  });

  it('never echo the rejected values', () => {
    const parsed = schema.safeParse({
      fast: [{ cpu_pct: 'super-secret-value' }],
      reported_ip: 'also-secret',
    });
    if (parsed.success) throw new Error('expected a failure');
    const json = JSON.stringify(validationProblem(parsed.error, ctx));
    expect(json).not.toContain('super-secret-value');
    expect(json).not.toContain('also-secret');
  });

  it('format paths with indexes, and the whole body as $', () => {
    expect(formatFieldPath(['fast', 0, 'cpu_pct'])).toBe('fast[0].cpu_pct');
    expect(formatFieldPath(['a', 'b', 2, 3])).toBe('a.b[2][3]');
    expect(formatFieldPath([])).toBe('$');
    const root = z.string().safeParse(5);
    if (root.success) throw new Error('expected a failure');
    expect(zodErrorToFieldErrors(root.error)[0]?.path).toBe('$');
  });

  it('keep at most 50 field errors', () => {
    const many = z
      .array(z.number())
      .safeParse(Array.from({ length: 80 }, () => 'x'));
    if (many.success) throw new Error('expected a failure');
    const problem = validationProblem(many.error, ctx);
    expect(problem.errors).toHaveLength(50);
    expect(problemDetailsSchema.safeParse(problem).success).toBe(true);
  });
});

describe('authentication errors (AC2)', () => {
  it.each([
    'credential_missing',
    'credential_invalid',
    'credential_revoked',
    'enrollment_token_invalid',
    'session_invalid',
  ] as const)('%s is a 401 that never echoes credential detail', (code) => {
    const problem = createProblem({
      code,
      ...ctx,
      detail: 'bad credential smd_live_abc123 for agent 0000-1111',
    });
    expect(problem.status).toBe(401);
    expect(problem.detail).toBe('Authentication failed.');
    const json = JSON.stringify(problem);
    expect(json).not.toContain('abc123');
    expect(json).not.toContain('0000-1111');
  });
});

describe('the catalog drives status and retry (AC3)', () => {
  it('copies status, title and retryable from the catalog for every code', () => {
    for (const code of ERROR_CODES) {
      const problem = createProblem({ code, ...ctx });
      expect(problem.status).toBe(ERROR_CATALOG[code].status);
      expect(problem.title).toBe(ERROR_CATALOG[code].title);
      expect(problem.retryable).toBe(ERROR_CATALOG[code].retryable);
      expect(problem.type).toBe(`urn:smd:problem:${code}`);
    }
  });

  it('adds retry_after_seconds to 429 and 503 only', () => {
    expect(
      createProblem({ code: 'rate_limited', ...ctx }).retry_after_seconds,
    ).toBe(30);
    expect(
      createProblem({
        code: 'storage_unavailable',
        ...ctx,
        retryAfterSeconds: 7,
      }).retry_after_seconds,
    ).toBe(7);
    expect(
      createProblem({ code: 'validation_failed', ...ctx, retryAfterSeconds: 7 })
        .retry_after_seconds,
    ).toBeUndefined();
  });

  it('produces a document that its own schema accepts, for every code', () => {
    for (const code of ERROR_CODES) {
      const result = problemDetailsSchema.safeParse(
        createProblem({ code, ...ctx }),
      );
      expect(result.success, code).toBe(true);
    }
  });

  it('rejects documents with an unknown code, a missing request id or a non-error status', () => {
    const good = createProblem({ code: 'forbidden', ...ctx });
    expect(
      problemDetailsSchema.safeParse({ ...good, code: 'made_up' }).success,
    ).toBe(false);
    expect(
      problemDetailsSchema.safeParse({ ...good, request_id: '' }).success,
    ).toBe(false);
    expect(
      problemDetailsSchema.safeParse({ ...good, status: 200 }).success,
    ).toBe(false);
  });
});

describe('server errors leak nothing (AC4)', () => {
  const leaks = [
    'Error: connection refused\n    at Object.query (C:\\app\\node_modules\\pg\\lib\\client.js:526:17)',
    'select * from app.agents where credential_hash = $1',
    'could not open /var/lib/postgresql/data/base/16384',
    'duplicate key value violates unique constraint "agents_pkey" (SQLSTATE 23505)',
  ];

  it.each(leaks)('replaces a caller-supplied detail on a 500 (%#)', (leak) => {
    const problem = createProblem({
      code: 'internal_error',
      ...ctx,
      detail: leak,
    });
    expect(problem.status).toBe(500);
    expect(problem.detail).toBe('An unexpected error occurred.');
    const json = JSON.stringify(problem);
    expect(json).not.toMatch(
      /node_modules|select |var\/lib|SQLSTATE|agents_pkey|at Object/,
    );
  });

  it('also replaces a 503 detail', () => {
    const problem = createProblem({
      code: 'storage_unavailable',
      ...ctx,
      detail: leaks[1] ?? '',
    });
    expect(problem.detail).toBe('The service is temporarily unavailable.');
  });

  it('falls back to the catalog text when a non-fixed detail looks internal', () => {
    for (const leak of leaks) {
      const problem = createProblem({
        code: 'validation_failed',
        ...ctx,
        detail: leak,
      });
      expect(problem.detail).toBe(ERROR_CATALOG.validation_failed.detail);
    }
  });

  it('keeps an ordinary detail on a client error and truncates a very long one', () => {
    expect(
      createProblem({ code: 'forbidden', ...ctx, detail: 'Admins only.' })
        .detail,
    ).toBe('Admins only.');
    expect(
      createProblem({ code: 'forbidden', ...ctx, detail: 'x'.repeat(2000) })
        .detail,
    ).toHaveLength(500);
  });
});

describe('the request id travels in the header and the body (AC5)', () => {
  it('is the same value in X-Request-Id and request_id, for every code', () => {
    for (const code of ERROR_CODES) {
      const response = problemResponse(createProblem({ code, ...ctx }));
      expect(response.headers['X-Request-Id']).toBe(REQUEST_ID);
      expect(response.body.request_id).toBe(REQUEST_ID);
      expect(response.headers['Content-Type']).toBe('application/problem+json');
      expect(response.headers['Cache-Control']).toBe('no-store');
    }
  });

  it('sets Retry-After from retry_after_seconds', () => {
    const response = problemResponse(
      createProblem({ code: 'rate_limited', ...ctx, retryAfterSeconds: 12 }),
    );
    expect(response.headers['Retry-After']).toBe('12');
    expect(
      problemResponse(createProblem({ code: 'forbidden', ...ctx })).headers[
        'Retry-After'
      ],
    ).toBeUndefined();
  });
});
