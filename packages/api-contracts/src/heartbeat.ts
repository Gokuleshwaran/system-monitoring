// A2 `POST /api/v1/agent/heartbeat` (story E3-9, docs/api/contracts.md A2). Browser-safe.
// Liveness, capabilities, queue diagnostics and IP changes in one request; configuration comes back in the
// response. Only enroll and heartbeat can re-associate an agent with a new IP (contracts.md 2.11).
import {
  API_BASE_PATH,
  GPU_STATUSES,
  REQUIRED_ACTIONS,
} from '@smd/shared-types';
import {
  ipAddressSchema,
  parseUtcTimestamp,
  utcTimestampSchema,
} from '@smd/validation';
import { z } from 'zod';
import { agentConfigSchema } from './config.js';
import { defineEndpoint } from './endpoint.js';
import {
  ENROLL_OUTCOMES,
  REVOKED_CREDENTIAL_OUTCOME,
  hostMetadataShape,
} from './enrollment.js';

/** Local queue state. Transport-only: used for diagnostics, not stored as columns. */
export const queueStateSchema = z.strictObject({
  depth_batches: z.number().int().min(0),
  size_bytes: z.number().int().min(0),
  oldest_sample_at: utcTimestampSchema.nullable(),
  dropped_samples_total: z.number().int().min(0),
});

/**
 * What this host can report. Capabilities travel in the heartbeat only, not in each metrics batch: an
 * unsupported GPU is `gpu_status: unsupported` here plus null GPU fields in the batch, never 0.
 */
export const capabilitiesSchema = z.strictObject({
  gpu_status: z.enum(GPU_STATUSES),
  gpu_vendor: z.string().min(1).max(64).nullable(),
  gpu_count: z.number().int().min(0).nullable(),
  gpu_driver_version: z.string().min(1).max(64).nullable(),
  has_load_average: z.boolean(),
});
export type Capabilities = z.infer<typeof capabilitiesSchema>;

export const heartbeatRequestSchema = z.strictObject({
  /** The IP the agent detects now. A claim: the API decides which machine record it belongs to. */
  reported_ip: ipAddressSchema,
  agent_version: z.string().min(1).max(64),
  /** Agent process uptime. Transport-only. */
  uptime_seconds: z.number().int().min(0),
  /** For clock-skew estimation. Transport-only. */
  sent_at: utcTimestampSchema,
  /** The configuration version the agent currently runs. */
  config_version: z.number().int().min(0),
  queue: queueStateSchema,
  capabilities: capabilitiesSchema,
  /** Host details; sent when they change. */
  system: z.strictObject(hostMetadataShape).optional(),
});
export type HeartbeatRequest = z.infer<typeof heartbeatRequestSchema>;

export const heartbeatResponseSchema = z.strictObject({
  /** Lets the agent compute clock skew (see `estimateClockSkewMs`). */
  server_time: utcTimestampSchema,
  /** The machine record the agent is now associated with; use it as `reported_ip` from now on. */
  machine_ip: ipAddressSchema,
  /** True when this heartbeat re-associated the agent: a new machine record was created, the old one is unchanged. */
  ip_changed: z.boolean(),
  /** The current effective configuration version. */
  config_version: z.number().int().min(0),
  /** Omitted when the request's `config_version` equals `config_version` (nothing to apply). */
  config: agentConfigSchema.optional(),
  /** `re_enroll` when the server has no usable enrollment for this agent. */
  required_action: z.enum(REQUIRED_ACTIONS),
  /** True when an admin asked for a credential rotation: the agent then calls A6 (E6-6). Omitted otherwise. */
  rotate_credential: z.boolean().optional(),
});
export type HeartbeatResponse = z.infer<typeof heartbeatResponseSchema>;

export const heartbeatContract = defineEndpoint({
  id: 'A2',
  method: 'POST',
  path: `${API_BASE_PATH}/agent/heartbeat`,
  auth: 'agent',
  roles: [],
  request: heartbeatRequestSchema,
  response: heartbeatResponseSchema,
});

/**
 * Failure outcomes of a heartbeat. A revoked agent gets the `credential_revoked` outcome defined in E3-8
 * (401, non-retryable); an IP held by another active agent is the audited `ip_already_claimed` conflict.
 */
export const HEARTBEAT_FAILURE_OUTCOMES = [
  REVOKED_CREDENTIAL_OUTCOME,
  ...ENROLL_OUTCOMES.filter((o) => o.code === 'ip_already_claimed'),
] as const;

/** Whether a response must carry the configuration: only when the agent's version is not the current one. */
export function shouldIncludeConfig(
  agentConfigVersion: number,
  currentConfigVersion: number,
): boolean {
  return agentConfigVersion !== currentConfigVersion;
}

/**
 * Estimates the agent clock's offset from the server clock, in milliseconds: positive when the agent is
 * behind. `server_time` is taken at the middle of the round trip, so network latency cancels out to first
 * order. Returns null when a timestamp is invalid.
 */
export function estimateClockSkewMs(input: {
  /** The request's `sent_at`. */
  readonly sentAt: string;
  /** When the agent received the response (its own clock). */
  readonly receivedAt: Date;
  /** The response's `server_time`. */
  readonly serverTime: string;
}): number | null {
  const sent = parseUtcTimestamp(input.sentAt);
  const server = parseUtcTimestamp(input.serverTime);
  if (!sent || !server || Number.isNaN(input.receivedAt.getTime())) return null;
  const agentMidpoint = (sent.getTime() + input.receivedAt.getTime()) / 2;
  return server.getTime() - agentMidpoint;
}
