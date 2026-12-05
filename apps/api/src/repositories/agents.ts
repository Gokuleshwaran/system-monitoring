// The agent record, read side (E7-3), for authentication (E6-4). Reads the verifier (`credential_hash`) and the
// status only; the hash never leaves the authentication code.
import type { Queryable } from '../db/database.js';

export interface AgentAuthRecord {
  readonly agentId: string;
  readonly credentialHash: string;
  readonly status: 'active' | 'revoked';
}

interface Raw {
  agent_id: string;
  credential_hash: string;
  status: 'active' | 'revoked';
}

export class AgentRepository {
  constructor(private readonly db: Queryable) {}

  async findAuthRecord(agentId: string): Promise<AgentAuthRecord | null> {
    const rows = await this.db.query<Raw>(
      'select agent_id, credential_hash, status from app.agents where agent_id = $1::uuid',
      [agentId],
    );
    const row = rows[0];
    return row === undefined
      ? null
      : {
          agentId: row.agent_id,
          credentialHash: row.credential_hash,
          status: row.status,
        };
  }
}
