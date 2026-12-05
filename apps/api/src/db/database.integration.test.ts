// Integration tests against a real local Postgres, as the real least-privilege role smd_api (E7-3). They need the
// database-only Supabase stack with the migrations and the seed (`supabase db reset`) and DATABASE_URL set:
//   DATABASE_URL=postgresql://smd_api:smd_api_dev_only@127.0.0.1:54322/postgres pnpm --filter @smd/api test:integration
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPoolConfig } from './config.js';
import { createDatabase } from './database.js';
import type { Database } from './database.js';
import { PermissionDeniedError, QueryTimeoutError } from './errors.js';
import { createRepositories } from '../repositories/index.js';
import { healthRoutes } from '../routes/health.js';
import { startTestApp } from '../testing/test-app.js';

const url = process.env['DATABASE_URL'];
if (url === undefined) {
  throw new Error(
    'DATABASE_URL is not set: the integration tests need a local database (see this file).',
  );
}
const config = buildPoolConfig({ url, nodeEnv: 'test', poolMax: 5 });

let db: Database;
beforeAll(() => {
  db = createDatabase(config);
});
afterAll(async () => {
  await db.close();
});

describe('connecting as smd_api', () => {
  it('answers, as the API role with its server-side limits', async () => {
    expect(await db.ping()).toBe(true);
    const [row] = await db.query<{
      user: string;
      timeout: string;
      lock: string;
      idle: string;
    }>(
      `select current_user as "user", current_setting('statement_timeout') as timeout,
              current_setting('lock_timeout') as lock,
              current_setting('idle_in_transaction_session_timeout') as idle`,
    );
    expect(row).toEqual({
      user: 'smd_api',
      timeout: '8s',
      lock: '3s',
      idle: '10s',
    });
  });

  it('runs many concurrent queries over a small pool', async () => {
    const results = await Promise.all(
      Array.from({ length: 40 }, (_, index) =>
        db.query<{ n: number }>('select $1::int as n', [index]),
      ),
    );
    expect(results.map((rows) => rows[0]?.n)).toEqual(
      Array.from({ length: 40 }, (_, index) => index),
    );
  });
});

describe('reading (AC: repositories)', () => {
  it('finds a seeded machine by IP with its derived status, and nothing for an unknown IP', async () => {
    const repos = createRepositories(db);
    const machine = await repos.machines.findByIp('10.0.0.11');
    expect(machine).toMatchObject({
      ip: '10.0.0.11',
      hostname: 'dev-linux-01',
      osFamily: 'linux',
    });
    expect(['online', 'offline', 'stale']).toContain(machine?.status);
    expect(await repos.machines.findByIp('10.250.250.250')).toBeNull();
  });

  it('reads the authentication record of a seeded agent, and nothing for an unknown one', async () => {
    const repos = createRepositories(db);
    expect(
      await repos.agents.findAuthRecord('b0000000-0000-4000-8000-000000000001'),
    ).toEqual({
      agentId: 'b0000000-0000-4000-8000-000000000001',
      credentialHash: 'seed-dummy-credential-hash-1',
      status: 'active',
      boundCidr: '10.0.0.0/24',
      nextCredentialHash: null,
      nextExpired: false,
      rotationRequested: false,
    });
    expect(
      await repos.agents.findAuthRecord('b0000000-0000-4000-8000-0000000000ff'),
    ).toBeNull();
  });

  it('never executes a hostile value: it is a parameter, so it is only an invalid address', async () => {
    const repos = createRepositories(db);
    await expect(
      repos.machines.findByIp("10.0.0.11'; drop table app.machines; --"),
    ).rejects.toMatchObject({ code: '22P02' });
    expect(await repos.machines.findByIp('10.0.0.11')).not.toBeNull();
    const [count] = await db.query<{ n: string }>(
      'select count(*) as n from app.machines',
    );
    expect(Number(count?.n)).toBeGreaterThan(0);
  });

  it('reads the dashboard tables and the status view', async () => {
    const statuses = await db.query<{ status: string }>(
      'select status from app.machine_status',
    );
    expect(statuses.length).toBeGreaterThan(0);
    expect((await db.query('select 1 from app.profiles limit 1')).length).toBe(
      1,
    );
    expect((await db.query('select 1 from app.audit_log limit 1')).length).toBe(
      1,
    );
    await db.query(
      'select id, expires_at, used_at, label from app.enrollment_tokens',
    );
  });
});

