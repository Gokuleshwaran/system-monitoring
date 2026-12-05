// A4 `POST /api/v1/agent/processes/top` and A5 `POST /api/v1/agent/processes/inventory` (E7-7): the agent's top-process
// snapshots and its full process list. Strict validation (a command line, environment or user field is an unknown
// field and fails the request), then one database function per request stores the ledger row and the data in one
// transaction, and only then is the request acknowledged. The IP rules are those of A3 (routes/metrics.ts).
import { MAX_INVENTORY_BODY_BYTES } from '@smd/shared-types';
import {
  parseProcessInventory,
  parseTopProcesses,
  processInventoryAckSchema,
  processInventoryContract,
  topProcessesAckSchema,
  topProcessesContract,
} from '@smd/api-contracts';
import { ApiError } from '../http/errors.js';
import { defineRoute } from '../http/routes.js';
import type { RouteDefinition } from '../http/routes.js';
import type {
  ProcessRepository,
  RefusedOutcome,
} from '../repositories/processes.js';

/** The error each refusal of the database functions is answered with (shared with A3). */
export function refusalToError(outcome: RefusedOutcome): ApiError {
  switch (outcome) {
    case 'revoked':
      return new ApiError('credential_revoked');
    case 'ip_mismatch':
      return new ApiError('agent_ip_mismatch');
    case 'collected_ip_not_held':
      return new ApiError('collected_ip_not_held');
    case 'batch_conflict':
      // Someone else's batch_id: say nothing about it beyond a failed validation.
      return new ApiError('validation_failed', {
        errors: [
          {
            path: 'batch_id',
            code: 'invalid_value',
            message: 'This batch_id cannot be used.',
          },
        ],
      });
    case 'partition_missing':
      // Nothing was written; the agent keeps the batch and retries (maintenance creates the partitions).
      return new ApiError('storage_unavailable');
  }
}

export function processRoutes(deps: {
  readonly processes: ProcessRepository;
  readonly now?: () => Date;
}): RouteDefinition[] {
  const now = deps.now ?? (() => new Date());
  return [
    defineRoute({
      contract: topProcessesContract,
      body: {},
      handler: async (req, res) => {
        const agent = req.agent;
        if (agent === undefined) throw new ApiError('credential_invalid');
        const topN = await deps.processes.topNFor(agent.agentId);
        const parsed = parseTopProcesses(req.body, topN, now());
        if (!parsed.ok)
          throw new ApiError(parsed.code, { errors: [...parsed.errors] });
        const result = await deps.processes.ingestTop(
          agent.agentId,
          parsed.data,
        );
        if (result.outcome === 'ok') {
          res.json(
            topProcessesAckSchema.parse({
              batch_id: parsed.data.batch_id,
              already_accepted: result.alreadyAccepted,
              accepted: result.accepted,
              duplicate_samples: result.duplicateSamples,
              server_time: now().toISOString(),
            }),
          );
          return;
        }
        if (result.outcome === 'top_n_exceeded')
          // The machine the snapshots belong to has a smaller top-N than the agent's current one.
          throw new ApiError('top_n_exceeded');
        throw refusalToError(result.outcome);
      },
    }),
    defineRoute({
      contract: processInventoryContract,
      body: { limitBytes: MAX_INVENTORY_BODY_BYTES },
      handler: async (req, res) => {
        const agent = req.agent;
        if (agent === undefined) throw new ApiError('credential_invalid');
        const parsed = parseProcessInventory(req.body, now());
        if (!parsed.ok)
          throw new ApiError(parsed.code, { errors: [...parsed.errors] });
        const result = await deps.processes.ingestInventory(
          agent.agentId,
          parsed.data,
        );
        if (result.outcome !== 'ok') throw refusalToError(result.outcome);
        res.json(
          processInventoryAckSchema.parse({
            batch_id: parsed.data.batch_id,
            already_accepted: result.alreadyAccepted,
            process_count: result.processCount,
            server_time: now().toISOString(),
          }),
        );
      },
    }),
  ];
}
