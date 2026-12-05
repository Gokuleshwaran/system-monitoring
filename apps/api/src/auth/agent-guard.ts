// The agent guard (E6-4, docs/security/enrollment-credentials-design.md 4.3 and 4.6). Every agent request is
// authenticated on its own, whatever IP it claims: `X-Agent-Id` (a UUID) plus `Authorization: Bearer smdc_...`.
//
//   * Missing header                  -> 401 credential_missing
//   * Malformed header (before any database access) and anything wrong, an unknown agent included
//                                     -> 401 credential_invalid, the same body for all of them
//   * A CORRECT credential of a revoked agent -> 401 credential_revoked. Only someone who holds the real credential
//     learns the agent was revoked; a wrong guess against a revoked agent is just credential_invalid.
//
// Work is constant: for an unknown agent the presented secret is still hashed and compared with a fixed dummy
// digest, so response time does not tell whether an agent id exists. Digests are compared in constant time. There
// is no authentication cache in release 1: the record is read on every request, so a revocation applies at once.
// The credential, its hash and the agent id of a failed attempt are never logged or put in an error.
import type { RequestHandler } from 'express';
import { ApiError } from '../http/errors.js';
import type { Guards } from '../http/routes.js';
import type { AgentAuthRecord } from '../repositories/agents.js';
import {
  CREDENTIAL_PREFIX,
  digestsEqual,
  hasSecretShape,
  sha256Hex,
} from '../security/secrets.js';

export interface AuthenticatedAgent {
  readonly agentId: string;
  readonly boundCidr: string | null;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Set by the agent guard on every request it lets through. */
      agent?: AuthenticatedAgent;
    }
  }
}

export interface AgentSource {
  findAuthRecord(agentId: string): Promise<AgentAuthRecord | null>;
}

export interface AgentGuardDeps {
  readonly agents: AgentSource;
  /** Replaceable so that tests can count comparisons. */
  readonly compare?: (a: string, b: string) => boolean;
}

const BEARER = /^Bearer ([^\s]+)$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Compared with when the agent is unknown or the stored record is unusable: never equal to a real digest.
const DUMMY_DIGEST = sha256Hex('smd-dummy-credential-for-constant-work');

function invalid(): ApiError {
  return new ApiError('credential_invalid');
}

export function agentGuard(deps: AgentGuardDeps): Pick<Guards, 'agent'> {
  const compare = deps.compare ?? digestsEqual;
  const handler: RequestHandler = async (req, _res, next) => {
    try {
      const agentId = req.header('x-agent-id');
      const authorization = req.header('authorization');
      if (agentId === undefined || authorization === undefined) {
        throw new ApiError('credential_missing');
      }
      const match = BEARER.exec(authorization);
      if (
        match === null ||
        !UUID.test(agentId) ||
        !hasSecretShape(match[1] as string, CREDENTIAL_PREFIX)
      ) {
        // Malformed: refused before the database is touched.
        throw invalid();
      }
      const presented = sha256Hex(match[1] as string);
      const record = await deps.agents.findAuthRecord(agentId.toLowerCase());
      const equal = compare(
        presented,
        record === null ? DUMMY_DIGEST : record.credentialHash,
      );
      if (record === null || !equal) throw invalid();
      if (record.status === 'revoked') throw new ApiError('credential_revoked');
      req.agent = { agentId: record.agentId, boundCidr: record.boundCidr };
      next();
    } catch (error) {
      next(error);
    }
  };
  return { agent: handler };
}
