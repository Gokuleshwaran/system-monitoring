import {
  defineEndpoint,
  meSchema,
  problemDetailsSchema,
} from '@smd/api-contracts';
import {
  SignJWT,
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  errors,
} from 'jose';
import type { JWK, JWTPayload } from 'jose';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineRoute } from '../http/routes.js';
import type { ProfileRecord } from '../repositories/profiles.js';
import { meRoutes } from '../routes/me.js';
import { startTestApp } from '../testing/test-app.js';
import type { TestApp } from '../testing/test-app.js';
import { dashboardGuards } from './guards.js';
import {
  InvalidTokenError,
  TokenVerifierUnavailableError,
  createTokenVerifier,
  issuerFor,
  jwksUrlFor,
} from './token-verifier.js';
import type { TokenVerifier } from './token-verifier.js';

const SUPABASE_URL = 'https://abcdefgh.supabase.co';
const ISSUER = issuerFor(SUPABASE_URL);
const ADMIN_ID = 'a0000000-0000-4000-8000-000000000001';
const VIEWER_ID = 'a0000000-0000-4000-8000-000000000002';
const DISABLED_ID = 'a0000000-0000-4000-8000-000000000003';
const NO_PROFILE_ID = 'a0000000-0000-4000-8000-000000000004';
const SECRET = 'a-legacy-jwt-secret-that-is-long-enough-123';
const AGENT_CREDENTIAL = `smdc_${'Qz8-_x7Y'.repeat(6).slice(0, 43)}`;

let privateKey: CryptoKey;
let otherPrivateKey: CryptoKey;
let publicJwk: JWK;
let getKey: ReturnType<typeof createLocalJWKSet>;

beforeAll(async () => {
  const pair = await generateKeyPair('ES256');
  const other = await generateKeyPair('ES256');
  privateKey = pair.privateKey;
  otherPrivateKey = other.privateKey;
  publicJwk = {
    ...(await exportJWK(pair.publicKey)),
    kid: 'k1',
    alg: 'ES256',
    use: 'sig',
  };
  getKey = createLocalJWKSet({ keys: [publicJwk] });
});

interface TokenOptions {
  readonly key?: CryptoKey | Uint8Array;
  readonly alg?: string;
  readonly kid?: string | null;
  readonly claims?: JWTPayload;
  readonly issuer?: string | null;
  readonly audience?: string | null;
  readonly subject?: string | null;
  readonly expiresInSeconds?: number | null;
  readonly notBeforeInSeconds?: number;
}

async function token(options: TokenOptions = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const jwt = new SignJWT({
    role: 'authenticated',
    ...options.claims,
  }).setProtectedHeader({
    alg: options.alg ?? 'ES256',
    ...(options.kid === null ? {} : { kid: options.kid ?? 'k1' }),
  });
  jwt.setIssuedAt(now);
  if (options.issuer !== null) jwt.setIssuer(options.issuer ?? ISSUER);
  if (options.audience !== null)
    jwt.setAudience(options.audience ?? 'authenticated');
  if (options.subject !== null) jwt.setSubject(options.subject ?? ADMIN_ID);
  if (options.expiresInSeconds !== null)
    jwt.setExpirationTime(now + (options.expiresInSeconds ?? 3600));
  if (options.notBeforeInSeconds !== undefined)
    jwt.setNotBefore(now + options.notBeforeInSeconds);
  return jwt.sign(options.key ?? privateKey);
}

const verifier = (): TokenVerifier =>
  createTokenVerifier({ issuer: ISSUER, keys: { kind: 'resolver', getKey } });
const b64 = (value: unknown): string =>
  Buffer.from(JSON.stringify(value)).toString('base64url');

