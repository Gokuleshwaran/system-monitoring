// D1 and D2 against a real database as the least-privilege role smd_api (E7-5). Each machine of a test lives in a
// network nobody else used (`freshNet`), and every list query filters on that network with `q`, so the tests do not
// depend on an empty database. Machines, agents and history are created as the table owner: the API itself has no
// way to write them. Needs DATABASE_URL.
import {
  machineDetailSchema,
  machineListResponseSchema,
} from '@smd/api-contracts';
import type { MachineListItem } from '@smd/api-contracts';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dashboardGuards } from '../auth/guards.js';
import { createTokenVerifier, issuerFor } from '../auth/token-verifier.js';
import { buildPoolConfig } from '../db/config.js';
import { createDatabase } from '../db/database.js';
import type { Database } from '../db/database.js';
import { createRepositories } from '../repositories/index.js';
import { freshNet } from '../testing/networks.js';
import { startTestApp } from '../testing/test-app.js';
import type { TestApp } from '../testing/test-app.js';
import { machineRoutes } from './machines.js';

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
  db = createDatabase(buildPoolConfig({ url, nodeEnv: 'test', poolMax: 4 }));
  owner = new pg.Pool({
    connectionString:
      process.env['DATABASE_OWNER_URL'] ??
      'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
    max: 2,
  });
  // The metric tables are partitioned by day: make sure today's partition exists whenever the database was reset.
  for (const table of [
    'metric_samples_fast',
    'metric_samples_slow',
    'metric_device_samples',
  ]) {
    await owner.query(
      `select app.create_daily_partitions($1, (now() at time zone 'UTC')::date - 1, (now() at time zone 'UTC')::date + 1)`,
      [table],
    );
  }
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
    routes: machineRoutes({ machines: repositories.machines }),
    guards: dashboardGuards({
      verifier: createTokenVerifier({
        issuer: ISSUER,
        keys: { kind: 'resolver', getKey: createLocalJWKSet({ keys: [jwk] }) },
      }),
      profiles: repositories.profiles,
    }),
  });
});

afterAll(async () => {
  await app.close();
  await db.close();
  await owner.end();
});

const get = async (path: string, who: string | null = ADMIN) =>
  fetch(`${app.url}${path}`, {
    headers: who === null ? {} : { Authorization: `Bearer ${await sign(who)}` },
  });

interface SeedMachine {
  ip: string;
  hostname?: string | null;
  os?: 'windows' | 'linux';
  /** Seconds since the last heartbeat; null = never. */
  heartbeatAgoS?: number | null;
}

async function seedMachine(m: SeedMachine): Promise<void> {
  await owner.query(
    `insert into app.machines (ip_address, hostname, os_family, last_heartbeat_at)
     values ($1::inet, $2, $3, case when $4::float8 is null then null
                                    else now() - make_interval(secs => $4::float8) end)`,
    [m.ip, m.hostname ?? null, m.os ?? 'linux', m.heartbeatAgoS ?? null],
  );
}

async function seedAgent(net: string): Promise<string> {
  const { rows } = await owner.query<{ agent_id: string }>(
    `insert into app.agents (credential_hash, bound_cidr)
     values ('fixture_hash_' || gen_random_uuid()::text, $1::cidr) returning agent_id`,
    [`${net}.0/24`],
  );
  const row = rows[0];
  if (row === undefined) throw new Error('agent not created');
  return row.agent_id;
}

/** Closes the agent's open association (if any) and opens one on `ip`. */
async function associate(
  agentId: string,
  ip: string,
  reason: 'enrollment' | 'ip_change' | 'reinstall' = 'enrollment',
): Promise<void> {
  await owner.query(
    `update app.agent_ip_history set ended_at = greatest(now(), assigned_at)
      where agent_id = $1 and ended_at is null`,
    [agentId],
  );
  await owner.query(
    `insert into app.agent_ip_history (agent_id, machine_ip, reason) values ($1, $2::inet, $3)`,
    [agentId, ip, reason],
  );
}

async function list(query: string, who: string | null = ADMIN) {
  const response = await get(`/api/v1/machines?${query}`, who);
  expect(response.status).toBe(200);
  return machineListResponseSchema.parse(await response.json());
}

