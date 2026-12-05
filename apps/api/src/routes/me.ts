// D13 `GET /api/v1/me` (E7-4): who the caller is. The first dashboard route; the web app uses the role to decide
// which actions to show, the API still enforces roles itself on every route.
import { meContract, meSchema } from '@smd/api-contracts';
import { ApiError } from '../http/errors.js';
import { defineRoute } from '../http/routes.js';
import type { RouteDefinition } from '../http/routes.js';

export function meRoutes(): RouteDefinition[] {
  return [
    defineRoute({
      contract: meContract,
      handler: (req, res) => {
        const user = req.user;
        // The guard always sets it; reaching here without it would be a wiring bug, and must not answer.
        if (user === undefined) throw new ApiError('session_invalid');
        res.json(
          meSchema.parse({
            user_id: user.userId,
            role: user.role,
            display_name: user.displayName,
          }),
        );
      },
    }),
  ];
}