describe('verifying a token (AC: signature, expiry, audience)', () => {
  it('accepts a valid token and returns the user id and the expiry', async () => {
    const verified = await verifier()(
      await token({ subject: ADMIN_ID.toUpperCase() }),
    );
    expect(verified.userId).toBe(ADMIN_ID);
    expect(verified.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('tolerates a few seconds of clock difference, not a minute', async () => {
    await expect(
      verifier()(await token({ expiresInSeconds: -3 })),
    ).resolves.toBeDefined();
    await expect(
      verifier()(await token({ expiresInSeconds: -60 })),
    ).rejects.toBeInstanceOf(InvalidTokenError);
    await expect(
      verifier()(await token({ notBeforeInSeconds: 60 })),
    ).rejects.toBeInstanceOf(InvalidTokenError);
  });

  it.each([
    ['another issuer', { issuer: 'https://evil.supabase.co/auth/v1' }],
    ['no issuer', { issuer: null }],
    ['another audience', { audience: 'service_role' }],
    ['no audience', { audience: null }],
    ['no subject', { subject: null }],
    ['a subject that is not a UUID', { subject: 'admin' }],
    ['a nil UUID', { subject: '00000000-0000-0000-0000-000000000000' }],
    ['no expiry', { expiresInSeconds: null }],
  ] satisfies Array<[string, TokenOptions]>)(
    'rejects a token with %s',
    async (_name, options) => {
      await expect(verifier()(await token(options))).rejects.toBeInstanceOf(
        InvalidTokenError,
      );
    },
  );

  it('rejects a token signed by another key, even with the right key id', async () => {
    await expect(
      verifier()(await token({ key: otherPrivateKey })),
    ).rejects.toBeInstanceOf(InvalidTokenError);
  });

  it('rejects an unknown key id', async () => {
    await expect(
      verifier()(await token({ kid: 'rotated-away' })),
    ).rejects.toBeInstanceOf(InvalidTokenError);
  });

  it('rejects a tampered payload', async () => {
    const [header, , signature] = (await token()).split('.');
    const forged = `${header}.${b64({ sub: VIEWER_ID, iss: ISSUER, aud: 'authenticated', exp: Math.floor(Date.now() / 1000) + 3600 })}.${signature}`;
    await expect(verifier()(forged)).rejects.toBeInstanceOf(InvalidTokenError);
  });

  it('rejects an unsigned token (alg none), however it is written', async () => {
    const payload = b64({
      sub: ADMIN_ID,
      iss: ISSUER,
      aud: 'authenticated',
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    for (const alg of ['none', 'None', 'NONE']) {
      await expect(
        verifier()(`${b64({ alg, typ: 'JWT' })}.${payload}.`),
      ).rejects.toBeInstanceOf(InvalidTokenError);
    }
  });

  it('rejects an HS256 token signed with the public key as the secret (algorithm confusion)', async () => {
    const forged = await token({
      alg: 'HS256',
      key: new TextEncoder().encode(JSON.stringify(publicJwk)),
    });
    await expect(verifier()(forged)).rejects.toBeInstanceOf(InvalidTokenError);
    const pem = await token({
      alg: 'HS256',
      key: new TextEncoder().encode(String(publicJwk.x)),
    });
    await expect(verifier()(pem)).rejects.toBeInstanceOf(InvalidTokenError);
  });

  it.each([
    '',
    'x',
    'a.b',
    'a.b.c.d',
    'not a token at all',
    `${'a'.repeat(9000)}.b.c`,
    AGENT_CREDENTIAL,
    `Bearer ${AGENT_CREDENTIAL}`,
  ])('rejects the malformed or foreign value %j', async (value) => {
    await expect(verifier()(value)).rejects.toBeInstanceOf(InvalidTokenError);
  });

  it('never puts the token in the error', async () => {
    const bad = await token({ audience: 'service_role' });
    try {
      await verifier()(bad);
      throw new Error('expected a failure');
    } catch (error) {
      expect(String((error as Error).message)).not.toContain(bad.slice(0, 20));
      expect(error).toBeInstanceOf(InvalidTokenError);
    }
  });
});

describe('the legacy shared-secret mode', () => {
  const secretVerifier = () =>
    createTokenVerifier({
      issuer: ISSUER,
      keys: { kind: 'secret', secret: SECRET },
    });
  const key = new TextEncoder().encode(SECRET);

  it('accepts HS256 with the right secret and refuses a wrong secret, another algorithm and an asymmetric token', async () => {
    await expect(
      secretVerifier()(await token({ alg: 'HS256', kid: null, key })),
    ).resolves.toMatchObject({ userId: ADMIN_ID });
    await expect(
      secretVerifier()(
        await token({
          alg: 'HS256',
          kid: null,
          key: new TextEncoder().encode(`${SECRET}-other`),
        }),
      ),
    ).rejects.toBeInstanceOf(InvalidTokenError);
    await expect(
      secretVerifier()(await token({ alg: 'HS512', kid: null, key })),
    ).rejects.toBeInstanceOf(InvalidTokenError);
    await expect(secretVerifier()(await token())).rejects.toBeInstanceOf(
      InvalidTokenError,
    );
  });

  it('is not used when the project publishes keys: an HS256 token fails against them', async () => {
    await expect(
      verifier()(await token({ alg: 'HS256', kid: null, key })),
    ).rejects.toBeInstanceOf(InvalidTokenError);
  });
});

describe('when the keys cannot be fetched', () => {
  const failing = (error: Error) =>
    createTokenVerifier({
      issuer: ISSUER,
      keys: {
        kind: 'resolver',
        getKey: async () => {
          throw error;
        },
      },
    });

  it('reports the verifier as unavailable, not the token as invalid', async () => {
    const valid = await token();
    await expect(
      failing(new TypeError('fetch failed'))(valid),
    ).rejects.toBeInstanceOf(TokenVerifierUnavailableError);
    await expect(
      failing(new errors.JWKSTimeout())(valid),
    ).rejects.toBeInstanceOf(TokenVerifierUnavailableError);
  });

  it('builds the project URLs from the Supabase URL', () => {
    expect(ISSUER).toBe('https://abcdefgh.supabase.co/auth/v1');
    expect(jwksUrlFor(`${SUPABASE_URL}/`).href).toBe(
      'https://abcdefgh.supabase.co/auth/v1/.well-known/jwks.json',
    );
  });
});

// ------------------------------------------------------------------------------------------------------------

const profiles = new Map<string, ProfileRecord>([
  [
    ADMIN_ID,
    {
      userId: ADMIN_ID,
      role: 'admin',
      displayName: 'Ada Admin',
      disabled: false,
    },
  ],
  [
    VIEWER_ID,
    { userId: VIEWER_ID, role: 'viewer', displayName: null, disabled: false },
  ],
  [
    DISABLED_ID,
    { userId: DISABLED_ID, role: 'admin', displayName: 'Gone', disabled: true },
  ],
]);
let loads: string[] = [];

const route = (path: string, roles: readonly ('viewer' | 'admin')[]) =>
  defineRoute({
    contract: defineEndpoint({
      id: `T${path}`,
      method: 'GET',
      path,
      auth: 'session',
      roles,
      response: z.unknown(),
    }),
    handler: (req, res) => void res.json({ ok: true, role: req.user?.role }),
  });

let test: TestApp | undefined;
afterEach(async () => {
  await test?.close();
  test = undefined;
});

async function start(
  extra: { verifier?: TokenVerifier } = {},
): Promise<TestApp> {
  loads = [];
  test = await startTestApp({
    routes: [
      route('/api/v1/_t/viewer', ['viewer', 'admin']),
      route('/api/v1/_t/admin', ['admin']),
      ...meRoutes(),
    ],
    guards: dashboardGuards({
      verifier: extra.verifier ?? verifier(),
      profiles: {
        findByUserId: async (id) => {
          loads.push(id);
          return profiles.get(id) ?? null;
        },
      },
    }),
    webOrigins: ['https://dash.example.com'],
  });
  return test;
}

const call = (
  app: TestApp,
  path: string,
  bearer?: string,
  headers: Record<string, string> = {},
) =>
  fetch(`${app.url}${path}`, {
    headers: {
      ...(bearer === undefined ? {} : { Authorization: bearer }),
      ...headers,
    },
  });
const code = async (response: Response) =>
  problemDetailsSchema.parse(await response.json()).code;

describe('the dashboard guards (AC: role guards, deny by default)', () => {
  it('lets viewers and admins read a viewer route and only admins an admin route', async () => {
    const app = await start();
    const admin = `Bearer ${await token({ subject: ADMIN_ID })}`;
    const viewer = `Bearer ${await token({ subject: VIEWER_ID })}`;
    expect((await call(app, '/api/v1/_t/viewer', admin)).status).toBe(200);
    expect((await call(app, '/api/v1/_t/viewer', viewer)).status).toBe(200);
    expect((await call(app, '/api/v1/_t/admin', admin)).status).toBe(200);
    const denied = await call(app, '/api/v1/_t/admin', viewer);
    expect(denied.status).toBe(403);
    expect(await code(denied)).toBe('forbidden');
  });

  it('refuses a missing, malformed or non-bearer Authorization header with 401 session_invalid and a challenge', async () => {
    const app = await start();
    const good = await token();
    for (const header of [
      undefined,
      '',
      'Bearer',
      'Bearer  ',
      `Basic ${good}`,
      `Token ${good}`,
      `Bearer ${good} extra`,
      good,
    ]) {
      const response = await call(app, '/api/v1/_t/viewer', header);
      expect(response.status, String(header)).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe(
        'Bearer realm="smd-api"',
      );
      expect(await code(response)).toBe('session_invalid');
    }
  });

  it('refuses an expired, forged or foreign token with the same 401 and says nothing about why', async () => {
    const app = await start();
    const bodies = new Set<string>();
    for (const bad of [
      await token({ expiresInSeconds: -3600 }),
      await token({ key: otherPrivateKey }),
      await token({ audience: 'other' }),
      'a.b.c',
    ]) {
      const response = await call(app, '/api/v1/_t/viewer', `Bearer ${bad}`);
      expect(response.status).toBe(401);
      const body = JSON.parse(await response.text()) as Record<string, unknown>;
      bodies.add(JSON.stringify({ ...body, request_id: 'x' }));
    }
    expect(bodies.size).toBe(1);
  });

  it('never accepts an agent credential on a dashboard route', async () => {
    const app = await start();
    const response = await call(
      app,
      '/api/v1/_t/viewer',
      `Bearer ${AGENT_CREDENTIAL}`,
      { 'X-Agent-Id': 'b0000000-0000-4000-8000-000000000001' },
    );
    expect(response.status).toBe(401);
    expect(loads).toEqual([]);
  });

  it('answers 403 for a valid token without a profile and for a disabled profile, even though the token is valid', async () => {
    const app = await start();
    for (const subject of [NO_PROFILE_ID, DISABLED_ID]) {
      const response = await call(
        app,
        '/api/v1/_t/viewer',
        `Bearer ${await token({ subject })}`,
      );
      expect(response.status).toBe(403);
      expect(await code(response)).toBe('forbidden');
    }
  });

  it('reads the profile on every request, so a role change or a disabled user counts at once', async () => {
    const app = await start();
    const bearer = `Bearer ${await token({ subject: VIEWER_ID })}`;
    await call(app, '/api/v1/_t/viewer', bearer);
    await call(app, '/api/v1/_t/viewer', bearer);
    await call(app, '/api/v1/_t/viewer', bearer);
    expect(loads).toEqual([VIEWER_ID, VIEWER_ID, VIEWER_ID]);
    profiles.set(VIEWER_ID, {
      userId: VIEWER_ID,
      role: 'viewer',
      displayName: null,
      disabled: true,
    });
    try {
      expect((await call(app, '/api/v1/_t/viewer', bearer)).status).toBe(403);
    } finally {
      profiles.set(VIEWER_ID, {
        userId: VIEWER_ID,
        role: 'viewer',
        displayName: null,
        disabled: false,
      });
    }
  });

  it('answers 503 (retryable), not 401, when the verification keys cannot be fetched', async () => {
    const app = await start({
      verifier: async () => {
        throw new TokenVerifierUnavailableError();
      },
    });
    const response = await call(
      app,
      '/api/v1/_t/viewer',
      `Bearer ${await token()}`,
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
    expect(await code(response)).toBe('storage_unavailable');
  });

  it('keeps CORS headers on a 401 so the browser can read the error', async () => {
    const app = await start();
    const response = await call(app, '/api/v1/_t/viewer', undefined, {
      Origin: 'https://dash.example.com',
    });
    expect(response.status).toBe(401);
    expect(response.headers.get('access-control-allow-origin')).toBe(
      'https://dash.example.com',
    );
  });

  it('never logs a token, a header or the Bearer word', async () => {
    const app = await start();
    const good = await token();
    await call(app, '/api/v1/_t/viewer', `Bearer ${good}`);
    await call(
      app,
      '/api/v1/_t/viewer',
      `Bearer ${await token({ audience: 'x' })}`,
    );
    const text = JSON.stringify(app.lines);
    expect(text).not.toContain(good.slice(0, 30));
    expect(text).not.toContain('Bearer');
    expect(text).not.toContain('authorization');
  });
});

describe('D13 GET /api/v1/me', () => {
  it('returns the caller as the contract says', async () => {
    const app = await start();
    const admin = await call(
      app,
      '/api/v1/me',
      `Bearer ${await token({ subject: ADMIN_ID })}`,
    );
    expect(meSchema.parse(await admin.json())).toEqual({
      user_id: ADMIN_ID,
      role: 'admin',
      display_name: 'Ada Admin',
    });
    const viewer = await call(
      app,
      '/api/v1/me',
      `Bearer ${await token({ subject: VIEWER_ID })}`,
    );
    expect(meSchema.parse(await viewer.json())).toEqual({
      user_id: VIEWER_ID,
      role: 'viewer',
      display_name: null,
    });
  });

  it('is not reachable without a session', async () => {
    const app = await start();
    expect((await call(app, '/api/v1/me')).status).toBe(401);
  });
});