/** Follows `next_cursor` until the end; returns the items of every page in order and the number of pages. */
async function allPages(query: string, limit: number) {
  const items: MachineListItem[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const page = await list(
      `${query}&limit=${limit}${cursor === null ? '' : `&cursor=${cursor}`}`,
    );
    items.push(...page.items);
    cursor = page.next_cursor;
    pages += 1;
    expect(pages).toBeLessThan(50);
  } while (cursor !== null);
  return { items, pages };
}

const ips = (items: readonly MachineListItem[]) => items.map((i) => i.ip);

describe('D1 list: paging (AC1)', () => {
  it('refuses a limit above the maximum with 400 and pages the rest with a cursor', async () => {
    const net = await freshNet(owner);
    for (const n of [2, 10, 9, 100, 20])
      await seedMachine({ ip: `${net}.${n}` });

    const tooMany = await get('/api/v1/machines?limit=201');
    expect(tooMany.status).toBe(400);
    expect(((await tooMany.json()) as { code: string }).code).toBe(
      'validation_failed',
    );

    const first = await list(`q=${net}.&limit=2`);
    expect(first.items).toHaveLength(2);
    expect(first.next_cursor).not.toBeNull();

    // The default order is the numeric IP order: .2 .9 .10 .20 .100, not the text order.
    const { items, pages } = await allPages(`q=${net}.`, 2);
    expect(pages).toBe(3);
    expect(ips(items)).toEqual([2, 9, 10, 20, 100].map((n) => `${net}.${n}`));
  });

  it('pages every sort and order without skipping or repeating a machine, nulls last', async () => {
    const net = await freshNet(owner);
    const spec: SeedMachine[] = [
      { ip: `${net}.1`, hostname: 'bravo', heartbeatAgoS: 5 },
      { ip: `${net}.2`, hostname: 'alpha', heartbeatAgoS: 5 },
      { ip: `${net}.3`, hostname: 'alpha', heartbeatAgoS: 90 },
      { ip: `${net}.4`, hostname: null, heartbeatAgoS: null },
      { ip: `${net}.5`, hostname: 'Charlie', heartbeatAgoS: 3000 },
      { ip: `${net}.6`, hostname: null, heartbeatAgoS: null },
      { ip: `${net}.7`, hostname: 'bravo', heartbeatAgoS: 90_000 },
    ];
    for (const m of spec) await seedMachine(m);

    for (const sort of ['ip', 'hostname', 'last_heartbeat_at']) {
      for (const order of ['asc', 'desc']) {
        const query = `q=${net}.&sort=${sort}&order=${order}`;
        const whole = await list(`${query}&limit=200`);
        const paged = await allPages(query, 2);
        expect(ips(paged.items), `${sort} ${order}`).toEqual(ips(whole.items));
        expect(new Set(ips(paged.items)).size).toBe(spec.length);
        if (sort === 'hostname') {
          // A hostname that is null sorts last, in both orders.
          expect(whole.items.slice(-2).map((i) => i.hostname)).toEqual([
            null,
            null,
          ]);
        }
        if (sort === 'last_heartbeat_at') {
          expect(whole.items.slice(-2).map((i) => i.last_heartbeat_at)).toEqual(
            [null, null],
          );
        }
      }
    }
  });

  it('refuses a cursor made for another sort, a forged cursor and an unknown filter', async () => {
    const net = await freshNet(owner);
    for (const n of [1, 2, 3]) await seedMachine({ ip: `${net}.${n}` });
    const page = await list(`q=${net}.&limit=1`);
    const cursor = page.next_cursor;
    expect(cursor).not.toBeNull();
    for (const path of [
      `/api/v1/machines?q=${net}.&limit=1&sort=hostname&cursor=${cursor}`,
      `/api/v1/machines?q=${net}.&limit=1&order=desc&cursor=${cursor}`,
      `/api/v1/machines?cursor=forged`,
      `/api/v1/machines?status=gone`,
      `/api/v1/machines?os_family=macos`,
      `/api/v1/machines?sort=agent_id`,
      `/api/v1/machines?unknown=1`,
    ]) {
      const response = await get(path);
      expect(response.status, path).toBe(400);
      expect(await response.text()).not.toMatch(/\bat\s.+\(.+:\d+:\d+\)/);
    }
  });
});

