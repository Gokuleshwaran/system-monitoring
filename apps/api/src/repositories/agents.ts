// The agent record, read side (E7-3), for authentication (E6-4). Reads the verifier (`credential_hash`) and the
// status only; the hash never leaves the authentication code.
import type { Queryable } from '../db/database.js';

export interface AgentAuthRecord {
  readonly agentId: string;
  readonly credentialHash: string;
  readonly status: 'active' | 'revoked';
  /** The network the agent may claim IPs in, or null for a record from before bound_cidr existed (no IP allowed). */
  readonly boundCidr: string | null;
}

interface Raw {
  agent_id: string;
  credential_hash: string;
  status: 'active' | 'revoked';
  bound_cidr: string | null;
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
      'select agent_id, credential_hash, status, bound_cidr::text as bound_cidr from app.agents where agent_id = $1::uuid',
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
        };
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
}
