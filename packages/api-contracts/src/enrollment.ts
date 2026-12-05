// Agent enrollment, authentication and credential lifecycle contracts (story E3-8,
// docs/api/contracts.md A1 and M1 to M6). Browser-safe. Contract only: the routes come with the backend epic.
//
// Secrets: the enrollment token and the credential are high-entropy secrets. They appear in exactly three
// places: the enroll request (`enrollment_token`), the response that issues a token (M1) and the responses
// that issue a credential (A1 and M6, once each). No list or error shape contains them, and none may be logged.
import { API_BASE_PATH, ERROR_CATALOG, OS_FAMILIES } from '@smd/shared-types';
import type { ErrorCode } from '@smd/shared-types';
import {
  boundCidrSchema,
  ipAddressSchema,
  pageSchema,
  paginationQueryShape,
  utcTimestampSchema,
} from '@smd/validation';
import { z } from 'zod';
import { agentConfigSchema } from './config.js';
import { defineEndpoint } from './endpoint.js';

/** Agent calls send `Authorization: Bearer <credential>` and this header (docs/api/contracts.md 2.3). */
export const AGENT_ID_HEADER = 'X-Agent-Id';

const MAX_SECRET_LENGTH = 512;
const MAX_DISPLAY_NAME_LENGTH = 128;
export const MAX_TOKEN_LABEL_LENGTH = 100;

/** Release 1 bounds for an enrollment token's lifetime. */
export const TOKEN_EXPIRY_HOURS = { min: 1, max: 168, default: 24 } as const;

// Optional host metadata, shared by enroll and (later) heartbeat `system`. Display only, never a machine key.
const hostMetadataShape = {
  hostname: z.string().min(1).max(253).optional(),
  os_version: z.string().min(1).max(128).optional(),
  arch: z.string().min(1).max(32).optional(),
  cpu_model: z.string().min(1).max(256).optional(),
  cpu_logical_cores: z.number().int().min(1).optional(),
  ram_total_bytes: z.number().int().min(1).optional(),
  /** Absent means unknown. */
  is_vm: z.boolean().optional(),
};
export { hostMetadataShape };

export const userRefSchema = z.strictObject({
  user_id: z.uuid(),
  display_name: z.string().max(MAX_DISPLAY_NAME_LENGTH).nullable(),
});

// ---------------------------------------------------------------------------------------------------------
// A1 POST /api/v1/agent/enroll
// ---------------------------------------------------------------------------------------------------------

/** The one-time token is in the body, not a header: no bearer credential exists yet. Never log it. */
export const enrollRequestSchema = z.strictObject({
  enrollment_token: z.string().min(1).max(MAX_SECRET_LENGTH),
  /** The agent's primary IPv4 (default-route interface). A claim only: the API decides (R6). */
  reported_ip: ipAddressSchema,
  agent_version: z.string().min(1).max(64),
  os_family: z.enum(OS_FAMILIES),
  ...hostMetadataShape,
});
export type EnrollRequest = z.infer<typeof enrollRequestSchema>;

/**
 * `201`. `credential` is returned exactly once and is non-recoverable: the server stores only a hash, so a
 * lost credential means an admin revokes the agent and issues a new enrollment token. `agent_id` identifies
 * the installation for authentication and audit; it is not a machine key.
 */
export const enrollResponseSchema = z.strictObject({
  agent_id: z.uuid(),
  credential: z.string().min(1).max(MAX_SECRET_LENGTH),
  /** The machine record created or reused for the reported IP. */
  machine_ip: ipAddressSchema,
  server_time: utcTimestampSchema,
  config_version: z.number().int().min(0),
  /** The agent's initial configuration (same shape as the heartbeat's). */
  config: agentConfigSchema,
});
export type EnrollResponse = z.infer<typeof enrollResponseSchema>;

