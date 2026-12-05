// M1 to M3 end to end against a real database (E6-2): real signed dashboard tokens, the real functions as the
// role smd_api, the real application. Needs DATABASE_URL (see database.integration.test.ts).
import {
  enrollmentTokenItemSchema,
  issueTokenResponseSchema,
  listTokensResponseSchema,
} from '@smd/api-contracts';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dashboardGuards } from '../auth/guards.js';
import { createTokenVerifier, issuerFor } from '../auth/token-verifier.js';
import { buildPoolConfig } from '../db/config.js';
import { createDatabase } from '../db/database.js';
import type { Database } from '../db/database.js';
import { createRepositories } from '../repositories/index.js';
import { sha256Hex } from '../security/secrets.js';
import { startTestApp } from '../testing/test-app.js';
import type { TestApp } from '../testing/test-app.js';
import { enrollmentTokenRoutes } from './enrollment-tokens.js';

const url = process.env['DATABASE_URL'];
if (url === undefined)
  throw new Error('DATABASE_URL is not set: see database.integration.test.ts.');

const ISSUER = issuerFor('https://abcdefgh.supabase.co');
const SEEDED_ADMIN = 'a0000000-0000-4000-8000-000000000001';
const SEEDED_VIEWER = 'a0000000-0000-4000-8000-000000000002';
const SEEDED_USED_TOKEN = 'c0000000-0000-4000-8000-000000000002';
const RUN = randomUUID().slice(0, 8);

let db: Database;
// The table owner, only to look at what smd_api itself may not read (the stored hash, the audit log of other tests).
let owner: pg.Pool;
let app: TestApp;
let sign: (subject: string) => Promise<string>;