describe('D1 list: filters', () => {
  it('filters by status, OS family and q, and treats LIKE wildcards in q literally', async () => {
    const net = await freshNet(owner);
    await seedMachine({ ip: `${net}.1`, hostname: 'web_01', heartbeatAgoS: 5 });
    await seedMachine({
      ip: `${net}.2`,
      hostname: 'webx01',
      os: 'windows',
      heartbeatAgoS: 600,
    });
    await seedMachine({
      ip: `${net}.3`,
      hostname: 'db-01',
      heartbeatAgoS: 90_000,
    });
    const base = `q=${net}.`;

    expect(ips((await list(`${base}&status=online`)).items)).toEqual([
      `${net}.1`,
    ]);
    expect(ips((await list(`${base}&status=offline`)).items)).toEqual([
      `${net}.2`,
    ]);
    expect(ips((await list(`${base}&status=stale`)).items)).toEqual([
      `${net}.3`,
    ]);
    expect(ips((await list(`${base}&os_family=windows`)).items)).toEqual([
      `${net}.2`,
    ]);

    // q matches an IP prefix or a hostname substring, case-insensitively.
    expect(ips((await list(`q=${net}.2`)).items)).toEqual([`${net}.2`]);
    expect(ips((await list('q=DB-0')).items)).toContain(`${net}.3`);
    // `_` is a literal underscore: it must not match the `x` of "webx01".
    const underscore = await list(`q=web_01`);
    expect(ips(underscore.items)).toContain(`${net}.1`);
    expect(ips(underscore.items)).not.toContain(`${net}.2`);
    // `%` is a literal percent sign and matches nothing here.
    expect((await list(`q=%25`)).items).toEqual([]);
  });
});

describe('D1 and D2: derived status (AC2)', () => {
  it('is online 20 s after a heartbeat, offline after 60 s, stale after a day, offline when never', async () => {
    const net = await freshNet(owner);
    await seedMachine({ ip: `${net}.1`, heartbeatAgoS: 20 });
    await seedMachine({ ip: `${net}.2`, heartbeatAgoS: 60 });
    await seedMachine({ ip: `${net}.3`, heartbeatAgoS: 25 * 3600 });
    await seedMachine({ ip: `${net}.4`, heartbeatAgoS: null });

    const status = Object.fromEntries(
      (await list(`q=${net}.`)).items.map((i) => [i.ip, i.status]),
    );
    expect(status).toEqual({
      [`${net}.1`]: 'online',
      [`${net}.2`]: 'offline',
      [`${net}.3`]: 'stale',
      [`${net}.4`]: 'offline',
    });
    for (const [ip, expected] of Object.entries(status)) {
      const detail = machineDetailSchema.parse(
        await (await get(`/api/v1/machines/${ip}`)).json(),
      );
      expect(detail.status).toBe(expected);
    }
  });
});

