// Writes aggregated security events (E6-12) through app.record_security_event.
import type { Queryable } from '../db/database.js';
import type {
  SecurityEvent,
  SecurityEventSink,
} from '../security/security-audit.js';

export class SecurityEventRepository implements SecurityEventSink {
  constructor(private readonly db: Queryable) {}

  async record(event: SecurityEvent): Promise<void> {
    await this.db.query(
      'select app.record_security_event($1::text, $2::text, $3::uuid, $4::uuid, $5::int, $6::text)',
      [
        event.kind,
        event.sourceIp,
        event.agentId,
        event.userId,
        event.count,
        event.requestId,
      ],
    );
  }
}
