// A2 `POST /api/v1/agent/heartbeat` (E7-8): the agent says it is alive, what it can report and which configuration
// it runs; the answer carries the server time (for the agent's clock estimate), the machine record it is now
// associated with and, only when the version differs, the configuration. The IP claim policy (E6-5) decides first:
// a heartbeat is one of the two requests that may move an agent to a new IP. Not audited per request (every 15 s per
// agent); state changes (a re-association) are audited by the claim itself.
import {
  agentConfigSchema,
  heartbeatContract,
  heartbeatRequestSchema,
  heartbeatResponseSchema,
  shouldIncludeConfig,
} from '@smd/api-contracts';
import { ApiError } from '../http/errors.js';
import { defineRoute } from '../http/routes.js';
import type { RouteDefinition } from '../http/routes.js';
import { parseInput } from '../http/validate.js';
import type { AgentRepository } from '../repositories/agents.js';
import { claimAgentIp } from '../services/ip-claim.js';

export function heartbeatRoutes(deps: {
  readonly agents: AgentRepository;
  readonly now?: () => Date;
}): RouteDefinition[] {
  const now = deps.now ?? (() => new Date());
  return [
    defineRoute({
      contract: heartbeatContract,
      body: {},
      handler: async (req, res) => {
        const agent = req.agent;
        if (agent === undefined) throw new ApiError('credential_invalid');
        const input = parseInput(heartbeatRequestSchema, req.body);

        // The database holds a supported GPU to be an NVIDIA one with a count: say so as a 400, not a 500.
        const caps = input.capabilities;
        if (
          caps.gpu_status === 'supported' &&
          (caps.gpu_vendor !== 'NVIDIA' || (caps.gpu_count ?? 0) < 1)
        ) {
          throw new ApiError('validation_failed', {
            errors: [
              {
                path: 'capabilities.gpu_status',
                code: 'invalid_combination',
                message:
                  'A supported GPU must be an NVIDIA GPU with a count of at least 1.',
              },
            ],
          });
        }

        const claimed = await claimAgentIp(deps.agents, {
          agentId: agent.agentId,
          reportedIp: input.reported_ip,
          requestId: req.id,
        });
        const result = await deps.agents.recordHeartbeat({
          agentId: agent.agentId,
          machineIp: claimed.machineIp,
          agentVersion: input.agent_version,
          capabilities: { ...caps },
          system: input.system === undefined ? null : { ...input.system },
        });
        if (result.outcome === 'revoked')
          throw new ApiError('credential_revoked');
        if (result.outcome === 'not_associated') {
          // A revocation or a move between the claim and now: nothing was recorded, the agent must enroll again.
          throw new ApiError('credential_revoked');
        }

        // What the agent said about its queue is kept for the offline recommendation (E9). Telemetry only: a failure
        // here is logged by the error path of nobody and must never turn a good heartbeat into an error.
        try {
          await deps.agents.recordQueue({
            agentId: agent.agentId,
            depthBatches: input.queue.depth_batches,
            oldestSampleAt: input.queue.oldest_sample_at,
          });
        } catch {
          // ignored on purpose
        }

        const config = agentConfigSchema.parse(result.config);
        res.json(
          heartbeatResponseSchema.parse({
            server_time: now().toISOString(),
            machine_ip: claimed.machineIp,
            ip_changed: claimed.previousIp !== undefined,
            config_version: result.configVersion,
            ...(shouldIncludeConfig(input.config_version, result.configVersion)
              ? { config }
              : {}),
            required_action: result.requiredAction,
            ...(agent.rotateCredential ? { rotate_credential: true } : {}),
          }),
        );
      },
    }),
  ];
}
