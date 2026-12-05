import { problemDetailsSchema } from '@smd/api-contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineEndpoint } from '@smd/api-contracts';
import { ApiError } from './errors.js';
import { defineRoute } from './routes.js';
import { startTestApp } from '../testing/test-app.js';
import type { TestApp } from '../testing/test-app.js';

const SECRET = `smdc_${'Qz8-_x7Y'.repeat(6).slice(0, 43)}`;
let test: TestApp | undefined;
afterEach(async () => {
  await test?.close();
  test = undefined;
});

const contract = (
  path: string,
  method: 'GET' | 'POST',
  auth: 'none' | 'agent' | 'session',
  roles: readonly ('viewer' | 'admin')[] = [],
) =>
  defineEndpoint({
    id: `T${path}`,
    method,
    path,
    auth,
    roles,
    response: z.unknown(),
  });

const echo = defineRoute({
  contract: contract('/api/v1/_test/echo', 'POST', 'none'),
  body: { limitBytes: 200 },
  handler: (req, res) => void res.json({ got: req.body }),
});

describe('JSON bodies (AC: JSON body size limits)', () => {
  const post = (
    body: BodyInit,
    headers: Record<string, string> = { 'Content-Type': 'application/json' },
  ) =>
    fetch(`${test!.url}/api/v1/_test/echo`, { method: 'POST', body, headers });

  async function code(response: Response): Promise<string> {
    return problemDetailsSchema.parse(await response.json()).code;
  }

  it('hands a JSON object to the handler', async () => {
    test = await startTestApp({ routes: [echo] });
    const response = await post(JSON.stringify({ a: 1 }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ got: { a: 1 } });
  });

  it('accepts a charset in the content type', async () => {
    test = await startTestApp({ routes: [echo] });
    expect(
      (
        await post('{"a":1}', {
          'Content-Type': 'application/json; charset=utf-8',
        })
      ).status,
    ).toBe(200);
  });

  it.each([
    ['text/plain', 'a=1'],
    ['application/x-www-form-urlencoded', 'a=1'],
    ['application/jsonp', '{}'],
  ])('refuses the content type %s with 415', async (type, body) => {
    test = await startTestApp({ routes: [echo] });
    const response = await post(body, { 'Content-Type': type });
    expect(response.status).toBe(415);
    expect(await code(response)).toBe('unsupported_media_type');
  });

  it('refuses a missing content type with 415', async () => {
    test = await startTestApp({ routes: [echo] });
    const response = await fetch(`${test.url}/api/v1/_test/echo`, {
      method: 'POST',
      body: new Uint8Array([123, 125]),
    });
    expect(response.status).toBe(415);
  });

  it('refuses a body over the limit with 413 and does not run the handler', async () => {
    let ran = false;
    test = await startTestApp({
      routes: [
        defineRoute({
          contract: contract('/api/v1/_test/echo', 'POST', 'none'),
          body: { limitBytes: 200 },
          handler: (_req, res) => {
            ran = true;
            res.json({});
          },
        }),
      ],
    });
    const response = await post(JSON.stringify({ pad: 'x'.repeat(500) }));
    expect(response.status).toBe(413);
    expect(await code(response)).toBe('payload_too_large');
    expect(ran).toBe(false);
  });

  it('enforces the 1 MiB default while reading, however the body is sent', async () => {
    test = await startTestApp({
      routes: [
        defineRoute({
          contract: contract('/api/v1/_test/big', 'POST', 'none'),
          body: {},
          handler: (_req, res) => void res.json({}),
        }),
      ],
    });
    const response = await fetch(`${test.url}/api/v1/_test/big`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pad: 'x'.repeat(1024 * 1024 + 10) }),
    });
    expect(response.status).toBe(413);
  });

  it.each(['{not json', '', '[1,2]', '"text"', 'null', '42'])(
    'refuses the body %j with 400 invalid_json',
    async (body) => {
      test = await startTestApp({ routes: [echo] });
      const response = await post(body);
      expect(response.status).toBe(400);
      expect(await code(response)).toBe('invalid_json');
    },
  );

  it('never echoes the body of a bad request in the error', async () => {
    test = await startTestApp({ routes: [echo] });
    const response = await post(`{"token":"${SECRET}"`);
    expect(JSON.stringify(await response.json())).not.toContain(SECRET);
  });
});

