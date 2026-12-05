// A1 `POST /api/v1/agent/enroll` (E6-3): an agent redeems a one-time enrollment token. The token in the body is
// the authentication, so there is no credential yet. Everything that matters happens in one database transaction
// (app.redeem_enrollment_token): the token is consumed, the agent, the machine record and the IP history are
// created and the event is audited, or nothing changes. The credential is generated here, returned once, and only
// its SHA-256 is stored; neither it nor the token is ever logged.
import {
  enrollContract,
  enrollRequestSchema,
  enrollResponseSchema,
} from '@smd/api-contracts';
import { ApiError } from '../http/errors.js';
import { defineRoute } from '../http/routes.js';
import type { RouteDefinition } from '../http/routes.js';
import { parseInput } from '../http/validate.js';
import type { AgentRepository } from '../repositories/agents.js';
import type { RateLimits } from '../security/limits.js';
import type { SecurityAudit } from '../security/security-audit.js';
import { sourceOf } from '../auth/enrollment-guard.js';
import {
  CREDENTIAL_PREFIX,
  TOKEN_PREFIX,
  generateSecret,
  hasSecretShape,
  sha256Hex,
} from '../security/secrets.js';

const HOST_FIELDS = [
  'hostname',
  'os_version',
  'arch',
  'cpu_model',
  'cpu_logical_cores',
  'ram_total_bytes',
  'is_vm',
] as const;

export function enrollRoutes(deps: {
  readonly agents: AgentRepository;
  readonly limits: RateLimits;
  readonly audit: SecurityAudit;
  readonly now?: () => Date;
}): RouteDefinition[] {
  const now = deps.now ?? (() => new Date());
  return [
    defineRoute({
      contract: enrollContract,
      body: {},
      handler: async (req, res) => {
        const input = parseInput(enrollRequestSchema, req.body);
        // A value that cannot be a token never reaches the database.
        if (!hasSecretShape(input.enrollment_token, TOKEN_PREFIX)) {
          throw new ApiError('enrollment_token_invalid');
        }
        // Failed attempts on one token are limited: after five the token is refused for ten minutes, whatever the
        // caller sends. Keyed by the token's digest, so no secret is kept in memory.
        const tokenKey = sha256Hex(input.enrollment_token);
        const waiting = deps.limits.enrollmentToken.blocked(tokenKey);
        if (waiting > 0) {
          deps.audit.note('enrollment.throttled', {
            sourceIp: sourceOf(req),
            requestId: req.id,
          });
          throw new ApiError('rate_limited', { retryAfterSeconds: waiting });
        }
        const credential = generateSecret(CREDENTIAL_PREFIX);
        const host: Record<string, string | number | boolean> = {};
        for (const field of HOST_FIELDS) {
          const value = input[field];
          if (value !== undefined) host[field] = value;
        }
        const result = await deps.agents.redeem({
          tokenHash: tokenKey,
          credentialHash: credential.hash,
          reportedIp: input.reported_ip,
          agentVersion: input.agent_version,
          osFamily: input.os_family,
          host,
          requestId: req.id,
        });
        if (result.outcome === 'enrolled') {
          deps.limits.enrollmentToken.reset(tokenKey);
        } else {
          deps.limits.enrollmentToken.hit(tokenKey);
        }
        switch (result.outcome) {
          case 'invalid':
            throw new ApiError('enrollment_token_invalid');
          case 'used':
            throw new ApiError('enrollment_token_used');
          case 'expired':
            throw new ApiError('enrollment_token_expired');
          case 'ip_not_allowed':
            throw new ApiError('ip_not_allowed');
          case 'ip_already_claimed':
            throw new ApiError('ip_already_claimed');
          case 'enrolled':
            res.status(201).json(
              enrollResponseSchema.parse({
                agent_id: result.agentId,
                credential: credential.secret,
                machine_ip: result.machineIp,
                server_time: now().toISOString(),
                config_version: result.configVersion,
                config: result.config,
              }),
            );
        }
      },
    }),
  ];
}
