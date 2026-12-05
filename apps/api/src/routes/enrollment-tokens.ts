// M1 to M3 (E6-2): issue, list and revoke enrollment tokens. Admin only. The token is shown once, in the M1
// response; only its SHA-256 is stored, and no log line, audit detail or later response carries it.
import {
  enrollmentTokenItemSchema,
  issueTokenContract,
  issueTokenRequestSchema,
  issueTokenResponseSchema,
  listTokensContract,
  listTokensQuerySchema,
  listTokensResponseSchema,
  revokeTokenContract,
} from '@smd/api-contracts';
import type { EnrollmentTokenItem } from '@smd/api-contracts';
import { z } from 'zod';
import { decodeTimeIdCursor, encodeTimeIdCursor } from '../http/cursor.js';
import { ApiError } from '../http/errors.js';
import { defineRoute } from '../http/routes.js';
import type { RouteDefinition } from '../http/routes.js';
import { parseInput } from '../http/validate.js';
import type {
  EnrollmentTokenRecord,
  EnrollmentTokenRepository,
} from '../repositories/enrollment-tokens.js';
import { TOKEN_PREFIX, generateSecret } from '../security/secrets.js';

const idParamSchema = z.strictObject({ id: z.uuid() });

function toItem(record: EnrollmentTokenRecord): EnrollmentTokenItem {
  return enrollmentTokenItemSchema.parse({
    id: record.id,
    label: record.label,
    bound_cidr: record.boundCidr,
    created_at: record.createdAt.toISOString(),
    expires_at: record.expiresAt.toISOString(),
    used_at: record.usedAt?.toISOString() ?? null,
    used_by_agent_id: record.usedByAgentId,
    status: record.status,
    created_by: {
      user_id: record.createdBy.userId,
      display_name: record.createdBy.displayName,
    },
  });
}

export function enrollmentTokenRoutes(deps: {
  readonly tokens: EnrollmentTokenRepository;
}): RouteDefinition[] {
  const { tokens } = deps;
  return [
    defineRoute({
      contract: issueTokenContract,
      body: {},
      handler: async (req, res) => {
        const user = req.user;
        if (user === undefined) throw new ApiError('session_invalid');
        const input = parseInput(issueTokenRequestSchema, req.body);
        const { secret, hash } = generateSecret(TOKEN_PREFIX);
        const issued = await tokens.issue({
          tokenHash: hash,
          createdBy: user.userId,
          expiresInHours: input.expires_in_hours,
          boundCidr: input.bound_cidr,
          label: input.label ?? null,
          requestId: req.id,
        });
        res.status(201).json(
          issueTokenResponseSchema.parse({
            id: issued.id,
            token: secret,
            expires_at: issued.expiresAt.toISOString(),
            label: input.label ?? null,
            bound_cidr: input.bound_cidr,
            created_at: issued.createdAt.toISOString(),
          }),
        );
      },
    }),

    defineRoute({
      contract: listTokensContract,
      handler: async (req, res) => {
        const query = parseInput(listTokensQuerySchema, req.query);
        const after =
          query.cursor === undefined ? null : decodeTimeIdCursor(query.cursor);
        // One more than asked tells whether another page exists.
        const rows = await tokens.list({
          status: query.status ?? null,
          after,
          limit: query.limit + 1,
        });
        const page = rows.slice(0, query.limit);
        const last = page[page.length - 1];
        res.json(
          listTokensResponseSchema.parse({
            items: page.map(toItem),
            next_cursor:
              rows.length > query.limit && last !== undefined
                ? encodeTimeIdCursor({ at: last.createdAtExact, id: last.id })
                : null,
          }),
        );
      },
    }),

    defineRoute({
      contract: revokeTokenContract,
      handler: async (req, res) => {
        const user = req.user;
        if (user === undefined) throw new ApiError('session_invalid');
        const { id } = parseInput(idParamSchema, req.params);
        const outcome = await tokens.revoke({
          id,
          actor: user.userId,
          requestId: req.id,
        });
        if (outcome === 'not_found') throw new ApiError('token_not_found');
        if (outcome === 'used') throw new ApiError('enrollment_token_used');
        const record = await tokens.findById(id);
        if (record === null) throw new ApiError('token_not_found');
        res.json(toItem(record));
      },
    }),
  ];
}
