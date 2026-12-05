// M8 `GET /api/v1/admin/audit-events` (E6-12): the admin's trail of security events, newest first, filtered by
// action, machine, actor type and time, paged with an opaque cursor. Read only; admin only.
import {
  listAuditEventsContract,
  listAuditEventsQuerySchema,
  listAuditEventsResponseSchema,
} from '@smd/api-contracts';
import { decodeIdCursor, encodeIdCursor } from '../http/cursor.js';
import { defineRoute } from '../http/routes.js';
import type { RouteDefinition } from '../http/routes.js';
import { parseInput } from '../http/validate.js';
import type { AuditRepository } from '../repositories/audit.js';

export function auditEventRoutes(deps: {
  readonly audit: AuditRepository;
}): RouteDefinition[] {
  return [
    defineRoute({
      contract: listAuditEventsContract,
      handler: async (req, res) => {
        const query = parseInput(listAuditEventsQuerySchema, req.query);
        const rows = await deps.audit.list({
          afterId:
            query.cursor === undefined ? null : decodeIdCursor(query.cursor),
          limit: query.limit + 1,
          action: query.action ?? null,
          machineIp: query.machine_ip ?? null,
          actorType: query.actor_type ?? null,
          from: query.from === undefined ? null : new Date(query.from),
          to: query.to === undefined ? null : new Date(query.to),
        });
        const page = rows.slice(0, query.limit);
        const last = page[page.length - 1];
        res.json(
          listAuditEventsResponseSchema.parse({
            items: page.map((row) => ({
              id: row.id,
              occurred_at: row.occurredAt.toISOString(),
              actor_type: row.actorType,
              actor_user_id: row.actorUserId,
              actor_agent_id: row.actorAgentId,
              action: row.action,
              machine_ip: row.machineIp,
              request_id: row.requestId,
              details: row.details,
            })),
            next_cursor:
              rows.length > query.limit && last !== undefined
                ? encodeIdCursor(last.id)
                : null,
          }),
        );
      },
    }),
  ];
}