describe('authentication runs before the body is read (docs/api/backend-design.md section 5)', () => {
  it('rejects an unauthenticated caller before parsing, even an invalid or huge body', async () => {
    let handled = false;
    test = await startTestApp({
      routes: [
        defineRoute({
          contract: contract('/api/v1/_test/agent', 'POST', 'agent'),
          body: { limitBytes: 100 },
          handler: (_req, res) => {
            handled = true;
            res.json({});
          },
        }),
      ],
      guards: {
        agent: (_req, _res, next) => {
          next(new ApiError('credential_invalid'));
        },
      },
    });
    for (const body of [
      '{not json',
      JSON.stringify({ pad: 'x'.repeat(5000) }),
      '',
    ]) {
      const response = await fetch(`${test.url}/api/v1/_test/agent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      });
      expect(response.status).toBe(401);
      expect(problemDetailsSchema.parse(await response.json()).code).toBe(
        'credential_invalid',
      );
    }
    expect(handled).toBe(false);
  });
});

describe('CORS (AC: CORS allowlist)', () => {
  const viewer = defineRoute({
    contract: contract('/api/v1/_test/data', 'GET', 'session', [
      'viewer',
      'admin',
    ]),
    handler: (_req, res) => void res.json({ ok: true }),
  });
  const agent = defineRoute({
    contract: contract('/api/v1/_test/agent', 'POST', 'agent'),
    handler: (_req, res) => void res.json({ ok: true }),
  });
  const pass = (_req: unknown, _res: unknown, next: () => void) => next();
  const ALLOWED = 'https://dash.example.com';

  async function start() {
    test = await startTestApp({
      routes: [viewer, agent],
      guards: { viewer: pass, agent: pass },
      webOrigins: [ALLOWED, 'http://localhost:3000'],
    });
  }

  it('lets an allowed origin read a dashboard route and exposes the request id and Retry-After', async () => {
    await start();
    const response = await fetch(`${test!.url}/api/v1/_test/data`, {
      headers: { Origin: ALLOWED },
    });
    expect(response.headers.get('access-control-allow-origin')).toBe(ALLOWED);
    expect(response.headers.get('vary')).toContain('Origin');
    expect(response.headers.get('access-control-expose-headers')).toBe(
      'X-Request-Id,Retry-After',
    );
    expect(response.headers.get('access-control-allow-credentials')).toBeNull();
  });

  it.each([
    'https://evil.example.com',
    'https://dash.example.com.evil.io',
    'http://dash.example.com',
    'null',
    'https://dash.example.com:8443',
  ])('gives the origin %s no CORS headers', async (origin) => {
    await start();
    const response = await fetch(`${test!.url}/api/v1/_test/data`, {
      headers: { Origin: origin },
    });
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('answers the preflight of an allowed origin with the allowed methods, headers and a 10-minute cache', async () => {
    await start();
    const response = await fetch(`${test!.url}/api/v1/_test/data`, {
      method: 'OPTIONS',
      headers: {
        Origin: ALLOWED,
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'authorization',
      },
    });
    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe(ALLOWED);
    expect(response.headers.get('access-control-allow-methods')).toBe(
      'GET,POST,PUT,PATCH',
    );
    expect(response.headers.get('access-control-allow-headers')).toBe(
      'Authorization,Content-Type,X-Request-Id',
    );
    expect(response.headers.get('access-control-max-age')).toBe('600');
  });

  it('gives the preflight of another origin no permission', async () => {
    await start();
    const response = await fetch(`${test!.url}/api/v1/_test/data`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://evil.example.com',
        'Access-Control-Request-Method': 'GET',
      },
    });
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    expect(response.headers.get('access-control-allow-methods')).toBeNull();
  });

  it('never sends CORS headers on an agent route, not even to an allowed origin, and has no preflight for it', async () => {
    await start();
    const direct = await fetch(`${test!.url}/api/v1/_test/agent`, {
      method: 'POST',
      headers: { Origin: ALLOWED },
    });
    expect(direct.headers.get('access-control-allow-origin')).toBeNull();
    const preflight = await fetch(`${test!.url}/api/v1/_test/agent`, {
      method: 'OPTIONS',
      headers: { Origin: ALLOWED, 'Access-Control-Request-Method': 'POST' },
    });
    expect(preflight.status).toBe(405);
    expect(preflight.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('allows no browser origin at all when the list is empty', async () => {
    test = await startTestApp({
      routes: [viewer],
      guards: { viewer: pass },
      webOrigins: [],
    });
    const response = await fetch(`${test.url}/api/v1/_test/data`, {
      headers: { Origin: ALLOWED },
    });
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('request logging (AC: structured JSON logging with redaction)', () => {
  it('logs one structured line per request and never the path, query, headers or body', async () => {
    test = await startTestApp({ routes: [echo] });
    await fetch(`${test.url}/api/v1/_test/echo?token=${SECRET}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${SECRET}`,
        'X-Agent-Id': 'a-b-c',
      },
      body: JSON.stringify({ password: 'hunter2' }),
    });
    await fetch(`${test.url}/scan/${SECRET}/admin`);
    const lines = test.lines.filter(
      (line) => line['msg'] === 'Request completed',
    );
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      method: 'POST',
      route: '/api/v1/_test/echo',
      status: 200,
      service: 'smd-api',
    });
    expect(typeof lines[0]?.['duration_ms']).toBe('number');
    expect(typeof lines[0]?.['request_id']).toBe('string');
    expect(lines[1]).toMatchObject({ route: 'unmatched', status: 404 });
    const all = JSON.stringify(test.lines);
    for (const forbidden of [SECRET, 'hunter2', 'Bearer', 'a-b-c', 'scan']) {
      expect(all, forbidden).not.toContain(forbidden);
    }
  });
});
