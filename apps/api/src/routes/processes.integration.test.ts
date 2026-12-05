// A4 (top processes) and A5 (process inventory) end to end against a real database as the role smd_api (E7-7), through
// the same `compose` assembly that `index.ts` deploys. Agents are enrolled through the real enrollment route on a
// network nobody used (`freshNet`). Needs DATABASE_URL.
import {
  enrollResponseSchema,
  processInventoryAckSchema,
  topProcessesAckSchema,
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

const entries = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => ({
    pid: from + i,
    name: `proc${from + i}`,
    cpu_pct: 1.5,
    mem_bytes: (from + i) * 10,
  }));

const topBody = (agent: Agent, overrides: Record<string, unknown> = {}) => ({
  batch_id: crypto.randomUUID(),
  sent_at: new Date().toISOString(),
  reported_ip: agent.ip,
  snapshots: [
    { sample_time: iso(4000), by_cpu: entries(1, 3), by_memory: entries(2, 4) },
    { sample_time: iso(2000), by_cpu: entries(1, 2), by_memory: [] },
  ],
  ...overrides,
});

const inventoryBody = (
  agent: Agent,
  overrides: Record<string, unknown> = {},
) => ({
  batch_id: crypto.randomUUID(),
  sent_at: new Date().toISOString(),
  reported_ip: agent.ip,
  captured_at: iso(3000),
  processes: [
    ...entries(1, 2),
    {
      pid: 3,
      name: 'proc3',
      cpu_pct: null,
      mem_bytes: null,
      started_at: iso(86_400_000),
    },
  ],
  ...overrides,
});

