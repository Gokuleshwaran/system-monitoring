// Ingestion hardening (E7-13, SMD-89): concurrent identical batches, replay after a lost acknowledgement,
// out-of-order and overlapping batches, and a seeded randomized duplicate/reorder run, against a real database as
// the role smd_api, through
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

const headers = (agent: Agent, credential = agent.credential) => ({
  'Content-Type': 'application/json',
  'X-Agent-Id': agent.agentId,
  Authorization: `Bearer ${credential}`,
});

const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

const post = (agent: Agent, body: unknown, credential = agent.credential) =>
  fetch(`${app.url}/api/v1/agent/metrics`, {
    method: 'POST',
    headers: headers(agent, credential),
    body: JSON.stringify(body),
  });

const count = async (table: string, ip: string): Promise<number> =>
  Number(
    (
      await owner.query(
        `select count(*)::int as n from app.${table} where machine_ip = $1`,
        [ip],
      )
    ).rows[0].n,
  );

// A small seeded generator, so a failing run can be repeated exactly: the seed is in the failure message.
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const fastAt = (msAgo: number) => ({
  sample_time: iso(msAgo),
  cpu_pct: 10,
  mem_used_bytes: 1,
  mem_total_bytes: 2,
});

const batchOf = (agent: Agent, times: number[]) => ({
  batch_id: crypto.randomUUID(),
  sent_at: new Date().toISOString(),
  reported_ip: agent.ip,
  fast: times.map(fastAt),
});

const ackOf = async (response: Response) =>
  metricsAckSchema.parse(await response.json());

describe('ingestion hardening (E7-13)', () => {
  it('stores a batch sent many times at once exactly once (concurrent identical batch_id)', async () => {
    const agent = await enroll();
    const body = batchOf(agent, [9000, 7000, 5000]);
    const responses = await Promise.all(
      Array.from({ length: 8 }, () => post(agent, body)),
    );
    const statuses = responses.map((r) => r.status);
    // Every request is answered: 200 (first or stored answer). A retryable conflict (409/503) is also allowed for
    // a request that lost the race, but then a resend must return the stored answer.
    for (const status of statuses) expect([200, 409, 503]).toContain(status);
    const accepted = (
      await Promise.all(
        responses.filter((r) => r.status === 200).map((r) => ackOf(r)),
      )
    ).filter((ack) => !ack.already_accepted);
    expect(accepted).toHaveLength(1);
    expect(await count('metric_samples_fast', agent.ip)).toBe(3);
    const resend = await ackOf(await post(agent, body));
    expect(resend.already_accepted).toBe(true);
    expect(resend.accepted.fast).toBe(3);
    expect(await count('metric_samples_fast', agent.ip)).toBe(3);
  });

  it('answers a replay after a lost acknowledgement with the original counts', async () => {
    const agent = await enroll();
    const body = batchOf(agent, [8000, 6000]);
    // The response is read and thrown away, as if the connection broke after the commit.
    const first = await post(agent, body);
    expect(first.status).toBe(200);
    const original = await ackOf(first.clone());
    const replay = await ackOf(await post(agent, body));
    expect(replay.already_accepted).toBe(true);
    expect(replay.accepted).toEqual(original.accepted);
    expect(await count('metric_samples_fast', agent.ip)).toBe(2);
  });

  it('accepts an older batch after a newer one and stores both', async () => {
    const agent = await enroll();
    const newer = batchOf(agent, [2000, 1000]);
    const older = batchOf(agent, [20_000, 19_000]);
    expect((await post(agent, newer)).status).toBe(200);
    const ack = await ackOf(await post(agent, older));
    expect(ack.accepted.fast).toBe(2);
    expect(await count('metric_samples_fast', agent.ip)).toBe(4);
  });

  it('skips the samples that overlap an earlier batch and counts them as duplicates', async () => {
    const agent = await enroll();
    // The two batches share the sample times of b and c (same times, so the same samples).
    const times = { a: 3000, b: 4000, c: 5000, d: 6000 };
    const sampleTimes = Object.fromEntries(
      Object.entries(times).map(([k, v]) => [k, iso(v)]),
    );
    const make = (keys: Array<keyof typeof times>) => ({
      batch_id: crypto.randomUUID(),
      sent_at: new Date().toISOString(),
      reported_ip: agent.ip,
      fast: keys.map((k) => ({
        sample_time: sampleTimes[k],
        cpu_pct: 1,
        mem_used_bytes: 1,
        mem_total_bytes: 2,
      })),
    });
    expect((await post(agent, make(['a', 'b', 'c']))).status).toBe(200);
    const ack = await ackOf(await post(agent, make(['b', 'c', 'd'])));
    expect(ack.accepted.fast).toBe(1);
    expect(ack.duplicate_samples).toBe(2);
    expect(await count('metric_samples_fast', agent.ip)).toBe(4);
  });

  it.each([11, 2026, 90210])(
    'ends with every distinct sample stored once after random duplicates and reordering (seed %i)',
    async (seed) => {
      const agent = await enroll();
      const random = mulberry32(seed);
      // 12 distinct sample times, cut into 6 batches of 2.
      const times = Array.from({ length: 12 }, (_, i) => 3_000 + i * 1_000);
      const batches = Array.from({ length: 6 }, (_, i) =>
        batchOf(agent, times.slice(i * 2, i * 2 + 2)),
      );
      // Each batch is sent one to three times; the whole list is shuffled (Fisher-Yates with the seeded generator).
      const sends = batches.flatMap((b) =>
        Array.from({ length: 1 + Math.floor(random() * 3) }, () => b),
      );
      for (let i = sends.length - 1; i > 0; i -= 1) {
        const j = Math.floor(random() * (i + 1));
        [sends[i], sends[j]] = [sends[j]!, sends[i]!];
      }
      for (const body of sends) {
        const response = await post(agent, body);
        expect(response.status, `seed ${seed}`).toBe(200);
      }
      expect(await count('metric_samples_fast', agent.ip), `seed ${seed}`).toBe(
        12,
      );
    },
  );
});