describe('D2 detail: the IP in the path (AC3)', () => {
  it('answers 400 for anything that is not a machine IP and 404 for an unknown valid IP, without a stack trace', async () => {
    for (const bad of [
      'not-an-ip',
      '10.0.0.1%2F24',
      '10.0.0.1%27%3B%20drop%20table%20app.machines%3B--',
      '999.1.1.1',
      '127.0.0.1',
      '::1',
      '2001:db8::1',
      '10.0.0.5%00',
    ]) {
      const response = await get(`/api/v1/machines/${bad}`);
      const text = await response.text();
      expect(response.status, bad).toBe(400);
      expect(text, bad).not.toMatch(
        /\bat\s.+\(.+:\d+:\d+\)|node_modules|stack/i,
      );
    }

    const net = await freshNet(owner);
    const missing = await get(`/api/v1/machines/${net}.77`);
    expect(missing.status).toBe(404);
    const body = await missing.text();
    expect(JSON.parse(body)).toMatchObject({ code: 'machine_not_found' });
    expect(body).not.toMatch(/\bat\s.+\(.+:\d+:\d+\)|node_modules|stack/i);
  });

  it('returns the machine, its capabilities and its latest numbers', async () => {
    const net = await freshNet(owner);
    const ip = `${net}.5`;
    await owner.query(
      `insert into app.machines (ip_address, hostname, os_family, os_version, arch, cpu_model,
                                 cpu_logical_cores, ram_total_bytes, is_vm, last_heartbeat_at)
       values ($1::inet, 'detail-01', 'linux', 'Ubuntu 24.04', 'x86_64', 'CPU', 8, 17179869184, true, now())`,
      [ip],
    );
    await owner.query(
      `insert into app.machine_capabilities (machine_ip, gpu_status, gpu_vendor, gpu_count, has_load_average)
       values ($1::inet, 'supported', 'NVIDIA', 1, true)`,
      [ip],
    );
    await owner.query(
      `insert into app.metric_samples_fast (machine_ip, sampled_at, cpu_pct, mem_used_pct)
       values ($1::inet, now() - interval '10 seconds', 90, 80), ($1::inet, now() - interval '2 seconds', 12.5, 41.5)`,
      [ip],
    );
    await owner.query(
      `insert into app.metric_samples_slow (machine_ip, sampled_at, gpu_util_pct)
       values ($1::inet, now() - interval '3 seconds', 33)`,
      [ip],
    );
    await owner.query(
      `insert into app.metric_device_samples (machine_ip, sampled_at, kind, device, used_bytes, total_bytes)
       values ($1::inet, now() - interval '30 seconds', 'disk', 'old', 99, 100),
              ($1::inet, now() - interval '4 seconds', 'disk', 'c', 50, 100),
              ($1::inet, now() - interval '4 seconds', 'disk', 'd', 25, 100)`,
      [ip],
    );

    const detail = machineDetailSchema.parse(
      await (await get(`/api/v1/machines/${ip}`)).json(),
    );
    expect(detail).toMatchObject({
      ip,
      hostname: 'detail-01',
      os_family: 'linux',
      os_version: 'Ubuntu 24.04',
      cpu_logical_cores: 8,
      ram_total_bytes: 17179869184,
      is_vm: true,
      status: 'online',
      agent_state: 'none',
      replaced_by_ip: null,
      ip_history: [],
      capabilities: {
        gpu_status: 'supported',
        gpu_vendor: 'NVIDIA',
        gpu_count: 1,
        has_load_average: true,
      },
      // The newest sample of each kind, never an older one, and the fullest disk of the newest disk sample.
      summary: {
        cpu_pct: 12.5,
        mem_used_pct: 41.5,
        gpu_util_pct: 33,
        disk_used_pct_max: 50,
        open_alerts: 0,
      },
    });
    expect(detail.last_sample_at).not.toBeNull();

    // The list shows the same summary.
    const item = (await list(`q=${ip}`)).items.find((i) => i.ip === ip);
    expect(item?.summary).toEqual(detail.summary);
  });

  it('shows unavailable metrics as null, never as zero, and defaults the capabilities', async () => {
    const net = await freshNet(owner);
    await seedMachine({ ip: `${net}.6`, heartbeatAgoS: null });
    const detail = machineDetailSchema.parse(
      await (await get(`/api/v1/machines/${net}.6`)).json(),
    );
    expect(detail.summary).toEqual({
      cpu_pct: null,
      mem_used_pct: null,
      disk_used_pct_max: null,
      gpu_util_pct: null,
      open_alerts: 0,
    });
    expect(detail.last_sample_at).toBeNull();
    expect(detail.last_heartbeat_at).toBeNull();
    expect(detail.capabilities).toMatchObject({
      gpu_status: 'unsupported',
      gpu_count: null,
      has_load_average: false,
      detected_at: null,
    });
  });
});