const send = (
  path: string,
  agent: Agent,
  body: unknown,
  credential = agent.credential,
) =>
  fetch(`${app.url}/api/v1/agent/processes/${path}`, {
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

describe('A4 top processes', () => {
  it('stores the snapshots, merging a process that is in both lists, and acknowledges (AC1)', async () => {
    const agent = await enroll();
    const response = await send('top', agent, topBody(agent));
    expect(response.status).toBe(200);
    const ack = topProcessesAckSchema.parse(await response.json());
    expect(ack).toMatchObject({
      already_accepted: false,
      accepted: 2,
      duplicate_samples: 0,
    });
    expect(await count('process_top_snapshots', agent.ip)).toBe(6);
    const both = await owner.query(
      'select cpu_rank, mem_rank from app.process_top_snapshots where machine_ip = $1 and pid = 2 and mem_rank is not null',
      [agent.ip],
    );
    expect(both.rows[0]).toEqual({ cpu_rank: 2, mem_rank: 1 });
  });

  it('answers a replay with the first counts (AC2)', async () => {
    const agent = await enroll();
    const body = topBody(agent);
    await send('top', agent, body);
    const again = topProcessesAckSchema.parse(
      await (await send('top', agent, body)).json(),
    );
    expect(again.already_accepted).toBe(true);
    expect(again.accepted).toBe(2);
    expect(await count('process_top_snapshots', agent.ip)).toBe(6);
  });

  it('rejects any field that could carry a command line, environment or user (AC3)', async () => {
    const agent = await enroll();
    for (const extra of ['command_line', 'environment', 'user', 'path']) {
      const body = topBody(agent, {
        snapshots: [
          {
            sample_time: iso(1000),
            by_cpu: [
              {
                pid: 1,
                name: 'a',
                cpu_pct: 1,
                mem_bytes: 1,
                [extra]: 'secret',
              },
            ],
            by_memory: [],
          },
        ],
      });
      const response = await send('top', agent, body);
      expect(response.status, extra).toBe(400);
      const problemBody = await problem(response);
      expect(problemBody.code).toBe('validation_failed');
      expect(JSON.stringify(problemBody)).not.toContain('secret');
    }
    expect(await count('process_top_snapshots', agent.ip)).toBe(0);
  });

  it('refuses a list longer than the machine top-N and too many snapshots (AC4)', async () => {
    const agent = await enroll();
    const long = await send(
      'top',
      agent,
      topBody(agent, {
        snapshots: [
          { sample_time: iso(1000), by_cpu: entries(1, 21), by_memory: [] },
        ],
      }),
    );
    expect(long.status).toBe(400);
    expect((await problem(long)).code).toBe('top_n_exceeded');
    const many = await send(
      'top',
      agent,
      topBody(agent, {
        snapshots: Array.from({ length: 101 }, (_, i) => ({
          sample_time: iso(1000 + i * 1000),
          by_cpu: entries(1, 1),
          by_memory: [],
        })),
      }),
    );
    expect((await problem(many)).code).toBe('batch_too_large');
    const old = await send(
      'top',
      agent,
      topBody(agent, {
        snapshots: [
          {
            sample_time: iso(40 * 86_400_000),
            by_cpu: entries(1, 1),
            by_memory: [],
          },
        ],
      }),
    );
    expect((await problem(old)).code).toBe('sample_too_old');
    expect(await count('process_top_snapshots', agent.ip)).toBe(0);
  });

  it('refuses a bad credential, a revoked agent and a wrong reported IP (AC5)', async () => {
    const agent = await enroll();
    expect(
      (await send('top', agent, topBody(agent), 'smdc_wrong')).status,
    ).toBe(401);
    const mismatch = await send(
      'top',
      agent,
      topBody(agent, { reported_ip: `${agent.net}.77` }),
    );
    expect(mismatch.status).toBe(409);
    expect((await problem(mismatch)).code).toBe('agent_ip_mismatch');
    await owner.query(
      "update app.agents set status = 'revoked', revoked_at = now() where agent_id = $1",
      [agent.agentId],
    );
    const revoked = await send('top', agent, topBody(agent));
    expect(revoked.status).toBe(401);
    expect(await count('process_top_snapshots', agent.ip)).toBe(0);
  });

  it('files queued snapshots under an older IP only when the agent held it (AC6)', async () => {
    const agent = await enroll();
    const newIp = `${agent.net}.10`;
    expect((await moveToHeartbeat(agent, newIp)).status).toBe(200);
    const moved = { ...agent, ip: newIp };
    const ok = await send(
      'top',
      agent,
      topBody(moved, { collected_ip: agent.ip }),
    );
    expect(ok.status).toBe(200);
    expect(await count('process_top_snapshots', agent.ip)).toBe(6);
    const other = await enroll();
    const refused = await send(
      'top',
      agent,
      topBody(moved, { collected_ip: other.ip }),
    );
    expect((await problem(refused)).code).toBe('collected_ip_not_held');
  });
});

describe('A5 process inventory', () => {
  it('replaces the current inventory and adds to the history in one step (AC1)', async () => {
    const agent = await enroll();
    const first = await send('inventory', agent, inventoryBody(agent));
    expect(first.status).toBe(200);
    expect(
      processInventoryAckSchema.parse(await first.json()).process_count,
    ).toBe(3);
    const second = await send(
      'inventory',
      agent,
      inventoryBody(agent, {
        captured_at: iso(1000),
        processes: entries(1, 5),
      }),
    );
    expect(
      processInventoryAckSchema.parse(await second.json()).process_count,
    ).toBe(5);
    const current = await owner.query(
      'select process_count from app.process_inventory_current where machine_ip = $1',
      [agent.ip],
    );
    expect(current.rows).toEqual([{ process_count: 5 }]);
    expect(await count('process_inventory_history', agent.ip)).toBe(2);
  });

  it('keeps a newer current inventory when an older one arrives late, and a replay changes nothing (AC2)', async () => {
    const agent = await enroll();
    await send(
      'inventory',
      agent,
      inventoryBody(agent, {
        captured_at: iso(1000),
        processes: entries(1, 5),
      }),
    );
    const late = inventoryBody(agent, {
      captured_at: iso(60_000),
      processes: entries(1, 9),
    });
    expect((await send('inventory', agent, late)).status).toBe(200);
    const current = await owner.query(
      'select process_count from app.process_inventory_current where machine_ip = $1',
      [agent.ip],
    );
    expect(current.rows[0].process_count).toBe(5);
    const replay = processInventoryAckSchema.parse(
      await (await send('inventory', agent, late)).json(),
    );
    expect(replay.already_accepted).toBe(true);
    expect(await count('process_inventory_history', agent.ip)).toBe(2);
  });

  it('accepts an empty inventory and a large one up to the 2 MiB limit', async () => {
    const agent = await enroll();
    expect(
      (await send('inventory', agent, inventoryBody(agent, { processes: [] })))
        .status,
    ).toBe(200);
    const big = entries(1, 5000);
    const response = await send(
      'inventory',
      agent,
      inventoryBody(agent, { captured_at: iso(500), processes: big }),
    );
    expect(response.status).toBe(200);
    expect(
      processInventoryAckSchema.parse(await response.json()).process_count,
    ).toBe(5000);
    const tooMany = await send(
      'inventory',
      agent,
      inventoryBody(agent, { processes: entries(1, 5001) }),
    );
    expect((await problem(tooMany)).code).toBe('batch_too_large');
  });

  it('rejects an unknown field, a future capture time and an old one (AC3)', async () => {
    const agent = await enroll();
    const cases: Array<[unknown, string]> = [
      [
        inventoryBody(agent, {
          processes: [{ pid: 1, name: 'a', command_line: 'x' }],
        }),
        'validation_failed',
      ],
      [
        inventoryBody(agent, {
          captured_at: new Date(Date.now() + 3_600_000).toISOString(),
        }),
        'sample_in_future',
      ],
      [
        inventoryBody(agent, { captured_at: iso(40 * 86_400_000) }),
        'sample_too_old',
      ],
    ];
    for (const [body, code] of cases) {
      const response = await send('inventory', agent, body);
      expect(response.status, code).toBe(400);
      expect((await problem(response)).code).toBe(code);
    }
    expect(await count('process_inventory_history', agent.ip)).toBe(0);
  });

  it('refuses a wrong IP, a revoked agent and an IP the agent never held (AC4)', async () => {
    const agent = await enroll();
    const mismatch = await send(
      'inventory',
      agent,
      inventoryBody(agent, { reported_ip: `${agent.net}.77` }),
    );
    expect((await problem(mismatch)).code).toBe('agent_ip_mismatch');
    const other = await enroll();
    const foreign = await send(
      'inventory',
      agent,
      inventoryBody(agent, { collected_ip: other.ip }),
    );
    expect((await problem(foreign)).code).toBe('collected_ip_not_held');
    await owner.query(
      "update app.agents set status = 'revoked', revoked_at = now() where agent_id = $1",
      [agent.agentId],
    );
    expect((await send('inventory', agent, inventoryBody(agent))).status).toBe(
      401,
    );
    expect(await count('process_inventory_history', agent.ip)).toBe(0);
    expect(await count('process_inventory_history', other.ip)).toBe(0);
  });
});