describe('writing is impossible (AC: least privilege)', () => {
  it.each([
    [
      'insert a machine',
      "insert into app.machines (ip_address, os_family) values ('10.250.1.1', 'linux')",
    ],
    [
      'revoke an agent',
      "update app.agents set status = 'revoked', revoked_at = now()",
    ],
    [
      'delete a machine',
      "delete from app.machines where ip_address = '10.0.0.13'",
    ],
    [
      'write the audit log directly',
      "select app.write_audit_event('system', 'api.direct')",
    ],
    ['read a token hash', 'select token_hash from app.enrollment_tokens'],
    ['read every column of the tokens', 'select * from app.enrollment_tokens'],
    ['read the ingest ledger', 'select 1 from app.ingest_batches'],
    ['create a table', 'create table app.evil (x int)'],
    ['truncate a table', 'truncate app.machines'],
  ])('refuses to %s with a typed permission error', async (_name, sql) => {
    await expect(db.query(sql)).rejects.toBeInstanceOf(PermissionDeniedError);
  });
});

describe('timeouts and transactions', () => {
  it('cancels a statement over its limit and keeps the pool usable', async () => {
    await expect(
      db.transaction(async (tx) => {
        await tx.query("set local statement_timeout = '200ms'");
        await tx.query('select pg_sleep(2)');
      }),
    ).rejects.toBeInstanceOf(QueryTimeoutError);
    expect(await db.ping()).toBe(true);
  });

  it('commits when the work returns and rolls back when it throws (one connection, so one session)', async () => {
    const single = createDatabase({ ...config, max: 1 });
    try {
      await single.transaction(async (tx) => {
        await tx.query('create temp table tx_probe (x int)');
      });
      await expect(
        single.transaction(async (tx) => {
          await tx.query('insert into tx_probe values (1), (2)');
          throw new Error('abort');
        }),
      ).rejects.toBeInstanceOf(Error);
      expect(
        (
          await single.query<{ n: string }>(
            'select count(*) as n from tx_probe',
          )
        )[0]?.n,
      ).toBe('0');
      const result = await single.transaction(async (tx) => {
        await tx.query('insert into tx_probe values (3)');
        return 'ok';
      });
      expect(result).toBe('ok');
      expect(
        (
          await single.query<{ n: string }>(
            'select count(*) as n from tx_probe',
          )
        )[0]?.n,
      ).toBe('1');
    } finally {
      await single.close();
    }
  });

  it('does not leak a connection when work fails again and again', async () => {
    const single = createDatabase({
      ...config,
      max: 1,
      connectionTimeoutMillis: 1500,
    });
    try {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        await expect(
          single.transaction(async () => {
            throw new Error('boom');
          }),
        ).rejects.toBeInstanceOf(Error);
      }
      expect(await single.ping()).toBe(true);
    } finally {
      await single.close();
    }
  });
});

describe('readiness through the real application (AC: health and readiness)', () => {
  it('is 200 while the database answers and 503 once its pool is closed', async () => {
    const own = createDatabase(config);
    const test = await startTestApp({
      routes: healthRoutes({ isReady: () => own.ping() }),
    });
    try {
      const ready = await fetch(`${test.url}/api/v1/ready`);
      expect([ready.status, await ready.text()]).toEqual([
        200,
        '{"status":"ready"}',
      ]);
      await own.close();
      const down = await fetch(`${test.url}/api/v1/ready`);
      expect([down.status, await down.text()]).toEqual([
        503,
        '{"status":"unavailable"}',
      ]);
    } finally {
      await test.close();
      await own.close();
    }
  });
});
