// A3 (metrics ingestion) end to end against a real database as the role smd_api (E7-6), through
// the same `compose` assembly that `index.ts` deploys. Agents are enrolled through the real enrollment route on a
// network nobody used (`freshNet`). Needs DATABASE_URL.
import {
  enrollResponseSchema,
  metricsAckSchema,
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

const CAPS = {
  gpu_status: 'unsupported',
  gpu_vendor: null,
  gpu_count: null,
  gpu_driver_version: null,
  has_load_average: true,
};

const headers = (agent: Agent, credential = agent.credential) => ({
  'Content-Type': 'application/json',
  'X-Agent-Id': agent.agentId,
  Authorization: `Bearer ${credential}`,
});

const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

const batch = (agent: Agent, overrides: Record<string, unknown> = {}) => ({
  batch_id: crypto.randomUUID(),
  sent_at: new Date().toISOString(),
  reported_ip: agent.ip,
  fast: [
    {
      sample_time: iso(4000),
      cpu_pct: 12.5,
      mem_used_bytes: 6_000_000_000,
      mem_total_bytes: 12_000_000_000,
    },
    { sample_time: iso(2000), cpu_pct: null },
  ],
  slow: [{ sample_time: iso(4000), net_rx_bps: 20_000, gpu_util_pct: null }],
  devices: [
    {
      sample_time: iso(4000),
      kind: 'disk',
      device: '/',
      used_bytes: 5,
      total_bytes: 10,
    },
  ],
  ...overrides,
});

const post = (agent: Agent, body: unknown, credential = agent.credential) =>
  fetch(`${app.url}/api/v1/agent/metrics`, {
    method: 'POST',
    headers: headers(agent, credential),
    body: JSON.stringify(body),
  });

const problem = async (response: Response) =>
  (await response.json()) as {
    code?: string;
    errors?: Array<{ path: string }>;
  };

const count = async (table: string, ip: string): Promise<number> =>
  Number(
    (
      await owner.query(
        `select count(*)::int as n from app.${table} where machine_ip = $1`,
        [ip],
      )
    ).rows[0].n,
  );

const moveToHeartbeat = (agent: Agent, ip: string) =>
  fetch(`${app.url}/api/v1/agent/heartbeat`, {
    method: 'POST',
    headers: headers(agent),
    body: JSON.stringify({
      reported_ip: ip,
      agent_version: '1.0.1',
      uptime_seconds: 100,
      sent_at: new Date().toISOString(),
      config_version: 0,
      queue: {
        depth_batches: 0,
        size_bytes: 0,
        oldest_sample_at: null,
        dropped_samples_total: 0,
      },
      capabilities: CAPS,
    }),
  });

describe('A3 metrics ingestion', () => {
  it('stores a batch and acknowledges it with the counts, after the commit (AC1)', async () => {
    const agent = await enroll();
    const response = await post(agent, batch(agent));
    expect(response.status).toBe(200);
    const ack = metricsAckSchema.parse(await response.json());
    expect(ack.already_accepted).toBe(false);
    expect(ack.accepted).toEqual({ fast: 2, slow: 1, devices: 1 });
    expect(ack.duplicate_samples).toBe(0);
    // The acknowledgement means the rows are there.
    expect(await count('metric_samples_fast', agent.ip)).toBe(2);
    expect(await count('metric_samples_slow', agent.ip)).toBe(1);
    expect(await count('metric_device_samples', agent.ip)).toBe(1);
    const stored = await owner.query(
      'select mem_used_pct, cpu_pct from app.metric_samples_fast where machine_ip = $1 order by sampled_at',
      [agent.ip],
    );
    expect(stored.rows[0].mem_used_pct).toBeCloseTo(50);
    expect(stored.rows[1].cpu_pct).toBeNull();
  });

  it('answers a replay with the first counts and stores nothing twice (AC2)', async () => {
    const agent = await enroll();
    const body = batch(agent);
    await post(agent, body);
    const again = await post(agent, body);
    expect(again.status).toBe(200);
    const ack = metricsAckSchema.parse(await again.json());
    expect(ack.already_accepted).toBe(true);
    expect(ack.accepted.fast).toBe(2);
    expect(await count('metric_samples_fast', agent.ip)).toBe(2);
  });

  it('counts samples that already exist as duplicates under a new batch_id', async () => {
    const agent = await enroll();
    const first = batch(agent);
    await post(agent, first);
    const second = { ...first, batch_id: crypto.randomUUID() };
    const ack = metricsAckSchema.parse(
      await (await post(agent, second)).json(),
    );
    expect(ack.accepted).toEqual({ fast: 0, slow: 0, devices: 0 });
    expect(ack.duplicate_samples).toBe(4);
  });

  it('refuses a missing, wrong or revoked credential (AC3)', async () => {
    const agent = await enroll();
    const none = await fetch(`${app.url}/api/v1/agent/metrics`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(batch(agent)),
    });
    expect(none.status).toBe(401);
    const wrong = await post(agent, batch(agent), 'smdc_wrong');
    expect(wrong.status).toBe(401);
    await owner.query(
      "update app.agents set status = 'revoked', revoked_at = now() where agent_id = $1",
      [agent.agentId],
    );
    const revoked = await post(agent, batch(agent));
    expect(revoked.status).toBe(401);
    expect((await problem(revoked)).code).toBe('credential_revoked');
    expect(await count('metric_samples_fast', agent.ip)).toBe(0);
  });

  it('rejects a bad batch whole, with the failing field paths (AC4)', async () => {
    const agent = await enroll();
    const cases: Array<[string, unknown, string]> = [
      [
        'unknown field',
        batch(agent, { command_line: 'x' }),
        'validation_failed',
      ],
      [
        'unknown sample field',
        batch(agent, { fast: [{ sample_time: iso(1000), hostname: 'x' }] }),
        'validation_failed',
      ],
      [
        'out of range',
        batch(agent, { fast: [{ sample_time: iso(1000), cpu_pct: 101 }] }),
        'validation_failed',
      ],
      [
        'memory above total',
        batch(agent, {
          fast: [
            {
              sample_time: iso(1000),
              mem_used_bytes: 9,
              mem_total_bytes: 3,
            },
          ],
        }),
        'validation_failed',
      ],
      [
        'empty',
        batch(agent, { fast: [], slow: [], devices: [] }),
        'empty_batch',
      ],
      [
        'future',
        batch(agent, {
          fast: [
            { sample_time: new Date(Date.now() + 3_600_000).toISOString() },
          ],
        }),
        'sample_in_future',
      ],
      [
        'too old',
        batch(agent, {
          fast: [{ sample_time: iso(40 * 86_400_000), cpu_pct: 1 }],
        }),
        'sample_too_old',
      ],
      [
        'too many',
        batch(agent, {
          fast: Array.from({ length: 501 }, (_, i) => ({
            sample_time: iso(1000 + i * 2000),
          })),
        }),
        'batch_too_large',
      ],
    ];
    for (const [label, body, code] of cases) {
      const response = await post(agent, body);
      expect(response.status, label).toBe(400);
      expect((await problem(response)).code, label).toBe(code);
    }
    expect(await count('metric_samples_fast', agent.ip)).toBe(0);
    const invalid = await post(agent, '{not json');
    expect(invalid.status).toBe(400);
  });

  it('names the failing sample in the error (AC4)', async () => {
    const agent = await enroll();
    const response = await post(
      agent,
      batch(agent, {
        fast: [
          { sample_time: iso(1000) },
          { sample_time: iso(500), cpu_pct: -1 },
        ],
      }),
    );
    const body = await problem(response);
    expect(body.errors?.map((e) => e.path)).toContain('fast[1].cpu_pct');
  });

  it('refuses a reported IP the agent does not hold with a retryable 409 (AC5)', async () => {
    const agent = await enroll();
    const response = await post(
      agent,
      batch(agent, { reported_ip: `${agent.net}.77` }),
    );
    expect(response.status).toBe(409);
    expect((await problem(response)).code).toBe('agent_ip_mismatch');
    expect(await count('metric_samples_fast', `${agent.net}.77`)).toBe(0);
  });

  it('files queued samples under an older IP only when the agent held it (AC6)', async () => {
    const agent = await enroll();
    const oldIp = agent.ip;
    const newIp = `${agent.net}.10`;
    const moved = await moveToHeartbeat(agent, newIp);
    expect(moved.status).toBe(200);
    const queued = batch(
      { ...agent, ip: newIp },
      {
        collected_ip: oldIp,
        fast: [{ sample_time: iso(1000), cpu_pct: 3 }],
        slow: [],
        devices: [],
      },
    );
    // Taken a moment ago, while the agent held the old IP: inside the skew window of the change.
    const ok = await post(agent, queued);
    expect(ok.status).toBe(200);
    expect(await count('metric_samples_fast', oldIp)).toBe(1);
    expect(await count('metric_samples_fast', newIp)).toBe(0);

    // An IP the agent never held, and one that belongs to another agent.
    const other = await enroll();
    for (const ip of [`${agent.net}.99`, other.ip]) {
      const response = await post(
        agent,
        batch({ ...agent, ip: newIp }, { collected_ip: ip }),
      );
      expect(response.status).toBe(400);
      expect((await problem(response)).code).toBe('collected_ip_not_held');
    }
    expect(await count('metric_samples_fast', other.ip)).toBe(0);
  });

  it('does not let one agent use the batch_id of another', async () => {
    const a = await enroll();
    const b = await enroll();
    const body = batch(a);
    await post(a, body);
    const response = await post(b, { ...batch(b), batch_id: body.batch_id });
    expect(response.status).toBe(400);
    expect(await count('metric_samples_fast', b.ip)).toBe(0);
  });

  it('keeps the batch retryable when a sample day has no partition (503) and writes nothing', async () => {
    const agent = await enroll();
    const body = batch(agent, {
      fast: [
        { sample_time: iso(1000), cpu_pct: 1 },
        { sample_time: iso(20 * 86_400_000), cpu_pct: 2 },
      ],
      slow: [],
      devices: [],
    });
    const response = await post(agent, body);
    expect(response.status).toBe(503);
    expect(await count('metric_samples_fast', agent.ip)).toBe(0);
    const ledger = await owner.query(
      'select 1 from app.ingest_batches where batch_id = $1',
      [body.batch_id],
    );
    expect(ledger.rowCount).toBe(0);
  });

  it('is not reachable with a dashboard session', async () => {
    const response = await asUser('POST', '/api/v1/agent/metrics', ADMIN, {});
    expect([401, 403]).toContain(response.status);
  });
});
