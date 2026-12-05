// The audit log, read side (E6-12). Reads only: events are written by the security-definer functions in the same
// transaction as the change they record (or by app.record_security_event for attempts). Newest first by id, so
// paging is stable while events keep arriving.
import type { AuditActorType } from '@smd/api-contracts';
import type { Queryable } from '../db/database.js';

export interface AuditRecord {
  readonly id: number;
  readonly occurredAt: Date;
  readonly actorType: AuditActorType;
  readonly actorUserId: string | null;
  readonly actorAgentId: string | null;
  readonly action: string;
  readonly machineIp: string | null;
  readonly requestId: string | null;
  readonly details: Record<string, unknown> | null;
}

interface Raw {
  id: string;
  occurred_at: Date;
  actor_type: AuditActorType;
  actor_user_id: string | null;
  actor_agent_id: string | null;
  action: string;
  machine_ip: string | null;
  request_id: string | null;
  details: Record<string, unknown> | null;
}

export class AuditRepository {
  constructor(private readonly db: Queryable) {}

  async list(input: {
    readonly afterId: number | null;
    readonly limit: number;
    readonly action: string | null;
    readonly machineIp: string | null;
    readonly actorType: AuditActorType | null;
    readonly from: Date | null;
    readonly to: Date | null;
  }): Promise<AuditRecord[]> {
    const rows = await this.db.query<Raw>(
      `select id::text as id, occurred_at, actor_type, actor_user_id, actor_agent_id, action,
              host(machine_ip) as machine_ip, request_id, details
         from app.audit_log
        where ($1::bigint is null or id < $1::bigint)
          and ($2::text is null or action = $2::text)
          and ($3::inet is null or machine_ip = $3::inet)
          and ($4::text is null or actor_type = $4::text)
          and ($5::timestamptz is null or occurred_at >= $5::timestamptz)
          and ($6::timestamptz is null or occurred_at < $6::timestamptz)
        order by id desc
        limit $7::int`,
      [
        input.afterId,
        input.action,
        input.machineIp,
        input.actorType,
        input.from,
        input.to,
        input.limit,
      ],
    );
    return rows.map((row) => ({
      id: Number(row.id),
      occurredAt: row.occurred_at,
      actorType: row.actor_type,
      actorUserId: row.actor_user_id,
      actorAgentId: row.actor_agent_id,
      action: row.action,
      machineIp: row.machine_ip,
      requestId: row.request_id,
      details: row.details,
    }));
  }
}
