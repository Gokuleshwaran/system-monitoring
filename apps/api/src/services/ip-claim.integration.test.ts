// The IP claim policy through the real repository as the role smd_api (E6-5). Needs DATABASE_URL.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPoolConfig } from '../db/config.js';
import { createDatabase } from '../db/database.js';
import type { Database } from '../db/database.js';
import { createRepositories } from '../repositories/index.js';
import type { Repositories } from '../repositories/index.js';
import { sha256Hex } from '../security/secrets.js';
import { claimAgentIp } from './ip-claim.js';
import { freshNet } from '../testing/networks.js';

const url = process.env['DATABASE_URL'];
if (url === undefined)
  throw new Error('DATABASE_URL is not set: see database.integration.test.ts.');

let db: Database;
let owner: pg.Pool;
let repos: Repositories;
let net: string;

beforeAll(async () => {
  db = createDatabase(buildPoolConfig({ url, nodeEnv: 'test', poolMax: 4 }));
  owner = new pg.Pool({
    connectionString:
      process.env['DATABASE_OWNER_URL'] ??
      'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
    max: 2,
  });
  repos = createRepositories(db);
  net = await freshNet(owner);
});

afterAll(async () => {
  await db.close();
  await owner.end();
});

async function agentAt(ip: string, cidr = `${net}.0/24`): Promise<string> {
  await owner.query(
    `insert into app.machines (ip_address, os_family) values ($1::inet, 'linux') on conflict do nothing`,
    [ip],
  );
  const {
    rows: [agent],
  } = await owner.query<{ agent_id: string }>(
    `insert into app.agents (credential_hash, bound_cidr) values ($1, $2::cidr) returning agent_id`,
    [sha256Hex(`test-${Math.random()}`), cidr],
  );
  await owner.query(
    `insert into app.agent_ip_history (agent_id, machine_ip, reason) values ($1::uuid, $2::inet, 'enrollment')`,
    [agent?.agent_id, ip],
  );
  return agent?.agent_id as string;
}

describe('claimAgentIp with a real database', () => {
  it('re-associates an agent that moved, keeping the old record and history', async () => {
    const agentId = await agentAt(`${net}.10`);
    const result = await claimAgentIp(repos.agents, {
      agentId,
      reportedIp: `${net}.11`,
      requestId: 'it-move',
    });
    expect(result).toEqual({ machineIp: `${net}.11`, previousIp: `${net}.10` });
    const { rows } = await owner.query<{ machine_ip: string; open: boolean }>(
      `select host(machine_ip) as machine_ip, ended_at is null as open
         from app.agent_ip_history where agent_id = $1::uuid order by id`,
      [agentId],
    );
    expect(rows).toEqual([
      { machine_ip: `${net}.10`, open: false },
      { machine_ip: `${net}.11`, open: true },
    ]);
    const old = await owner.query(
      'select 1 from app.machines where host(ip_address) = $1',
      [`${net}.10`],
    );
    expect(old.rowCount).toBe(1);
  });

  it('refuses a claim on an IP another active agent holds, and one outside the network', async () => {
    const holder = await agentAt(`${net}.20`);
    const mover = await agentAt(`${net}.21`);
    await expect(
      claimAgentIp(repos.agents, {
        agentId: mover,
        reportedIp: `${net}.20`,
        requestId: 'it-held',
      }),
    ).rejects.toMatchObject({ code: 'ip_already_claimed' });
    await expect(
      claimAgentIp(repos.agents, {
        agentId: mover,
        reportedIp: '10.250.250.250',
        requestId: 'it-out',
      }),
    ).rejects.toMatchObject({ code: 'ip_not_allowed' });
    const { rows } = await owner.query<{ agent_id: string }>(
      `select agent_id from app.agent_ip_history where host(machine_ip) = $1 and ended_at is null`,
      [`${net}.20`],
    );
    expect(rows[0]?.agent_id).toBe(holder);
  });

  it('limits an agent to five IP changes a day with a Retry-After', async () => {
    const agentId = await agentAt(`${net}.100`);
    for (let i = 1; i <= 5; i += 1) {
      await claimAgentIp(repos.agents, {
        agentId,
        reportedIp: `${net}.${100 + i}`,
        requestId: `it-rate-${i}`,
      });
    }
    await expect(
      claimAgentIp(repos.agents, {
        agentId,
        reportedIp: `${net}.106`,
        requestId: 'it-rate-6',
      }),
    ).rejects.toMatchObject({
      code: 'rate_limited',
      options: { retryAfterSeconds: expect.any(Number) },
    });
  });

  it('treats a revoked agent as revoked', async () => {
    const agentId = await agentAt(`${net}.30`);
    await owner.query(
      `update app.agents set status = 'revoked', revoked_at = now() where agent_id = $1::uuid`,
      [agentId],
    );
    await expect(
      claimAgentIp(repos.agents, {
        agentId,
        reportedIp: `${net}.31`,
        requestId: 'it-revoked',
      }),
    ).rejects.toMatchObject({ code: 'credential_revoked' });
  });
});