export const enrollContract = defineEndpoint({
  id: 'A1',
  method: 'POST',
  path: `${API_BASE_PATH}/agent/enroll`,
  auth: 'enrollment_token',
  roles: [],
  request: enrollRequestSchema,
  response: enrollResponseSchema,
});

// ---------------------------------------------------------------------------------------------------------
// Outcomes of enrollment and authentication
// ---------------------------------------------------------------------------------------------------------

export interface AuthOutcome {
  readonly code: ErrorCode;
  /** HTTP status, taken from the error catalog. */
  readonly status: number;
  /** True when the agent may send the same request again. Authentication outcomes are never retryable. */
  readonly retryable: boolean;
  /** True when the server writes an audit event for this outcome. */
  readonly audited: boolean;
  readonly meaning: string;
}

function outcome(
  code: ErrorCode,
  audited: boolean,
  meaning: string,
): AuthOutcome {
  const entry = ERROR_CATALOG[code];
  return {
    code,
    status: entry.status,
    retryable: entry.retryable,
    audited,
    meaning,
  };
}

/** What each failed enrollment or authentication attempt looks like (docs/api/contracts.md A1, 2.3, 2.11). */
export const ENROLL_OUTCOMES = [
  outcome('enrollment_token_invalid', false, 'Unknown or malformed token.'),
  outcome('enrollment_token_used', false, 'The token was already redeemed.'),
  outcome(
    'enrollment_token_expired',
    false,
    "The token's expiry time has passed.",
  ),
  outcome(
    'ip_already_claimed',
    true,
    'Another active agent holds the reported IP. The claim is rejected and audited; nothing is created.',
  ),
] as const satisfies readonly AuthOutcome[];

/**
 * The agent handles a revoked credential as final: it stops sending and waits for re-enrollment. Every
 * agent endpoint (A2 to A5) answers a revoked agent with this outcome, immediately after revocation.
 */
export const REVOKED_CREDENTIAL_OUTCOME = outcome(
  'credential_revoked',
  false,
  'The agent was revoked. Non-retryable: stop and wait for an admin to issue a new enrollment token.',
);

/**
 * IP changes: only enroll and heartbeat can move an agent to another IP. A new IP creates a NEW machine
 * record and re-associates the agent (audited); the old machine record and its history stay unchanged
 * (decision C). A data request with a different IP is `agent_ip_mismatch`.
 */
export const IP_CHANGE_POLICY = {
  createsNewMachineRecord: true,
  oldMachineRecordChanged: false,
  migratesHistory: false,
  audited: true,
  onlyEndpoints: ['enroll', 'heartbeat'],
} as const;

// ---------------------------------------------------------------------------------------------------------
// M1 to M3: enrollment tokens (admin only)
// ---------------------------------------------------------------------------------------------------------

export const ENROLLMENT_TOKEN_STATUSES = ['valid', 'used', 'expired'] as const;
export type EnrollmentTokenStatus = (typeof ENROLLMENT_TOKEN_STATUSES)[number];

const tokenLabel = z.string().min(1).max(MAX_TOKEN_LABEL_LENGTH);

/** M1 `POST /api/v1/admin/enrollment-tokens`. */
export const issueTokenRequestSchema = z.strictObject({
  expires_in_hours: z
    .number()
    .int()
    .min(TOKEN_EXPIRY_HOURS.min)
    .max(TOKEN_EXPIRY_HOURS.max)
    .default(TOKEN_EXPIRY_HOURS.default),
  label: tokenLabel.optional(),
  /** The network the enrolling agent may claim IPs in (IPv4, prefix 8 to 32). Required: there is no "any". */
  bound_cidr: boundCidrSchema,
});
export type IssueTokenRequest = z.input<typeof issueTokenRequestSchema>;

