// A6 `POST /api/v1/agent/credential/rotate` (E6-6): the agent generated a new credential itself and registers only
// its SHA-256, authenticated with its current credential. The server never sees the new secret until the agent uses
// it (the agent guard then promotes it). Only valid after an admin requested a rotation (M7).
import {
  rotateOwnCredentialContract,
  rotateOwnCredentialRequestSchema,
  rotateOwnCredentialResponseSchema,
} from '@smd/api-contracts';
import { ApiError } from '../http/errors.js';
import { defineRoute } from '../http/routes.js';
import type { RouteDefinition } from '../http/routes.js';
import { parseInput } from '../http/validate.js';
import type { AgentRepository } from '../repositories/agents.js';

export function credentialRotationRoutes(deps: {
  readonly agents: AgentRepository;
}): RouteDefinition[] {
  return [
    defineRoute({
      contract: rotateOwnCredentialContract,
      body: {},
      handler: async (req, res) => {
        const agent = req.agent;
        if (agent === undefined) throw new ApiError('credential_invalid');
        const input = parseInput(rotateOwnCredentialRequestSchema, req.body);
        const result = await deps.agents.registerNextCredential({
          agentId: agent.agentId,
          newHash: input.new_credential_hash,
          requestId: req.id,
        });
        switch (result.outcome) {
          case 'registered':
            res.json(
              rotateOwnCredentialResponseSchema.parse({
                rotation_expires_at: result.expiresAt.toISOString(),
              }),
            );
            return;
          case 'not_requested':
            throw new ApiError('rotation_not_requested');
          case 'same_as_current':
            throw new ApiError('validation_failed', {
              detail: 'The new credential must differ from the current one.',
            });
          case 'revoked':
            throw new ApiError('credential_revoked');
        }
      },
    }),
  ];
}
