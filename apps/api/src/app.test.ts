import {
  PROBLEM_CONTENT_TYPE,
  ALL_CONTRACTS,
  defineEndpoint,
  problemDetailsSchema,
} from '@smd/api-contracts';
import { API_BASE_PATH, ERROR_CATALOG } from '@smd/shared-types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createApp } from './app.js';
import { ApiError } from './http/errors.js';
import { parseInput } from './http/validate.js';
import { defineRoute, guardFor, RouteRegistry } from './http/routes.js';
import { silentLogger } from './logging/logger.js';
import { healthRoutes } from './routes/health.js';
import { startTestApp } from './testing/test-app.js';
import type { TestApp } from './testing/test-app.js';

const SECRET = `smdc_${'Qz8-_x7Y'.repeat(6).slice(0, 43)}`;
let test: TestApp | undefined;
afterEach(async () => {
  await test?.close();
  test = undefined;
});

const open = (
  path: string,
  method: 'GET' | 'POST',
  auth: 'none' | 'agent' | 'session',
  roles: readonly ('viewer' | 'admin')[] = [],
) =>
  defineEndpoint({
    id: `T-${method}-${path}`,
    method,
    path,
    auth,
    roles,
    response: z.unknown(),
  });

async function problem(response: Response) {
  expect(response.headers.get('content-type')).toContain(PROBLEM_CONTENT_TYPE);
  const body = problemDetailsSchema.parse(await response.json());
  expect(response.headers.get('x-request-id')).toBe(body.request_id);
  return body;
}

