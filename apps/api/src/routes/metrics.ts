// A3 `POST /api/v1/agent/metrics` (E7-6): a batch of samples and the acknowledgement the agent's queue relies on to
// delete what it sent. The batch is validated whole (schema, size, clock-skew window; one bad sample fails it), then
// one database function stores the ledger row and the samples in one transaction, and only then is it acknowledged.
// `reported_ip` must be the IP the agent holds (a heartbeat moves it, not this request); `collected_ip` may name an
// older one the agent held at the sample times (design 4.1).
import {
  metricsAckSchema,
  metricsContract,
  parseMetricsBatch,
} from '@smd/api-contracts';
import { ApiError } from '../http/errors.js';
import { defineRoute } from '../http/routes.js';
import type { RouteDefinition } from '../http/routes.js';
import type { MetricsRepository } from '../repositories/metrics.js';

export function metricsRoutes(deps: {
  readonly metrics: MetricsRepository;
  readonly now?: () => Date;
}): RouteDefinition[] {
  const now = deps.now ?? (() => new Date());
  return [
    defineRoute({
      contract: metricsContract,
      body: {},
      handler: async (req, res) => {
        const agent = req.agent;
        if (agent === undefined) throw new ApiError('credential_invalid');

        const parsed = parseMetricsBatch(req.body, now());
        if (!parsed.ok)
          throw new ApiError(parsed.code, { errors: [...parsed.errors] });

        const result = await deps.metrics.ingest({
          agentId: agent.agentId,
          batch: parsed.batch,
        });
        switch (result.outcome) {
          case 'ok':
            res.json(
              metricsAckSchema.parse({
                batch_id: parsed.batch.batch_id,
                already_accepted: result.alreadyAccepted,
                accepted: result.accepted,
                duplicate_samples: result.duplicateSamples,
                server_time: now().toISOString(),
              }),
            );
            return;
          case 'revoked':
            throw new ApiError('credential_revoked');
          case 'ip_mismatch':
            throw new ApiError('agent_ip_mismatch');
          case 'collected_ip_not_held':
            throw new ApiError('collected_ip_not_held');
          case 'batch_conflict':
            // Someone else's batch_id: say nothing about it beyond a failed validation.
            throw new ApiError('validation_failed', {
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
            throw new ApiError('storage_unavailable');
        }
      },
    }),
  ];
}