/** `201`. `token` is returned once; only a hash is stored. Never listed again. */
export const issueTokenResponseSchema = z.strictObject({
  id: z.uuid(),
  token: z.string().min(1).max(MAX_SECRET_LENGTH),
  expires_at: utcTimestampSchema,
  label: tokenLabel.nullable(),
  bound_cidr: boundCidrSchema,
  created_at: utcTimestampSchema,
});
export type IssueTokenResponse = z.infer<typeof issueTokenResponseSchema>;

/** A token as listed: no `token` and no hash, ever. */
export const enrollmentTokenItemSchema = z.strictObject({
  id: z.uuid(),
  label: tokenLabel.nullable(),
  bound_cidr: boundCidrSchema.nullable(),
  created_at: utcTimestampSchema,
  expires_at: utcTimestampSchema,
  used_at: utcTimestampSchema.nullable(),
  used_by_agent_id: z.uuid().nullable(),
  status: z.enum(ENROLLMENT_TOKEN_STATUSES),
  created_by: userRefSchema,
});
export type EnrollmentTokenItem = z.infer<typeof enrollmentTokenItemSchema>;

/** M2 query: newest first, optional status filter, cursor paging. */
export const listTokensQuerySchema = z.strictObject({
  status: z.enum(ENROLLMENT_TOKEN_STATUSES).optional(),
  ...paginationQueryShape,
});
export const listTokensResponseSchema = pageSchema(enrollmentTokenItemSchema);

const ADMIN = ['admin'] as const;

export const issueTokenContract = defineEndpoint({
  id: 'M1',
  method: 'POST',
  path: `${API_BASE_PATH}/admin/enrollment-tokens`,
  auth: 'session',
  roles: ADMIN,
  request: issueTokenRequestSchema,
  response: issueTokenResponseSchema,
});

export const listTokensContract = defineEndpoint({
  id: 'M2',
  method: 'GET',
  path: `${API_BASE_PATH}/admin/enrollment-tokens`,
  auth: 'session',
  roles: ADMIN,
  request: listTokensQuerySchema,
  response: listTokensResponseSchema,
});

/** M3: sets the expiry to now. A used token cannot be revoked (`enrollment_token_used`). */
export const revokeTokenContract = defineEndpoint({
  id: 'M3',
  method: 'POST',
  path: `${API_BASE_PATH}/admin/enrollment-tokens/{id}/revoke`,
  auth: 'session',
  roles: ADMIN,
  response: enrollmentTokenItemSchema,
});

// ---------------------------------------------------------------------------------------------------------
// M4 to M6: agents (admin only)
// ---------------------------------------------------------------------------------------------------------

export const AGENT_STATUSES = ['active', 'revoked'] as const;
export const AGENT_ROTATION_STATES = ['none', 'requested', 'pending'] as const;
export type AgentRotationState = (typeof AGENT_ROTATION_STATES)[number];
export type AgentStatus = (typeof AGENT_STATUSES)[number];

/** M4 item. `agent_id` is the authentication and lifecycle identity here, not a machine key. */
export const agentItemSchema = z.strictObject({
  agent_id: z.uuid(),
  status: z.enum(AGENT_STATUSES),
  enrolled_at: utcTimestampSchema,
  credential_rotated_at: utcTimestampSchema.nullable(),
  revoked_at: utcTimestampSchema.nullable(),
  agent_version: z.string().max(64).nullable(),
  last_seen_at: utcTimestampSchema.nullable(),
  /** The IP of the agent's open history row, or null once revoked. */
  machine_ip: ipAddressSchema.nullable(),
  /** The network the agent may claim IPs in; null for an agent from before networks were required (no IP allowed). */
  bound_cidr: boundCidrSchema.nullable(),
  /** `requested`: an admin asked for a rotation; `pending`: the agent registered its next credential. */
  rotation: z.enum(AGENT_ROTATION_STATES),
});
export type AgentItem = z.infer<typeof agentItemSchema>;

export const listAgentsQuerySchema = z.strictObject(paginationQueryShape);
export const listAgentsResponseSchema = pageSchema(agentItemSchema);

