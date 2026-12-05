// The one error type of the API client (E8-3). Every failure a screen can see is an `ApiProblem`: a problem+json
// answer from the API, a network failure, or an answer that did not match its contract. It carries the request id
// so a user can quote it, and never carries response data.
import type { FieldError, ProblemDetails } from '@smd/api-contracts';

/** The error codes of the catalog, as the problem document types them. */
type ErrorCode = ProblemDetails['code'];

/** Failures that did not come from a problem document of the API. */
export type ClientProblemCode =
  | 'network_error'
  | 'timeout'
  | 'invalid_response'
  | 'unexpected_response'
  | 'invalid_request';

export interface ApiProblemInit {
  readonly code: ErrorCode | ClientProblemCode;
  /** 0 when no HTTP answer was received. */
  readonly status: number;
  readonly message: string;
  readonly requestId?: string | undefined;
  readonly retryable: boolean;
  readonly retryAfterSeconds?: number | undefined;
  readonly fieldErrors?: readonly FieldError[] | undefined;
}

export class ApiProblem extends Error {
  readonly code: ErrorCode | ClientProblemCode;
  readonly status: number;
  readonly requestId: string | undefined;
  readonly retryable: boolean;
  readonly retryAfterSeconds: number | undefined;
  readonly fieldErrors: readonly FieldError[];

  constructor(init: ApiProblemInit) {
    super(init.message);
    this.name = 'ApiProblem';
    this.code = init.code;
    this.status = init.status;
    this.requestId = init.requestId;
    this.retryable = init.retryable;
    this.retryAfterSeconds = init.retryAfterSeconds;
    this.fieldErrors = init.fieldErrors ?? [];
  }
}

export function isApiProblem(value: unknown): value is ApiProblem {
  return value instanceof ApiProblem;
}
