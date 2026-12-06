// A1 enrollment end to end against a real database (E6-3): a real token issued through M1, redeemed through A1 by
// concurrent callers, every refusal, and what is (and is never) stored. Needs DATABASE_URL.
import {
  enrollResponseSchema,
  issueTokenResponseSchema,
} from '@smd/api-contracts';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dashboardGuards } from '../auth/guards.js';
import { enrollmentGuard } from '../auth/enrollment-guard.js';
import { createTokenVerifier, issuerFor } from '../auth/token-verifier.js';
import { buildPoolConfig } from '../db/config.js';
import { createDatabase } from '../db/database.js';
import type { Database } from '../db/database.js';
import { createRepositories } from '../repositories/index.js';
import { sha256Hex } from '../security/secrets.js';
import { startTestApp } from '../testing/test-app.js';
import type { TestApp } from '../testing/test-app.js';
import { enrollRoutes } from './enroll.js';
import { enrollmentTokenRoutes } from './enrollment-tokens.js';
import { testSecurity } from '../testing/security.js';
import { freshNet } from '../testing/networks.js';

const url = process.env['DATABASE_URL'];
if (url === undefined)
  throw new Error('DATABASE_URL is not set: see database.integration.test.ts.');

const ISSUER = issuerFor('https://abcdefgh.supabase.co');
const SEEDED_ADMIN = 'a0000000-0000-4000-8000-000000000001';

let db: Database;
let owner: pg.Pool;
let app: TestApp;
let sign: (subject: string) => Promise<string>;

async function issue(cidr: string, hours = 1): Promise<string> {
  const response = await fetch(`${app.url}/api/v1/admin/enrollment-tokens`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${await sign(SEEDED_ADMIN)}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ bound_cidr: cidr, expires_in_hours: hours }),
  });
  expect(response.status).toBe(201);
  return issueTokenResponseSchema.parse(await response.json()).token;
}

