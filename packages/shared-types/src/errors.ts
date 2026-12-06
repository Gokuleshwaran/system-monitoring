// The error-code catalog (docs/api/contracts.md section 2.5): every code the API can return, with its HTTP
// status, whether an agent may retry, and fixed texts. Browser-safe constants only.

/** Why an IP address is not a usable machine IP (docs/api/contracts.md section 2.2). */
export const IP_ERROR_CODES = [
  'ip_malformed',
  'ip_ambiguous_spelling',
  'ip_range_not_allowed',
  'ip_loopback',
  'ip_link_local',
  'ip_unspecified',
  'ip_multicast',
  'ip_reserved',
  'ip_ipv6_not_supported',
] as const;
export type IpErrorCode = (typeof IP_ERROR_CODES)[number];

export interface ErrorCatalogEntry {
  readonly status: number;
  /** True when the same request may succeed if sent again (agents use this to decide whether to retry). */
  readonly retryable: boolean;
  /** RFC 9457 `title`: a short, fixed summary of the error type. */
  readonly title: string;
  /** Default `detail`. */
  readonly detail: string;
  /**
   * True when a caller-supplied detail is never used: authentication errors (nothing about the credential
   * may be echoed) and server errors (no stack trace, SQL or file path may leak).
   */
  readonly fixedDetail?: true;
}

const ipError = (detail: string): ErrorCatalogEntry => ({
  status: 400,
  retryable: false,
  title: 'Invalid IP address',
  detail,
});

