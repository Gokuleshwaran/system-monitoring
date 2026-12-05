// The agent lifecycle as an admin drives it (E6-6, E6-7): list agents (M4), revoke (M5), rotate now (M6), request a
// rotation (M7). Writes go through the security-definer functions, which re-check the acting admin and audit in
// the same transaction.
import type { AgentRotationState } from '@smd/api-contracts';
import type { Queryable } from '../db/database.js';

export interface AgentRecord {
  readonly agentId: string;
  readonly status: 'active' | 'revoked';
  readonly enrolledAt: Date;
  readonly credentialRotatedAt: Date | null;
  readonly revokedAt: Date | null;
  readonly agentVersion: string | null;
  readonly lastSeenAt: Date | null;
  readonly machineIp: string | null;
  readonly boundCidr: string | null;
  readonly rotation: AgentRotationState;
  /** `enrolled_at` with microseconds, for the cursor. */
  readonly enrolledAtExact: string;
}

interface Raw {
  agent_id: string;
  status: 'active' | 'revoked';
  enrolled_at: Date;
  credential_rotated_at: Date | null;
  revoked_at: Date | null;
  agent_version: string | null;
  last_seen_at: Date | null;
  machine_ip: string | null;
  bound_cidr: string | null;
  rotation: AgentRotationState;
  enrolled_at_exact: string;
}

export type AdminOutcome<T> =
  ({ readonly outcome: 'ok' } & T) | { readonly outcome: 'no_active_agent' };

export class AgentAdminRepository {
  constructor(private readonly db: Queryable) {}

  /** Newest first. */
  async list(input: {
    readonly after: { readonly at: string; readonly id: string } | null;
    readonly limit: number;
  }): Promise<AgentRecord[]> {
    const rows = await this.db.query<Raw>(
      `select * from (
         select a.agent_id, a.status, a.enrolled_at, a.credential_rotated_at, a.revoked_at, a.agent_version,
                a.last_seen_at,
                (select host(h.machine_ip) from app.agent_ip_history h
                  where h.agent_id = a.agent_id and h.ended_at is null) as machine_ip,
                a.bound_cidr::text as bound_cidr,
                case when a.next_credential_hash is not null and a.next_credential_expires_at > now() then 'pending'
                     when a.rotation_requested_at is not null then 'requested'
                     else 'none' end as rotation,
                to_char(a.enrolled_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as enrolled_at_exact
           from app.agents a
       ) x
        where ($1::timestamptz is null or (x.enrolled_at, x.agent_id) < ($1::timestamptz, $2::uuid))
        order by x.enrolled_at desc, x.agent_id desc
        limit $3::int`,
      [input.after?.at ?? null, input.after?.id ?? null, input.limit],
    );
    return rows.map((row) => ({
      agentId: row.agent_id,
      status: row.status,
      enrolledAt: row.enrolled_at,
      credentialRotatedAt: row.credential_rotated_at,
      revokedAt: row.revoked_at,
      agentVersion: row.agent_version,
      lastSeenAt: row.last_seen_at,
      machineIp: row.machine_ip,
      boundCidr: row.bound_cidr,
      rotation: row.rotation,
      enrolledAtExact: row.enrolled_at_exact,
    }));
  }

  private async call(
    text: string,
    values: readonly (string | null)[],
  ): Promise<Record<string, unknown>> {
    const rows = await this.db.query<{ result: Record<string, unknown> }>(
      text,
      values,
    );
    const result = rows[0]?.result;
    if (result === undefined)
      throw new Error('a lifecycle function returned no row');
    return result;
  }

  async revoke(input: {
    readonly ip: string;
    readonly actor: string;
    readonly requestId: string;
  }): Promise<AdminOutcome<{ agentId: string; revokedAt: Date }>> {
    const r = await this.call(
      'select app.revoke_agent($1::inet, $2::uuid, $3::text) as result',
      [input.ip, input.actor, input.requestId],
    );
    if (r['outcome'] === 'revoked') {
      return {
        outcome: 'ok',
        agentId: String(r['agent_id']),
        revokedAt: new Date(String(r['revoked_at'])),
      };
    }
    return { outcome: 'no_active_agent' };
  }

  async rotateNow(input: {
    readonly ip: string;
    readonly actor: string;
    readonly newHash: string;
    readonly requestId: string;
  }): Promise<AdminOutcome<{ agentId: string; rotatedAt: Date }>> {
    const r = await this.call(
      'select app.rotate_credential_now($1::inet, $2::uuid, $3::text, $4::text) as result',
      [input.ip, input.actor, input.newHash, input.requestId],
    );
    if (r['outcome'] === 'rotated') {
      return {
        outcome: 'ok',
        agentId: String(r['agent_id']),
        rotatedAt: new Date(String(r['credential_rotated_at'])),
      };
    }
    return { outcome: 'no_active_agent' };
  }

  async requestRotation(input: {
    readonly ip: string;
    readonly actor: string;
    readonly requestId: string;
  }): Promise<
    AdminOutcome<{
      agentId: string;
      rotation: 'requested' | 'pending';
      requestedAt: Date;
    }>
  > {
    const r = await this.call(
      'select app.request_rotation($1::inet, $2::uuid, $3::text) as result',
      [input.ip, input.actor, input.requestId],
    );
    if (r['outcome'] === 'requested') {
      return {
        outcome: 'ok',
        agentId: String(r['agent_id']),
        rotation: r['rotation'] === 'pending' ? 'pending' : 'requested',
        requestedAt: new Date(String(r['rotation_requested_at'])),
      };
    }
    return { outcome: 'no_active_agent' };
  }
}
