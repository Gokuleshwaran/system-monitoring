// M8 the admin audit view (E6-12). Browser-safe. Admin only: the audit log names actors, source addresses and
// machines. It never holds a secret (the table refuses secret-looking keys) and the endpoint adds none.
import {
  ipAddressSchema,
  pageSchema,
  paginationQueryShape,
  utcTimestampSchema,
} from '@smd/validation';
import { API_BASE_PATH } from '@smd/shared-types';
import { z } from 'zod';
import { defineEndpoint } from './endpoint.js';

export const AUDIT_ACTOR_TYPES = ['user', 'agent', 'system'] as const;
export type AuditActorType = (typeof AUDIT_ACTOR_TYPES)[number];

export const auditEventSchema = z.strictObject({
  id: z.number().int().min(1),
  occurred_at: utcTimestampSchema,
  actor_type: z.enum(AUDIT_ACTOR_TYPES),
  actor_user_id: z.uuid().nullable(),
  actor_agent_id: z.uuid().nullable(),
  /** For example `enrollment_token.issued`, `agent.enrolled`, `ip_claim.rejected`, `credential.rotated`. */
  action: z
    .string()
    .regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/)
    .max(64),
  machine_ip: ipAddressSchema.nullable(),
  /** Correlates with the `X-Request-Id` of the request that caused the event. */
  request_id: z.string().min(1).max(128).nullable(),
  details: z.record(z.string(), z.unknown()).nullable(),
});
export type AuditEvent = z.infer<typeof auditEventSchema>;

/** Newest first. Every filter is optional and they combine with AND. */
export const listAuditEventsQuerySchema = z.strictObject({
  action: auditEventSchema.shape.action.optional(),
  machine_ip: ipAddressSchema.optional(),
  actor_type: z.enum(AUDIT_ACTOR_TYPES).optional(),
  from: utcTimestampSchema.optional(),
  to: utcTimestampSchema.optional(),
  ...paginationQueryShape,
});
export type ListAuditEventsQuery = z.output<typeof listAuditEventsQuerySchema>;
export const listAuditEventsResponseSchema = pageSchema(auditEventSchema);

export const listAuditEventsContract = defineEndpoint({
  id: 'M8',
  method: 'GET',
  path: `${API_BASE_PATH}/admin/audit-events`,
  auth: 'session',
  roles: ['admin'],
  request: listAuditEventsQuerySchema,
  response: listAuditEventsResponseSchema,
});
