// Attack-style tests for enrollment and authentication (E6-13), one block per row of the threat model in
// docs/security/enrollment-credentials-design.md section 3. They run the SAME assembly that `index.ts` deploys
// (`compose`), with the real limits, the real aggregated audit and the real database as the role smd_api, and they
// look at what a client sees, what is stored, and what is logged. Needs DATABASE_URL.
import {
  enrollResponseSchema,
  issueTokenResponseSchema,
  listAuditEventsResponseSchema,
} from '@smd/api-contracts';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTokenVerifier, issuerFor } from '../auth/token-verifier.js';
import { compose } from '../compose.js';
import { buildPoolConfig } from '../db/config.js';
import { createDatabase } from '../db/database.js';
import type { Database } from '../db/database.js';
import { createRepositories } from '../repositories/index.js';
import type { Repositories } from '../repositories/index.js';
import { startTestApp } from '../testing/test-app.js';
import type { TestApp } from '../testing/test-app.js';
import { createRateLimits } from './limits.js';
import { createSecurityAudit } from './security-audit.js';
import {
  CREDENTIAL_PREFIX,
  TOKEN_PREFIX,
  generateSecret,
  sha256Hex,
} from './secrets.js';
import type { SecurityAudit } from './security-audit.js';
import { freshNet } from '../testing/networks.js';

const url = process.env['DATABASE_URL'];
if (url === undefined)
  throw new Error('DATABASE_URL is not set: see database.integration.test.ts.');

const ISSUER = issuerFor('https://abcdefgh.supabase.co');
const ADMIN = 'a0000000-0000-4000-8000-000000000001';
const VIEWER = 'a0000000-0000-4000-8000-000000000002';

let db: Database;
let owner: pg.Pool;
let repositories: Repositories;
let sign: (subject: string) => Promise<string>;
let verifier: ReturnType<typeof createTokenVerifier>;
const apps: TestApp[] = [];
// Every secret this suite ever handles; the leak scans at the end look for each of them.
const secrets: string[] = [];

interface Harness {
  app: TestApp;
  audit: SecurityAudit;
  advanceAudit: (ms: number) => void;
}

async function harness(): Promise<Harness> {
  let auditClock = Date.now();
  const audit = createSecurityAudit({
    sink: repositories.securityEvents,
    logger: { warn: () => undefined } as never,
    now: () => auditClock,
  });
  const composition = compose({
    repositories,
    verifier,
    limits: createRateLimits(),
    audit,
    isReady: () => db.ping(),
  });
  // The test server plays the reverse proxy's peer: X-Forwarded-For tells it which source a request came from.
  const app = await startTestApp({
    ...composition,
    trustedProxies: ['127.0.0.1/32'],
  });
  apps.push(app);
  return { app, audit, advanceAudit: (ms) => (auditClock += ms) };
}

beforeAll(async () => {
  db = createDatabase(buildPoolConfig({ url, nodeEnv: 'test', poolMax: 6 }));
  owner = new pg.Pool({
    connectionString:
      process.env['DATABASE_OWNER_URL'] ??
      'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
    max: 2,
  });
  repositories = createRepositories(db);
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256' };
  verifier = createTokenVerifier({
    issuer: ISSUER,
    keys: { kind: 'resolver', getKey: createLocalJWKSet({ keys: [jwk] }) },
  });
  sign = (subject) =>
    new SignJWT({ role: 'authenticated' })
      .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setSubject(subject)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);
});

afterAll(async () => {
  for (const app of apps) await app.close();
  await db.close();
  await owner.end();
});

// ---------------------------------------------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------------------------------------------

type Headers = Record<string, string>;

