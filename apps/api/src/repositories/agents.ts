// The agent record, read side (E7-3), for authentication (E6-4). Reads the verifier (`credential_hash`) and the
// status only; the hash never leaves the authentication code.
import type { Queryable } from '../db/database.js';

export interface AgentAuthRecord {
  readonly agentId: string;
  readonly credentialHash: string;
  readonly status: 'active' | 'revoked';
  /** The network the agent may claim IPs in, or null for a record from before bound_cidr existed (no IP allowed). */
  readonly boundCidr: string | null;
  /** The credential an agent registered during a rotation, valid beside the current one until it expires. */
  readonly nextCredentialHash: string | null;
  /** Judged by the database clock. */
  readonly nextExpired: boolean;
  /** An admin asked for a rotation (the heartbeat tells the agent). */
  readonly rotationRequested: boolean;
}

interface Raw {
  agent_id: string;
  credential_hash: string;
  status: 'active' | 'revoked';
  bound_cidr: string | null;
  next_credential_hash: string | null;
  next_expired: boolean;
  rotation_requested: boolean;
}

export type RedeemResult =
  | {
      readonly outcome: 'enrolled';
      readonly agentId: string;
      readonly machineIp: string;
      readonly config: unknown;
      readonly configVersion: number;
    }
  | {
      readonly outcome:
        | 'invalid'
        | 'used'
        | 'expired'
        | 'ip_not_allowed'
        | 'ip_already_claimed';
    };

export type ClaimResult =
  | {
      readonly outcome: 'same';
      readonly machineIp: string;
    }
  | {
      readonly outcome: 'reassociated';
      readonly machineIp: string;
      readonly previousIp: string;
    }
  | { readonly outcome: 'rate_limited'; readonly retryAfterSeconds: number }
  | {
      readonly outcome: 'ip_not_allowed' | 'ip_already_claimed' | 'revoked';
    };

export type HeartbeatResult =
  | {
      readonly outcome: 'ok';
      readonly requiredAction: 'none' | 're_enroll';
      readonly config: unknown;
      readonly configVersion: number;
    }
  | { readonly outcome: 'revoked' }
  | {
      readonly outcome: 'not_associated';
      readonly requiredAction: 're_enroll';
    };

export interface HeartbeatInput {
  readonly agentId: string;
  readonly machineIp: string;
  readonly agentVersion: string;
  /** The capabilities object of the request, as sent. */
  readonly capabilities: Readonly<
    Record<string, string | number | boolean | null>
  >;
  /** Host details the agent sent (hostname, os_version, ...), or null when it sent none. */
  readonly system: Readonly<Record<string, string | number | boolean>> | null;
}

export interface RedeemInput {
  readonly tokenHash: string;
  readonly credentialHash: string;
  readonly reportedIp: string;
  readonly agentVersion: string;
  readonly osFamily: 'windows' | 'linux';
  /** Optional display metadata (hostname, os_version, arch, cpu_model, cpu_logical_cores, ram_total_bytes, is_vm). */
  readonly host: Readonly<Record<string, string | number | boolean>>;
  readonly requestId: string;
}

export class AgentRepository {
  constructor(private readonly db: Queryable) {}

  async findAuthRecord(agentId: string): Promise<AgentAuthRecord | null> {
    const rows = await this.db.query<Raw>(
      `select agent_id, credential_hash, status, bound_cidr::text as bound_cidr, next_credential_hash,
              coalesce(next_credential_expires_at <= now(), false) as next_expired,
              rotation_requested_at is not null as rotation_requested
         from app.agents where agent_id = $1::uuid`,
      [agentId],
    );
    const row = rows[0];
    return row === undefined
      ? null
      : {
          agentId: row.agent_id,
          credentialHash: row.credential_hash,
          status: row.status,
          boundCidr: row.bound_cidr,
          nextCredentialHash: row.next_credential_hash,
          nextExpired: row.next_expired,
          rotationRequested: row.rotation_requested,
        };
  }

  /**
   * Promotes the pending credential when it is the one presented, or clears it when it expired
   * (app.settle_pending_credential). Called only after the application matched the digest in constant time.
   */
  async settlePending(
    agentId: string,
    presentedHash: string,
  ): Promise<'ok' | 'expired' | 'none'> {
    const rows = await this.db.query<{ result: string }>(
      'select app.settle_pending_credential($1::uuid, $2::text) as result',
      [agentId, presentedHash],
    );
    const result = rows[0]?.result;
    if (result === 'ok' || result === 'expired' || result === 'none')
      return result;
    throw new Error('settle_pending_credential returned an unknown result');
  }

