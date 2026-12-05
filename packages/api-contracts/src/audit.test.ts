import { describe, expect, it } from 'vitest';
import {
  auditEventSchema,
  listAuditEventsContract,
  listAuditEventsQuerySchema,
  listAuditEventsResponseSchema,
} from './audit.js';

const NOW = '2026-12-05T10:15:30.123Z';
const UUID = 'a0000000-0000-4000-8000-000000000001';
const event = {
  id: 7,
  occurred_at: NOW,
  actor_type: 'agent',
  actor_user_id: null,
  actor_agent_id: UUID,
  action: 'ip_claim.rejected',
  machine_ip: null,
  request_id: 'req-12345678',
  details: { reason: 'ip_not_allowed', reported_ip: '10.0.0.9' },
};

describe('M8 audit events', () => {
  it('is an admin-only session endpoint', () => {
    expect(listAuditEventsContract.auth).toBe('session');
    expect(listAuditEventsContract.roles).toEqual(['admin']);
    expect(listAuditEventsContract.method).toBe('GET');
  });

  it('accepts an event and refuses unknown fields or a malformed action', () => {
    expect(auditEventSchema.safeParse(event).success).toBe(true);
    expect(auditEventSchema.safeParse({ ...event, secret: 'x' }).success).toBe(
      false,
    );
    expect(
      auditEventSchema.safeParse({ ...event, action: 'NotAnAction' }).success,
    ).toBe(false);
    expect(
      auditEventSchema.safeParse({ ...event, actor_type: 'robot' }).success,
    ).toBe(false);
    expect(
      listAuditEventsResponseSchema.safeParse({
        items: [event],
        next_cursor: null,
      }).success,
    ).toBe(true);
  });

  it('takes optional filters and paging, and nothing else', () => {
    expect(listAuditEventsQuerySchema.parse({}).limit).toBeGreaterThan(0);
    expect(
      listAuditEventsQuerySchema.safeParse({
        action: 'agent.revoked',
        machine_ip: '10.0.0.5',
        actor_type: 'user',
        from: NOW,
        to: NOW,
      }).success,
    ).toBe(true);
    expect(
      listAuditEventsQuerySchema.safeParse({ machine_ip: '127.0.0.1' }).success,
    ).toBe(false);
    expect(listAuditEventsQuerySchema.safeParse({ unknown: 1 }).success).toBe(
      false,
    );
  });
});