const request = (
  h: Harness,
  method: string,
  path: string,
  headers: Headers = {},
  body?: unknown,
) =>
  fetch(`${h.app.url}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });

const asAdmin = async (source = '198.51.100.1'): Promise<Headers> => ({
  Authorization: `Bearer ${await sign(ADMIN)}`,
  'X-Forwarded-For': source,
});
const asViewer = async (source = '198.51.100.2'): Promise<Headers> => ({
  Authorization: `Bearer ${await sign(VIEWER)}`,
  'X-Forwarded-For': source,
});
const asAgent = (
  agentId: string,
  credential: string,
  source = '10.0.0.5',
): Headers => ({
  'X-Agent-Id': agentId,
  Authorization: `Bearer ${credential}`,
  'X-Forwarded-For': source,
});

async function issueToken(h: Harness, cidr: string): Promise<string> {
  const response = await request(
    h,
    'POST',
    '/api/v1/admin/enrollment-tokens',
    await asAdmin(),
    { bound_cidr: cidr },
  );
  expect(response.status).toBe(201);
  const { token } = issueTokenResponseSchema.parse(await response.json());
  secrets.push(token);
  return token;
}

const enrollRequest = (
  h: Harness,
  token: string,
  ip: string,
  source = '203.0.113.50',
) =>
  request(
    h,
    'POST',
    '/api/v1/agent/enroll',
    { 'X-Forwarded-For': source },
    {
      enrollment_token: token,
      reported_ip: ip,
      agent_version: '1.0.0',
      os_family: 'linux',
    },
  );

async function enrolled(h: Harness) {
  const net = await freshNet(owner);
  const token = await issueToken(h, `${net}.0/24`);
  const response = await enrollRequest(h, token, `${net}.9`);
  expect(response.status).toBe(201);
  const body = enrollResponseSchema.parse(await response.json());
  secrets.push(body.credential);
  return {
    agentId: body.agent_id,
    credential: body.credential,
    ip: `${net}.9`,
    net,
    token,
  };
}

const rotateProbe = (h: Harness, headers: Headers): Promise<Response> =>
  request(h, 'POST', '/api/v1/agent/credential/rotate', headers, {
    new_credential_hash: sha256Hex('probe'),
  });

const code = async (response: Response) =>
  ((await response.json()) as { code?: string }).code;
const stripVolatile = (body: Record<string, unknown>) => ({
  ...body,
  request_id: undefined,
  instance: undefined,
});

async function auditRows(where: string, params: unknown[]) {
  return (
    await owner.query(
      `select * from app.audit_log where ${where} order by id`,
      params,
    )
  ).rows;
}

// ---------------------------------------------------------------------------------------------------------------
// T1 token theft and replay
// ---------------------------------------------------------------------------------------------------------------

describe('T1 a stolen or replayed enrollment token', () => {
  it('cannot be used twice, after expiry, after revocation, or outside its network', async () => {
    const h = await harness();
    const net = await freshNet(owner);
    const token = await issueToken(h, `${net}.0/24`);
    expect((await enrollRequest(h, token, `${net}.5`)).status).toBe(201);
    const replay = await enrollRequest(h, token, `${net}.6`);
    expect(replay.status).toBe(409);
    expect(await code(replay)).toBe('enrollment_token_used');

    const expiring = await issueToken(h, `${net}.0/24`);
    await owner.query(
      `update app.enrollment_tokens set created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' where token_hash = $1`,
      [sha256Hex(expiring)],
    );
    expect(await code(await enrollRequest(h, expiring, `${net}.7`))).toBe(
      'enrollment_token_expired',
    );

    const revoked = await issueToken(h, `${net}.0/24`);
    await owner.query(
      `update app.enrollment_tokens set created_at = now() - interval '2 hours' where token_hash = $1`,
      [sha256Hex(revoked)],
    );
    const { rows } = await owner.query<{ id: string }>(
      'select id from app.enrollment_tokens where token_hash = $1',
      [sha256Hex(revoked)],
    );
    expect(
      (
        await request(
          h,
          'POST',
          `/api/v1/admin/enrollment-tokens/${rows[0]?.id}/revoke`,
          await asAdmin(),
        )
      ).status,
    ).toBe(200);
    expect(await code(await enrollRequest(h, revoked, `${net}.8`))).toBe(
      'enrollment_token_expired',
    );

    const bound = await issueToken(h, `${net}.0/24`);
    const outside = await enrollRequest(h, bound, '10.250.250.7');
    expect(outside.status).toBe(403);
    expect(await code(outside)).toBe('ip_not_allowed');
    // A thief who guessed wrong did not burn the token: the owner can still use it inside the range.
    expect((await enrollRequest(h, bound, `${net}.20`)).status).toBe(201);
  });

  it('is refused after five failed attempts for ten minutes, whatever source tries', async () => {
    const h = await harness();
    const net = await freshNet(owner);
    const token = await issueToken(h, `${net}.0/24`);
    for (let i = 0; i < 5; i += 1) {
      const wrongRange = await enrollRequest(
        h,
        token,
        `10.251.${i}.7`,
        `203.0.113.${60 + i}`,
      );
      expect(wrongRange.status).toBe(403);
    }
    const blocked = await enrollRequest(h, token, `${net}.5`, '203.0.113.99');
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await code(blocked)).toBe('rate_limited');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// T2, T5, T9 forged ids, enumeration, revoked and rotated credentials, a database copy
// ---------------------------------------------------------------------------------------------------------------

describe('T2, T5 and T9 forged ids, enumeration, revoked and rotated credentials, a database copy', () => {
  it('gives the same answer for a wrong secret, an unknown agent id and a forged id', async () => {
    const h = await harness();
    const real = await enrolled(h);
    const other = await enrolled(h);
    const wrong = generateSecret(CREDENTIAL_PREFIX).secret;
    secrets.push(wrong);
    const bodies = new Set<string>();
    const headerSets = new Set<string>();
    for (const headers of [
      asAgent(real.agentId, wrong, '198.51.100.11'),
      asAgent(randomUUID(), real.credential, '198.51.100.12'),
      // A valid id with ANOTHER agent's credential.
      asAgent(other.agentId, real.credential, '198.51.100.13'),
      asAgent(randomUUID(), wrong, '198.51.100.14'),
    ]) {
      const response = await rotateProbe(h, headers);
      expect(response.status).toBe(401);
      bodies.add(
        JSON.stringify(
          stripVolatile((await response.json()) as Record<string, unknown>),
        ),
      );
      headerSets.add(
        [...response.headers.keys()]
          .filter(
            (k) =>
              k !== 'x-request-id' && k !== 'date' && k !== 'content-length',
          )
          .sort()
          .join(','),
      );
    }
    expect(bodies.size).toBe(1);
    expect(headerSets.size).toBe(1);
  });

  it('refuses a revoked credential at once and a rotated-away credential at once', async () => {
    const h = await harness();
    const revoked = await enrolled(h);
    const rotated = await enrolled(h);
    const probe = (a: { agentId: string; credential: string }) =>
      rotateProbe(h, asAgent(a.agentId, a.credential));
    expect((await probe(revoked)).status).not.toBe(401);
    await request(
      h,
      'POST',
      `/api/v1/machines/${revoked.ip}/agent/revoke`,
      await asAdmin(),
    );
    expect(await code(await probe(revoked))).toBe('credential_revoked');

    const rotateNow = await request(
      h,
      'POST',
      `/api/v1/machines/${rotated.ip}/agent/rotate-credential`,
      await asAdmin(),
    );
    const fresh = (await rotateNow.json()) as { credential: string };
    secrets.push(fresh.credential);
    expect(await code(await probe(rotated))).toBe('credential_invalid');
    expect(
      (await probe({ agentId: rotated.agentId, credential: fresh.credential }))
        .status,
    ).not.toBe(401);
  });

  it('cannot use a hash taken from a database copy as a credential or as a token', async () => {
    const h = await harness();
    const agent = await enrolled(h);
    const { rows } = await owner.query<{ credential_hash: string }>(
      'select credential_hash from app.agents where agent_id = $1::uuid',
      [agent.agentId],
    );
    const stolen = rows[0]?.credential_hash as string;
    for (const presented of [stolen, `smdc_${stolen.slice(0, 43)}`]) {
      const response = await rotateProbe(
        h,
        asAgent(agent.agentId, presented, '198.51.100.21'),
      );
      expect(response.status).toBe(401);
    }
    const tokenHash = sha256Hex(agent.token);
    const asToken = await enrollRequest(
      h,
      `smdt_${tokenHash.slice(0, 43)}`,
      '10.1.1.1',
      '198.51.100.22',
    );
    expect(asToken.status).toBe(401);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// T3 squatting
// ---------------------------------------------------------------------------------------------------------------

describe('T3 a rogue agent claims IPs', () => {
  it('can move at most five times a day, only inside its network and never onto an IP another agent holds', async () => {
    const h = await harness();
    const victim = await enrolled(h);
    const rogue = await enrolled(h);
    const claim = (ip: string) =>
      repositories.agents.claimIp({
        agentId: rogue.agentId,
        reportedIp: ip,
        requestId: 'attack',
      });
    // The victim's IP is outside the rogue's own network, so it is refused and the victim keeps it.
    expect((await claim(victim.ip)).outcome).toBe('ip_not_allowed');
    expect((await claim(`${rogue.net}.9`)).outcome).toBe('same');
    let refused = 0;
    for (let i = 1; i <= 8; i += 1) {
      const result = await claim(`${rogue.net}.${100 + i}`);
      if (result.outcome === 'rate_limited') refused += 1;
    }
    expect(refused).toBe(3);
    const holder = await owner.query(
      `select agent_id from app.agent_ip_history where host(machine_ip) = $1 and ended_at is null`,
      [victim.ip],
    );
    expect((holder.rows[0] as { agent_id: string }).agent_id).toBe(
      victim.agentId,
    );
    // The audit table did not fill up: refusals of one kind are one row a minute per agent.
    const rows = await auditRows(
      `action = 'ip_claim.rejected' and actor_agent_id = $1::uuid`,
      [rogue.agentId],
    );
    expect(rows.length).toBeLessThanOrEqual(2);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// T6 brute force and flooding
// ---------------------------------------------------------------------------------------------------------------

describe('T6 brute force and floods', () => {
  it('throttles repeated authentication failures per source and agent id without locking the real agent out', async () => {
    const h = await harness();
    const agent = await enrolled(h);
    const attacker = '203.0.113.7';
    const guess = () => {
      const secret = generateSecret(CREDENTIAL_PREFIX).secret;
      secrets.push(secret);
      return rotateProbe(h, asAgent(agent.agentId, secret, attacker));
    };
    for (let i = 0; i < 10; i += 1) expect((await guess()).status).toBe(401);
    const throttled = await guess();
    expect(throttled.status).toBe(429);
    expect(Number(throttled.headers.get('retry-after'))).toBeGreaterThan(0);
    // Even the right credential is not tried while the source is throttled: no oracle for the attacker.
    const alsoThrottled = await rotateProbe(
      h,
      asAgent(agent.agentId, agent.credential, attacker),
    );
    expect(alsoThrottled.status).toBe(429);
    // The real agent, from its own address, is unaffected (the throttle is keyed on source AND agent id).
    const real = await rotateProbe(
      h,
      asAgent(agent.agentId, agent.credential, '10.0.0.5'),
    );
    expect(real.status).not.toBe(401);
    expect(real.status).not.toBe(429);
  });

  it('throttles a source that tries many different agent ids', async () => {
    const h = await harness();
    const scanner = '203.0.113.8';
    let last = 0;
    for (let i = 0; i < 31; i += 1) {
      const secret = generateSecret(CREDENTIAL_PREFIX).secret;
      secrets.push(secret);
      last = (await rotateProbe(h, asAgent(randomUUID(), secret, scanner)))
        .status;
    }
    expect(last).toBe(429);
  });

  it('throttles enrollment from one source at ten a minute', async () => {
    const h = await harness();
    const statuses: number[] = [];
    for (let i = 0; i < 12; i += 1) {
      const secret = generateSecret(TOKEN_PREFIX).secret;
      secrets.push(secret);
      statuses.push(
        (await enrollRequest(h, secret, `10.9.${i}.1`, '203.0.113.9')).status,
      );
    }
    expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(statuses.slice(10)).toEqual([429, 429]);
  });

  it('stops a flood from one authenticated agent but never an agent at its normal rate', async () => {
    const h = await harness();
    const agent = await enrolled(h);
    const call = () => rotateProbe(h, asAgent(agent.agentId, agent.credential));
    for (let i = 0; i < 5; i += 1) expect((await call()).status).not.toBe(429);
    const results = await Promise.all(Array.from({ length: 80 }, call));
    expect(results.some((r) => r.status === 429)).toBe(true);
    const limited = results.find((r) => r.status === 429);
    expect(Number(limited?.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  it('records the throttling in the audit log once, with a count, not once per attempt', async () => {
    const h = await harness();
    const agent = await enrolled(h);
    // Unique per run: the audit rows of earlier runs in the same database must not be counted.
    const attacker = `198.18.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
    for (let i = 0; i < 40; i += 1) {
      const secret = generateSecret(CREDENTIAL_PREFIX).secret;
      secrets.push(secret);
      await rotateProbe(h, asAgent(agent.agentId, secret, attacker));
    }
    h.advanceAudit(61_000);
    await h.audit.flush();
    const rows = await auditRows(
      `action = 'auth.throttled' and details ->> 'source_ip' = $1`,
      [attacker],
    );
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows.length).toBeLessThanOrEqual(2);
    const total = rows.reduce(
      (sum, row) => sum + Number((row.details as { count: number }).count),
      0,
    );
    expect(total).toBeGreaterThan(1);
    expect(total).toBeLessThanOrEqual(30);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// T11 role bypass, over every registered route
// ---------------------------------------------------------------------------------------------------------------

describe('T11 role and authentication bypass on every route', () => {
  const fill = (path: string) =>
    path
      .replace(/\{ip\}/g, '10.123.45.67')
      .replace(/\{[a-z_]+\}/g, randomUUID());

  it('refuses every dashboard route without a session, with an agent credential, and to the wrong role', async () => {
    const h = await harness();
    const agent = await enrolled(h);
    const viewer = await asViewer();
    const dashboardRoutes = h.app.routes.filter(
      (r) => r.guard === 'viewer' || r.guard === 'admin',
    );
    expect(dashboardRoutes.length).toBeGreaterThanOrEqual(8);
    for (const route of dashboardRoutes) {
      const path = fill(route.path);
      const body = route.method === 'GET' ? undefined : {};
      const label = `${route.method} ${route.path}`;
      expect(
        (await request(h, route.method, path, {}, body)).status,
        `${label} anonymous`,
      ).toBe(401);
      expect(
        (
          await request(
            h,
            route.method,
            path,
            { Authorization: `Bearer ${agent.credential}` },
            body,
          )
        ).status,
        `${label} agent credential`,
      ).toBe(401);
      expect(
        (
          await request(
            h,
            route.method,
            path,
            { Authorization: `Bearer ${agent.token}` },
            body,
          )
        ).status,
        `${label} enrollment token`,
      ).toBe(401);
      if (route.guard === 'admin') {
        expect(
          (await request(h, route.method, path, viewer, body)).status,
          `${label} viewer`,
        ).toBe(403);
      }
    }
  });

  it('refuses every agent route without a credential, with a dashboard session and with an enrollment token', async () => {
    const h = await harness();
    const agent = await enrolled(h);
    const session = await sign(ADMIN);
    const agentRoutes = h.app.routes.filter((r) => r.guard === 'agent');
    expect(agentRoutes.length).toBeGreaterThanOrEqual(1);
    for (const route of agentRoutes) {
      const path = fill(route.path);
      const label = `${route.method} ${route.path}`;
      expect(
        (await request(h, route.method, path, {}, {})).status,
        `${label} anonymous`,
      ).toBe(401);
      expect(
        (
          await request(
            h,
            route.method,
            path,
            asAgent(agent.agentId, session, '198.51.100.40'),
            {},
          )
        ).status,
        `${label} session`,
      ).toBe(401);
      expect(
        (
          await request(
            h,
            route.method,
            path,
            asAgent(agent.agentId, agent.token, '198.51.100.41'),
            {},
          )
        ).status,
        `${label} token`,
      ).toBe(401);
    }
  });

  it('records a role denial in the audit log', async () => {
    const h = await harness();
    const denied = await request(
      h,
      'GET',
      '/api/v1/admin/agents',
      await asViewer('198.51.100.77'),
    );
    expect(denied.status).toBe(403);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const rows = await auditRows(
      `action = 'authz.denied' and actor_user_id = $1::uuid`,
      [VIEWER],
    );
    expect(rows.length).toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Malformed input
// ---------------------------------------------------------------------------------------------------------------

describe('malformed input is a 4xx, never a 5xx, and is never echoed', () => {
  it('rejects hostile values in the IP path', async () => {
    const h = await harness();
    const admin = await asAdmin();
    for (const ip of [
      '1.2.3.4%2F32',
      '1.2.3.4%00',
      '0x7f000001',
      '2130706433',
      '127.0.0.1',
      '999.1.1.1',
      '%3Cscript%3Ealert(1)%3C%2Fscript%3E',
      "10.0.0.1'%3B%20drop%20table%20app.machines%3B--",
      'a'.repeat(300),
      '..%2F..%2Fetc%2Fpasswd',
      '2001%3Adb8%3A%3A1',
    ]) {
      const response = await request(
        h,
        'POST',
        `/api/v1/machines/${ip}/agent/revoke`,
        admin,
      );
      expect([400, 404], ip).toContain(response.status);
      const text = await response.text();
      expect(text).not.toContain('<script>');
      expect(text).not.toContain('drop table');
    }
  });

  it('rejects hostile bodies on enrollment without a server error and keeps the token usable', async () => {
    const h = await harness();
    const net = await freshNet(owner);
    const token = await issueToken(h, `${net}.0/24`);
    const good = {
      enrollment_token: token,
      reported_ip: `${net}.5`,
      agent_version: '1',
      os_family: 'linux',
    };
    const cases: Array<[string, unknown, number[]]> = [
      ['array body', [good], [400]],
      ['null body', 'null', [400]],
      ['not json', '{"enrollment_token": ', [400]],
      [
        'prototype pollution key',
        `{"__proto__":{"admin":true},"enrollment_token":"${token}","reported_ip":"${net}.5","agent_version":"1","os_family":"linux"}`,
        [400],
      ],
      ['unknown field', { ...good, machine_id: 'x' }, [400]],
      ['wrong types', { ...good, reported_ip: 12345 }, [400]],
      ['huge string', { ...good, agent_version: 'x'.repeat(100_000) }, [400]],
      ['body over the limit', { ...good, pad: 'x'.repeat(2_000_000) }, [413]],
    ];
    for (const [name, body, allowed] of cases) {
      const response = await request(
        h,
        'POST',
        '/api/v1/agent/enroll',
        {
          'X-Forwarded-For': `203.0.113.${150 + Math.floor(Math.random() * 50)}`,
        },
        body,
      );
      expect(allowed, name).toContain(response.status);
      expect(await response.text(), name).not.toContain(token);
    }
    expect(
      (await enrollRequest(h, token, `${net}.5`, '203.0.113.240')).status,
    ).toBe(201);
  });

  it('keeps hostile text as data: a label with SQL and markup is returned verbatim and nothing is dropped', async () => {
    const h = await harness();
    const label = `x'); drop table app.agents; --<img src=x onerror=alert(1)>`;
    const response = await request(
      h,
      'POST',
      '/api/v1/admin/enrollment-tokens',
      await asAdmin(),
      { bound_cidr: `${await freshNet(owner)}.0/24`, label },
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as { token: string; label: string };
    secrets.push(body.token);
    expect(body.label).toBe(label);
    expect(
      (await owner.query('select count(*)::int as n from app.agents')).rows[0]
        .n,
    ).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// E6-12 the audit view, and T10 leaks
// ---------------------------------------------------------------------------------------------------------------

describe('E6-12 audit view and T10 no secret anywhere', () => {
  it('lists the events newest first with filters and paging, for admins only', async () => {
    const h = await harness();
    // Earlier runs in the same database may have used the same addresses: only look at events from now on.
    const since = new Date(Date.now() - 1000).toISOString();
    const agent = await enrolled(h);
    await request(
      h,
      'POST',
      `/api/v1/machines/${agent.ip}/agent/revoke`,
      await asAdmin(),
    );

    expect(
      (await request(h, 'GET', '/api/v1/admin/audit-events', await asViewer()))
        .status,
    ).toBe(403);
    expect((await request(h, 'GET', '/api/v1/admin/audit-events')).status).toBe(
      401,
    );

    const page = listAuditEventsResponseSchema.parse(
      await (
        await request(
          h,
          'GET',
          '/api/v1/admin/audit-events?limit=5',
          await asAdmin(),
        )
      ).json(),
    );
    expect(page.items.length).toBe(5);
    const ids = page.items.map((e) => e.id);
    expect([...ids].sort((a, b) => b - a)).toEqual(ids);
    expect(page.next_cursor).not.toBeNull();
    const next = listAuditEventsResponseSchema.parse(
      await (
        await request(
          h,
          'GET',
          `/api/v1/admin/audit-events?limit=5&cursor=${page.next_cursor}`,
          await asAdmin(),
        )
      ).json(),
    );
    expect(Math.max(...next.items.map((e) => e.id))).toBeLessThan(
      Math.min(...ids),
    );

    const revoked = listAuditEventsResponseSchema.parse(
      await (
        await request(
          h,
          'GET',
          `/api/v1/admin/audit-events?action=agent.revoked&machine_ip=${agent.ip}&from=${since}`,
          await asAdmin(),
        )
      ).json(),
    );
    expect(revoked.items).toHaveLength(1);
    expect(revoked.items[0]).toMatchObject({
      action: 'agent.revoked',
      actor_type: 'user',
      machine_ip: agent.ip,
    });
    expect(
      (
        await request(
          h,
          'GET',
          '/api/v1/admin/audit-events?cursor=nope',
          await asAdmin(),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await request(
          h,
          'GET',
          '/api/v1/admin/audit-events?actor_type=robot',
          await asAdmin(),
        )
      ).status,
    ).toBe(400);
  });

  it('contains no secret that this whole suite handled: not in the audit log, the audit view, or any log line', async () => {
    const h = await harness();
    const all = listAuditEventsResponseSchema.parse(
      await (
        await request(
          h,
          'GET',
          '/api/v1/admin/audit-events?limit=100',
          await asAdmin(),
        )
      ).json(),
    );
    const viewText = JSON.stringify(all);
    const tableText = (
      await owner.query(
        `select string_agg(coalesce(details::text, '') || coalesce(request_id, '') || action, ' ') as t from app.audit_log`,
      )
    ).rows[0].t as string;
    const logText = apps.map((a) => JSON.stringify(a.lines)).join('\n');
    const real = secrets.filter((s) => s.length > 20);
    expect(real.length).toBeGreaterThan(10);
    for (const secret of real) {
      expect(viewText.includes(secret), 'audit view').toBe(false);
      expect(tableText.includes(secret), 'audit table').toBe(false);
      expect(logText.includes(secret), 'log lines').toBe(false);
    }
    // And nothing shaped like one of our secrets appears either.
    for (const text of [viewText, tableText, logText]) {
      expect(/smd[tc]_[A-Za-z0-9_-]{43}/.test(text)).toBe(false);
    }
  });
});