export const listAgentsContract = defineEndpoint({
  id: 'M4',
  method: 'GET',
  path: `${API_BASE_PATH}/admin/agents`,
  auth: 'session',
  roles: ADMIN,
  request: listAgentsQuerySchema,
  response: listAgentsResponseSchema,
});

/** M5 `POST /api/v1/machines/{ip}/agent/revoke`: revokes the active agent, releases the IP, audits it. */
export const revokeAgentResponseSchema = z.strictObject({
  agent_id: z.uuid(),
  status: z.literal('revoked'),
  revoked_at: utcTimestampSchema,
});
export type RevokeAgentResponse = z.infer<typeof revokeAgentResponseSchema>;

export const revokeAgentContract = defineEndpoint({
  id: 'M5',
  method: 'POST',
  path: `${API_BASE_PATH}/machines/{ip}/agent/revoke`,
  auth: 'session',
  roles: ADMIN,
  response: revokeAgentResponseSchema,
});

/**
 * M6 `POST /api/v1/machines/{ip}/agent/rotate-credential`. The old credential stops working immediately.
 * `credential` is returned once.
 */
export const rotateCredentialResponseSchema = z.strictObject({
  agent_id: z.uuid(),
  credential: z.string().min(1).max(MAX_SECRET_LENGTH),
  credential_rotated_at: utcTimestampSchema,
});
export type RotateCredentialResponse = z.infer<
  typeof rotateCredentialResponseSchema
>;

export const rotateCredentialContract = defineEndpoint({
  id: 'M6',
  method: 'POST',
  path: `${API_BASE_PATH}/machines/{ip}/agent/rotate-credential`,
  auth: 'session',
  roles: ADMIN,
  response: rotateCredentialResponseSchema,
});

/**
 * M7 `POST /api/v1/machines/{ip}/agent/request-rotation`: asks the agent on that IP to rotate its credential
 * (E6-1 section 4.5). The next heartbeat response carries `rotate_credential: true`. Repeating it changes nothing.
 */
export const requestRotationResponseSchema = z.strictObject({
  agent_id: z.uuid(),
  rotation: z.enum(['requested', 'pending']),
  rotation_requested_at: utcTimestampSchema,
});
export type RequestRotationResponse = z.infer<
  typeof requestRotationResponseSchema
>;

export const requestRotationContract = defineEndpoint({
  id: 'M7',
  method: 'POST',
  path: `${API_BASE_PATH}/machines/{ip}/agent/request-rotation`,
  auth: 'session',
  roles: ADMIN,
  response: requestRotationResponseSchema,
});

/** How long a registered next credential stays valid beside the current one (E6-1 section 4.5). */
export const ROTATION_GRACE_MINUTES = 10;

/**
 * A6 `POST /api/v1/agent/credential/rotate`, authenticated with the current credential. The agent generated the new
 * secret itself and sends only its SHA-256: the server never sees the plaintext until the agent uses it.
 */
export const rotateOwnCredentialRequestSchema = z.strictObject({
  new_credential_hash: z.string().regex(/^[0-9a-f]{64}$/),
});
export type RotateOwnCredentialRequest = z.infer<
  typeof rotateOwnCredentialRequestSchema
>;

export const rotateOwnCredentialResponseSchema = z.strictObject({
  /** After this time the pending credential is no longer accepted and the current one stays in force. */
  rotation_expires_at: utcTimestampSchema,
});
export type RotateOwnCredentialResponse = z.infer<
  typeof rotateOwnCredentialResponseSchema
>;

export const rotateOwnCredentialContract = defineEndpoint({
  id: 'A6',
  method: 'POST',
  path: `${API_BASE_PATH}/agent/credential/rotate`,
  auth: 'agent',
  roles: [],
  request: rotateOwnCredentialRequestSchema,
  response: rotateOwnCredentialResponseSchema,
});
