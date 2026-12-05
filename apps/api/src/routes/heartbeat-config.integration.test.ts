// A2 (heartbeat) and S1 to S4 (configuration) end to end against a real database as the role smd_api (E7-8), through
// the same `compose` assembly that `index.ts` deploys. Agents are enrolled through the real enrollment route on a
// network nobody used (`freshNet`). Needs DATABASE_URL.
import {
  defaultConfigSchema,
  enrollResponseSchema,
  heartbeatResponseSchema,
  issueTokenResponseSchema,
  machineConfigSchema,
} from '@smd/api-contracts';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import { randomInt } from 'node:crypto';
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
const VIEWER = 'a0000000-0000-4000-8000-000000000002';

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

const beat = (
  agent: Agent,
  overrides: Record<string, unknown> = {},
  credential = agent.credential,
) =>
  fetch(`${app.url}/api/v1/agent/heartbeat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Agent-Id': agent.agentId,
      Authorization: `Bearer ${credential}`,
    },
    body: JSON.stringify({
      reported_ip: agent.ip,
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
      ...overrides,
    }),
  });

async function heartbeat(
  agent: Agent,
  overrides: Record<string, unknown> = {},
) {
  const response = await beat(agent, overrides);
  expect(response.status).toBe(200);
  return heartbeatResponseSchema.parse(await response.json());
}

const problem = async (response: Response) =>
  (await response.json()) as {
    code?: string;
    errors?: Array<{ path: string }>;
  };

const configPath = (ip: string) => `/api/v1/machines/${ip}/config`;

// ------------------------------------------------------------------------------------------------ A2

describe('A2 heartbeat', () => {
  it('records liveness and returns the server time, the machine and the current configuration (AC1)', async () => {
    const agent = await enroll();
    const before = Date.now();
    const body = await heartbeat(agent, {
      system: {
        hostname: 'hb-host',
        cpu_logical_cores: 4,
        os_version: 'Ubuntu 24.04',
      },
    });
    expect(body.machine_ip).toBe(agent.ip);
    expect(body.ip_changed).toBe(false);
    expect(body.required_action).toBe('none');
    expect(body.config_version).toBeGreaterThanOrEqual(1);
    expect(body.config?.intervals_s.heartbeat).toBeLessThanOrEqual(15);
    expect(
      Math.abs(new Date(body.server_time).getTime() - before),
    ).toBeLessThan(10_000);
    expect(body).not.toHaveProperty('rotate_credential');

    const { rows } = await owner.query(
      `select a.last_seen_at, a.agent_version, m.last_heartbeat_at, m.hostname, m.cpu_logical_cores
         from app.agents a, app.machines m
        where a.agent_id = $1 and m.ip_address = $2::inet`,
      [agent.agentId, agent.ip],
    );
    expect(rows[0].agent_version).toBe('1.0.1');
    expect(Date.now() - new Date(rows[0].last_seen_at).getTime()).toBeLessThan(
      10_000,
    );
    expect(
      Date.now() - new Date(rows[0].last_heartbeat_at).getTime(),
    ).toBeLessThan(10_000);
    expect(rows[0].hostname).toBe('hb-host');
    expect(rows[0].cpu_logical_cores).toBe(4);
  });

  it('omits the configuration when the agent already holds the current version (AC2)', async () => {
    const agent = await enroll();
    const first = await heartbeat(agent, { config_version: 0 });
    expect(first.config).toBeDefined();
    const second = await heartbeat(agent, {
      config_version: first.config_version,
    });
    expect(second.config_version).toBe(first.config_version);
    expect(second).not.toHaveProperty('config');
  });

  it('stores the capabilities the agent reports', async () => {
    const agent = await enroll();
    await heartbeat(agent, {
      capabilities: {
        gpu_status: 'supported',
        gpu_vendor: 'NVIDIA',
        gpu_count: 2,
        gpu_driver_version: '550.1',
        has_load_average: false,
      },
    });
    const { rows } = await owner.query(
      'select gpu_status, gpu_vendor, gpu_count, has_load_average from app.machine_capabilities where machine_ip = $1::inet',
      [agent.ip],
    );
    expect(rows[0]).toEqual({
      gpu_status: 'supported',
      gpu_vendor: 'NVIDIA',
      gpu_count: 2,
      has_load_average: false,
    });
  });

  it('refuses a supported GPU that is not an NVIDIA GPU with a count, as a 400', async () => {
    const agent = await enroll();
    const response = await beat(agent, {
      capabilities: { ...CAPS, gpu_status: 'supported' },
    });
    expect(response.status).toBe(400);
    expect((await problem(response)).errors?.[0]?.path).toBe(
      'capabilities.gpu_status',
    );
  });

  it('tells the agent to rotate once an admin asked for it', async () => {
    const agent = await enroll();
    const ask = await asUser(
      'POST',
      `/api/v1/machines/${agent.ip}/agent/request-rotation`,
      ADMIN,
    );
    expect(ask.status).toBe(200);
    expect((await heartbeat(agent)).rotate_credential).toBe(true);
  });

  it('follows an IP change: a new machine record, the old one untouched (E6-5 through the route)', async () => {
    const agent = await enroll({ host: 9 });
    const moved = { ...agent, ip: `${agent.net}.10` };
    const body = await heartbeat(moved);
    expect(body.ip_changed).toBe(true);
    expect(body.machine_ip).toBe(moved.ip);
    const { rows } = await owner.query(
      `select host(ip_address) as ip, last_heartbeat_at is null as never from app.machines
        where ip_address << $1::inet order by ip_address`,
      [`${agent.net}.0/24`],
    );
    expect(rows.map((r) => r.ip)).toEqual([agent.ip, moved.ip]);
    // The old record never received this heartbeat.
    expect(rows[0].never).toBe(true);
    expect(rows[1].never).toBe(false);
    // Back on the new IP: nothing changes.
    expect((await heartbeat(moved)).ip_changed).toBe(false);
  });

  it('refuses an IP outside the agent network and an IP held by another agent', async () => {
    const a = await enroll({ host: 9 });
    const b = await enroll();
    const outside = await beat({ ...a, ip: '203.0.113.7' });
    expect(outside.status).toBe(403);
    expect((await problem(outside)).code).toBe('ip_not_allowed');
    const taken = await enroll({ net: a.net, host: 20 });
    const clash = await beat({ ...a, ip: taken.ip });
    expect(clash.status).toBe(409);
    expect((await problem(clash)).code).toBe('ip_already_claimed');
    expect(b.ip).not.toBe(a.ip);
  });

  it('answers 401 credential_revoked to a revoked agent (AC6)', async () => {
    const agent = await enroll();
    expect((await heartbeat(agent)).machine_ip).toBe(agent.ip);
    const revoke = await asUser(
      'POST',
      `/api/v1/machines/${agent.ip}/agent/revoke`,
      ADMIN,
    );
    expect(revoke.status).toBe(200);
    const response = await beat(agent);
    expect(response.status).toBe(401);
    expect((await problem(response)).code).toBe('credential_revoked');
  });

  it('rejects an anonymous caller, a wrong credential, unknown fields and a malformed IP', async () => {
    const agent = await enroll();
    const anonymous = await fetch(`${app.url}/api/v1/agent/heartbeat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(anonymous.status).toBe(401);
    expect((await beat(agent, {}, 'smdc_wrong')).status).toBe(401);
    expect((await beat(agent, { surprise: 1 })).status).toBe(400);
    expect((await beat(agent, { reported_ip: '10.0.0.1/24' })).status).toBe(
      400,
    );
    expect((await beat(agent, { config_version: -1 })).status).toBe(400);
  });
});