export const ERROR_CATALOG = {
  // 400: the request itself is wrong; sending it again will not help.
  validation_failed: {
    status: 400,
    retryable: false,
    title: 'Request validation failed',
    detail: 'One or more fields are invalid.',
  },
  invalid_json: {
    status: 400,
    retryable: false,
    title: 'Invalid JSON',
    detail: 'The request body is not valid JSON.',
  },
  empty_batch: {
    status: 400,
    retryable: false,
    title: 'Empty batch',
    detail: 'A batch must contain at least one sample.',
  },
  batch_too_large: {
    status: 400,
    retryable: false,
    title: 'Batch too large',
    detail: 'The batch holds more items than the limit allows.',
  },
  sample_in_future: {
    status: 400,
    retryable: false,
    title: 'Sample time in the future',
    detail: 'A sample time is more than 5 minutes after server time.',
  },
  sample_too_old: {
    status: 400,
    retryable: false,
    title: 'Sample time too old',
    detail: 'A sample time is older than 30 days.',
  },
  // The agent filed samples under an IP it did not hold over the sample times (design 4.1). Not retryable: the agent
  // drops and counts the batch, as for any recognized 400.
  collected_ip_not_held: {
    status: 400,
    retryable: false,
    title: 'Collected IP not held',
    detail: 'The agent did not hold the collected IP during the sample times.',
  },
  top_n_exceeded: {
    status: 400,
    retryable: false,
    title: 'Top list too long',
    detail: "A top list is longer than the machine's configured top-N.",
  },
  time_range_invalid: {
    status: 400,
    retryable: false,
    title: 'Invalid time range',
    detail: 'The time range is inconsistent.',
  },
  window_too_large: {
    status: 400,
    retryable: false,
    title: 'Time window too large',
    detail:
      'The window is longer than 30 days or starts more than 30 days ago.',
  },
  cursor_invalid: {
    status: 400,
    retryable: false,
    title: 'Invalid cursor',
    detail: 'The cursor was not issued by the server or was altered.',
  },
  cursor_expired: {
    status: 400,
    retryable: false,
    title: 'Cursor expired',
    detail:
      'The cursor is older than 15 minutes; start again from the first page.',
  },
  ip_malformed: ipError('Not a valid IPv4 address.'),
  ip_ambiguous_spelling: ipError(
    'Use four decimal octets without leading zeros.',
  ),
  ip_range_not_allowed: ipError(
    'A network range or prefix is not a machine address.',
  ),
  ip_loopback: ipError('A loopback address cannot be a machine address.'),
  ip_link_local: ipError('A link-local address cannot be a machine address.'),
  ip_unspecified: ipError(
    'An unspecified address cannot be a machine address.',
  ),
  ip_multicast: ipError('A multicast address cannot be a machine address.'),
  ip_reserved: ipError('A reserved address cannot be a machine address.'),
  ip_ipv6_not_supported: ipError(
    'IPv6 machine addresses are not supported yet.',
  ),

  // 401: who are you? The detail is fixed: nothing about the credential is ever echoed.
  credential_missing: {
    status: 401,
    retryable: false,
    title: 'Authentication required',
    detail: 'Authentication failed.',
    fixedDetail: true,
  },
  credential_invalid: {
    status: 401,
    retryable: false,
    title: 'Authentication failed',
    detail: 'Authentication failed.',
    fixedDetail: true,
  },
  credential_revoked: {
    status: 401,
    retryable: false,
    title: 'Credential revoked',
    detail: 'Authentication failed.',
    fixedDetail: true,
  },
  enrollment_token_invalid: {
    status: 401,
    retryable: false,
    title: 'Enrollment token invalid',
    detail: 'Authentication failed.',
    fixedDetail: true,
  },
  session_invalid: {
    status: 401,
    retryable: false,
    title: 'Session invalid',
    detail: 'Authentication failed.',
    fixedDetail: true,
  },

  // Plain HTTP reached the API where HTTPS is required (E6-11). Nothing was processed.
  https_required: {
    status: 426,
    retryable: false,
    title: 'HTTPS required',
    detail: 'This API is only served over HTTPS.',
    fixedDetail: true,
  },
  forbidden: {
    status: 403,
    retryable: false,
    title: 'Forbidden',
    detail: 'Your role is not allowed to do this.',
  },
  ip_not_allowed: {
    status: 403,
    retryable: false,
    title: 'IP address not allowed',
    detail:
      'The reported IP address is outside the network this agent may use.',
  },

  machine_not_found: {
    status: 404,
    retryable: false,
    title: 'Machine not found',
    detail: 'No machine is registered for that IP address.',
  },
  route_not_found: {
    status: 404,
    retryable: false,
    title: 'Not found',
    detail: 'No such endpoint.',
    fixedDetail: true,
  },
  method_not_allowed: {
    status: 405,
    retryable: false,
    title: 'Method not allowed',
    detail: 'That endpoint does not support this method.',
    fixedDetail: true,
  },
  process_data_not_found: {
    status: 404,
    retryable: false,
    title: 'No process data yet',
    detail: 'The machine has not reported process data (yet) for that request.',
  },
  alert_not_found: {
    status: 404,
    retryable: false,
    title: 'Alert not found',
    detail: 'No such alert on that machine.',
  },
  alert_rule_not_found: {
    status: 404,
    retryable: false,
    title: 'Alert rule not found',
    detail: 'No such alert rule.',
  },
  token_not_found: {
    status: 404,
    retryable: false,
    title: 'Enrollment token not found',
    detail: 'No such enrollment token.',
  },
  no_active_agent: {
    status: 404,
    retryable: false,
    title: 'No active agent',
    detail: 'That machine has no active agent.',
  },

  enrollment_token_used: {
    status: 409,
    retryable: false,
    title: 'Enrollment token already used',
    detail: 'The token was already redeemed.',
    fixedDetail: true,
  },
  ip_already_claimed: {
    status: 409,
    retryable: false,
    title: 'IP address already claimed',
    detail: 'Another active agent holds that IP address.',
  },
  // Retryable: the agent sends a heartbeat (which re-associates it) and resends the same batch.
  agent_ip_mismatch: {
    status: 409,
    retryable: true,
    title: 'Agent IP mismatch',
    detail:
      'The reported IP is not the one this agent is associated with; send a heartbeat first.',
  },
  // The agent asked to register a new credential, but no rotation was requested by an admin (E6-6).
  rotation_not_requested: {
    status: 409,
    retryable: false,
    title: 'Rotation not requested',
    detail: 'No credential rotation was requested for this agent.',
  },
  alert_already_cleared: {
    status: 409,
    retryable: false,
    title: 'Alert already cleared',
    detail: 'A cleared alert cannot be acknowledged.',
  },

  enrollment_token_expired: {
    status: 410,
    retryable: false,
    title: 'Enrollment token expired',
    detail: 'The token has expired.',
    fixedDetail: true,
  },
  payload_too_large: {
    status: 413,
    retryable: false,
    title: 'Payload too large',
    detail: 'The request body exceeds the size limit.',
  },
  unsupported_media_type: {
    status: 415,
    retryable: false,
    title: 'Unsupported media type',
    detail: 'Send the body as application/json.',
  },

  rate_limited: {
    status: 429,
    retryable: true,
    title: 'Too many requests',
    detail: 'Too many requests; retry after the delay in Retry-After.',
  },

  // 5xx: never a caller-supplied detail.
  internal_error: {
    status: 500,
    retryable: true,
    title: 'Internal error',
    detail: 'An unexpected error occurred.',
    fixedDetail: true,
  },
  storage_unavailable: {
    status: 503,
    retryable: true,
    title: 'Service unavailable',
    detail: 'The service is temporarily unavailable.',
    fixedDetail: true,
  },
} as const satisfies Record<string, ErrorCatalogEntry>;

export type ErrorCode = keyof typeof ERROR_CATALOG;
export const ERROR_CODES = Object.keys(ERROR_CATALOG) as ErrorCode[];

/** Codes that carry a `Retry-After` / `retry_after_seconds` value. */
export const RETRY_AFTER_CODES = [
  'rate_limited',
  'storage_unavailable',
] as const;

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && Object.hasOwn(ERROR_CATALOG, value);
}
