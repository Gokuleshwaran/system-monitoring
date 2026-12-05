import { defineEndpoint, problemDetailsSchema } from '@smd/api-contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ConstraintViolationError,
  DatabaseError,
  DatabaseUnavailableError,
  PermissionDeniedError,
  QueryTimeoutError,
} from '../db/errors.js';
import { startTestApp } from '../testing/test-app.js';
import type { TestApp } from '../testing/test-app.js';
import { defineRoute } from './routes.js';

let test: TestApp | undefined;
afterEach(async () => {
  await test?.close();
  test = undefined;
});

const failing = (path: string, error: Error) =>
  defineRoute({
    contract: defineEndpoint({
      id: `T${path}`,
      method: 'GET',
      path,
      auth: 'none',
      roles: [],
      response: z.unknown(),
    }),
    handler: () => {
      throw error;
    },
  });

describe('database failures reach the caller as problem+json (AC: typed errors, safe responses)', () => {
  it.each([
    [
      'unavailable',
      new DatabaseUnavailableError(
        'The database is unavailable',
        'ECONNREFUSED',
      ),
    ],
    ['a timeout', new QueryTimeoutError('The statement timed out', '57014')],
  ])(
    'answers %s with a retryable 503 storage_unavailable and Retry-After',
    async (_name, error) => {
      test = await startTestApp({
        routes: [failing('/api/v1/_test/db', error)],
      });
      const response = await fetch(`${test.url}/api/v1/_test/db`);
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('5');
      const body = problemDetailsSchema.parse(await response.json());
      expect(body).toMatchObject({
        code: 'storage_unavailable',
        retryable: true,
        retry_after_seconds: 5,
      });
    },
  );

  it.each([
    new PermissionDeniedError('Permission denied', '42501'),
    new ConstraintViolationError(
      'A constraint rejected the data',
      '23505',
      'machines_pkey',
    ),
    new DatabaseError('The database reported an error', '22P02'),
  ])(
    'answers %s with a fixed 500 and logs only the class and the code',
    async (error) => {
      test = await startTestApp({
        routes: [failing('/api/v1/_test/db', error)],
      });
      const response = await fetch(`${test.url}/api/v1/_test/db`);
      expect(response.status).toBe(500);
      const text = await response.text();
      expect(text).not.toMatch(/42501|23505|machines_pkey|22P02/);
      expect(problemDetailsSchema.parse(JSON.parse(text)).code).toBe(
        'internal_error',
      );
      const line = test.lines.find(
        (entry) => entry['msg'] === 'Database error',
      );
      expect(line?.['code']).toBe(error.code);
      expect(JSON.stringify(line)).not.toContain('stack');
    },
  );
});