  /** The agent registers the hash of the credential it generated (A6). */
  async registerNextCredential(input: {
    readonly agentId: string;
    readonly newHash: string;
    readonly requestId: string;
  }): Promise<
    | { readonly outcome: 'registered'; readonly expiresAt: Date }
    | {
        readonly outcome: 'not_requested' | 'same_as_current' | 'revoked';
      }
  > {
    const rows = await this.db.query<{ result: Record<string, unknown> }>(
      'select app.register_next_credential($1::uuid, $2::text, $3::text) as result',
      [input.agentId, input.newHash, input.requestId],
    );
    const result = rows[0]?.result;
    if (result === undefined)
      throw new Error('register_next_credential returned no row');
    const outcome = result['outcome'];
    if (outcome === 'registered') {
      return {
        outcome,
        expiresAt: new Date(String(result['rotation_expires_at'])),
      };
    }
    if (
      outcome === 'not_requested' ||
      outcome === 'same_as_current' ||
      outcome === 'revoked'
    ) {
      return { outcome };
    }
    throw new Error('register_next_credential returned an unknown outcome');
  }

  /** Redeems an enrollment token in one transaction (app.redeem_enrollment_token). */
  async redeem(input: RedeemInput): Promise<RedeemResult> {
    const rows = await this.db.query<{ result: Record<string, unknown> }>(
      `select app.redeem_enrollment_token($1::text, $2::text, $3::inet, $4::text, $5::text, $6::jsonb, $7::text) as result`,
      [
        input.tokenHash,
        input.credentialHash,
        input.reportedIp,
        input.agentVersion,
        input.osFamily,
        JSON.stringify(input.host),
        input.requestId,
      ],
    );
    const result = rows[0]?.result;
    if (result === undefined)
      throw new Error('redeem_enrollment_token returned no row');
    const outcome = result['outcome'];
    if (outcome === 'enrolled') {
      return {
        outcome,
        agentId: String(result['agent_id']),
        machineIp: String(result['machine_ip']),
        config: result['config'],
        configVersion: Number(result['config_version']),
      };
    }
    if (
      outcome === 'invalid' ||
      outcome === 'used' ||
      outcome === 'expired' ||
      outcome === 'ip_not_allowed' ||
      outcome === 'ip_already_claimed'
    ) {
      return { outcome };
    }
    throw new Error('redeem_enrollment_token returned an unknown outcome');
  }

  /** The IP claim policy of an authenticated agent (app.claim_agent_ip): same, re-associate, or refuse. */
  async claimIp(input: {
    readonly agentId: string;
    readonly reportedIp: string;
    readonly requestId: string;
  }): Promise<ClaimResult> {
    const rows = await this.db.query<{ result: Record<string, unknown> }>(
      'select app.claim_agent_ip($1::uuid, $2::inet, $3::text) as result',
      [input.agentId, input.reportedIp, input.requestId],
    );
    const result = rows[0]?.result;
    if (result === undefined) throw new Error('claim_agent_ip returned no row');
    const outcome = result['outcome'];
    switch (outcome) {
      case 'same':
        return { outcome, machineIp: String(result['machine_ip']) };
      case 'reassociated':
        return {
          outcome,
          machineIp: String(result['machine_ip']),
          previousIp: String(result['previous_ip']),
        };
      case 'rate_limited':
        return {
          outcome,
          retryAfterSeconds: Number(result['retry_after_seconds']),
        };
      case 'ip_not_allowed':
      case 'ip_already_claimed':
      case 'revoked':
        return { outcome };
      default:
        throw new Error('claim_agent_ip returned an unknown outcome');
    }
  }

  /**
   * The queue the agent reported at its last contact (app.record_agent_queue), kept for the offline recommendation.
   * Best effort: the heartbeat route never fails because of it.
   */
  async recordQueue(input: {
    readonly agentId: string;
    readonly depthBatches: number;
    readonly oldestSampleAt: string | null;
  }): Promise<void> {
    await this.db.query(
      'select app.record_agent_queue($1::uuid, $2::int, $3::timestamptz)',
      [input.agentId, input.depthBatches, input.oldestSampleAt],
    );
  }

  /** Liveness, capabilities and host details of an authenticated agent that holds `machineIp` (app.record_heartbeat). */
  async recordHeartbeat(input: HeartbeatInput): Promise<HeartbeatResult> {
    const rows = await this.db.query<{ result: Record<string, unknown> }>(
      'select app.record_heartbeat($1::uuid, $2::inet, $3::text, $4::jsonb, $5::jsonb) as result',
      [
        input.agentId,
        input.machineIp,
        input.agentVersion,
        JSON.stringify(input.capabilities),
        input.system === null ? null : JSON.stringify(input.system),
      ],
    );
    const result = rows[0]?.result;
    if (result === undefined)
      throw new Error('record_heartbeat returned no row');
    switch (result['outcome']) {
      case 'ok':
        return {
          outcome: 'ok',
          requiredAction:
            result['required_action'] === 're_enroll' ? 're_enroll' : 'none',
          config: result['config'],
          configVersion: Number(result['config_version']),
        };
      case 'revoked':
        return { outcome: 'revoked' };
      case 'not_associated':
        return { outcome: 'not_associated', requiredAction: 're_enroll' };
      default:
        throw new Error('record_heartbeat returned an unknown outcome');
    }
  }
}
