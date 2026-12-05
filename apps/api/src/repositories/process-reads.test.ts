import { describe, expect, it } from 'vitest';
import type { Queryable, Value } from '../db/database.js';
import { ProcessReadRepository } from './process-reads.js';

function fake(batches: unknown[][]) {
  const calls: Array<{ text: string; values: readonly Value[] }> = [];
  let n = 0;
  const db: Queryable = {
    async query<T>(text: string, values: readonly Value[] = []) {
      calls.push({ text, values });
      return (batches[n++] ?? []) as T[];
    },
  };
  return { repo: new ProcessReadRepository(db), calls };
}

const T = new Date('2026-12-05T10:00:00.000Z');
const KEY = '2026-12-05T10:00:00.000000Z';

describe('ProcessReadRepository.top (D5)', () => {
  it('answers machine_not_found after one query for an unknown IP', async () => {
    const { repo, calls } = fake([[]]);
    expect(await repo.top('10.9.9.9', null)).toEqual({
      kind: 'machine_not_found',
    });
    expect(calls).toHaveLength(1);
  });

  it('answers no_data for a machine without any snapshot at or before the time', async () => {
    const { repo, calls } = fake([[{ ip: '10.0.0.11', newest: null }]]);
    expect(await repo.top('10.0.0.11', T)).toEqual({ kind: 'no_data' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.values).toEqual(['10.0.0.11', T]);
  });

  it('splits one snapshot into two ranked lists, a process in both appears in both', async () => {
    const { repo } = fake([
      [{ ip: '10.0.0.11', newest: T }],
      [
        {
          pid: 7,
          name: 'b',
          cpu_pct: 5,
          mem_bytes: 100,
          cpu_rank: 2,
          mem_rank: 1,
        },
        {
          pid: 3,
          name: 'a',
          cpu_pct: 90,
          mem_bytes: 50,
          cpu_rank: 1,
          mem_rank: null,
        },
        {
          pid: 9,
          name: 'c',
          cpu_pct: null,
          mem_bytes: 10,
          cpu_rank: null,
          mem_rank: 2,
        },
      ],
    ]);
    const result = await repo.top('10.0.0.11', null);
    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok') return;
    expect(result.sampledAt).toBe(T);
    expect(result.byCpu.map((p) => [p.rank, p.pid])).toEqual([
      [1, 3],
      [2, 7],
    ]);
    expect(result.byMemory.map((p) => [p.rank, p.pid])).toEqual([
      [1, 7],
      [2, 9],
    ]);
    // null stays null (never 0)
    expect(result.byMemory[1]?.cpuPct).toBeNull();
  });

  it('sends the IP and the time only as parameters and only reads', async () => {
    const evil = "10.0.0.1'; drop table app.machines; --";
    const { repo, calls } = fake([[{ ip: '10.0.0.11', newest: T }], []]);
    await repo.top(evil, T);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.values[0]).toBe(evil);
      expect(call.text).not.toContain('drop table');
      expect(call.text).toMatch(/^\s*select/i);
      expect(call.text).not.toMatch(
        /insert|update|delete|command|environment/i,
      );
    }
  });
});

describe('ProcessReadRepository.inventory (D6)', () => {
  const Q = { sort: 'cpu_pct', order: 'desc', offset: 0, limit: 51 } as const;

  it('answers machine_not_found when the machine does not exist', async () => {
    const { repo } = fake([[]]);
    expect(await repo.inventory('10.9.9.9', Q)).toEqual({
      kind: 'machine_not_found',
    });
  });

  it('answers no_data for a machine without an inventory', async () => {
    const { repo } = fake([
      [
        {
          ip: '10.0.0.11',
          captured_at: null,
          captured_key: null,
          process_count: null,
          pid: null,
          name: null,
          cpu_pct: null,
          mem_bytes: null,
          started_at: null,
        },
      ],
    ]);
    expect(await repo.inventory('10.0.0.11', Q)).toEqual({ kind: 'no_data' });
  });

  it('maps the page and the capture key from one statement, and an empty page past the end', async () => {
    const head = {
      ip: '10.0.0.11',
      captured_at: T,
      captured_key: KEY,
      process_count: 2,
    };
    const { repo, calls } = fake([
      [
        { ...head, pid: 1, name: 'a', cpu_pct: 1, mem_bytes: 2, started_at: T },
        {
          ...head,
          pid: 2,
          name: 'b',
          cpu_pct: null,
          mem_bytes: null,
          started_at: null,
        },
      ],
      [
        {
          ...head,
          pid: null,
          name: null,
          cpu_pct: null,
          mem_bytes: null,
          started_at: null,
        },
      ],
    ]);
    const page = await repo.inventory('10.0.0.11', Q);
    expect(page.kind === 'ok' && page.items).toEqual([
      { pid: 1, name: 'a', cpuPct: 1, memBytes: 2, startedAt: T },
      { pid: 2, name: 'b', cpuPct: null, memBytes: null, startedAt: null },
    ]);
    expect(page.kind === 'ok' && page.capturedKey).toBe(KEY);
    const past = await repo.inventory('10.0.0.11', { ...Q, offset: 5000 });
    expect(past.kind === 'ok' && past.items).toEqual([]);
    expect(calls[0]?.values).toEqual(['10.0.0.11', 0, 51]);
    expect(calls[1]?.values).toEqual(['10.0.0.11', 5000, 51]);
  });

  it('uses a different constant ordering for each sort and direction, nulls last, with a stable tie-break', async () => {
    const texts = new Set<string>();
    for (const sort of ['cpu_pct', 'mem_bytes', 'name', 'pid'] as const) {
      for (const order of ['asc', 'desc'] as const) {
        const { repo, calls } = fake([[]]);
        await repo.inventory('10.0.0.11', { ...Q, sort, order });
        const text = calls[0]?.text ?? '';
        texts.add(text);
        expect(text).toContain('e.pid asc, e.started_at asc nulls last');
        if (sort === 'cpu_pct' || sort === 'mem_bytes') {
          expect(text).toMatch(new RegExp(`e\\.${sort} ${order} nulls last`));
        }
      }
    }
    expect(texts.size).toBe(8);
  });

  it('never puts caller text into the statement (only parameters)', async () => {
    const { repo, calls } = fake([[]]);
    await repo.inventory("1'; drop table x; --", Q);
    expect(calls[0]?.text).not.toContain('drop table');
    expect(calls[0]?.values[0]).toBe("1'; drop table x; --");
  });
});
