// Metric ingestion (E7-6, contract A3). The only write is `app.ingest_metrics_batch`: the ledger row and every
// sample commit together, so the caller may acknowledge when this returns `ok`.
import type { FastSample, MetricsBatch } from '@smd/api-contracts';
import type { Queryable } from '../db/database.js';

export interface IngestInput {
  readonly agentId: string;
  readonly batch: MetricsBatch;
}

export type IngestResult =
  | {
      readonly outcome: 'ok';
      readonly alreadyAccepted: boolean;
      readonly accepted: {
        readonly fast: number;
        readonly slow: number;
        readonly devices: number;
      };
      readonly duplicateSamples: number;
    }
  | {
      readonly outcome:
        | 'revoked'
        | 'ip_mismatch'
        | 'collected_ip_not_held'
        | 'batch_conflict'
        | 'partition_missing';
    };

/** The fast sample as stored: the percentage is derived here, and the total is transport-only. */
export function toFastRow(sample: FastSample): Record<string, unknown> {
  const { mem_total_bytes: total, ...rest } = sample;
  const used = sample.mem_used_bytes;
  return {
    ...rest,
    mem_used_pct:
      used != null && total != null && total > 0 ? (used / total) * 100 : null,
  };
}

export class MetricsRepository {
  constructor(private readonly db: Queryable) {}

  async ingest(input: IngestInput): Promise<IngestResult> {
    const { batch } = input;
    const rows = await this.db.query<{ result: Record<string, unknown> }>(
      'select app.ingest_metrics_batch($1::uuid, $2::inet, $3::inet, $4::uuid, $5::jsonb, $6::jsonb, $7::jsonb) as result',
      [
        input.agentId,
        batch.reported_ip,
        batch.collected_ip ?? null,
        batch.batch_id,
        JSON.stringify(batch.fast.map(toFastRow)),
        JSON.stringify(batch.slow),
        JSON.stringify(batch.devices),
      ],
    );
    const result = rows[0]?.result;
    if (result === undefined)
      throw new Error('ingest_metrics_batch returned no row');
    switch (result['outcome']) {
      case 'ok': {
        const accepted = result['accepted'] as Record<string, unknown>;
        return {
          outcome: 'ok',
          alreadyAccepted: result['already_accepted'] === true,
          accepted: {
            fast: Number(accepted['fast']),
            slow: Number(accepted['slow']),
            devices: Number(accepted['devices']),
          },
          duplicateSamples: Number(result['duplicate_samples']),
        };
      }
      case 'revoked':
      case 'ip_mismatch':
      case 'collected_ip_not_held':
      case 'batch_conflict':
      case 'partition_missing':
        return { outcome: result['outcome'] };
      default:
        throw new Error('ingest_metrics_batch returned an unknown outcome');
    }
  }
}
