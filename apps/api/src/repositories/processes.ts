// Process ingestion (E7-7, contracts A4 and A5). The only writes are `app.ingest_top_snapshots` and
// `app.ingest_process_inventory`: the ledger row and the data commit together, so the caller may acknowledge when one
// returns `ok`.
import type {
  ProcessInventoryRequest,
  TopProcessesRequest,
} from '@smd/api-contracts';
import type { Queryable } from '../db/database.js';

export type RefusedOutcome =
  | 'revoked'
  | 'ip_mismatch'
  | 'collected_ip_not_held'
  | 'batch_conflict'
  | 'partition_missing';

export type TopResult =
  | {
      readonly outcome: 'ok';
      readonly alreadyAccepted: boolean;
      readonly accepted: number;
      readonly duplicateSamples: number;
    }
  | { readonly outcome: RefusedOutcome | 'top_n_exceeded' };

export type InventoryResult =
  | {
      readonly outcome: 'ok';
      readonly alreadyAccepted: boolean;
      readonly processCount: number;
    }
  | { readonly outcome: RefusedOutcome };

const REFUSED: readonly string[] = [
  'revoked',
  'ip_mismatch',
  'collected_ip_not_held',
  'batch_conflict',
  'partition_missing',
];

export class ProcessRepository {
  constructor(private readonly db: Queryable) {}

  /** The top-N the agent's current machine is configured for (the default when it holds no IP yet). */
  async topNFor(agentId: string): Promise<number> {
    const rows = await this.db.query<{ top_n: number }>(
      `select e.top_n from app.agent_ip_history h
         join app.effective_agent_config e on e.machine_ip = h.machine_ip
        where h.agent_id = $1::uuid and h.ended_at is null`,
      [agentId],
    );
    return Number(rows[0]?.top_n ?? 20);
  }

  async ingestTop(
    agentId: string,
    request: TopProcessesRequest,
  ): Promise<TopResult> {
    const rows = await this.db.query<{ result: Record<string, unknown> }>(
      'select app.ingest_top_snapshots($1::uuid, $2::inet, $3::inet, $4::uuid, $5::jsonb) as result',
      [
        agentId,
        request.reported_ip,
        request.collected_ip ?? null,
        request.batch_id,
        JSON.stringify(request.snapshots),
      ],
    );
    const result = rows[0]?.result;
    if (result === undefined)
      throw new Error('ingest_top_snapshots returned no row');
    const outcome = String(result['outcome']);
    if (outcome === 'ok') {
      return {
        outcome: 'ok',
        alreadyAccepted: result['already_accepted'] === true,
        accepted: Number(result['accepted']),
        duplicateSamples: Number(result['duplicate_samples']),
      };
    }
    if (outcome === 'top_n_exceeded') return { outcome };
    if (REFUSED.includes(outcome))
      return { outcome: outcome as RefusedOutcome };
    throw new Error('ingest_top_snapshots returned an unknown outcome');
  }

  async ingestInventory(
    agentId: string,
    request: ProcessInventoryRequest,
  ): Promise<InventoryResult> {
    const rows = await this.db.query<{ result: Record<string, unknown> }>(
      'select app.ingest_process_inventory($1::uuid, $2::inet, $3::inet, $4::uuid, $5::timestamptz, $6::jsonb) as result',
      [
        agentId,
        request.reported_ip,
        request.collected_ip ?? null,
        request.batch_id,
        request.captured_at,
        JSON.stringify(request.processes),
      ],
    );
    const result = rows[0]?.result;
    if (result === undefined)
      throw new Error('ingest_process_inventory returned no row');
    const outcome = String(result['outcome']);
    if (outcome === 'ok') {
      return {
        outcome: 'ok',
        alreadyAccepted: result['already_accepted'] === true,
        processCount: Number(result['process_count']),
      };
    }
    if (REFUSED.includes(outcome))
      return { outcome: outcome as RefusedOutcome };
    throw new Error('ingest_process_inventory returned an unknown outcome');
  }
}
