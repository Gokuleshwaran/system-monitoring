// S1 to S4 (E7-8): the agent configuration as an admin sees and changes it. S1/S2 are one machine's overrides (keyed
// by IP, never by agent), S3/S4 the defaults. Values outside the floors and ceilings are a 400 that names the setting
// (the contract's own schema), and the stored configuration is untouched. Every real change raises the version the
// agents compare at their next heartbeat and is audited; an identical save changes and audits nothing.
import {
  agentConfigSchema,
  configOverridesSchema,
  defaultConfigContract,
  defaultConfigSchema,
  machineConfigContract,
  machineConfigSchema,
  updateDefaultConfigContract,
  updateMachineConfigContract,
} from '@smd/api-contracts';
import { ipPathParamSchema } from '@smd/validation';
import { z } from 'zod';
import { ApiError } from '../http/errors.js';
import { defineRoute } from '../http/routes.js';
import type { RouteDefinition } from '../http/routes.js';
import { parseInput } from '../http/validate.js';
import type { ConfigRepository, UserRef } from '../repositories/config.js';

const machineParams = z.strictObject({ ip: ipPathParamSchema });

const toUser = (user: UserRef | null) =>
  user === null
    ? null
    : { user_id: user.userId, display_name: user.displayName };

export function configRoutes(deps: {
  readonly config: ConfigRepository;
}): RouteDefinition[] {
  const { config } = deps;

  async function machineResponse(ip: string) {
    const record = await config.getMachineConfig(ip);
    if (record === null) throw new ApiError('machine_not_found');
    return machineConfigSchema.parse({
      machine_ip: record.machineIp,
      overrides: record.overrides,
      effective: record.effective,
      effective_version: record.effectiveVersion,
      updated_at: record.updatedAt?.toISOString() ?? null,
      updated_by: toUser(record.updatedBy),
    });
  }

  async function defaultsResponse() {
    const record = await config.getDefaults();
    return defaultConfigSchema.parse({
      config: record.config,
      config_version: record.configVersion,
      updated_at: record.updatedAt?.toISOString() ?? null,
      updated_by: toUser(record.updatedBy),
    });
  }

  return [
    defineRoute({
      contract: machineConfigContract,
      handler: async (req, res) => {
        const { ip } = parseInput(machineParams, req.params);
        res.json(await machineResponse(ip));
      },
    }),

    defineRoute({
      contract: updateMachineConfigContract,
      body: {},
      handler: async (req, res) => {
        const user = req.user;
        if (user === undefined) throw new ApiError('session_invalid');
        const { ip } = parseInput(machineParams, req.params);
        const overrides = parseInput(configOverridesSchema, req.body);
        const outcome = await config.updateMachineConfig({
          ip,
          actor: user.userId,
          overrides,
          requestId: req.id,
        });
        if (outcome === 'machine_not_found')
          throw new ApiError('machine_not_found');
        res.json(await machineResponse(ip));
      },
    }),

    defineRoute({
      contract: defaultConfigContract,
      handler: async (_req, res) => {
        res.json(await defaultsResponse());
      },
    }),

    defineRoute({
      contract: updateDefaultConfigContract,
      body: {},
      handler: async (req, res) => {
        const user = req.user;
        if (user === undefined) throw new ApiError('session_invalid');
        const body = parseInput(agentConfigSchema, req.body);
        if (body.network_interface_override !== null) {
          // The defaults have no interface override: an interface name belongs to one host (set it with S2).
          throw new ApiError('validation_failed', {
            errors: [
              {
                path: 'network_interface_override',
                code: 'not_allowed',
                message:
                  'The default configuration has no network interface override; set it per machine.',
              },
            ],
          });
        }
        await config.updateDefaults({
          actor: user.userId,
          config: body,
          requestId: req.id,
        });
        res.json(await defaultsResponse());
      },
    }),
  ];
}
