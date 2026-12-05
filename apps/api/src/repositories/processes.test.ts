import {
  processInventoryRequestSchema,
  topProcessesRequestSchema,
} from '@smd/api-contracts';
import { describe, expect, it } from 'vitest';
import type { Queryable, Value } from '../db/database.js';
import { ProcessRepository } from './processes.js';

function fake(rows: unknown[]) {
  const calls: Array<{ text: string; values: readonly Value[] }> = [];
  const db: Queryable = {
    async query<T>(text: string, values: readonly Value[] = []) {
      calls.push({ text, values });
      return rows as T[];
    },
  };
  return { repo: new ProcessRepository(db), calls };
}

const TOP = topProcessesRequestSchema.parse({
  batch_id: '0b7a6d1c-6f2a-4e0e-9d8e-3e5d3f6a9b11',
  sent_at: '2026-12-05T10:00:00.000Z',
  reported_ip: '10.0.0.11',
  snapshots: [
    {
      sample_time: '2026-12-05T10:00:00.000Z',
      by_cpu: [{ pid: 1, name: 'a', cpu_pct: 1, mem_bytes: 1 }],
      by_memory: [],
    },
  ],
});
const INVENTORY = processInventoryRequestSchema.parse({
  batch_id: '0b7a6d1c-6f2a-4e0e-9d8e-3e5d3f6a9b12',
  sent_at: '2026-12-05T10:00:00.000Z',
  reported_ip: '10.0.0.11',
  captured_at: '2026-12-05T10:00:00.000Z',
  processes: [{ pid: 1, name: 'a' }],
});

describe('ProcessRepository', () => {
  it('reads the top-N of the agent, and falls back to the default of 20', async () => {
    expect(await fake([{ top_n: 7 }]).repo.topNFor('a')).toBe(7);
    expect(await fake([]).repo.topNFor('a')).toBe(20);
  });

  it('sends the top snapshots as parameters and maps the answer', async () => {
    const { repo, calls } = fake([
      {
        result: {
          outcome: 'ok',
          already_accepted: true,
          accepted: 2,
          duplicate_samples: 1,
        },
      },
    ]);
    expect(await repo.ingestTop('agent-1', TOP)).toEqual({
      outcome: 'ok',
      alreadyAccepted: true,
      accepted: 2,
      duplicateSamples: 1,
    });
    expect(calls[0]?.values[2]).toBeNull();
    expect(calls[0]?.text).not.toContain(TOP.batch_id);
  });

  it('maps the inventory answer and every refusal, and rejects an unknown outcome', async () => {
    const ok = fake([
      { result: { outcome: 'ok', already_accepted: false, process_count: 4 } },
    ]);
    expect(await ok.repo.ingestInventory('a', INVENTORY)).toEqual({
      outcome: 'ok',
      alreadyAccepted: false,
      processCount: 4,
    });
    for (const outcome of [
      'revoked',
      'ip_mismatch',
      'collected_ip_not_held',
      'batch_conflict',
      'partition_missing',
    ]) {
      const f = fake([{ result: { outcome } }]);
      expect(await f.repo.ingestInventory('a', INVENTORY)).toEqual({ outcome });
      expect(await f.repo.ingestTop('a', TOP)).toEqual({ outcome });
    }
    expect(
      await fake([{ result: { outcome: 'top_n_exceeded' } }]).repo.ingestTop(
        'a',
        TOP,
      ),
    ).toEqual({ outcome: 'top_n_exceeded' });
    await expect(
      fake([{ result: { outcome: 'surprise' } }]).repo.ingestTop('a', TOP),
    ).rejects.toThrow();
  });
});
