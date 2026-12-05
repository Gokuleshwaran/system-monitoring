// Enrollment tokens (E6-2). Reads are plain selects of the columns smd_api may read (never the hash); the two
// writes go through the security-definer functions, which check the acting admin again and write the audit row in
// the same transaction.
import type { EnrollmentTokenStatus } from '@smd/api-contracts';
import type { Queryable } from '../db/database.js';

export interface EnrollmentTokenRecord {
  readonly id: string;
  readonly label: string | null;
  readonly boundCidr: string | null;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly usedAt: Date | null;
  readonly usedByAgentId: string | null;
  readonly status: EnrollmentTokenStatus;
  readonly createdBy: {
    readonly userId: string;
    readonly displayName: string | null;
  };
  /** `created_at` with microseconds, for the cursor. */
  readonly createdAtExact: string;
}

export interface IssuedToken {
  readonly id: string;
  readonly createdAt: Date;
  readonly expiresAt: Date;
}

export type RevokeOutcome =
  'revoked' | 'already_expired' | 'used' | 'not_found';

interface Raw {
  id: string;
  label: string | null;
  bound_cidr: string | null;
  created_at: Date;
  expires_at: Date;
  used_at: Date | null;
  used_by_agent_id: string | null;
  status: EnrollmentTokenStatus;
  created_by: string;
  display_name: string | null;
  created_at_exact: string;
}

const SELECT = `
  select t.id, t.label, t.bound_cidr::text as bound_cidr, t.created_at, t.expires_at, t.used_at,
         t.used_by_agent_id,
         case when t.used_at is not null then 'used'
              when t.expires_at <= now() then 'expired'
              else 'valid' end as status,
         t.created_by, p.display_name,
         to_char(t.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as created_at_exact
    from app.enrollment_tokens t
    join app.profiles p on p.user_id = t.created_by`;

function toRecord(row: Raw): EnrollmentTokenRecord {
  return {
    id: row.id,
    label: row.label,
    boundCidr: row.bound_cidr,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    usedAt: row.used_at,
    usedByAgentId: row.used_by_agent_id,
    status: row.status,
    createdBy: { userId: row.created_by, displayName: row.display_name },
    createdAtExact: row.created_at_exact,
  };
}

export class EnrollmentTokenRepository {
  constructor(private readonly db: Queryable) {}

  async issue(input: {
    readonly tokenHash: string;
    readonly createdBy: string;
    readonly expiresInHours: number;
    readonly boundCidr: string;
    readonly label: string | null;
    readonly requestId: string;
  }): Promise<IssuedToken> {
    const rows = await this.db.query<{
      id: string;
      created_at: Date;
      expires_at: Date;
    }>(
      `select id, created_at, expires_at
         from app.issue_enrollment_token($1::text, $2::uuid, $3::int, $4::cidr, $5::text, $6::text)`,
      [
        input.tokenHash,
        input.createdBy,
        input.expiresInHours,
        input.boundCidr,
        input.label,
        input.requestId,
      ],
    );
    const row = rows[0];
    if (row === undefined)
      throw new Error('issue_enrollment_token returned no row');
    return { id: row.id, createdAt: row.created_at, expiresAt: row.expires_at };
  }

  async revoke(input: {
    readonly id: string;
    readonly actor: string;
    readonly requestId: string;
  }): Promise<RevokeOutcome> {
    const rows = await this.db.query<{ outcome: RevokeOutcome }>(
      'select app.revoke_enrollment_token($1::uuid, $2::uuid, $3::text) as outcome',
      [input.id, input.actor, input.requestId],
    );
    const row = rows[0];
    if (row === undefined)
      throw new Error('revoke_enrollment_token returned no row');
    return row.outcome;
  }

  async findById(id: string): Promise<EnrollmentTokenRecord | null> {
    const rows = await this.db.query<Raw>(`${SELECT} where t.id = $1::uuid`, [
      id,
    ]);
    const row = rows[0];
    return row === undefined ? null : toRecord(row);
  }

  /** Newest first. `after` is the position after the last item of the previous page. */
  async list(input: {
    readonly status: EnrollmentTokenStatus | null;
    readonly after: { readonly at: string; readonly id: string } | null;
    readonly limit: number;
  }): Promise<EnrollmentTokenRecord[]> {
    const rows = await this.db.query<Raw>(
      `select * from (${SELECT}) x
        where ($1::text is null or x.status = $1::text)
          and ($2::timestamptz is null or (x.created_at, x.id) < ($2::timestamptz, $3::uuid))
        order by x.created_at desc, x.id desc
        limit $4::int`,
      [
        input.status,
        input.after?.at ?? null,
        input.after?.id ?? null,
        input.limit,
      ],
    );
    return rows.map(toRecord);
  }
}
