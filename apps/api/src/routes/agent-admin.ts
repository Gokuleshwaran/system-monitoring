// M4 to M7 (E6-6, E6-7): the admin's view of agents and their lifecycle. M5 revokes the agent active on an IP and
// frees the IP (a new enrollment token and agent can then take it: recovery after a loss or a reinstall); M6 rotates
// the credential at once, for a suspected leak, and returns the new credential once; M7 asks the agent to rotate
// itself (the safe, graceful path). `agent_id` appears here only as the lifecycle identity, never as a machine key.
import {
  agentItemSchema,
  listAgentsContract,
  listAgentsQuerySchema,
  listAgentsResponseSchema,
  requestRotationContract,
  requestRotationResponseSchema,
  revokeAgentContract,
  revokeAgentResponseSchema,
  rotateCredentialContract,
  rotateCredentialResponseSchema,
} from '@smd/api-contracts';
import type { AgentItem } from '@smd/api-contracts';
import { ipPathParamSchema } from '@smd/validation';
import { z } from 'zod';
import { decodeTimeIdCursor, encodeTimeIdCursor } from '../http/cursor.js';
import { ApiError } from '../http/errors.js';
import { defineRoute } from '../http/routes.js';
import type { RouteDefinition } from '../http/routes.js';
import { parseInput } from '../http/validate.js';
import type {
  AgentAdminRepository,
  AgentRecord,
} from '../repositories/agent-admin.js';
import { CREDENTIAL_PREFIX, generateSecret } from '../security/secrets.js';

const machineParams = z.strictObject({ ip: ipPathParamSchema });

function toItem(record: AgentRecord): AgentItem {
  return agentItemSchema.parse({
    agent_id: record.agentId,
    status: record.status,
    enrolled_at: record.enrolledAt.toISOString(),
    credential_rotated_at: record.credentialRotatedAt?.toISOString() ?? null,
    revoked_at: record.revokedAt?.toISOString() ?? null,
    agent_version: record.agentVersion,
    last_seen_at: record.lastSeenAt?.toISOString() ?? null,
    machine_ip: record.machineIp,
    bound_cidr: record.boundCidr,
    rotation: record.rotation,
  });
}

export function agentAdminRoutes(deps: {
  readonly agents: AgentAdminRepository;
}): RouteDefinition[] {
  const { agents } = deps;
  return [
    defineRoute({
      contract: listAgentsContract,
      handler: async (req, res) => {
        const query = parseInput(listAgentsQuerySchema, req.query);
        const after =
          query.cursor === undefined ? null : decodeTimeIdCursor(query.cursor);
        const rows = await agents.list({ after, limit: query.limit + 1 });
        const page = rows.slice(0, query.limit);
        const last = page[page.length - 1];
        res.json(
          listAgentsResponseSchema.parse({
            items: page.map(toItem),
            next_cursor:
              rows.length > query.limit && last !== undefined
                ? encodeTimeIdCursor({
                    at: last.enrolledAtExact,
                    id: last.agentId,
                  })
                : null,
          }),
        );
      },
    }),

    defineRoute({
      contract: revokeAgentContract,
      handler: async (req, res) => {
        const user = req.user;
        if (user === undefined) throw new ApiError('session_invalid');
        const { ip } = parseInput(machineParams, req.params);
        const result = await agents.revoke({
          ip,
          actor: user.userId,
          requestId: req.id,
        });
        if (result.outcome !== 'ok') throw new ApiError('no_active_agent');
        res.json(
          revokeAgentResponseSchema.parse({
            agent_id: result.agentId,
            status: 'revoked',
            revoked_at: result.revokedAt.toISOString(),
          }),
        );
      },
    }),

    defineRoute({
      contract: rotateCredentialContract,
      handler: async (req, res) => {
        const user = req.user;
        if (user === undefined) throw new ApiError('session_invalid');
        const { ip } = parseInput(machineParams, req.params);
        const credential = generateSecret(CREDENTIAL_PREFIX);
        const result = await agents.rotateNow({
          ip,
          actor: user.userId,
          newHash: credential.hash,
          requestId: req.id,
        });
        if (result.outcome !== 'ok') throw new ApiError('no_active_agent');
        res.json(
          rotateCredentialResponseSchema.parse({
            agent_id: result.agentId,
            credential: credential.secret,
            credential_rotated_at: result.rotatedAt.toISOString(),
          }),
        );
      },
    }),

    defineRoute({
      contract: requestRotationContract,
      handler: async (req, res) => {
        const user = req.user;
        if (user === undefined) throw new ApiError('session_invalid');
        const { ip } = parseInput(machineParams, req.params);
        const result = await agents.requestRotation({
          ip,
          actor: user.userId,
          requestId: req.id,
        });
        if (result.outcome !== 'ok') throw new ApiError('no_active_agent');
        res.json(
          requestRotationResponseSchema.parse({
            agent_id: result.agentId,
            rotation: result.rotation,
            rotation_requested_at: result.requestedAt.toISOString(),
          }),
        );
      },
    }),
  ];
}
