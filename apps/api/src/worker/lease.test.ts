import { describe, expect, it } from 'vitest';
import type { Queryable } from '../db/database.js';
import { createLease, LEASE_TTL_SECONDS, newHolder } from './lease.js';

function fake(
  rows: unknown[],
  fail = false,
): { db: Queryable; calls: { text: string; values: readonly unknown[] }[] } {
  const calls: { text: string; values: readonly unknown[] }[] = [];
  const db = {
    async query(text: string, values: readonly unknown[] = []) {
      calls.push({ text, values });
      if (fail) throw new Error('down');
      return rows;
    },
  } as unknown as Queryable;
  return { db, calls };
}

describe('lease', () => {
  it('acquires through the SQL function with a holder and the ttl', async () => {
    const { db, calls } = fake([{ held: true }]);
    const lease = createLease(db, 'worker-a');
    expect(await lease.acquire()).toBe(true);
    expect(calls[0]?.text).toContain('app.acquire_evaluator_lease');
    expect(calls[0]?.values).toEqual(['worker-a', LEASE_TTL_SECONDS]);
  });
  it('reports not held when another holder has it', async () => {
    expect(await createLease(fake([{ held: false }]).db, 'w').acquire()).toBe(
      false,
    );
  });
  it('lets a database failure propagate on acquire (the cycle fails and is retried)', async () => {
    await expect(createLease(fake([], true).db, 'w').acquire()).rejects.toThrow(
      'down',
    );
  });
  it('never throws on release', async () => {
    await expect(
      createLease(fake([], true).db, 'w').release(),
    ).resolves.toBeUndefined();
  });
  it('makes unique holder names that reveal no host', () => {
    expect(newHolder()).not.toBe(newHolder());
    expect(newHolder()).toMatch(/^worker-[0-9a-f-]{36}$/);
  });
});
