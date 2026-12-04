// Settings and administration contracts S1 to S5 (story E3-10, docs/api/contracts.md section 6). Browser-safe.
// All admin-only. The configuration values reuse the floors and ceilings of the heartbeat config (E3-9).
import {
  AGENT_CONFIG_LIMITS,
  API_BASE_PATH,
  MAX_NETWORK_INTERFACE_NAME_LENGTH,
} from '@smd/shared-types';
import {
  ipAddressSchema,
  ipPathParamSchema,
  utcTimestampSchema,
} from '@smd/validation';
import { z } from 'zod';
import { agentConfigSchema, boundedInt } from './config.js';
import { alertRuleSchema } from './dashboard.js';
import { defineEndpoint } from './endpoint.js';
import { userRefSchema } from './enrollment.js';

const ADMIN = ['admin'] as const;

/** A value that may be left out or set to null, both meaning "use the default". */
const override = <T extends z.ZodType>(schema: T) =>
  schema.nullable().optional();

/**
 * A machine's overrides: the shape of the config with every value optional and nullable (`null` or omitted
 * means "use the default"). Values outside their floor and ceiling are invalid.
 */
export const configOverridesSchema = z.strictObject({
  intervals_s: z
    .strictObject({
      cpu_mem: override(boundedInt(AGENT_CONFIG_LIMITS.cpu_mem)),
      slow: override(boundedInt(AGENT_CONFIG_LIMITS.slow)),
      device: override(boundedInt(AGENT_CONFIG_LIMITS.device)),
      batch: override(boundedInt(AGENT_CONFIG_LIMITS.batch)),
      heartbeat: override(boundedInt(AGENT_CONFIG_LIMITS.heartbeat)),
      top_process: override(boundedInt(AGENT_CONFIG_LIMITS.top_process)),
      inventory: override(boundedInt(AGENT_CONFIG_LIMITS.inventory)),
    })
    .optional(),
  top_n: override(boundedInt(AGENT_CONFIG_LIMITS.top_n)),
  queue: z
    .strictObject({
      max_bytes: override(z.number().int().min(1)),
      max_age_hours: override(z.number().int().min(1)),
    })
    .optional(),
  network_interface_override: override(
    z.string().min(1).max(MAX_NETWORK_INTERFACE_NAME_LENGTH),
  ),
});
export type ConfigOverrides = z.infer<typeof configOverridesSchema>;

const machineParams = z.strictObject({ ip: ipPathParamSchema });

/** S1 response. `effective` is the resolved configuration (override or default). */
export const machineConfigSchema = z.strictObject({
  machine_ip: ipAddressSchema,
  overrides: configOverridesSchema,
  effective: agentConfigSchema,
  effective_version: z.number().int().min(0),
  updated_at: utcTimestampSchema.nullable(),
  updated_by: userRefSchema.nullable(),
});
export type MachineConfig = z.infer<typeof machineConfigSchema>;

export const machineConfigContract = defineEndpoint({
  id: 'S1',
  method: 'GET',
  path: `${API_BASE_PATH}/machines/{ip}/config`,
  auth: 'session',
  roles: ADMIN,
  request: machineParams,
  response: machineConfigSchema,
});

/** S2: `PUT` with the full overrides object; omitted keys mean null. An identical PUT changes nothing. */
export const updateMachineConfigContract = defineEndpoint({
  id: 'S2',
  method: 'PUT',
  path: `${API_BASE_PATH}/machines/{ip}/config`,
  auth: 'session',
  roles: ADMIN,
  request: configOverridesSchema,
  response: machineConfigSchema,
});

/** S3 response: the default configuration, never null. */
export const defaultConfigSchema = z.strictObject({
  config: agentConfigSchema,
  config_version: z.number().int().min(0),
  updated_at: utcTimestampSchema.nullable(),
  updated_by: userRefSchema.nullable(),
});
export type DefaultConfig = z.infer<typeof defaultConfigSchema>;

export const defaultConfigContract = defineEndpoint({
  id: 'S3',
  method: 'GET',
  path: `${API_BASE_PATH}/admin/config/defaults`,
  auth: 'session',
  roles: ADMIN,
  response: defaultConfigSchema,
});

/** S4: `PUT` the full default configuration (same floors and ceilings). */
export const updateDefaultConfigContract = defineEndpoint({
  id: 'S4',
  method: 'PUT',
  path: `${API_BASE_PATH}/admin/config/defaults`,
  auth: 'session',
  roles: ADMIN,
  request: agentConfigSchema,
  response: defaultConfigSchema,
});

export const alertRulePathParamsSchema = z.strictObject({
  rule_key: z.string().min(1).max(64),
});

/**
 * S5: `PATCH` any of these fields. `rule_key` and `metric` cannot change (unknown fields are rejected), at
 * least one field is required and a warning threshold must be below the critical one.
 */
export const alertRulePatchSchema = z
  .strictObject({
    warning_threshold: z.number().nullable().optional(),
    critical_threshold: z.number().nullable().optional(),
    window_seconds: z.number().int().min(0).optional(),
    clear_points: z.number().int().min(1).optional(),
    cooldown_seconds: z.number().int().min(0).optional(),
    enabled: z.boolean().optional(),
  })
  .superRefine((patch, ctx) => {
    if (Object.values(patch).every((value) => value === undefined)) {
      ctx.addIssue({ code: 'custom', message: 'Provide at least one field.' });
    }
    const { warning_threshold: warning, critical_threshold: critical } = patch;
    if (
      typeof warning === 'number' &&
      typeof critical === 'number' &&
      warning >= critical
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['warning_threshold'],
        message: 'Must be below critical_threshold.',
      });
    }
  });
export type AlertRulePatch = z.infer<typeof alertRulePatchSchema>;

export const patchAlertRuleContract = defineEndpoint({
  id: 'S5',
  method: 'PATCH',
  path: `${API_BASE_PATH}/alert-rules/{rule_key}`,
  auth: 'session',
  roles: ADMIN,
  request: alertRulePatchSchema,
  response: alertRuleSchema,
});
