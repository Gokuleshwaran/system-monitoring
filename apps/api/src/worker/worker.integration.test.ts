// Integration test of the worker's database access, as the real least-privilege role smd_worker (E9-4). Needs the
// database-only stack with migrations and seed, and WORKER_DATABASE_URL:
//   WORKER_DATABASE_URL=postgresql://smd_worker:smd_worker_dev_only@127.0.0.1:54322/postgres pnpm --filter @smd/api test:integration
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPoolConfig } from '../db/config.js';
import { createDatabase, type Database } from '../db/database.js';
import { runCycle } from './cycle.js';
import { createLease } from './lease.js';
import { applyActions } from './apply.js';
import {
  readAlertStates,
  readMachines,
  readRules,
  readSamples,
} from './reader.js';

const url = process.env['WORKER_DATABASE_URL'];
if (url === undefined) {
  throw new Error('WORKER_DATABASE_URL is not set: see the top of this file.');
}

let db: Database;
beforeAll(() => {
  db = createDatabase(
    buildPoolConfig({ url, nodeEnv: 'test', poolMax: 3, role: 'smd_worker' }),
  );
});
afterAll(async () => {
  await db.close();
});

const logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
} as never;

describe('connecting as smd_worker', () => {
  it('is the worker role', async () => {
    const [row] = await db.query<{ user: string }>(
      'select current_user as "user"',
    );
    expect(row?.user).toBe('smd_worker');
  });
  it('refuses the API role name in its own configuration', () => {
    expect(() =>
      buildPoolConfig({
        url: 'postgresql://smd_api:x@h:5432/db',
        nodeEnv: 'test',
        poolMax: 1,
        role: 'smd_worker',
      }),
    ).toThrow('smd_worker');
  });
});

describe('what the worker may not do', () => {
  it('cannot insert, update or delete in the alert tables', async () => {
    await expect(db.query(`delete from app.alerts`)).rejects.toThrow();
    await expect(
      db.query(`update app.alert_rules set enabled = false`),
    ).rejects.toThrow();
    await expect(
      db.query(
        `insert into app.alert_events (alert_id, kind) values (1, 'opened')`,
      ),
    ).rejects.toThrow();
  });
  it('cannot read credential columns of agents', async () => {
    await expect(
      db.query('select credential_hash from app.agents'),
    ).rejects.toThrow();
    await expect(
      db.query('select next_credential_hash from app.agents'),
    ).rejects.toThrow();
  });
  it('cannot read the audit log, enrollment tokens or profiles', async () => {
    await expect(db.query('select 1 from app.audit_log')).rejects.toThrow();
    await expect(
      db.query('select 1 from app.enrollment_tokens'),
    ).rejects.toThrow();
    await expect(db.query('select 1 from app.profiles')).rejects.toThrow();
  });
  it('cannot execute the API write functions', async () => {
    await expect(
      db.query(
        `select app.update_alert_rule('gpu_high', '{}', '00000000-0000-0000-0000-000000000000', null)`,
      ),
    ).rejects.toThrow();
  });
});

describe('what the worker reads', () => {
  it('reads the five seeded rules with the new columns', async () => {
    const rules = await readRules(db);
    expect(rules.map((r) => r.ruleKey).sort()).toEqual([
      'cpu_high',
      'disk_high',
      'gpu_high',
      'offline',
      'ram_high',
    ]);
    expect(rules.find((r) => r.ruleKey === 'disk_high')).toMatchObject({
      subjectKind: 'volume',
      metric: 'disk_used_pct',
    });
    expect(rules.every((r) => r.version >= 1)).toBe(true);
  });
  it('reads machines and samples without error (empty is fine)', async () => {
    const { dbNowMs, machines } = await readMachines(db);
    expect(dbNowMs).toBeGreaterThan(1_700_000_000_000);
    const samples = await readSamples(
      db,
      machines.map((m) => m.ip),
      dbNowMs - 600_000,
      dbNowMs,
    );
    expect(samples).toBeInstanceOf(Map);
  });
});

describe('the lease', () => {
  it('lets one holder in, keeps a second out, and hands over after release', async () => {
    const a = createLease(db, 'it-worker-a');
    const b = createLease(db, 'it-worker-b');
    await a.release();
    await b.release();
    expect(await a.acquire()).toBe(true);
    expect(await a.acquire()).toBe(true); // a renewal
    expect(await b.acquire()).toBe(false);
    await a.release();
    expect(await b.acquire()).toBe(true);
    await b.release();
  });
  it('runs a full cycle as leader and as standby', async () => {
    const a = createLease(db, 'it-cycle-a');
    const b = createLease(db, 'it-cycle-b');
    const leader = await runCycle({ db, lease: a, logger });
    expect(leader.status).toBe('evaluated');
    const standby = await runCycle({ db, lease: b, logger });
    expect(standby.status).toBe('not_leader');
    await a.release();
  });
});

describe('applying actions', () => {
  it('refuses a caller that does not hold the lease', async () => {
    const lease = createLease(db, 'it-apply-a');
    await lease.release();
    await expect(applyActions(db, 'it-apply-a', [])).resolves.toEqual({});
    await expect(
      applyActions(db, 'it-apply-a', [
        {
          kind: 'clear',
          alert_id: 1,
          expected_severity: 'warning',
          cooldown_seconds: 900,
          evidence: { a: 1 },
        },
      ]),
    ).rejects.toThrow();
  });
  it('applies as the lease holder: an action for an unknown alert is stale, never an error', async () => {
    const lease = createLease(db, 'it-apply-b');
    expect(await lease.acquire()).toBe(true);
    const counts = await applyActions(db, lease.holder, [
      {
        kind: 'clear',
        alert_id: 2_000_000_000,
        expected_severity: 'warning',
        cooldown_seconds: 900,
        evidence: { a: 1 },
      },
    ]);
    expect(counts).toEqual({ stale: 1 });
    await lease.release();
  });
  it('reads the alert states without error', async () => {
    expect(Array.isArray(await readAlertStates(db))).toBe(true);
  });
});
