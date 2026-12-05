// Verifies the Supabase Auth access token of a dashboard user (E7-4, docs/api/backend-design.md 4.3). The token is
// checked offline against the project's published keys (cached, no request per call): signature, expiry, not-before,
// issuer `<SUPABASE_URL>/auth/v1` and audience `authenticated`. The allowed algorithms are fixed per key type, so a
// token cannot choose its own (no `none`, no HS256 against a public key). Only the subject (the user id) is taken
// from it: the role always comes from `profiles`.
import { createRemoteJWKSet, errors, jwtVerify } from 'jose';
import type { JWTVerifyGetKey, JWTVerifyOptions } from 'jose';

/** The token is not acceptable: expired, forged, wrong audience, malformed. No detail is kept on purpose. */
export class InvalidTokenError extends Error {
  constructor() {
    super('The access token is not valid');
    this.name = 'InvalidTokenError';
  }
}

/** The keys to check a token against could not be fetched: not the caller's fault, retryable. */
export class TokenVerifierUnavailableError extends Error {
  constructor() {
    super('The token verification keys are unavailable');
    this.name = 'TokenVerifierUnavailableError';
  }
}

export interface VerifiedToken {
  /** The Supabase user id (`sub`), a UUID. */
  readonly userId: string;
  readonly expiresAt: Date;
}

export type TokenVerifier = (token: string) => Promise<VerifiedToken>;

export type KeySource =
  /** Asymmetric keys published by the project (the default for current Supabase projects). */
  | { readonly kind: 'jwks'; readonly url: URL }
  /** The project's legacy shared secret (HS256). One more server-only secret. */
  | { readonly kind: 'secret'; readonly secret: string }
  /** Any key resolver; used by tests with generated keys. */
  | { readonly kind: 'resolver'; readonly getKey: JWTVerifyGetKey };

export interface VerifierOptions {
  /** `<SUPABASE_URL>/auth/v1` */
  readonly issuer: string;
  readonly audience?: string;
  readonly keys: KeySource;
  /** Seconds of clock difference tolerated between this server and the issuer. */
  readonly clockToleranceSeconds?: number;
}

// A real token is under 2 KB; a longer one is refused before any parsing.
const MAX_TOKEN_LENGTH = 8192;
// Any UUID shape (the seeded development users are not version 4); the nil UUID is never a user.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NIL_UUID = '00000000-0000-0000-0000-000000000000';
const JWKS_COOLDOWN_MS = 30_000;
const JWKS_CACHE_MS = 10 * 60_000;
const JWKS_TIMEOUT_MS = 5_000;

/** The Supabase Auth issuer of a project URL. */
export function issuerFor(supabaseUrl: string): string {
  return `${new URL(supabaseUrl).origin}/auth/v1`;
}

export function jwksUrlFor(supabaseUrl: string): URL {
  return new URL(`${issuerFor(supabaseUrl)}/.well-known/jwks.json`);
}

export function createTokenVerifier(options: VerifierOptions): TokenVerifier {
  const base: JWTVerifyOptions = {
    issuer: options.issuer,
    audience: options.audience ?? 'authenticated',
    clockTolerance: options.clockToleranceSeconds ?? 5,
    requiredClaims: ['sub', 'exp', 'iss', 'aud'],
  };
  let verifyWith: (token: string) => ReturnType<typeof jwtVerify>;
  const { keys } = options;
  if (keys.kind === 'secret') {
    const secret = new TextEncoder().encode(keys.secret);
    verifyWith = (token) =>
      jwtVerify(token, secret, { ...base, algorithms: ['HS256'] });
  } else {
    const getKey =
      keys.kind === 'jwks'
        ? createRemoteJWKSet(keys.url, {
            cooldownDuration: JWKS_COOLDOWN_MS,
            cacheMaxAge: JWKS_CACHE_MS,
            timeoutDuration: JWKS_TIMEOUT_MS,
          })
        : keys.getKey;
    verifyWith = (token) =>
      jwtVerify(token, getKey, {
        ...base,
        algorithms: ['ES256', 'RS256', 'EdDSA'],
      });
  }

  return async (token) => {
    if (
      token.length === 0 ||
      token.length > MAX_TOKEN_LENGTH ||
      token.split('.').length !== 3
    ) {
      throw new InvalidTokenError();
    }
    try {
      const { payload } = await verifyWith(token);
      const subject = payload.sub;
      if (
        typeof subject !== 'string' ||
        !UUID.test(subject) ||
        subject === NIL_UUID ||
        typeof payload.exp !== 'number'
      ) {
        throw new InvalidTokenError();
      }
      return {
        userId: subject.toLowerCase(),
        expiresAt: new Date(payload.exp * 1000),
      };
    } catch (error) {
      if (error instanceof InvalidTokenError) throw error;
      if (
        error instanceof errors.JWKSTimeout ||
        !(error instanceof errors.JOSEError)
      ) {
        // The keys could not be fetched (network, DNS, an unreachable Auth service): not a bad token.
        throw new TokenVerifierUnavailableError();
      }
      throw new InvalidTokenError();
    }
  };
}
