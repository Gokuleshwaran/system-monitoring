// The agent guard against a real database (E6-4): a credential issued by A1 authenticates, a revocation applies on
// the very next request, and a wrong secret never says more than credential_invalid. Needs DATABASE_URL.
import {
  enrollResponseSchema,
  heartbeatContract,
  issueTokenResponseSchema,
} from '@smd/api-contracts';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPoolConfig } from '../db/config.js';
import { createDatabase } from '../db/database.js';
import type { Database } from '../db/database.js';
import { defineRoute } from '../http/routes.js';
import { createRepositories } from '../repositories/index.js';
import { enrollRoutes } from '../routes/enroll.js';
import { enrollmentTokenRoutes } from '../routes/enrollment-tokens.js';
import { generateSecret, CREDENTIAL_PREFIX } from '../security/secrets.js';
import { startTestApp } from '../testing/test-app.js';
import type { TestApp } from '../testing/test-app.js';
import { agentGuard } from './agent-guard.js';
import { enrollmentGuard } from './enrollment-guard.js';
import { dashboardGuards } from './guards.js';
import { createTokenVerifier, issuerFor } from './token-verifier.js';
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
      defineRoute({
        contract: heartbeatContract,
        handler: (req, res) => {
          res.json({ agent_id: req.agent?.agentId });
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

async function enrollNewAgent(): Promise<{
  agentId: string;
  credential: string;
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
  const response = await fetch(`${app.url}/api/v1/agent/enroll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      enrollment_token: token,
      reported_ip: `${net}.9`,
      agent_version: '1.0.0',
      os_family: 'linux',
    }),
  });
  expect(response.status).toBe(201);
  const body = enrollResponseSchema.parse(await response.json());
  return { agentId: body.agent_id, credential: body.credential };
}

const heartbeat = (agentId: string, credential: string) =>
  fetch(`${app.url}${heartbeatContract.path}`, {
    method: heartbeatContract.method,
    headers: {
      'Content-Type': 'application/json',
      'X-Agent-Id': agentId,
      Authorization: `Bearer ${credential}`,
    },
    body: '{}',
  });

describe('agent authentication with a real database', () => {
  it('authenticates the credential issued at enrollment and nothing else', async () => {
    const agent = await enrollNewAgent();
    const ok = await heartbeat(agent.agentId, agent.credential);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ agent_id: agent.agentId });

    const wrong = await heartbeat(
      agent.agentId,
      generateSecret(CREDENTIAL_PREFIX).secret,
    );
    expect(wrong.status).toBe(401);
    expect(((await wrong.json()) as { code: string }).code).toBe(
      'credential_invalid',
    );
    // Another agent's id with this agent's credential is just as invalid.
    const other = await enrollNewAgent();
    const crossed = await heartbeat(other.agentId, agent.credential);
    expect(((await crossed.json()) as { code: string }).code).toBe(
      'credential_invalid',
    );
  });

  it('applies a revocation on the next request, and only reveals it to the real credential', async () => {
    const agent = await enrollNewAgent();
    expect((await heartbeat(agent.agentId, agent.credential)).status).toBe(200);
    await owner.query(
      `update app.agents set status = 'revoked', revoked_at = now() where agent_id = $1::uuid`,
      [agent.agentId],
    );
    const real = await heartbeat(agent.agentId, agent.credential);
    expect(real.status).toBe(401);
    expect(((await real.json()) as { code: string }).code).toBe(
      'credential_revoked',
    );
    const guess = await heartbeat(
      agent.agentId,
      generateSecret(CREDENTIAL_PREFIX).secret,
    );
    expect(((await guess.json()) as { code: string }).code).toBe(
      'credential_invalid',
    );
  });
});
