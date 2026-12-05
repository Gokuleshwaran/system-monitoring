import { describe, expect, it } from 'vitest';
import type { Queryable, Value } from '../db/database.js';
import { MachineRepository, escapeLike } from './machines.js';

function fake(rows: unknown[] = []) {
  const calls: Array<{ text: string; values: readonly Value[] }> = [];
  const db: Queryable = {
    async query<T>(text: string, values: readonly Value[] = []) {
      calls.push({ text, values });
      return rows as T[];
    },
  };
  return { repo: new MachineRepository(db), calls };
}

const BASE = {
  status: null,
  osFamily: null,
  q: null,
  sort: 'ip',
  order: 'asc',
  after: null,
  limit: 51,
} as const;

describe('escapeLike', () => {
  it('escapes the LIKE wildcards and the escape character itself', () => {
    const bs = String.fromCharCode(92);
    expect(escapeLike(`50%_off${bs}`)).toBe(`50${bs}%${bs}_off${bs}${bs}`);
    expect(escapeLike('web-01')).toBe('web-01');
  });
});

describe('MachineRepository.list', () => {
  it('sends caller text only as parameters, with wildcards escaped', async () => {
    const { repo, calls } = fake();
    await repo.list({ ...BASE, q: "10.%'; drop table app.machines; --" });
    const call = calls[0];
    expect(call?.text).not.toContain('drop table');
    const bs = String.fromCharCode(92);
    expect(call?.values[2]).toBe(`10.${bs}%'; drop table app.machines; --%`);
    expect(call?.values[3]).toBe(`%10.${bs}%'; drop table app.machines; --%`);
    expect(call?.values[7]).toBe(51);
  });

  it('uses a different, constant ordering for each sort and direction', async () => {
    const texts = new Set<string>();
    for (const sort of ['ip', 'hostname', 'last_heartbeat_at'] as const) {
      for (const order of ['asc', 'desc'] as const) {
        const { repo, calls } = fake();
        await repo.list({ ...BASE, sort, order });
        texts.add(calls[0]?.text ?? '');
      }
    }
    expect(texts.size).toBe(6);
  });

  it('puts machines without a hostname or heartbeat last in both directions', async () => {
    for (const order of ['asc', 'desc'] as const) {
      for (const sort of ['hostname', 'last_heartbeat_at'] as const) {
        const { repo, calls } = fake();
        await repo.list({ ...BASE, sort, order });
        expect(calls[0]?.text).toMatch(/nulls last/);
      }
    }
  });

  it('passes the cursor position as parameters', async () => {
    const { repo, calls } = fake();
    await repo.list({
      ...BASE,
      sort: 'hostname',
      after: {
        sort: 'hostname',
        order: 'asc',
        value: 'web-01',
        ip: '10.0.0.5',
      },
    });
    expect(calls[0]?.values[4]).toBe('web-01');
    expect(calls[0]?.values[5]).toBe('10.0.0.5');
  });
});

describe('MachineRepository.detail', () => {
  it('returns null for an unknown IP without further queries', async () => {
    const { repo, calls } = fake([]);
    expect(await repo.detail('10.9.9.9')).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.values[6]).toBe('10.9.9.9');
  });

  it('never selects an agent id or credential column', async () => {
    const { repo, calls } = fake([]);
    await repo.list(BASE);
    await repo.detail('10.9.9.9');
    for (const call of calls) {
      expect(call.text).not.toMatch(/credential|token_hash|agent_id\s+as/i);
    }
  });
});
