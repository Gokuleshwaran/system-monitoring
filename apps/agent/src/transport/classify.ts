// Classifies an HTTP response of the API for the delivery loop (E5-4, docs/agent/queue-transport-design.md
// section 5). The one rule that matters most: **data is only dropped on a response the agent recognizes as a
// non-retryable API error**. A proxy error page, an unknown code or a garbled body is retried, never dropped.
import { problemDetailsSchema } from '@smd/api-contracts';
import type { ProblemDetails } from '@smd/api-contracts';
import type { ErrorCode } from '@smd/shared-types';

export type RetryReason =
  | 'network'
  | 'timeout'
  | 'tls'
  | 'server_error'
  | 'rate_limited'
  | 'ip_mismatch'
  | 'redirect'
  | 'bad_response'
  | 'unexpected_response';

export type PauseReason =
  | 'credential_missing'
  | 'credential_invalid'
  | 'ip_already_claimed'
  /** The reported IP is outside the network this agent is bound to (E6-1): fixed by re-enrolling with a new token. */
  | 'ip_not_allowed';

export type TransportOutcome<T> =
  | {
      readonly kind: 'success';
      readonly status: number;
      readonly data: T;
      readonly requestId: string;
    }
  | {
      readonly kind: 'retry';
      readonly reason: RetryReason;
      readonly requestId: string;
      readonly status?: number;
      readonly code?: ErrorCode;
      /** From `Retry-After` / `retry_after_seconds`; the backoff never goes below it. */
      readonly retryAfterMs?: number;
    }
  | {
      /** A recognized, non-retryable API error: the batch can never be accepted; drop it and count it. */
      readonly kind: 'rejected';
      readonly status: number;
      readonly code: ErrorCode;
      readonly requestId: string;
    }
  | {
      readonly kind: 'paused';
      readonly reason: PauseReason;
      readonly requestId: string;
      readonly code?: ErrorCode;
    }
  | { readonly kind: 'revoked'; readonly requestId: string };

const MAX_RETRY_AFTER_MS = 60 * 60 * 1000;

function retryAfterMs(
  problem: ProblemDetails | null,
  header: string | undefined,
): number | undefined {
  const seconds =
    problem?.retry_after_seconds ??
    (header !== undefined && /^\d{1,7}$/.test(header.trim())
      ? Number.parseInt(header.trim(), 10)
      : undefined);
  return seconds === undefined
    ? undefined
    : Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
}

export interface ResponseParts {
  readonly status: number;
  readonly retryAfterHeader?: string | undefined;
  /** The parsed JSON body, or undefined when it was not JSON. */
  readonly json: unknown;
  readonly requestId: string;
}

/** The problem document of a response, only when it fully matches the shared schema. */
export function parseProblem(json: unknown): ProblemDetails | null {
  const parsed = problemDetailsSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

export function classifyFailure(
  parts: ResponseParts,
): Exclude<TransportOutcome<never>, { kind: 'success' }> {
  const { status, requestId } = parts;
  const problem = parseProblem(parts.json);
  const after = retryAfterMs(problem, parts.retryAfterHeader);
  const withAfter = after === undefined ? {} : { retryAfterMs: after };

  if (problem === null) {
    // Not our API (a proxy, a captive portal, a newer API with a code this agent does not know): keep the data.
    if (status === 429) {
      return {
        kind: 'retry',
        reason: 'rate_limited',
        requestId,
        status,
        ...withAfter,
      };
    }
    if (status >= 300 && status < 400) {
      return { kind: 'retry', reason: 'redirect', requestId, status };
    }
    return {
      kind: 'retry',
      reason: status >= 500 ? 'server_error' : 'unexpected_response',
      requestId,
      status,
      ...withAfter,
    };
  }

  const code = problem.code;
  switch (code) {
    case 'credential_revoked':
      return { kind: 'revoked', requestId };
    case 'credential_missing':
    case 'credential_invalid':
    case 'ip_already_claimed':
    case 'ip_not_allowed':
      return { kind: 'paused', reason: code, requestId, code };
    case 'agent_ip_mismatch':
      return { kind: 'retry', reason: 'ip_mismatch', requestId, status, code };
    case 'rate_limited':
      return {
        kind: 'retry',
        reason: 'rate_limited',
        requestId,
        status,
        code,
        ...withAfter,
      };
    default:
      break;
  }
  if (problem.retryable) {
    return {
      kind: 'retry',
      reason: status >= 500 ? 'server_error' : 'unexpected_response',
      requestId,
      status,
      code,
      ...withAfter,
    };
  }
  // Only a validation-class answer (400, 413) proves that this exact batch can never be accepted. Any other
  // non-retryable code (403, 404, 409, 410, ...) is not a statement about the data: keep it and back off.
  if (status === 400 || status === 413) {
    return { kind: 'rejected', status, code, requestId };
  }
  return {
    kind: 'retry',
    reason: 'unexpected_response',
    requestId,
    status,
    code,
  };
}