// ------------------------------------------------------------------------------------------------ S1 to S4

describe('S1 and S2 machine configuration', () => {
  it('shows the defaults as effective, then an override, and the next heartbeat delivers it (AC3)', async () => {
    const agent = await enroll();
    const start = await heartbeat(agent);
    const s1 = machineConfigSchema.parse(
      await (await asUser('GET', configPath(agent.ip), ADMIN)).json(),
    );
    expect(s1.overrides.top_n).toBeNull();
    expect(s1.effective_version).toBe(start.config_version);
    expect(s1.updated_by).toBeNull();

    const put = await asUser('PUT', configPath(agent.ip), ADMIN, {
      intervals_s: { cpu_mem: 4 },
      top_n: 10,
    });
    expect(put.status).toBe(200);
    const saved = machineConfigSchema.parse(await put.json());
    expect(saved.effective.intervals_s.cpu_mem).toBe(4);
    expect(saved.effective.top_n).toBe(10);
    expect(saved.effective.intervals_s.slow).toBe(
      start.config?.intervals_s.slow,
    );
    expect(saved.effective_version).toBeGreaterThan(start.config_version);
    expect(saved.updated_by?.user_id).toBe(ADMIN);

    const next = await heartbeat(agent, {
      config_version: start.config_version,
    });
    expect(next.config_version).toBe(saved.effective_version);
    expect(next.config?.intervals_s.cpu_mem).toBe(4);
    expect(next.config?.top_n).toBe(10);
  });

  it('changes nothing when the same overrides are saved again', async () => {
    const agent = await enroll();
    const body = { intervals_s: { batch: 7 } };
    const first = machineConfigSchema.parse(
      await (await asUser('PUT', configPath(agent.ip), ADMIN, body)).json(),
    );
    const again = machineConfigSchema.parse(
      await (await asUser('PUT', configPath(agent.ip), ADMIN, body)).json(),
    );
    expect(again.effective_version).toBe(first.effective_version);
    expect(again.updated_at).toBe(first.updated_at);
    const { rows } = await owner.query(
      `select count(*)::int as n from app.audit_log where action = 'config.machine_updated' and machine_ip = $1::inet`,
      [agent.ip],
    );
    expect(rows[0].n).toBe(1);
  });

  it('clears an override by omitting it (PUT replaces the whole set)', async () => {
    const agent = await enroll();
    await asUser('PUT', configPath(agent.ip), ADMIN, { top_n: 12 });
    const cleared = machineConfigSchema.parse(
      await (await asUser('PUT', configPath(agent.ip), ADMIN, {})).json(),
    );
    expect(cleared.overrides.top_n).toBeNull();
    expect(cleared.effective.top_n).toBe(
      (await heartbeat(agent)).config?.top_n,
    );
  });

  it('refuses a value outside its floor or ceiling with a 400 naming the setting, and keeps the stored configuration (AC4)', async () => {
    const agent = await enroll();
    await asUser('PUT', configPath(agent.ip), ADMIN, {
      intervals_s: { cpu_mem: 3 },
    });
    for (const [body, path] of [
      [{ intervals_s: { cpu_mem: 99 } }, 'intervals_s.cpu_mem'],
      [{ intervals_s: { heartbeat: 16 } }, 'intervals_s.heartbeat'],
      [{ intervals_s: { heartbeat: 4 } }, 'intervals_s.heartbeat'],
      [{ top_n: 4 }, 'top_n'],
      [{ top_n: 51 }, 'top_n'],
      [{ top_n: 2.5 }, 'top_n'],
      [{ queue: { max_bytes: 0 } }, 'queue.max_bytes'],
    ] as const) {
      const response = await asUser('PUT', configPath(agent.ip), ADMIN, body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      const errors = (await problem(response)).errors ?? [];
      expect(errors.map((e) => e.path)).toContain(path);
    }
    const unknown = await asUser('PUT', configPath(agent.ip), ADMIN, {
      mystery: true,
    });
    expect(unknown.status).toBe(400);
    const stored = machineConfigSchema.parse(
      await (await asUser('GET', configPath(agent.ip), ADMIN)).json(),
    );
    expect(stored.overrides.intervals_s?.cpu_mem).toBe(3);
  });

  it('is for admins only: a viewer gets 403 and an audit event, an anonymous caller 401 (AC5)', async () => {
    const agent = await enroll();
    const source = `198.51.100.${randomInt(1, 250)}`;
    const count = async () =>
      Number(
        (
          await owner.query(
            `select count(*)::int as n from app.audit_log where action = 'authz.denied' and actor_user_id = $1`,
            [VIEWER],
          )
        ).rows[0].n,
      );
    const before = await count();
    const denied = await asUser(
      'PUT',
      configPath(agent.ip),
      VIEWER,
      { top_n: 9 },
      { 'X-Forwarded-For': source },
    );
    expect(denied.status).toBe(403);
    // The audit is written right after the response, not before it: wait for the row.
    await expect
      .poll(count, { timeout: 5_000, interval: 100 })
      .toBe(before + 1);
    expect((await asUser('GET', configPath(agent.ip), VIEWER)).status).toBe(
      403,
    );
    const anonymous = await fetch(`${app.url}${configPath(agent.ip)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(anonymous.status).toBe(401);
    // And nothing was stored.
    const stored = machineConfigSchema.parse(
      await (await asUser('GET', configPath(agent.ip), ADMIN)).json(),
    );
    expect(stored.overrides.top_n).toBeNull();
  });

  it('answers 404 for an unknown machine and 400 for a malformed IP', async () => {
    const net = await freshNet(owner);
    expect((await asUser('GET', configPath(`${net}.77`), ADMIN)).status).toBe(
      404,
    );
    expect(
      (await asUser('PUT', configPath(`${net}.77`), ADMIN, { top_n: 9 }))
        .status,
    ).toBe(404);
    expect((await asUser('GET', configPath('not-an-ip'), ADMIN)).status).toBe(
      400,
    );
  });
});

describe('S3 and S4 default configuration', () => {
  it('reads the defaults, changes them within limits for every agent, and refuses what the contract refuses', async () => {
    const agent = await enroll();
    const read = async () =>
      defaultConfigSchema.parse(
        await (
          await asUser('GET', '/api/v1/admin/config/defaults', ADMIN)
        ).json(),
      );
    const original = await read();
    expect(original.config.network_interface_override).toBeNull();
    const seen = await heartbeat(agent);

    try {
      const changed = {
        ...original.config,
        intervals_s: { ...original.config.intervals_s, heartbeat: 10 },
      };
      const put = await asUser(
        'PUT',
        '/api/v1/admin/config/defaults',
        ADMIN,
        changed,
      );
      expect(put.status).toBe(200);
      const saved = defaultConfigSchema.parse(await put.json());
      expect(saved.config.intervals_s.heartbeat).toBe(10);
      expect(saved.config_version).toBe(original.config_version + 1);
      expect(saved.updated_by?.user_id).toBe(ADMIN);

      const next = await heartbeat(agent, {
        config_version: seen.config_version,
      });
      expect(next.config?.intervals_s.heartbeat).toBe(10);
      expect(next.config_version).toBeGreaterThan(seen.config_version);

      // Saving them as they are changes nothing.
      const same = defaultConfigSchema.parse(
        await (
          await asUser('PUT', '/api/v1/admin/config/defaults', ADMIN, changed)
        ).json(),
      );
      expect(same.config_version).toBe(saved.config_version);

      // Outside the ceiling, a partial body, and an interface override are all 400, and nothing changes.
      const tooSlow = await asUser(
        'PUT',
        '/api/v1/admin/config/defaults',
        ADMIN,
        {
          ...changed,
          intervals_s: { ...changed.intervals_s, heartbeat: 16 },
        },
      );
      expect(tooSlow.status).toBe(400);
      expect(
        ((await problem(tooSlow)).errors ?? []).map((e) => e.path),
      ).toContain('intervals_s.heartbeat');
      expect(
        (
          await asUser('PUT', '/api/v1/admin/config/defaults', ADMIN, {
            top_n: 9,
          })
        ).status,
      ).toBe(400);
      const iface = await asUser(
        'PUT',
        '/api/v1/admin/config/defaults',
        ADMIN,
        {
          ...changed,
          network_interface_override: 'eth0',
        },
      );
      expect(iface.status).toBe(400);
      expect((await read()).config_version).toBe(saved.config_version);
    } finally {
      await asUser(
        'PUT',
        '/api/v1/admin/config/defaults',
        ADMIN,
        original.config,
      );
    }
  });

  it('is for admins only', async () => {
    expect(
      (await asUser('GET', '/api/v1/admin/config/defaults', VIEWER)).status,
    ).toBe(403);
    expect(
      (
        await asUser('PUT', '/api/v1/admin/config/defaults', VIEWER, {
          top_n: 9,
        })
      ).status,
    ).toBe(403);
  });
});
