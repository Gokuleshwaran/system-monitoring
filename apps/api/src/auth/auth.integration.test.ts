// The dashboard authentication end to end against a real database (E7-4): a real signed token, the real
// `profiles` read as the role smd_api, the real application. Needs DATABASE_URL (see database.integration.test.ts).
import { meSchema } from '@smd/api-contracts';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPoolConfig } from '../db/config.js';
import { createDatabase } from '../db/database.js';
import type { Database } from '../db/database.js';
import { createRepositories } from '../repositories/index.js';
import { healthRoutes } from '../routes/health.js';
import { meRoutes } from '../routes/me.js';
import { startTestApp } from '../testing/test-app.js';
import type { TestApp } from '../testing/test-app.js';
import { dashboardGuards } from './guards.js';
import { createTokenVerifier, issuerFor } from './token-verifier.js';

const url = process.env['DATABASE_URL'];
if (url === undefined)
  throw new Error('DATABASE_URL is not set: see database.integration.test.ts.');

const ISSUER = issuerFor('https://abcdefgh.supabase.co');
// The seeded users of supabase/seed.sql.
const SEEDED_ADMIN = 'a0000000-0000-4000-8000-000000000001';
const SEEDED_VIEWER = 'a0000000-0000-4000-8000-000000000002';
const UNKNOWN_USER = 'a0000000-0000-4000-8000-0000000000ff';

let db: Database;
let app: TestApp;
let sign: (subject: string) => Promise<string>;

beforeAll(async () => {
  db = createDatabase(buildPoolConfig({ url, nodeEnv: 'test', poolMax: 3 }));
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256' };
  const verifier = createTokenVerifier({
    issuer: ISSUER,
    keys: { kind: 'resolver', getKey: createLocalJWKSet({ keys: [jwk] }) },
  });
  sign = (subject) =>
    new SignJWT({ role: 'authenticated' })
      .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setSubject(subject)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);
  app = await startTestApp({
    routes: [...healthRoutes({ isReady: () => db.ping() }), ...meRoutes()],
    guards: dashboardGuards({
      verifier,
      profiles: createRepositories(db).profiles,
    }),
  });
});

afterAll(async () => {
  await app.close();
  await db.close();
});

describe('GET /api/v1/me with a real database', () => {
  it('returns the seeded admin and the seeded viewer with their roles', async () => {
    const admin = await fetch(`${app.url}/api/v1/me`, {
      headers: { Authorization: `Bearer ${await sign(SEEDED_ADMIN)}` },
    });
    expect(admin.status).toBe(200);
    expect(meSchema.parse(await admin.json())).toEqual({
      user_id: SEEDED_ADMIN,
      role: 'admin',
      display_name: 'Example Admin',
    });
    const viewer = await fetch(`${app.url}/api/v1/me`, {
      headers: { Authorization: `Bearer ${await sign(SEEDED_VIEWER)}` },
    });
    expect(meSchema.parse(await viewer.json())).toMatchObject({
      role: 'viewer',
      display_name: 'Example Viewer',
    });
  });

  it('answers 403 for a valid token whose user has no profile', async () => {
    const response = await fetch(`${app.url}/api/v1/me`, {
      headers: { Authorization: `Bearer ${await sign(UNKNOWN_USER)}` },
    });
    expect(response.status).toBe(403);
  });

  it('answers 401 without a token and 503 when the database is gone', async () => {
    expect((await fetch(`${app.url}/api/v1/me`)).status).toBe(401);
    const gone = createDatabase({
      host: '127.0.0.1',
      port: 1,
      user: 'smd_api',
      password: 'x',
      database: 'postgres',
      max: 1,
      connectionTimeoutMillis: 800,
    });
    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k2', alg: 'ES256' };
    const isolated = await startTestApp({
      routes: meRoutes(),
      guards: dashboardGuards({
        verifier: createTokenVerifier({
          issuer: ISSUER,
          keys: {
            kind: 'resolver',
            getKey: createLocalJWKSet({ keys: [jwk] }),
          },
        }),
        profiles: createRepositories(gone).profiles,
      }),
    });
    try {
      const token = await new SignJWT({})
        .setProtectedHeader({ alg: 'ES256', kid: 'k2' })
        .setIssuer(ISSUER)
        .setAudience('authenticated')
        .setSubject(SEEDED_ADMIN)
        .setExpirationTime('1h')
        .sign(privateKey);
      const response = await fetch(`${isolated.url}/api/v1/me`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('5');
    } finally {
      await isolated.close();
      await gone.close();
    }
  });
});
