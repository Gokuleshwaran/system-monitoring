import { API_BASE_PATH } from '@smd/shared-types';
import { z } from 'zod';
import { defineEndpoint } from './endpoint.js';

/** H1 `GET /api/v1/health`: liveness only, no dependency detail. */
export const healthResponseSchema = z.strictObject({
  status: z.literal('ok'),
});

/** Inferred from the schema: there is no second, hand-written interface. */
export type HealthResponse = z.infer<typeof healthResponseSchema>;

export const healthContract = defineEndpoint({
  id: 'H1',
  method: 'GET',
  path: `${API_BASE_PATH}/health`,
  auth: 'none',
  roles: [],
  response: healthResponseSchema,
});
