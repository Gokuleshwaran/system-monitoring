import { describe, expect, it } from 'vitest';
import type { Queryable, Value } from '../db/database.js';
import { createRepositories } from './index.js';

function fake(rows: unknown[]) {
  const calls: Array<{ text: string; values: readonly Value[] }> = [];
  const db: Queryable = {
    async query<T>(text: string, values: readonly Value[] = []) {
      calls.push({ text, values });
      return rows as T[];
    },
  };
  return { db, calls };
}

describe('repositories (AC: all queries parameterized)', () => {
  it('finds a machine by IP and maps the row; the IP travels as a parameter, never in the text', async () => {
    const lastHeartbeatAt = new Date('2026-12-05T10:00:00Z');
    const { db, calls } = fake([
      {
        ip: '10.0.0.11',
        hostname: 'h',
        os_family: 'linux',
        last_heartbeat_at: lastHeartbeatAt,
        status: 'online',
      },
    ]);
    const machine = await createRepositories(db).machines.findByIp(
      "10.0.0.11'; drop table app.machines; --",
    );
    expect(machine).toEqual({
      ip: '10.0.0.11',
      hostname: 'h',
      osFamily: 'linux',
      lastHeartbeatAt,
      status: 'online',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.values).toEqual([
      "10.0.0.11'; drop table app.machines; --",
    ]);
    expect(calls[0]?.text).not.toContain('drop table');
    expect(calls[0]?.text).toContain('$1::inet');
  });

  it('returns null for an unknown machine and for an unknown agent', async () => {
    const { db } = fake([]);
    const repos = createRepositories(db);
    expect(await repos.machines.findByIp('10.9.9.9')).toBeNull();
    expect(
      await repos.agents.findAuthRecord('00000000-0000-0000-0000-000000000000'),
    ).toBeNull();
  });

  it('reads the authentication record of an agent by id as a parameter', async () => {
    const { db, calls } = fake([
      {
        agent_id: 'a-1',
        credential_hash: 'hash',
        status: 'revoked',
        bound_cidr: '10.0.0.0/24',
        next_credential_hash: null,
        next_expired: false,
        rotation_requested: false,
      },
    ]);
    expect(
      await createRepositories(db).agents.findAuthRecord("x' or '1'='1"),
    ).toEqual({
      agentId: 'a-1',
      credentialHash: 'hash',
      status: 'revoked',
      boundCidr: '10.0.0.0/24',
      nextCredentialHash: null,
      nextExpired: false,
      rotationRequested: false,
    });
    expect(calls[0]?.values).toEqual(["x' or '1'='1"]);
    expect(calls[0]?.text).toContain('$1::uuid');
    expect(calls[0]?.text).not.toContain("or '1'='1");
  });

  it('keeps every statement text constant: no value is ever interpolated', async () => {
    const { db, calls } = fake([]);
    const repos = createRepositories(db);
    await repos.machines.findByIp('10.1.1.1');
    await repos.machines.findByIp('10.2.2.2');
    await repos.agents.findAuthRecord('11111111-1111-1111-1111-111111111111');
    await repos.agents.findAuthRecord('22222222-2222-2222-2222-222222222222');
    expect(calls[0]?.text).toBe(calls[1]?.text);
    expect(calls[2]?.text).toBe(calls[3]?.text);
  });
});
