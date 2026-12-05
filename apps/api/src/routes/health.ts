// Liveness and readiness (E7-2). H1 `health` is the public contract: `{ "status": "ok" }`, no dependency detail.
// `ready` is for the deployment's health check (E10): 200 when the database answers, 503 when it does not, and no
// detail either way. It is not part of the dashboard contract.
import {
  defineEndpoint,
  healthContract,
  healthResponseSchema,
} from '@smd/api-contracts';
import { API_BASE_PATH } from '@smd/shared-types';
import { z } from 'zod';
import { defineRoute } from '../http/routes.js';
import type { RouteDefinition } from '../http/routes.js';

export const readyResponseSchema = z.strictObject({
  status: z.enum(['ready', 'unavailable']),
});

export const readyContract = defineEndpoint({
  id: 'H2',
  method: 'GET',
  path: `${API_BASE_PATH}/ready`,
  auth: 'none',
  roles: [],
  response: readyResponseSchema,
});

export interface HealthDeps {
  /** True when the database answers. Must not throw; a failure is `false`. */
  readonly isReady: () => Promise<boolean>;
}

export function healthRoutes(deps: HealthDeps): RouteDefinition[] {
  return [
    defineRoute({
      contract: healthContract,
      handler: (_req, res) => {
        res.json(healthResponseSchema.parse({ status: 'ok' }));
      },
    }),
    defineRoute({
      contract: readyContract,
      handler: async (_req, res) => {
        const ready = await deps.isReady().catch(() => false);
        res.status(ready ? 200 : 503).json(
          readyResponseSchema.parse({
            status: ready ? 'ready' : 'unavailable',
          }),
        );
      },
    }),
  ];
}
