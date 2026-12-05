// HTTPS enforcement, trusted proxies and security headers (E6-11). The test server speaks plain HTTP, so it plays the
// part of a connection that did not come over TLS; a trusted proxy's `X-Forwarded-Proto` is how TLS is reported.
import { enrollContract, healthContract } from '@smd/api-contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { healthRoutes } from '../routes/health.js';
import { defineRoute } from './routes.js';
import { startTestApp } from '../testing/test-app.js';
import type { TestApp } from '../testing/test-app.js';

let app: TestApp | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const secretBody = JSON.stringify({ enrollment_token: 'smdt_never-processed' });

async function start(options: {
  requireHttps?: boolean;
  trustedProxies?: readonly string[];
}): Promise<{ app: TestApp; handled: { count: number } }> {
  const handled = { count: 0 };
  app = await startTestApp({
    ...options,
    routes: [
      ...healthRoutes({ isReady: () => Promise.resolve(true) }),
      defineRoute({
        contract: enrollContract,
        body: {},
        handler: (_req, res) => {
          handled.count += 1;
          res.json({ ok: true });
        },
      }),
    ],
    guards: { enrollment: (_req, _res, next) => next() },
  });
  return { app, handled };
}

const post = (url: string, headers: Record<string, string> = {}) =>
  fetch(`${url}${enrollContract.path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: secretBody,
  });

describe('HTTPS enforcement', () => {
  it('answers plain HTTP with 426 and a fixed problem, and never processes the request', async () => {
    const { app: running, handled } = await start({ requireHttps: true });
    const response = await post(running.url);
    expect(response.status).toBe(426);
    expect(response.headers.get('content-type')).toContain(
      'application/problem+json',
    );
    const body = (await response.json()) as { code: string };
    expect(body.code).toBe('https_required');
    expect(handled.count).toBe(0);
    expect(JSON.stringify(running.lines)).not.toContain('smdt_never-processed');
  });

  it('still answers the health probes over plain HTTP', async () => {
    const { app: running } = await start({ requireHttps: true });
    const health = await fetch(`${running.url}${healthContract.path}`);
    expect(health.status).toBe(200);
    expect((await fetch(`${running.url}/api/v1/ready`)).status).toBe(200);
  });

  it('does not enforce when it is off (development and tests)', async () => {
    const { app: running, handled } = await start({});
    expect((await post(running.url)).status).toBe(200);
    expect(handled.count).toBe(1);
  });

  it('ignores X-Forwarded-Proto from anyone who is not a trusted proxy', async () => {
    const { app: running, handled } = await start({ requireHttps: true });
    const response = await post(running.url, { 'X-Forwarded-Proto': 'https' });
    expect(response.status).toBe(426);
    expect(handled.count).toBe(0);
    // A proxy list that does not contain the real peer (127.0.0.1) changes nothing.
    await running.close();
    const other = await start({
      requireHttps: true,
      trustedProxies: ['10.9.9.9/32'],
    });
    expect(
      (await post(other.app.url, { 'X-Forwarded-Proto': 'https' })).status,
    ).toBe(426);
  });

  it('believes X-Forwarded-Proto from a trusted proxy, and then sends HSTS', async () => {
    const { app: running, handled } = await start({
      requireHttps: true,
      trustedProxies: ['127.0.0.1/32'],
    });
    const secure = await post(running.url, { 'X-Forwarded-Proto': 'https' });
    expect(secure.status).toBe(200);
    expect(handled.count).toBe(1);
    expect(secure.headers.get('strict-transport-security')).toBe(
      'max-age=31536000; includeSubDomains',
    );
    const plain = await post(running.url, { 'X-Forwarded-Proto': 'http' });
    expect(plain.status).toBe(426);
  });
});

describe('security headers', () => {
  it('are on every response, including errors, and HSTS only on a secure connection', async () => {
    const { app: running } = await start({});
    for (const response of [
      await fetch(`${running.url}${healthContract.path}`),
      await fetch(`${running.url}/api/v1/nope`),
    ]) {
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('referrer-policy')).toBe('no-referrer');
      expect(response.headers.get('x-frame-options')).toBe('DENY');
      expect(response.headers.get('content-security-policy')).toBe(
        "default-src 'none'; frame-ancestors 'none'",
      );
      expect(response.headers.get('strict-transport-security')).toBeNull();
      expect(response.headers.get('x-powered-by')).toBeNull();
    }
  });
});