describe('health and readiness (AC: health and readiness endpoints)', () => {
  it('answers H1 with exactly { status: ok } and nothing else', async () => {
    test = await startTestApp({
      routes: healthRoutes({ isReady: async () => true }),
    });
    const response = await fetch(`${test.url}/api/v1/health`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.text()).toBe('{"status":"ok"}');
    expect(response.headers.get('x-powered-by')).toBeNull();
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it.each<[string, () => Promise<boolean>, number, string]>([
    ['the database answers', async () => true, 200, 'ready'],
    ['the database does not answer', async () => false, 503, 'unavailable'],
    [
      'the check throws',
      async () => {
        throw new Error('connect ECONNREFUSED 10.0.0.9:5432 password=hunter2');
      },
      503,
      'unavailable',
    ],
  ] as const)(
    'answers ready when %s without any detail',
    async (_name, isReady, status, word) => {
      test = await startTestApp({ routes: healthRoutes({ isReady }) });
      const response = await fetch(`${test.url}/api/v1/ready`);
      expect(response.status).toBe(status);
      expect(await response.text()).toBe(`{"status":"${word}"}`);
    },
  );
});

describe('the request id (AC: request ID)', () => {
  beforeEachApp();

  it('generates a UUID and sends it back', async () => {
    const response = await fetch(`${test!.url}/api/v1/health`);
    expect(response.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('keeps a safe id from the caller', async () => {
    const response = await fetch(`${test!.url}/api/v1/health`, {
      headers: { 'X-Request-Id': 'trace-12345_abc.DEF' },
    });
    expect(response.headers.get('x-request-id')).toBe('trace-12345_abc.DEF');
  });

  it.each([
    'short',
    'has spaces in it',
    'semi;colon;and;more',
    `${'x'.repeat(65)}`,
    'ünïcode-request-id',
  ])('replaces an unsafe id %j', async (value) => {
    const response = await fetch(`${test!.url}/api/v1/health`, {
      headers: { 'X-Request-Id': value },
    });
    expect(response.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('puts the id in every log line of the request and in error bodies', async () => {
    const response = await fetch(`${test!.url}/nope`, {
      headers: { 'X-Request-Id': 'trace-abcdefgh' },
    });
    expect((await problem(response)).request_id).toBe('trace-abcdefgh');
    expect(
      test!.lines.some((line) => line['request_id'] === 'trace-abcdefgh'),
    ).toBe(true);
  });
});

const testRoutes = [
  ...healthRoutes({ isReady: async () => true }),
  defineRoute({
    contract: open('/api/v1/_test/boom', 'GET', 'none'),
    handler: () => {
      throw new Error(
        `database exploded at /srv/app/db.ts:10:5 password=hunter2 ${SECRET}`,
      );
    },
  }),
  defineRoute({
    contract: open('/api/v1/_test/api-error', 'GET', 'none'),
    handler: () => {
      throw new ApiError('machine_not_found', {
        detail: 'No machine for 10.9.9.9.',
      });
    },
  }),
  defineRoute({
    contract: open('/api/v1/_test/bad-response', 'GET', 'none'),
    handler: () => {
      // The server's own data breaking its own schema (for example a response against its contract).
      z.strictObject({ id: z.number() }).parse({
        id: 'not a number, secret-value-123',
      });
    },
  }),
  defineRoute({
    contract: open('/api/v1/_test/zod', 'GET', 'none'),
    handler: (req) => {
      parseInput(z.strictObject({ limit: z.coerce.number().int().max(200) }), {
        limit: req.query['limit'],
      });
    },
  }),
];

/** Starts the app with the test routes before each test of the enclosing describe. */
function beforeEachApp(): void {
  beforeEach(async () => {
    test = await startTestApp({ routes: testRoutes });
  });
}

describe('errors (AC: the central problem+json error handler)', () => {
  beforeEachApp();

  it('answers an unknown path with a problem+json 404 and the request id', async () => {
    const response = await fetch(
      `${test!.url}/api/v1/nothing-here?token=${SECRET}`,
    );
    expect(response.status).toBe(404);
    const body = await problem(response);
    expect(body).toMatchObject({
      code: 'route_not_found',
      status: 404,
      instance: '/api/v1/nothing-here',
      retryable: false,
    });
    expect(JSON.stringify(body)).not.toContain(SECRET);
  });

  it('answers a known path with another method as 405 and names the methods', async () => {
    const response = await fetch(`${test!.url}/api/v1/health`, {
      method: 'POST',
    });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET, HEAD, OPTIONS');
    expect((await problem(response)).code).toBe('method_not_allowed');
  });

  it('turns an unexpected error into a fixed internal_error and leaks nothing', async () => {
    const response = await fetch(`${test!.url}/api/v1/_test/boom`);
    expect(response.status).toBe(500);
    const text = await response.text();
    for (const leaked of [
      'exploded',
      '/srv/app',
      'hunter2',
      SECRET,
      'db.ts',
      'at ',
    ]) {
      expect(text, leaked).not.toContain(leaked);
    }
    const body = problemDetailsSchema.parse(JSON.parse(text));
    expect(body).toMatchObject({
      code: 'internal_error',
      status: 500,
      retryable: true,
    });
    expect(body.detail).toBe(ERROR_CATALOG.internal_error.detail);
  });

  it('logs the failure with the request id, the redacted message and no stack', async () => {
    const response = await fetch(`${test!.url}/api/v1/_test/boom`);
    const requestId = response.headers.get('x-request-id');
    const line = test!.lines.find(
      (entry) => entry['msg'] === 'Unhandled error',
    );
    expect(line).toBeDefined();
    expect(line?.['request_id']).toBe(requestId);
    const text = JSON.stringify(line);
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain('stack');
    expect(text).toContain('[redacted]');
  });

  it('maps an ApiError to its catalog code and status', async () => {
    const response = await fetch(`${test!.url}/api/v1/_test/api-error`);
    expect(response.status).toBe(404);
    expect(await problem(response)).toMatchObject({
      code: 'machine_not_found',
    });
  });

  it('blames the server, not the caller, when its own data breaks its schema', async () => {
    const response = await fetch(`${test!.url}/api/v1/_test/bad-response`);
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).not.toContain('secret-value-123');
    expect(problemDetailsSchema.parse(JSON.parse(text)).code).toBe(
      'internal_error',
    );
    const line = test!.lines.find(
      (entry) => entry['msg'] === 'Server data failed its schema',
    );
    expect(line?.['fields']).toEqual(['id']);
    expect(JSON.stringify(line)).not.toContain('secret-value-123');
  });

  it('maps a validation failure to 400 validation_failed with field paths and no values', async () => {
    const response = await fetch(`${test!.url}/api/v1/_test/zod?limit=5000`);
    expect(response.status).toBe(400);
    const body = await problem(response);
    expect(body.code).toBe('validation_failed');
    expect(body.errors?.map((error) => error.path)).toEqual(['limit']);
    expect(JSON.stringify(body)).not.toContain('5000');
  });
});

describe('deny by default (AC: a route without a guard is rejected)', () => {
  it('derives the guard of every contract from the role matrix', () => {
    const guards = new Map(
      ALL_CONTRACTS.map((contract) => [contract.id, guardFor(contract)]),
    );
    for (const contract of ALL_CONTRACTS) {
      const guard = guards.get(contract.id);
      if (contract.id === 'H1') expect(guard).toBe('public');
      else if (contract.id === 'A1') expect(guard).toBe('enrollment');
      else if (contract.auth === 'agent')
        expect(guard, contract.id).toBe('agent');
      else if (contract.roles.includes('viewer'))
        expect(guard, contract.id).toBe('viewer');
      else expect(guard, contract.id).toBe('admin');
    }
    for (const id of [
      'D9',
      'S1',
      'S2',
      'S3',
      'S4',
      'S5',
      'M1',
      'M2',
      'M3',
      'M4',
      'M5',
      'M6',
    ]) {
      expect(guards.get(id), id).toBe('admin');
    }
    for (const id of [
      'D1',
      'D2',
      'D3',
      'D4',
      'D5',
      'D6',
      'D7',
      'D8',
      'D10',
      'D11',
      'D12',
      'D13',
    ]) {
      expect(guards.get(id), id).toBe('viewer');
    }
    for (const id of ['A2', 'A3', 'A4', 'A5'])
      expect(guards.get(id), id).toBe('agent');
  });

  it('refuses to start when a declared route needs a guard that is not configured', () => {
    const route = defineRoute({
      contract: open('/api/v1/_test/secret', 'GET', 'session', [
        'viewer',
        'admin',
      ]),
      handler: (_req, res) => void res.json({}),
    });
    expect(() =>
      createApp({ logger: silentLogger(), webOrigins: [], routes: [route] }),
    ).toThrow(/needs the "viewer" guard/);
    const agent = defineRoute({
      contract: open('/api/v1/_test/agent', 'POST', 'agent'),
      handler: (_req, res) => void res.json({}),
    });
    expect(() =>
      createApp({ logger: silentLogger(), webOrigins: [], routes: [agent] }),
    ).toThrow(/needs the "agent" guard/);
  });

  it('lists every served route with its guard, and a public route only for auth none', async () => {
    const guard = (_req: unknown, _res: unknown, next: () => void) => next();
    test = await startTestApp({
      routes: [
        ...healthRoutes({ isReady: async () => true }),
        defineRoute({
          contract: open('/api/v1/_test/v', 'GET', 'session', [
            'viewer',
            'admin',
          ]),
          handler: (_req, res) => void res.json({}),
        }),
        defineRoute({
          contract: open('/api/v1/_test/a', 'POST', 'session', ['admin']),
          handler: (_req, res) => void res.json({}),
        }),
      ],
      guards: { viewer: guard, admin: guard },
    });
    expect(test.routes.map((route) => [route.path, route.guard])).toEqual([
      [`${API_BASE_PATH}/health`, 'public'],
      [`${API_BASE_PATH}/ready`, 'public'],
      ['/api/v1/_test/v', 'viewer'],
      ['/api/v1/_test/a', 'admin'],
    ]);
    expect(
      test.routes
        .filter((route) => route.guard === 'public')
        .map((route) => route.id),
    ).toEqual(['H1', 'H2']);
  });

  it('refuses the same route twice', () => {
    const route = defineRoute({
      contract: open('/api/v1/_test/x', 'GET', 'none'),
      handler: () => undefined,
    });
    expect(() => new RouteRegistry().add(route).add(route)).toThrow(
      /registered twice/,
    );
  });
});