const enroll = (token: string, ip: string, extra: object = {}) =>
  fetch(`${app.url}/api/v1/agent/enroll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      enrollment_token: token,
      reported_ip: ip,
      agent_version: '1.0.0',
      os_family: 'linux',
      ...extra,
    }),
  });

async function problemCode(response: Response): Promise<string> {
  const body = (await response.json()) as { code?: string };
  return body.code ?? '';
}

beforeAll(async () => {
  db = createDatabase(buildPoolConfig({ url, nodeEnv: 'test', poolMax: 8 }));
  owner = new pg.Pool({
    connectionString:
      process.env['DATABASE_OWNER_URL'] ??
      'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
    max: 2,
  });
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256' };
  sign = (subject) =>
    new SignJWT({ role: 'authenticated' })
      .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setSubject(subject)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);
  const repositories = createRepositories(db);
  app = await startTestApp({
    routes: [
      ...enrollmentTokenRoutes({ tokens: repositories.enrollmentTokens }),
      ...enrollRoutes({ agents: repositories.agents, ...testSecurity() }),
    ],
    guards: {
      ...dashboardGuards({
        verifier: createTokenVerifier({
          issuer: ISSUER,
          keys: {
            kind: 'resolver',
            getKey: createLocalJWKSet({ keys: [jwk] }),
          },
        }),
        profiles: repositories.profiles,
      }),
      enrollment: enrollmentGuard(testSecurity()),
    },
  });
});

afterAll(async () => {
  await app.close();
  await db.close();
  await owner.end();
});

describe('A1 enroll', () => {
  it('enrolls with a valid token: credential returned once, only its hash stored, machine and history created', async () => {
    const net = await freshNet(owner);
    const token = await issue(`${net}.0/24`);
    const response = await enroll(token, `${net}.5`, {
      hostname: 'lab-host',
      cpu_logical_cores: 4,
      is_vm: false,
    });
    expect(response.status).toBe(201);
    const body = enrollResponseSchema.parse(await response.json());
    expect(body.credential).toMatch(/^smdc_[A-Za-z0-9_-]{43}$/);
    expect(body.machine_ip).toBe(`${net}.5`);
    expect(body.config.intervals_s.heartbeat).toBe(15);

    const { rows } = await owner.query<{
      credential_hash: string;
      bound_cidr: string;
      hostname: string;
      reason: string;
      used: boolean;
    }>(
      `select a.credential_hash, a.bound_cidr::text, m.hostname, h.reason,
              (select used_by_agent_id = a.agent_id from app.enrollment_tokens where token_hash = $2) as used
         from app.agents a
         join app.agent_ip_history h on h.agent_id = a.agent_id and h.ended_at is null
         join app.machines m on m.ip_address = h.machine_ip
        where a.agent_id = $1::uuid`,
      [body.agent_id, sha256Hex(token)],
    );
    expect(rows[0]).toEqual({
      credential_hash: sha256Hex(body.credential),
      bound_cidr: `${net}.0/24`,
      hostname: 'lab-host',
      reason: 'enrollment',
      used: true,
    });

    const leak = await owner.query(
      `select 1 from app.audit_log where details::text like '%' || $1 || '%' or details::text like '%' || $2 || '%'`,
      [token, body.credential],
    );
    expect(leak.rowCount).toBe(0);
    const logs = JSON.stringify(app.lines);
    expect(logs).not.toContain(token);
    expect(logs).not.toContain(body.credential);
  });

  it('lets exactly one of many concurrent redemptions win', async () => {
    const net = await freshNet(owner);
    const token = await issue(`${net}.0/24`);
    const responses = await Promise.all(
      Array.from({ length: 8 }, (_, i) => enroll(token, `${net}.${10 + i}`)),
    );
    const statuses = responses.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    // Every loser is refused. Usually with 409 (token used); a loser whose attempt reaches the handler after five
    // failures on this token were already recorded is refused with 429 by the per-token limit (by design, and it
    // depends on timing), so both are correct here. Never anything else, and never a second winner.
    const losers = statuses.filter((s) => s !== 201);
    expect(losers).toHaveLength(7);
    expect(losers.every((s) => s === 409 || s === 429)).toBe(true);
    const { rows } = await owner.query(
      'select count(*)::int as n from app.agents where agent_id in (select used_by_agent_id from app.enrollment_tokens where token_hash = $1)',
      [sha256Hex(token)],
    );
    expect((rows[0] as { n: number }).n).toBe(1);
    const machines = await owner.query(
      `select count(*)::int as n from app.machines where host(ip_address) like $1`,
      [`${net}.%`],
    );
    expect((machines.rows[0] as { n: number }).n).toBe(1);
  });

  it('serializes redemptions of one token even when they are forced to overlap', async () => {
    // Hold the token row from another connection so that every request is inside the function at the same time.
    const net = await freshNet(owner);
    const token = await issue(`${net}.0/24`);
    const client = await owner.connect();
    const pending: Array<Promise<Response>> = [];
    try {
      await client.query('begin');
      await client.query(
        'select 1 from app.enrollment_tokens where token_hash = $1 for update',
        [sha256Hex(token)],
      );
      for (let i = 0; i < 5; i += 1) {
        pending.push(enroll(token, `${net}.${40 + i}`));
      }
      const state = await Promise.race([
        Promise.allSettled(pending).then(() => 'finished'),
        new Promise((resolve) => setTimeout(() => resolve('waiting'), 700)),
      ]);
      expect(state).toBe('waiting');
    } finally {
      await client.query('commit');
      client.release();
    }
    const statuses = (await Promise.all(pending)).map((r) => r.status).sort();
    expect(statuses).toEqual([201, 409, 409, 409, 409]);
    const agents = await owner.query(
      `select count(*)::int as n from app.agent_ip_history where host(machine_ip) like $1`,
      [`${net}.%`],
    );
    expect((agents.rows[0] as { n: number }).n).toBe(1);
  });

  it('refuses a used token with 409, an unknown token with 401, and a malformed one with 401', async () => {
    const net = await freshNet(owner);
    const token = await issue(`${net}.0/24`);
    expect((await enroll(token, `${net}.5`)).status).toBe(201);
    const again = await enroll(token, `${net}.6`);
    expect(again.status).toBe(409);
    expect(await problemCode(again)).toBe('enrollment_token_used');
    const unknown = await enroll(`smdt_${'A'.repeat(43)}`, `${net}.7`);
    expect(unknown.status).toBe(401);
    expect(await problemCode(unknown)).toBe('enrollment_token_invalid');
    const malformed = await enroll('not-a-token', `${net}.8`);
    expect(malformed.status).toBe(401);
    expect(await problemCode(malformed)).toBe('enrollment_token_invalid');
  });

  it('refuses a revoked token with 410', async () => {
    const net = await freshNet(owner);
    const token = await issue(`${net}.0/24`);
    const list = await fetch(
      `${app.url}/api/v1/admin/enrollment-tokens?limit=1`,
      { headers: { Authorization: `Bearer ${await sign(SEEDED_ADMIN)}` } },
    );
    const { items } = (await list.json()) as { items: Array<{ id: string }> };
    const id = items[0]?.id;
    await db.query('select pg_sleep(0.05)');
    const revoke = await fetch(
      `${app.url}/api/v1/admin/enrollment-tokens/${id}/revoke`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${await sign(SEEDED_ADMIN)}` },
      },
    );
    expect(revoke.status).toBe(200);
    const response = await enroll(token, `${net}.5`);
    expect(response.status).toBe(410);
    expect(await problemCode(response)).toBe('enrollment_token_expired');
  });

  it('refuses an IP outside the token network with 403 and leaves the token usable', async () => {
    const net = await freshNet(owner);
    const other = await freshNet(owner);
    const token = await issue(`${net}.0/24`);
    const refused = await enroll(token, `${other}.5`);
    expect(refused.status).toBe(403);
    expect(await problemCode(refused)).toBe('ip_not_allowed');
    const machines = await owner.query(
      'select 1 from app.machines where host(ip_address) = $1',
      [`${other}.5`],
    );
    expect(machines.rowCount).toBe(0);
    const audit = await owner.query(
      `select 1 from app.audit_log where action = 'ip_claim.rejected' and request_id = $1`,
      [refused.headers.get('x-request-id')],
    );
    expect(audit.rowCount).toBe(1);
    expect((await enroll(token, `${net}.5`)).status).toBe(201);
  });

  it('refuses an IP held by another active agent with 409 and creates nothing', async () => {
    const net = await freshNet(owner);
    const first = await issue(`${net}.0/24`);
    const second = await issue(`${net}.0/24`);
    expect((await enroll(first, `${net}.5`)).status).toBe(201);
    const response = await enroll(second, `${net}.5`);
    expect(response.status).toBe(409);
    expect(await problemCode(response)).toBe('ip_already_claimed');
    const { rows } = await owner.query(
      'select used_at is null as unused from app.enrollment_tokens where token_hash = $1',
      [sha256Hex(second)],
    );
    expect((rows[0] as { unused: boolean }).unused).toBe(true);
  });

  it('answers 400 for a body that is not valid and never echoes the token', async () => {
    const secret = `smdt_${'B'.repeat(43)}`;
    for (const body of [
      { enrollment_token: secret },
      {
        enrollment_token: secret,
        reported_ip: '127.0.0.1',
        agent_version: '1',
        os_family: 'linux',
      },
      {
        enrollment_token: secret,
        reported_ip: '10.0.0.1',
        agent_version: '1',
        os_family: 'macos',
      },
      {
        enrollment_token: secret,
        reported_ip: '10.0.0.1',
        agent_version: '1',
        os_family: 'linux',
        extra: 1,
      },
    ]) {
      const response = await fetch(`${app.url}/api/v1/agent/enroll`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain(secret);
    }
    expect(JSON.stringify(app.lines)).not.toContain(secret);
    expect(randomUUID()).toBeTruthy();
  });
});