async function call(
  method: string,
  path: string,
  who: string | null,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  const all: Record<string, string> = {};
  if (who !== null) all['Authorization'] = `Bearer ${await sign(who)}`;
  if (body !== undefined) all['Content-Type'] = 'application/json';
  Object.assign(all, headers);
  return fetch(`${app.url}${path}`, {
    method,
    headers: all,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const issue = (who: string | null, body: unknown) =>
  call('POST', '/api/v1/admin/enrollment-tokens', who, body);

beforeAll(async () => {
  db = createDatabase(buildPoolConfig({ url, nodeEnv: 'test', poolMax: 3 }));
  owner = new pg.Pool({
    connectionString:
      process.env['DATABASE_OWNER_URL'] ??
      'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
    max: 2,
  });
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256' };
  sign = (subject) =>
    new SignJWT({ role: 'authenticated' })
      .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setSubject(subject)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);
  const repositories = createRepositories(db);
  app = await startTestApp({
    routes: enrollmentTokenRoutes({ tokens: repositories.enrollmentTokens }),
    guards: dashboardGuards({
      verifier: createTokenVerifier({
        issuer: ISSUER,
        keys: { kind: 'resolver', getKey: createLocalJWKSet({ keys: [jwk] }) },
      }),
      profiles: repositories.profiles,
    }),
  });
});

afterAll(async () => {
  await app.close();
  await db.close();
  await owner.end();
});

describe('M1 issue a token', () => {
  it('returns the token once and stores only its SHA-256, bound to the network', async () => {
    const response = await issue(SEEDED_ADMIN, {
      bound_cidr: '10.77.0.0/16',
      label: `lab ${RUN}`,
      expires_in_hours: 2,
    });
    expect(response.status).toBe(201);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const issued = issueTokenResponseSchema.parse(await response.json());
    expect(issued.token).toMatch(/^smdt_[A-Za-z0-9_-]{43}$/);
    expect(issued.bound_cidr).toBe('10.77.0.0/16');

    const {
      rows: [row],
    } = await owner.query<{
      token_hash: string;
      bound_cidr: string;
      hours: number;
    }>(
      `select token_hash, bound_cidr::text, extract(epoch from (expires_at - created_at)) / 3600 as hours
         from app.enrollment_tokens where id = $1::uuid`,
      [issued.id],
    );
    expect(row?.token_hash).toBe(sha256Hex(issued.token));
    expect(row?.token_hash).not.toContain(issued.token);
    expect(row?.bound_cidr).toBe('10.77.0.0/16');
    expect(Number(row?.hours)).toBe(2);

    // Nothing stores the plain token: not the table, not the audit log, not a log line.
    const {
      rows: [leak],
    } = await owner.query<{ n: string }>(
      `select (select count(*) from app.enrollment_tokens where token_hash = $1 or label = $1)
            + (select count(*) from app.audit_log where details::text like '%' || $1 || '%') as n`,
      [issued.token],
    );
    expect(Number(leak?.n)).toBe(0);
    expect(JSON.stringify(app.lines)).not.toContain(issued.token);
  });

  it('audits the issue with the acting admin, the request id and no label', async () => {
    const response = await issue(SEEDED_ADMIN, {
      bound_cidr: '10.78.0.0/24',
      label: `secret-ish label ${RUN}`,
    });
    const requestId = response.headers.get('x-request-id');
    const issued = issueTokenResponseSchema.parse(await response.json());
    const { rows } = await owner.query<{
      actor_user_id: string;
      details: Record<string, unknown>;
    }>(
      `select actor_user_id, details from app.audit_log
        where action = 'enrollment_token.issued' and request_id = $1`,
      [requestId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.actor_user_id).toBe(SEEDED_ADMIN);
    expect(rows[0]?.details).toMatchObject({
      id: issued.id,
      bound_cidr: '10.78.0.0/24',
      expires_in_hours: 24,
    });
    expect(JSON.stringify(rows[0]?.details)).not.toContain(RUN);
  });

  it('is for admins only: 403 for a viewer, 401 without a session', async () => {
    const body = { bound_cidr: '10.79.0.0/24' };
    expect((await issue(SEEDED_VIEWER, body)).status).toBe(403);
    expect((await issue(null, body)).status).toBe(401);
  });

  it('refuses a missing, wide, malformed or IPv6 network and unknown fields with 400', async () => {
    for (const body of [
      {},
      { bound_cidr: '0.0.0.0/0' },
      { bound_cidr: '10.0.0.0/7' },
      { bound_cidr: '10.0.0.9/24' },
      { bound_cidr: '2001:db8::/32' },
      { bound_cidr: '10.0.0.0/24', expires_in_hours: 0 },
      { bound_cidr: '10.0.0.0/24', expires_in_hours: 169 },
      { bound_cidr: '10.0.0.0/24', extra: true },
    ]) {
      const response = await issue(SEEDED_ADMIN, body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(response.headers.get('content-type')).toContain(
        'application/problem+json',
      );
    }
  });

  it('refuses a body that is not JSON with 415 and 400', async () => {
    const wrongType = await call(
      'POST',
      '/api/v1/admin/enrollment-tokens',
      SEEDED_ADMIN,
      undefined,
      { 'Content-Type': 'text/plain' },
    );
    expect(wrongType.status).toBe(415);
    const empty = await fetch(`${app.url}/api/v1/admin/enrollment-tokens`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${await sign(SEEDED_ADMIN)}`,
        'Content-Type': 'application/json',
      },
    });
    expect(empty.status).toBe(400);
  });
});

describe('M2 list tokens', () => {
  it('lists newest first, pages with a cursor, never shows a token or hash', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const response = await issue(SEEDED_ADMIN, {
        bound_cidr: '10.80.0.0/24',
        label: `page ${RUN} ${i}`,
      });
      ids.push(issueTokenResponseSchema.parse(await response.json()).id);
    }
    const first = await call(
      'GET',
      '/api/v1/admin/enrollment-tokens?limit=2',
      SEEDED_ADMIN,
    );
    expect(first.status).toBe(200);
    const page1 = listTokensResponseSchema.parse(await first.json());
    expect(page1.items).toHaveLength(2);
    expect(page1.items.map((item) => item.id)).toEqual([ids[2], ids[1]]);
    expect(page1.next_cursor).not.toBeNull();
    expect(JSON.stringify(page1)).not.toMatch(/smdt_|token_hash/);

    const second = await call(
      'GET',
      `/api/v1/admin/enrollment-tokens?limit=2&cursor=${page1.next_cursor}`,
      SEEDED_ADMIN,
    );
    const page2 = listTokensResponseSchema.parse(await second.json());
    expect(page2.items[0]?.id).toBe(ids[0]);
    expect(page2.items.map((item) => item.id)).not.toContain(ids[2]);
    expect(page2.items.map((item) => item.id)).not.toContain(ids[1]);
  });

  it('filters by status and shows the seeded used and expired tokens', async () => {
    // Other tests leave many used tokens behind, so walk the pages until the seeded one turns up.
    const used = {
      items: [] as Array<ReturnType<typeof enrollmentTokenItemSchema.parse>>,
    };
    let cursor: string | null = null;
    for (let pageNumber = 0; pageNumber < 200; pageNumber += 1) {
      const page = listTokensResponseSchema.parse(
        await (
          await call(
            'GET',
            `/api/v1/admin/enrollment-tokens?status=used&limit=100${cursor === null ? '' : `&cursor=${cursor}`}`,
            SEEDED_ADMIN,
          )
        ).json(),
      );
      used.items.push(...page.items);
      cursor = page.next_cursor;
      if (
        cursor === null ||
        page.items.some((item) => item.id === SEEDED_USED_TOKEN)
      )
        break;
    }
    const seeded = used.items.find((item) => item.id === SEEDED_USED_TOKEN);
    expect(seeded).toMatchObject({
      status: 'used',
      label: 'already used',
      bound_cidr: '10.0.0.0/24',
      created_by: { display_name: 'Example Admin' },
    });
    expect(used.items.every((item) => item.status === 'used')).toBe(true);
    const expired = listTokensResponseSchema.parse(
      await (
        await call(
          'GET',
          '/api/v1/admin/enrollment-tokens?status=expired&limit=100',
          SEEDED_ADMIN,
        )
      ).json(),
    );
    expect(expired.items.every((item) => item.status === 'expired')).toBe(true);
  });

  it('answers 400 for a bad cursor, limit or status, 403 for a viewer', async () => {
    for (const query of [
      'cursor=not-a-cursor',
      `cursor=${Buffer.from('[1,2]').toString('base64url')}`,
      'limit=0',
      'limit=1000',
      'status=revoked',
    ]) {
      const response = await call(
        'GET',
        `/api/v1/admin/enrollment-tokens?${query}`,
        SEEDED_ADMIN,
      );
      expect(response.status, query).toBe(400);
    }
    expect(
      (await call('GET', '/api/v1/admin/enrollment-tokens', SEEDED_VIEWER))
        .status,
    ).toBe(403);
  });
});

describe('M3 revoke a token', () => {
  const revoke = (who: string | null, id: string) =>
    call('POST', `/api/v1/admin/enrollment-tokens/${id}/revoke`, who);

  it('expires an unused token now, audits it, and is safe to repeat', async () => {
    const issued = issueTokenResponseSchema.parse(
      await (await issue(SEEDED_ADMIN, { bound_cidr: '10.81.0.0/24' })).json(),
    );
    // A token issued a moment ago has an expiry in the future; revoking moves it to now.
    await db.query('select pg_sleep(0.05)');
    const first = await revoke(SEEDED_ADMIN, issued.id);
    expect(first.status).toBe(200);
    const item = enrollmentTokenItemSchema.parse(await first.json());
    expect(item.status).toBe('expired');
    // The database clock and this process's clock can differ by a little (a container), so allow a margin.
    expect(new Date(item.expires_at).getTime()).toBeLessThanOrEqual(
      Date.now() + 5_000,
    );
    const second = await revoke(SEEDED_ADMIN, issued.id);
    expect(second.status).toBe(200);
    const audits = await owner.query(
      `select 1 from app.audit_log where action = 'enrollment_token.revoked' and details ->> 'id' = $1`,
      [issued.id],
    );
    expect(audits.rows).toHaveLength(1);
  });

  it('answers 404 for an unknown token, 409 for a used one, 400 for a bad id', async () => {
    expect((await revoke(SEEDED_ADMIN, randomUUID())).status).toBe(404);
    expect((await revoke(SEEDED_ADMIN, SEEDED_USED_TOKEN)).status).toBe(409);
    expect((await revoke(SEEDED_ADMIN, 'not-a-uuid')).status).toBe(400);
  });

  it('is for admins only', async () => {
    expect((await revoke(SEEDED_VIEWER, SEEDED_USED_TOKEN)).status).toBe(403);
    expect((await revoke(null, SEEDED_USED_TOKEN)).status).toBe(401);
  });
});