describe('D2 detail: a machine whose agent moved (AC4)', () => {
  it('shows the old record as moved with a pointer to the new IP, and its data stays readable', async () => {
    const net = await freshNet(owner);
    const oldIp = `${net}.10`;
    const newIp = `${net}.11`;
    await seedMachine({ ip: oldIp, hostname: 'laptop', heartbeatAgoS: 3600 });
    await seedMachine({ ip: newIp, hostname: 'laptop', heartbeatAgoS: 5 });
    await owner.query(
      `insert into app.metric_samples_fast (machine_ip, sampled_at, cpu_pct)
       values ($1::inet, now() - interval '1 hour', 77)`,
      [oldIp],
    );
    const agent = await seedAgent(net);
    await associate(agent, oldIp, 'enrollment');
    await associate(agent, newIp, 'ip_change');

    const old = machineDetailSchema.parse(
      await (await get(`/api/v1/machines/${oldIp}`)).json(),
    );
    expect(old.agent_state).toBe('moved');
    expect(old.replaced_by_ip).toBe(newIp);
    expect(old.status).toBe('offline');
    expect(old.summary.cpu_pct).toBe(77); // its history stays readable
    expect(old.ip_history).toHaveLength(1);
    expect(old.ip_history?.[0]).toMatchObject({
      reason: 'enrollment',
      previous_ip: null,
    });
    expect(old.ip_history?.[0]?.ended_at).not.toBeNull();

    const current = machineDetailSchema.parse(
      await (await get(`/api/v1/machines/${newIp}`)).json(),
    );
    expect(current.agent_state).toBe('active');
    expect(current.replaced_by_ip).toBeNull();
    expect(current.ip_history?.[0]).toMatchObject({
      reason: 'ip_change',
      previous_ip: oldIp,
      ended_at: null,
    });

    // The list carries the same state.
    const states = Object.fromEntries(
      (await list(`q=${net}.`)).items.map((i) => [i.ip, i.agent_state]),
    );
    expect(states).toEqual({ [oldIp]: 'moved', [newIp]: 'active' });
  });

  it('reports revoked when the agent was revoked, none when no agent ever enrolled', async () => {
    const net = await freshNet(owner);
    await seedMachine({ ip: `${net}.20`, heartbeatAgoS: 3600 });
    await seedMachine({ ip: `${net}.21`, heartbeatAgoS: null });
    const agent = await seedAgent(net);
    await associate(agent, `${net}.20`);
    // Revocation closes the association by trigger.
    await owner.query(
      `update app.agents set status = 'revoked', revoked_at = now() where agent_id = $1`,
      [agent],
    );
    const revoked = machineDetailSchema.parse(
      await (await get(`/api/v1/machines/${net}.20`)).json(),
    );
    expect(revoked.agent_state).toBe('revoked');
    expect(revoked.replaced_by_ip).toBeNull();
    const none = machineDetailSchema.parse(
      await (await get(`/api/v1/machines/${net}.21`)).json(),
    );
    expect(none.agent_state).toBe('none');
  });

  it('keeps only the newest 20 associations', async () => {
    const net = await freshNet(owner);
    const ip = `${net}.30`;
    await seedMachine({ ip });
    for (let i = 0; i < 22; i += 1) {
      const agent = await seedAgent(net);
      await associate(agent, ip, 'reinstall');
      await owner.query(
        `update app.agents set status = 'revoked', revoked_at = now() where agent_id = $1`,
        [agent],
      );
    }
    const detail = machineDetailSchema.parse(
      await (await get(`/api/v1/machines/${ip}`)).json(),
    );
    expect(detail.ip_history).toHaveLength(20);
  });
});

describe('roles and data exposure (AC5)', () => {
  it('serves viewers and admins, refuses anonymous callers, and never exposes credentials or agent ids', async () => {
    const net = await freshNet(owner);
    await seedMachine({ ip: `${net}.40`, heartbeatAgoS: 5 });
    const agent = await seedAgent(net);
    await associate(agent, `${net}.40`);

    for (const who of [ADMIN, VIEWER]) {
      const listed = await get(`/api/v1/machines?q=${net}.`, who);
      expect(listed.status).toBe(200);
      const listedText = await listed.text();
      const detail = await get(`/api/v1/machines/${net}.40`, who);
      expect(detail.status).toBe(200);
      const detailText = await detail.text();
      for (const text of [listedText, detailText]) {
        expect(text).not.toContain(agent);
        expect(text).not.toMatch(
          /credential|token|secret|password|hash|agent_id|bound_cidr/i,
        );
      }
    }
    expect((await get(`/api/v1/machines?q=${net}.`, null)).status).toBe(401);
    expect((await get(`/api/v1/machines/${net}.40`, null)).status).toBe(401);
  });
});

describe('read only (AC6)', () => {
  it('has no route that creates, changes, merges or deletes a machine', async () => {
    const machineRoutesSeen = app.routes.filter((r) =>
      r.path.startsWith('/api/v1/machines'),
    );
    expect(
      machineRoutesSeen.map((r) => `${r.method} ${r.path}`).sort(),
    ).toEqual(['GET /api/v1/machines', 'GET /api/v1/machines/{ip}']);
    const net = await freshNet(owner);
    await seedMachine({ ip: `${net}.50` });
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      for (const path of ['/api/v1/machines', `/api/v1/machines/${net}.50`]) {
        const response = await fetch(`${app.url}${path}`, {
          method,
          headers: { Authorization: `Bearer ${await sign(ADMIN)}` },
          body: method === 'DELETE' ? undefined : '{}',
        });
        expect(response.status, `${method} ${path}`).toBeGreaterThanOrEqual(
          404,
        );
      }
    }
    expect(
      (await get(`/api/v1/machines/${net}.50`)).status,
      'the machine is still there',
    ).toBe(200);
  });
});
