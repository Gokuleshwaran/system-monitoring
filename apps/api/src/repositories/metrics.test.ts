import { fastSampleSchema, metricsBatchSchema } from '@smd/api-contracts';
import { describe, expect, it } from 'vitest';
import type { Queryable, Value } from '../db/database.js';
import { MetricsRepository, toFastRow } from './metrics.js';

function fake(result: unknown) {
  const calls: Array<{ text: string; values: readonly Value[] }> = [];
  const db: Queryable = {
    async query<T>(text: string, values: readonly Value[] = []) {
      calls.push({ text, values });
      return [{ result }] as T[];
    },
  };
  return { repo: new MetricsRepository(db), calls };
}

const BATCH = metricsBatchSchema.parse({
  batch_id: '0b7a6d1c-6f2a-4e0e-9d8e-3e5d3f6a9b11',
  sent_at: '2026-12-05T10:00:00.000Z',
  reported_ip: '10.0.0.11',
  fast: [{ sample_time: '2026-12-05T10:00:00.000Z', cpu_pct: 5 }],
  slow: [],
  devices: [],
});

describe('toFastRow', () => {
  it('derives the memory percentage and drops the transport-only total', () => {
    const row = toFastRow(
      fastSampleSchema.parse({
        sample_time: '2026-12-05T10:00:00.000Z',
        mem_used_bytes: 3,
        mem_total_bytes: 12,
      }),
    );
    expect(row['mem_used_pct']).toBe(25);
    expect(row).not.toHaveProperty('mem_total_bytes');
  });

  it('stores null, not zero, when either memory value is missing', () => {
    const time = '2026-12-05T10:00:00.000Z';
    for (const sample of [
      { sample_time: time, mem_used_bytes: 3 },
      { sample_time: time, mem_total_bytes: 12 },
      { sample_time: time, mem_used_bytes: null, mem_total_bytes: 12 },
    ]) {
      expect(
        toFastRow(fastSampleSchema.parse(sample))['mem_used_pct'],
      ).toBeNull();
    }
  });
});

describe('MetricsRepository.ingest', () => {
  it('sends everything as parameters, with a null collected IP by default', async () => {
    const { repo, calls } = fake({
      outcome: 'ok',
      already_accepted: false,
      accepted: { fast: 1, slow: 2, devices: 3 },
      duplicate_samples: 4,
    });
    const result = await repo.ingest({ agentId: 'agent-1', batch: BATCH });
    expect(result).toEqual({
      outcome: 'ok',
      alreadyAccepted: false,
      accepted: { fast: 1, slow: 2, devices: 3 },
      duplicateSamples: 4,
    });
    expect(calls[0]?.text).not.toContain(BATCH.batch_id);
    expect(calls[0]?.values[2]).toBeNull();
    expect(calls[0]?.values[3]).toBe(BATCH.batch_id);
  });

  it('maps every refusal outcome and rejects an unknown one', async () => {
    for (const outcome of [
      'revoked',
      'ip_mismatch',
      'collected_ip_not_held',
      'batch_conflict',
      'partition_missing',
    ]) {
      const { repo } = fake({ outcome });
      expect(await repo.ingest({ agentId: 'a', batch: BATCH })).toEqual({
        outcome,
      });
    }
    const { repo } = fake({ outcome: 'surprise' });
    await expect(repo.ingest({ agentId: 'a', batch: BATCH })).rejects.toThrow();
  });
});
