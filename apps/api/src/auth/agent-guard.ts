// The agent guard (E6-4, docs/security/enrollment-credentials-design.md 4.3 and 4.6). Every agent request is
// authenticated on its own, whatever IP it claims: `X-Agent-Id` (a UUID) plus `Authorization: Bearer smdc_...`.
//
//   * Missing header                  -> 401 credential_missing
//   * Malformed header (before any database access) and anything wrong, an unknown agent included
//                                     -> 401 credential_invalid, the same body for all of them
//   * A CORRECT credential of a revoked agent -> 401 credential_revoked. Only someone who holds the real credential
//     learns the agent was revoked; a wrong guess against a revoked agent is just credential_invalid.
//
// Work is constant: the presented secret is hashed and compared with BOTH the current and the pending digest (a fixed
// dummy stands in for a missing one), so response time tells neither whether an agent id exists nor whether a rotation
// is pending. Digests are compared in constant time. During a rotation (E6-6) the pending credential is accepted
// beside the current one until it expires, and its first successful use promotes it in the database. There is no
// authentication cache in release 1: the record is read on every request, so a revocation applies at once.
// The credential, its hash and the agent id of a failed attempt are never logged or put in an error.
import type { RequestHandler } from 'express';
import { ApiError } from '../http/errors.js';
import type { Guards } from '../http/routes.js';
import type { AgentAuthRecord } from '../repositories/agents.js';
import type { RateLimits } from '../security/limits.js';
import type { SecurityAudit } from '../security/security-audit.js';
import { sourceOf } from './enrollment-guard.js';
import {
  CREDENTIAL_PREFIX,
  digestsEqual,
  hasSecretShape,
  sha256Hex,
} from '../security/secrets.js';

export interface AuthenticatedAgent {
  readonly agentId: string;
  readonly boundCidr: string | null;
  /** True when an admin asked for a rotation and none is pending: the heartbeat tells the agent (A2). */
  readonly rotateCredential: boolean;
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
  /** Promotes the pending credential if it is the one presented; clears an expired one. */
  settlePending(
    agentId: string,
    presentedHash: string,
  ): Promise<'ok' | 'expired' | 'none'>;
}

export interface AgentGuardDeps {
  readonly agents: AgentSource;
  readonly limits: RateLimits;
  readonly audit: SecurityAudit;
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
  const { limits, audit } = deps;
  const handler: RequestHandler = async (req, _res, next) => {
    const source = sourceOf(req);
    const idHeader = req.header('x-agent-id');
    // Failures are counted per (source, agent id) and per source. An id that is not a UUID shares one bucket, so
    // junk ids cannot create unbounded keys.
    const pairKey = `${source}|${idHeader !== undefined && UUID.test(idHeader) ? idHeader.toLowerCase() : '-'}`;
    const fail = (): void => {
      limits.authFailuresPair.hit(pairKey);
      limits.authFailuresSource.hit(source);
    };
    try {
      const waiting = Math.max(
        limits.authFailuresPair.blocked(pairKey),
        limits.authFailuresSource.blocked(source),
      );
      if (waiting > 0) {
        audit.note('auth.throttled', { sourceIp: source, requestId: req.id });
        throw new ApiError('rate_limited', { retryAfterSeconds: waiting });
      }
      const agentId = req.header('x-agent-id');
      const authorization = req.header('authorization');
      if (agentId === undefined || authorization === undefined) {
        fail();
        throw new ApiError('credential_missing');
      }
      const match = BEARER.exec(authorization);
      if (
        match === null ||
        !UUID.test(agentId) ||
        !hasSecretShape(match[1] as string, CREDENTIAL_PREFIX)
      ) {
        // Malformed: refused before the database is touched.
        fail();
        throw invalid();
      }
      const presented = sha256Hex(match[1] as string);
      const record = await deps.agents.findAuthRecord(agentId.toLowerCase());
      const matchesCurrent = compare(
        presented,
        record === null ? DUMMY_DIGEST : record.credentialHash,
      );
      const matchesNext = compare(
        presented,
        record?.nextCredentialHash ?? DUMMY_DIGEST,
      );
      if (record === null) {
        fail();
        throw invalid();
      }
      let rotationOpen = record.rotationRequested;
      if (matchesCurrent) {
        // An expired pending credential is cleared (and audited) the next time the agent shows up.
        if (record.nextCredentialHash !== null && record.nextExpired) {
          await deps.agents.settlePending(record.agentId, presented);
        }
        if (record.nextCredentialHash !== null && !record.nextExpired) {
          rotationOpen = false;
        }
      } else if (
        matchesNext &&
        record.nextCredentialHash !== null &&
        !record.nextExpired
      ) {
        // First use of the pending credential: it becomes THE credential and the old one dies.
        if (
          (await deps.agents.settlePending(record.agentId, presented)) !== 'ok'
        ) {
          fail();
          throw invalid();
        }
        rotationOpen = false;
      } else {
        fail();
        throw invalid();
      }
      // An authenticated agent has a request budget of its own: a flood from a stolen credential is stopped here.
      const budget = limits.agentRequests.take(record.agentId);
      if (!budget.allowed) {
        audit.note('agent.rate_limited', {
          agentId: record.agentId,
          sourceIp: source,
          requestId: req.id,
        });
        throw new ApiError('rate_limited', {
          retryAfterSeconds: budget.retryAfterSeconds,
        });
      }
      if (record.status === 'revoked') throw new ApiError('credential_revoked');
      req.agent = {
        agentId: record.agentId,
        boundCidr: record.boundCidr,
        rotateCredential: rotationOpen,
      };
      next();
    } catch (error) {
      next(error);
    }
  };
  return { agent: handler };
}
