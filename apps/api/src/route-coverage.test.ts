// Route coverage (E7-14, SMD-90), without a database: the composed API serves every endpoint of the contract
// surface exactly once with the guard its contract implies, serves nothing that has no contract, and its request
// log never contains the credentials of a request. The database-backed walk of every route is in
// routes/api-suite.integration.test.ts (needs DATABASE_URL, not run here).
import { ALL_CONTRACTS } from '@smd/api-contracts';
import { describe, expect, it } from 'vitest';
import { compose } from './compose.js';
import { createApp } from './app.js';
import { guardFor } from './http/routes.js';
import { createCapturingLogger } from './logging/logger.js';
import { createRepositories } from './repositories/index.js';
import { generousLimits } from './testing/security.js';
import { startTestApp } from './testing/test-app.js';
import type { TestApp } from './testing/test-app.js';

const neverCalled = {
  async query(): Promise<never> {
    throw new Error('the database must not be reached in this test');
  },
};

function composition() {
  return compose({
    repositories: createRepositories(neverCalled),
    verifier: { verify: async () => null } as never,
    limits: generousLimits(),
    audit: { record: async () => undefined } as never,
    isReady: async () => true,
  });
}

// The only served route that is not an endpoint of the release-1 contract list: the readiness probe (H2) is an
// operational route for the load balancer. Anything else without a contract is a failure.
const OPERATIONAL_ROUTES = new Set(['GET /api/v1/ready']);

// Contract endpoints that are known not to be served yet. S5 (tune an alert rule) was left out in Batch 1 of E7
// on purpose and is still open. This list is asserted EXACTLY: serving S5 makes the test fail until it is removed
// here, and any other missing endpoint fails at once.
const KNOWN_UNSERVED = new Set(['PATCH /api/v1/alert-rules/{rule_key}']);

describe('route coverage (E7-14)', () => {
  const { logger } = createCapturingLogger();
  const { routes, guards } = composition();
  const built = createApp({ logger, webOrigins: [], routes, guards });
  const key = (r: { method: string; path: string }) => `${r.method} ${r.path}`;

  it('serves every contract endpoint, each exactly once', () => {
    const served = built.routes
      .map(key)
      .filter((k) => !OPERATIONAL_ROUTES.has(k));
    expect(new Set(served).size).toBe(served.length);
    expect(served.sort()).toEqual(
      ALL_CONTRACTS.map(key)
        .filter((k) => !KNOWN_UNSERVED.has(k))
        .sort(),
    );
    // The known gap is real: it is a contract endpoint and no route serves it.
    const all = new Set(ALL_CONTRACTS.map(key));
    for (const gap of KNOWN_UNSERVED) {
      expect(all.has(gap)).toBe(true);
      expect(served).not.toContain(gap);
    }
  });

  it('serves no route without a contract', () => {
    const contracts = new Set(ALL_CONTRACTS.map(key));
    expect(
      built.routes
        .filter((r) => !contracts.has(key(r)))
        .map(key)
        .filter((k) => !OPERATIONAL_ROUTES.has(k)),
    ).toEqual([]);
  });

  it('puts the guard its contract implies on every route', () => {
    const expected = new Map(ALL_CONTRACTS.map((c) => [key(c), guardFor(c)]));
    for (const route of built.routes) {
      if (OPERATIONAL_ROUTES.has(key(route))) {
        expect(route.guard, key(route)).toBe('public');
        continue;
      }
      expect(route.guard, key(route)).toBe(expected.get(key(route)));
    }
  });

  it('has an implementation for every guard the routes need', () => {
    for (const route of built.routes) {
      // `public` is built into the app; every other guard comes from the composition.
      if (route.guard === 'public') continue;
      expect(guards[route.guard], key(route)).toBeDefined();
    }
  });
});

describe('request log redaction (E7-14)', () => {
  let test: TestApp | undefined;

  it('never writes a bearer credential, enrollment token or secret into a log line', async () => {
    const pass = (_req: unknown, _res: unknown, next: () => void) => next();
    test = await startTestApp({
      routes: composition().routes,
      guards: {
        public: pass,
        viewer: pass,
        admin: pass,
        agent: pass,
        enrollment: pass,
      } as never,
    });
    const credential = `smdc_${'A'.repeat(43)}`;
    const token = `smdt_${'B'.repeat(43)}`;
    await fetch(`${test.url}/api/v1/agent/heartbeat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${credential}`,
        'X-Agent-Id': 'agent-1',
      },
      body: JSON.stringify({ enrollment_token: token }),
    });
    await fetch(`${test.url}/api/v1/agent/enroll?token=${token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enrollment_token: token }),
    });
    expect(test.lines.length).toBeGreaterThan(0);
    const text = JSON.stringify(test.lines);
    expect(text).not.toContain(credential);
    expect(text).not.toContain(token);
    expect(text).not.toContain('A'.repeat(43));
    expect(text).not.toContain('B'.repeat(43));
    await test.close();
    test = undefined;
  });
});
