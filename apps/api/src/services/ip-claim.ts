// The IP claim policy as the routes use it (E6-5). Heartbeat calls `claimAgentIp`: it may re-associate the agent
// with a new IP. Every other agent request must carry the IP the agent already holds; this module does not decide
// that (E7-5 onwards). The decision itself is made in one database transaction (app.claim_agent_ip); this only maps
// its outcome to the error catalog.
import { ApiError } from '../http/errors.js';
import type { AgentRepository, ClaimResult } from '../repositories/agents.js';

export interface ClaimedIp {
  readonly machineIp: string;
  /** Set when this request moved the agent to a new IP. */
  readonly previousIp?: string;
}

export function claimOutcomeToResult(result: ClaimResult): ClaimedIp {
  switch (result.outcome) {
    case 'same':
      return { machineIp: result.machineIp };
    case 'reassociated':
      return { machineIp: result.machineIp, previousIp: result.previousIp };
    case 'ip_not_allowed':
      throw new ApiError('ip_not_allowed');
    case 'ip_already_claimed':
      throw new ApiError('ip_already_claimed');
    case 'rate_limited':
      throw new ApiError('rate_limited', {
        retryAfterSeconds: result.retryAfterSeconds,
      });
    case 'revoked':
      // The guard already refused a revoked credential; this is a revocation between the guard and now.
      throw new ApiError('credential_revoked');
  }
}

export async function claimAgentIp(
  agents: Pick<AgentRepository, 'claimIp'>,
  input: { agentId: string; reportedIp: string; requestId: string },
): Promise<ClaimedIp> {
  return claimOutcomeToResult(await agents.claimIp(input));
}
