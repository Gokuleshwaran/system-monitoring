// The agent lifecycle end to end against a real database (E6-6, E6-7): two-phase rotation with its grace period and
// its expiry, immediate rotation, revocation, and recovery by re-enrollment on the same IP. Needs DATABASE_URL.
import {
  enrollResponseSchema,
  heartbeatContract,
  issueTokenResponseSchema,
  listAgentsResponseSchema,
  rotateCredentialResponseSchema,
} from '@smd/api-contracts';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentGuard } from '../auth/agent-guard.js';
import { enrollmentGuard } from '../auth/enrollment-guard.js';
import { dashboardGuards } from '../auth/guards.js';
import { createTokenVerifier, issuerFor } from '../auth/token-verifier.js';
import { buildPoolConfig } from '../db/config.js';
import { createDatabase } from '../db/database.js';
import type { Database } from '../db/database.js';
import { defineRoute } from '../http/routes.js';
import { createRepositories } from '../repositories/index.js';
import { agentAdminRoutes } from './agent-admin.js';
import { credentialRotationRoutes } from './credential-rotation.js';
import { enrollRoutes } from './enroll.js';
import { enrollmentTokenRoutes } from './enrollment-tokens.js';
import { CREDENTIAL_PREFIX, generateSecret } from '../security/secrets.js';
import { startTestApp } from '../testing/test-app.js';
import type { TestApp } from '../testing/test-app.js';
import { testSecurity } from '../testing/security.js';
import { freshNet } from '../testing/networks.js';

const url = process.env['DATABASE_URL'];
if (url === undefined)
  throw new Error('DATABASE_URL is not set: see database.integration.test.ts.');

const ISSUER = issuerFor('https://abcdefgh.supabase.co');
const SEEDED_ADMIN = 'a0000000-0000-4000-8000-000000000001';
const SEEDED_VIEWER = 'a0000000-0000-4000-8000-000000000002';

let db: Database;
let owner: pg.Pool;
let app: TestApp;
let sign: (subject: string) => Promise<string>;

beforeAll(async () => {
  db = createDatabase(buildPoolConfig({ url, nodeEnv: 'test', poolMax: 4 }));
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
      ...agentAdminRoutes({ agents: repositories.agentAdmin }),
      ...credentialRotationRoutes({ agents: repositories.agents }),
      // Stands in for the heartbeat (E7): shows what the agent guard attached.
      defineRoute({
        contract: heartbeatContract,
        handler: (req, res) => {
          res.json({
            agent_id: req.agent?.agentId,
            rotate_credential: req.agent?.rotateCredential,
          });
        },
      }),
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
      ...agentGuard({ agents: repositories.agents, ...testSecurity() }),
      enrollment: enrollmentGuard(testSecurity()),
    },
  });
});

afterAll(async () => {
  await app.close();
  await db.close();
  await owner.end();
});

const admin = async (method: string, path: string, who = SEEDED_ADMIN) =>
  fetch(`${app.url}${path}`, {
    method,
    headers: { Authorization: `Bearer ${await sign(who)}` },
  });

async function enrollAgent(): Promise<{
  agentId: string;
  credential: string;
  ip: string;
  net: string;
}> {
  const net = await freshNet(owner);
  const issued = await fetch(`${app.url}/api/v1/admin/enrollment-tokens`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${await sign(SEEDED_ADMIN)}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ bound_cidr: `${net}.0/24` }),
  });
  const token = issueTokenResponseSchema.parse(await issued.json()).token;
  const ip = `${net}.9`;
  const response = await enrollWith(token, ip);
  expect(response.status).toBe(201);
  const body = enrollResponseSchema.parse(await response.json());
  return { agentId: body.agent_id, credential: body.credential, ip, net };
}

