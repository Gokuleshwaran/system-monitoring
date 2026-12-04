// The agent configuration delivered by enroll and the heartbeat (story E3-9, docs/api/contracts.md A2).
// Browser-safe. Every value is required and within its floor and ceiling (decisions G and M); a missing
// value or one outside its range is invalid, so a server bug cannot silently hand an agent a bad interval.
import {
  AGENT_CONFIG_LIMITS,
  DEFAULT_QUEUE_MAX_AGE_HOURS,
  DEFAULT_QUEUE_MAX_BYTES,
  MAX_NETWORK_INTERFACE_NAME_LENGTH,
} from '@smd/shared-types';
import type { ConfigRange } from '@smd/shared-types';
import { z } from 'zod';

/** An integer within a floor and ceiling. */
export const boundedInt = (range: ConfigRange) =>
  z.number().int().min(range.min).max(range.max);

export const intervalsSchema = z.strictObject({
  cpu_mem: boundedInt(AGENT_CONFIG_LIMITS.cpu_mem),
  slow: boundedInt(AGENT_CONFIG_LIMITS.slow),
  device: boundedInt(AGENT_CONFIG_LIMITS.device),
  batch: boundedInt(AGENT_CONFIG_LIMITS.batch),
  heartbeat: boundedInt(AGENT_CONFIG_LIMITS.heartbeat),
  top_process: boundedInt(AGENT_CONFIG_LIMITS.top_process),
  inventory: boundedInt(AGENT_CONFIG_LIMITS.inventory),
});

export const queueLimitsSchema = z.strictObject({
  max_bytes: z.number().int().min(1),
  max_age_hours: z.number().int().min(1),
});

/** The configuration object. `network_interface_override` null means "use the default-route interface". */
export const agentConfigSchema = z.strictObject({
  intervals_s: intervalsSchema,
  top_n: boundedInt(AGENT_CONFIG_LIMITS.top_n),
  queue: queueLimitsSchema,
  network_interface_override: z
    .string()
    .min(1)
    .max(MAX_NETWORK_INTERFACE_NAME_LENGTH)
    .nullable(),
});
export type AgentConfig = z.infer<typeof agentConfigSchema>;

/** The approved defaults: intervals 2, 5, 30, 5, 15, 5, 30 seconds (cpu/mem, slow, device, batch, heartbeat,
 * top processes, inventory), top_n 20, queue 100 MiB or 24 h. */
export const DEFAULT_AGENT_CONFIG: AgentConfig = {
  intervals_s: {
    cpu_mem: AGENT_CONFIG_LIMITS.cpu_mem.default,
    slow: AGENT_CONFIG_LIMITS.slow.default,
    device: AGENT_CONFIG_LIMITS.device.default,
    batch: AGENT_CONFIG_LIMITS.batch.default,
    heartbeat: AGENT_CONFIG_LIMITS.heartbeat.default,
    top_process: AGENT_CONFIG_LIMITS.top_process.default,
    inventory: AGENT_CONFIG_LIMITS.inventory.default,
  },
  top_n: AGENT_CONFIG_LIMITS.top_n.default,
  queue: {
    max_bytes: DEFAULT_QUEUE_MAX_BYTES,
    max_age_hours: DEFAULT_QUEUE_MAX_AGE_HOURS,
  },
  network_interface_override: null,
};
