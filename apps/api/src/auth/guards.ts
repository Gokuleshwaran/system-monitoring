// The dashboard guards (E7-4): `viewer` lets viewers and admins in, `admin` only admins. Order: token (401
// `session_invalid`), then the profile (403 `forbidden` when there is none, when it is disabled, or when the role is
// too low). The profile is read on EVERY request, so a disabled user loses access at once although the token stays
// valid until it expires. No agent credential is ever accepted here (it is not a token), and no token is ever
// accepted on an agent route (they use different guards).
import type { UserRole } from '@smd/shared-types';
import type { RequestHandler } from 'express';
import { ApiError } from '../http/errors.js';
import type { Guards } from '../http/routes.js';
import type { ProfileRecord } from '../repositories/profiles.js';
import type { SecurityAudit } from '../security/security-audit.js';
import {
  InvalidTokenError,
  TokenVerifierUnavailableError,
} from './token-verifier.js';
import type { TokenVerifier } from './token-verifier.js';

export interface SessionUser {
  readonly userId: string;
  readonly role: UserRole;
  readonly displayName: string | null;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Set by the dashboard guards on every request they let through. */
      user?: SessionUser;
    }
  }
}

export interface ProfileSource {
  findByUserId(userId: string): Promise<ProfileRecord | null>;
}

export interface DashboardGuardDeps {
  readonly verifier: TokenVerifier;
  readonly profiles: ProfileSource;
  /** Role denials are recorded (aggregated) when given. */
  readonly audit?: SecurityAudit;
}

const BEARER = /^Bearer ([^\s]+)$/i;
const CHALLENGE = 'Bearer realm="smd-api"';

function sessionInvalid(): ApiError {
  // The challenge tells a client how to authenticate; it says nothing about why the token was refused.
  return new ApiError('session_invalid', {
    headers: { 'WWW-Authenticate': CHALLENGE },
  });
}

function guard(
  deps: DashboardGuardDeps,
  allowed: readonly UserRole[],
): RequestHandler {
  return async (req, _res, next) => {
    try {
      const header = req.header('authorization');
      const match = header === undefined ? null : BEARER.exec(header);
      if (match === null) throw sessionInvalid();
      let userId: string;
      try {
        ({ userId } = await deps.verifier(match[1] as string));
      } catch (error) {
        if (error instanceof InvalidTokenError) throw sessionInvalid();
        if (error instanceof TokenVerifierUnavailableError) {
          throw new ApiError('storage_unavailable', { retryAfterSeconds: 5 });
        }
        throw error;
      }
      const profile = await deps.profiles.findByUserId(userId);
      if (
        profile === null ||
        profile.disabled ||
        !allowed.includes(profile.role)
      ) {
        deps.audit?.note('authz.denied', {
          userId,
          sourceIp: req.ip,
          requestId: req.id,
        });
        throw new ApiError('forbidden');
      }
      req.user = {
        userId: profile.userId,
        role: profile.role,
        displayName: profile.displayName,
      };
      next();
    } catch (error) {
      next(error);
    }
  };
}

export function dashboardGuards(
  deps: DashboardGuardDeps,
): Pick<Guards, 'viewer' | 'admin'> {
  return {
    viewer: guard(deps, ['viewer', 'admin']),
    admin: guard(deps, ['admin']),
  };
}