const enrollWith = (token: string, ip: string) =>
  fetch(`${app.url}/api/v1/agent/enroll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      enrollment_token: token,
      reported_ip: ip,
      agent_version: '1.0.0',
      os_family: 'linux',
    }),
  });

const asAgent = (
  method: string,
  path: string,
  agentId: string,
  credential: string,
  body?: unknown,
) =>
  fetch(`${app.url}${path}`, {
    method,
    headers: {
      'X-Agent-Id': agentId,
      Authorization: `Bearer ${credential}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const probe = (agentId: string, credential: string) =>
  asAgent('POST', heartbeatContract.path, agentId, credential, {});
const code = async (response: Response) =>
  ((await response.json()) as { code?: string }).code;
const rotate = (agentId: string, credential: string, newHash: string) =>
  asAgent('POST', '/api/v1/agent/credential/rotate', agentId, credential, {
    new_credential_hash: newHash,
  });
const actionCount = async (action: string, agentId: string) =>
  Number(
    (
      await owner.query(
        `select count(*)::int as n from app.audit_log
          where action = $1 and (actor_agent_id::text = $2 or details ->> 'agent_id' = $2)`,
        [action, agentId],
      )
    ).rows[0].n,
  );

describe('two-phase credential rotation', () => {
  it('requests, registers, accepts both credentials during the grace period, then promotes the new one', async () => {
    const agent = await enrollAgent();
    const next = generateSecret(CREDENTIAL_PREFIX);

    // Not asked yet: the agent cannot rotate on its own.
    const unasked = await rotate(agent.agentId, agent.credential, next.hash);
    expect(unasked.status).toBe(409);
    expect(await code(unasked)).toBe('rotation_not_requested');

    const ask = await admin(
      'POST',
      `/api/v1/machines/${agent.ip}/agent/request-rotation`,
    );
    expect(ask.status).toBe(200);
    expect(((await ask.json()) as { rotation: string }).rotation).toBe(
      'requested',
    );
    const flagged = (await (
      await probe(agent.agentId, agent.credential)
    ).json()) as { rotate_credential: boolean };
    expect(flagged.rotate_credential).toBe(true);

    const registered = await rotate(agent.agentId, agent.credential, next.hash);
    expect(registered.status).toBe(200);
    const { rotation_expires_at } = (await registered.json()) as {
      rotation_expires_at: string;
    };
    const minutes = (Date.parse(rotation_expires_at) - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(9);
    expect(minutes).toBeLessThanOrEqual(10.1);
    // Repeating the call (a lost response) is fine and changes nothing.
    const again = await rotate(agent.agentId, agent.credential, next.hash);
    expect(
      ((await again.json()) as { rotation_expires_at: string })
        .rotation_expires_at,
    ).toBe(rotation_expires_at);

    // During the grace period the flag is off, and the current credential still works.
    const during = (await (
      await probe(agent.agentId, agent.credential)
    ).json()) as { rotate_credential: boolean };
    expect(during.rotate_credential).toBe(false);
    const listed = listAgentsResponseSchema.parse(
      await (await admin('GET', '/api/v1/admin/agents?limit=100')).json(),
    );
    expect(
      listed.items.find((a) => a.agent_id === agent.agentId),
    ).toMatchObject({
      rotation: 'pending',
      machine_ip: agent.ip,
      bound_cidr: `${agent.net}.0/24`,
    });

    // First use of the new credential promotes it; the old one dies from that moment.
    expect((await probe(agent.agentId, next.secret)).status).toBe(200);
    const old = await probe(agent.agentId, agent.credential);
    expect(old.status).toBe(401);
    expect(await code(old)).toBe('credential_invalid');
    expect((await probe(agent.agentId, next.secret)).status).toBe(200);

    const after = listAgentsResponseSchema.parse(
      await (await admin('GET', '/api/v1/admin/agents?limit=100')).json(),
    );
    const item = after.items.find((a) => a.agent_id === agent.agentId);
    expect(item?.rotation).toBe('none');
    expect(item?.credential_rotated_at).not.toBeNull();
    for (const action of [
      'credential.rotation_requested',
      'credential.rotation_pending',
      'credential.rotated',
    ]) {
      expect(await actionCount(action, agent.agentId), action).toBe(1);
    }
    // Only digests are stored: neither secret appears anywhere in the audit log.
    const leak = await owner.query(
      `select 1 from app.audit_log where details::text like '%' || $1 || '%' or details::text like '%' || $2 || '%'`,
      [next.secret, agent.credential],
    );
    expect(leak.rowCount).toBe(0);
    expect(JSON.stringify(app.lines)).not.toContain(next.secret);
  });

  it('refuses a new credential sent in plain text or equal to the current one', async () => {
    const agent = await enrollAgent();
    await admin('POST', `/api/v1/machines/${agent.ip}/agent/request-rotation`);
    const plain = await asAgent(
      'POST',
      '/api/v1/agent/credential/rotate',
      agent.agentId,
      agent.credential,
      { new_credential_hash: generateSecret(CREDENTIAL_PREFIX).secret },
    );
    expect(plain.status).toBe(400);
    const { createHash } = await import('node:crypto');
    const same = await rotate(
      agent.agentId,
      agent.credential,
      createHash('sha256').update(agent.credential).digest('hex'),
    );
    expect(same.status).toBe(400);
  });

  it('lets an unused pending credential expire: the old one stays valid, the pending one is refused, the agent is asked again', async () => {
    const agent = await enrollAgent();
    const next = generateSecret(CREDENTIAL_PREFIX);
    await admin('POST', `/api/v1/machines/${agent.ip}/agent/request-rotation`);
    expect(
      (await rotate(agent.agentId, agent.credential, next.hash)).status,
    ).toBe(200);
    await owner.query(
      `update app.agents set next_credential_expires_at = now() - interval '1 minute' where agent_id = $1::uuid`,
      [agent.agentId],
    );
    const refused = await probe(agent.agentId, next.secret);
    expect(refused.status).toBe(401);
    expect(await code(refused)).toBe('credential_invalid');
    const ok = (await (
      await probe(agent.agentId, agent.credential)
    ).json()) as {
      rotate_credential: boolean;
    };
    // The old credential works, the expiry is audited once, and the heartbeat asks again.
    expect(ok.rotate_credential).toBe(true);
    expect(
      await actionCount('credential.rotation_expired', agent.agentId),
    ).toBe(1);
  });
});

describe('immediate rotation (M6)', () => {
  it('kills the old credential at once and returns the new one once', async () => {
    const agent = await enrollAgent();
    const response = await admin(
      'POST',
      `/api/v1/machines/${agent.ip}/agent/rotate-credential`,
    );
    expect(response.status).toBe(200);
    const body = rotateCredentialResponseSchema.parse(await response.json());
    expect(body.credential).toMatch(/^smdc_[A-Za-z0-9_-]{43}$/);
    const old = await probe(agent.agentId, agent.credential);
    expect(await code(old)).toBe('credential_invalid');
    expect((await probe(agent.agentId, body.credential)).status).toBe(200);
    expect(JSON.stringify(app.lines)).not.toContain(body.credential);
  });
});

describe('revocation and recovery (M5, E6-7)', () => {
  it('revokes at once, frees the IP, and lets a new token and agent take it over', async () => {
    const agent = await enrollAgent();
    expect((await probe(agent.agentId, agent.credential)).status).toBe(200);

    const revoke = await admin(
      'POST',
      `/api/v1/machines/${agent.ip}/agent/revoke`,
    );
    expect(revoke.status).toBe(200);
    const revoked = await probe(agent.agentId, agent.credential);
    expect(revoked.status).toBe(401);
    expect(await code(revoked)).toBe('credential_revoked');
    const again = await admin(
      'POST',
      `/api/v1/machines/${agent.ip}/agent/revoke`,
    );
    expect(again.status).toBe(404);
    expect(await code(again)).toBe('no_active_agent');

    // Recovery: a new token enrolls a new agent on the same IP; the old record and its history stay.
    const issued = await fetch(`${app.url}/api/v1/admin/enrollment-tokens`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${await sign(SEEDED_ADMIN)}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ bound_cidr: `${agent.net}.0/24` }),
    });
    const token = issueTokenResponseSchema.parse(await issued.json()).token;
    const reenroll = await enrollWith(token, agent.ip);
    expect(reenroll.status).toBe(201);
    const fresh = enrollResponseSchema.parse(await reenroll.json());
    expect(fresh.agent_id).not.toBe(agent.agentId);
    const { rows } = await owner.query<{ reason: string; open: boolean }>(
      `select reason, ended_at is null as open from app.agent_ip_history
        where host(machine_ip) = $1 order by id`,
      [agent.ip],
    );
    expect(rows).toEqual([
      { reason: 'enrollment', open: false },
      { reason: 'reinstall', open: true },
    ]);
    // The new agent works; the revoked one stays revoked.
    expect((await probe(fresh.agent_id, fresh.credential)).status).toBe(200);
    expect(await code(await probe(agent.agentId, agent.credential))).toBe(
      'credential_revoked',
    );
    expect(await actionCount('agent.revoked', agent.agentId)).toBe(1);
  });
});

describe('who may use the lifecycle routes', () => {
  it('is admin only: 403 for a viewer, 401 without a session, 400 for a bad IP', async () => {
    const agent = await enrollAgent();
    for (const [method, path] of [
      ['GET', '/api/v1/admin/agents'],
      ['POST', `/api/v1/machines/${agent.ip}/agent/revoke`],
      ['POST', `/api/v1/machines/${agent.ip}/agent/rotate-credential`],
      ['POST', `/api/v1/machines/${agent.ip}/agent/request-rotation`],
    ] as const) {
      expect((await admin(method, path, SEEDED_VIEWER)).status, path).toBe(403);
      expect((await fetch(`${app.url}${path}`, { method })).status, path).toBe(
        401,
      );
    }
    expect(
      (await admin('POST', '/api/v1/machines/not-an-ip/agent/revoke')).status,
    ).toBe(400);
    expect(
      (await admin('POST', '/api/v1/machines/10.250.250.250/agent/revoke'))
        .status,
    ).toBe(404);
    // The viewer's attempt changed nothing.
    expect((await probe(agent.agentId, agent.credential)).status).toBe(200);
  });
});
