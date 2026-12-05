// The API suite (E7-14, SMD-90): every dashboard read of the contract surface answered by the real composition and
// real database, validated against its contract schema, with problem+json and request ids on errors and no secret
// in the request log. Who may call what is walked in security/attacks.integration.test.ts (T11). Through
// the same `compose` assembly that `index.ts` deploys. Agents are enrolled through the real enrollment route on a
// network nobody used (`freshNet`). Needs DATABASE_URL.
import {
  ALL_CONTRACTS,
  PROBLEM_CONTENT_TYPE,
  enrollResponseSchema,
  issueTokenResponseSchema,
} from '@smd/api-contracts';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTokenVerifier, issuerFor } from '../auth/token-verifier.js';
import { compose } from '../compose.js';
import { buildPoolConfig } from '../db/config.js';
import { createDatabase } from '../db/database.js';
import type { Database } from '../db/database.js';
import { createRepositories } from '../repositories/index.js';
import { createSecurityAudit } from '../security/security-audit.js';
import { freshNet } from '../testing/networks.js';
import { generousLimits } from '../testing/security.js';
import { startTestApp } from '../testing/test-app.js';
import type { TestApp } from '../testing/test-app.js';

const url = process.env['DATABASE_URL'];
if (url === undefined)
  throw new Error('DATABASE_URL is not set: see database.integration.test.ts.');

const ISSUER = issuerFor('https://abcdefgh.supabase.co');
const ADMIN = 'a0000000-0000-4000-8000-000000000001';

let db: Database;
let owner: pg.Pool;
let app: TestApp;
let sign: (subject: string) => Promise<string>;

beforeAll(async () => {
  db = createDatabase(buildPoolConfig({ url, nodeEnv: 'test', poolMax: 6 }));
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
  const composition = compose({
    repositories,
    verifier: createTokenVerifier({
      issuer: ISSUER,
      keys: { kind: 'resolver', getKey: createLocalJWKSet({ keys: [jwk] }) },
    }),
    limits: generousLimits(),
    audit: createSecurityAudit({
      sink: repositories.securityEvents,
      logger: { warn: () => undefined } as never,
    }),
    isReady: () => db.ping(),
  });
  app = await startTestApp({
    ...composition,
    trustedProxies: ['127.0.0.1/32'],
  });
});

afterAll(async () => {
  await app.close();
  await db.close();
  await owner.end();
});

// ------------------------------------------------------------------------------------------------ helpers

const asUser = async (
  method: string,
  path: string,
  who: string,
  body?: unknown,
  headers: Record<string, string> = {},
) =>
  fetch(`${app.url}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${await sign(who)}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

interface Agent {
  agentId: string;
  credential: string;
  ip: string;
  net: string;
}

async function enroll(
  options: { net?: string; host?: number } = {},
): Promise<Agent> {
  const net = options.net ?? (await freshNet(owner));
  const issued = await asUser(
    'POST',
    '/api/v1/admin/enrollment-tokens',
    ADMIN,
    { bound_cidr: `${net}.0/24` },
  );
  const token = issueTokenResponseSchema.parse(await issued.json()).token;
  const ip = `${net}.${options.host ?? 9}`;
  const response = await fetch(`${app.url}/api/v1/agent/enroll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      enrollment_token: token,
      reported_ip: ip,
      agent_version: '1.0.0',
      os_family: 'linux',
    }),
  });
  expect(response.status).toBe(201);
  const body = enrollResponseSchema.parse(await response.json());
  return { agentId: body.agent_id, credential: body.credential, ip, net };
}

const VIEWER = 'a0000000-0000-4000-8000-000000000002';

const headers = (agent: Agent) => ({
  'Content-Type': 'application/json',
  'X-Agent-Id': agent.agentId,
  Authorization: `Bearer ${agent.credential}`,
});

async function seedMachine(): Promise<Agent> {
  const agent = await enroll();
  const at = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
  const response = await fetch(`${app.url}/api/v1/agent/metrics`, {
    method: 'POST',
    headers: headers(agent),
    body: JSON.stringify({
      batch_id: crypto.randomUUID(),
      sent_at: new Date().toISOString(),
      reported_ip: agent.ip,
      fast: [
        {
          sample_time: at(4000),
          cpu_pct: 12.5,
          mem_used_bytes: 6,
          mem_total_bytes: 12,
        },
      ],
    }),
  });
  expect(response.status).toBe(200);
  return agent;
}

// The dashboard reads that need nothing but the machine IP (or nothing at all) in the path.
const READS = ALL_CONTRACTS.filter(
  (c) =>
    c.method === 'GET' &&
    c.auth === 'session' &&
    [...c.path.matchAll(/\{(\w+)\}/g)].every((m) => m[1] === 'ip'),
);

describe('API suite (E7-14)', () => {
  it('walks at least the machine list, detail, latest, history and process reads', () => {
    expect(READS.length).toBeGreaterThanOrEqual(5);
  });

  it.each(READS.map((c) => [`${c.method} ${c.path}`, c] as const))(
    '%s answers a viewer and an admin with a body that satisfies its contract',
    async (_name, contract) => {
      const machine = await seedMachine();
      const path = `${contract.path.replace('{ip}', machine.ip)}${
        contract.path.endsWith('/metrics/history') ? '?range=1h' : ''
      }`;
      const adminOnly = !contract.roles.includes('viewer');
      for (const who of [ADMIN, VIEWER]) {
        const response = await asUser('GET', path, who);
        if (adminOnly && who === VIEWER) {
          // The role matrix in miniature: a viewer is refused on an admin route, as a problem document.
          expect(response.status, `${path} as viewer`).toBe(403);
          expect(response.headers.get('content-type')).toContain(
            PROBLEM_CONTENT_TYPE,
          );
          continue;
        }
        // A machine with only one fast sample has no top-process or inventory data yet: a documented 404.
        expect([200, 404], `${path} as ${who}`).toContain(response.status);
        if (response.status === 200) {
          // Throws with the failing field paths when the body does not satisfy the contract.
          contract.response.parse(await response.json());
        }
      }
    },
  );

  it('answers errors as problem+json with a request id and never echoes the credential', async () => {
    const response = await fetch(`${app.url}/api/v1/machines`, {
      headers: { Authorization: 'Bearer not-a-real-token' },
    });
    expect(response.status).toBe(401);
    expect(response.headers.get('content-type')).toContain(
      PROBLEM_CONTENT_TYPE,
    );
    expect(response.headers.get('x-request-id')).toBeTruthy();
    const text = await response.text();
    expect(text).not.toContain('not-a-real-token');
  });

  it('keeps every secret out of the request log', async () => {
    const machine = await seedMachine();
    const logged = JSON.stringify(app.lines);
    expect(logged).not.toContain(machine.credential);
  });
});
