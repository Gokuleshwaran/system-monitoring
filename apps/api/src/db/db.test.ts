import { describe, expect, it } from 'vitest';
import {
  buildPoolConfig,
  DatabaseConfigError,
  isLoopbackHost,
} from './config.js';
import { createDatabase } from './database.js';
import {
  ConstraintViolationError,
  DatabaseError,
  DatabaseUnavailableError,
  PermissionDeniedError,
  QueryTimeoutError,
  toDatabaseError,
} from './errors.js';

const REMOTE =
  'postgresql://smd_api.abcdefgh:p%40ss%2Fw0rd@aws-0-eu.pooler.supabase.com:6543/postgres';
const base = { nodeEnv: 'production' as const, poolMax: 10 };

describe('pool configuration (AC: TLS always on, least privilege)', () => {
  it('uses TLS with certificate verification for a remote host, and decodes the password', () => {
    const config = buildPoolConfig({ ...base, url: REMOTE });
    expect(config).toMatchObject({
      host: 'aws-0-eu.pooler.supabase.com',
      port: 6543,
      user: 'smd_api.abcdefgh',
      password: 'p@ss/w0rd',
      database: 'postgres',
      max: 10,
      application_name: 'smd-api',
    });
    expect(config.ssl).toEqual({
      rejectUnauthorized: true,
      servername: 'aws-0-eu.pooler.supabase.com',
    });
  });

  it('adds the configured CA to the trust, never replacing verification', () => {
    const config = buildPoolConfig({
      ...base,
      url: REMOTE,
      caPem: '-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----',
    });
    expect(config.ssl).toMatchObject({
      rejectUnauthorized: true,
      ca: expect.stringContaining('BEGIN CERTIFICATE'),
    });
  });

  it.each(['require', 'verify-ca', 'verify-full'])(
    'accepts sslmode=%s for a remote host (it is verified regardless)',
    (mode) => {
      expect(
        buildPoolConfig({ ...base, url: `${REMOTE}?sslmode=${mode}` }).ssl,
      ).toMatchObject({ rejectUnauthorized: true });
    },
  );

  it.each(['disable', 'allow', 'prefer', 'no-verify'])(
    'refuses sslmode=%s for a remote host',
    (mode) => {
      expect(() =>
        buildPoolConfig({ ...base, url: `${REMOTE}?sslmode=${mode}` }),
      ).toThrow(DatabaseConfigError);
    },
  );

  it('lets only a loopback host connect without TLS, and never in production', () => {
    const local = 'postgresql://smd_api:pw@127.0.0.1:54322/postgres';
    expect(
      buildPoolConfig({ ...base, nodeEnv: 'development', url: local }).ssl,
    ).toBe(false);
    expect(
      buildPoolConfig({
        ...base,
        nodeEnv: 'test',
        url: 'postgresql://smd_api:pw@localhost/postgres',
      }).ssl,
    ).toBe(false);
    expect(
      buildPoolConfig({
        ...base,
        nodeEnv: 'development',
        url: 'postgresql://smd_api:pw@[::1]:5432/postgres',
      }).host,
    ).toBe('::1');
    expect(() =>
      buildPoolConfig({ ...base, nodeEnv: 'production', url: local }),
    ).toThrow(/loopback/);
    expect(isLoopbackHost('LOCALHOST')).toBe(true);
    expect(isLoopbackHost('10.0.0.5')).toBe(false);
    expect(isLoopbackHost('db.internal')).toBe(false);
  });

  it.each(['postgres', 'service_role', 'supabase_admin', 'authenticator', ''])(
    'refuses the database user %j: only smd_api may connect',
    (user) => {
      expect(() =>
        buildPoolConfig({
          ...base,
          url: `postgresql://${user}:pw@db.example.com:5432/postgres`,
        }),
      ).toThrow(DatabaseConfigError);
    },
  );

  it.each([
    'not a url',
    'mysql://smd_api:pw@h/db',
    'postgresql://smd_api:pw@/db',
    'https://smd_api:pw@h/db',
  ])('refuses %j', (url) => {
    expect(() => buildPoolConfig({ ...base, url })).toThrow(
      DatabaseConfigError,
    );
  });

  it('never puts the password in an error message', () => {
    for (const url of [
      'postgresql://postgres:hunter2-secret@db.example.com/postgres',
      'postgresql://smd_api:hunter2-secret@db.example.com/postgres?sslmode=disable',
      'postgresql://smd_api:hunter2-secret@127.0.0.1/postgres',
    ]) {
      try {
        buildPoolConfig({ ...base, url });
        throw new Error('expected a failure');
      } catch (error) {
        expect(String((error as Error).message)).not.toContain('hunter2');
      }
    }
  });
});

describe('typed database errors (AC: typed errors)', () => {
  const pgError = (code: string, extra: Record<string, unknown> = {}) =>
    Object.assign(
      new Error(
        'duplicate key value violates unique constraint "machines_pkey" Detail: Key (ip_address)=(10.0.0.11) already exists.',
      ),
      { code, ...extra },
    );

  it('maps a timeout, a permission failure and a constraint failure', () => {
    expect(toDatabaseError(pgError('57014'))).toBeInstanceOf(QueryTimeoutError);
    expect(toDatabaseError(pgError('42501'))).toBeInstanceOf(
      PermissionDeniedError,
    );
    const constraint = toDatabaseError(
      pgError('23505', { constraint: 'machines_pkey' }),
    );
    expect(constraint).toBeInstanceOf(ConstraintViolationError);
    expect((constraint as ConstraintViolationError).constraint).toBe(
      'machines_pkey',
    );
  });

  it.each([
    'ECONNREFUSED',
    'ECONNRESET',
    'ETIMEDOUT',
    'ENOTFOUND',
    '08006',
    '08001',
    '53300',
    '57P01',
    '57P02',
    '57P03',
  ])('treats %s as the database being unavailable', (code) => {
    expect(toDatabaseError(pgError(code))).toBeInstanceOf(
      DatabaseUnavailableError,
    );
  });

  it.each([
    'timeout exceeded when trying to connect',
    'Connection terminated unexpectedly',
    'Cannot use a pool after calling end on the pool',
  ])('recognizes the pool failure %j by its message', (message) => {
    expect(toDatabaseError(new Error(message))).toBeInstanceOf(
      DatabaseUnavailableError,
    );
  });

  it('keeps nothing of the driver message: no key, no value, no SQL', () => {
    for (const error of [
      pgError('23505', { constraint: 'machines_pkey' }),
      pgError('42501'),
      pgError('57014'),
      pgError('22P02'),
      pgError('ECONNREFUSED'),
    ]) {
      const typed = toDatabaseError(error);
      expect(typed.message).not.toMatch(
        /10\.0\.0\.11|Key \(|Detail|duplicate|machines_pkey/,
      );
      expect(typed.code).toBe((error as { code: string }).code);
    }
  });

  it('turns anything else into a plain DatabaseError and leaves typed errors alone', () => {
    expect(toDatabaseError(pgError('22P02')).constructor).toBe(DatabaseError);
    expect(toDatabaseError('weird')).toBeInstanceOf(DatabaseError);
    const typed = new QueryTimeoutError('x', '57014');
    expect(toDatabaseError(typed)).toBe(typed);
    expect(typed.name).toBe('QueryTimeoutError');
  });
});

describe('the database handle without a database', () => {
  const dead = () =>
    createDatabase({
      host: '127.0.0.1',
      port: 1,
      user: 'smd_api',
      password: 'x',
      database: 'postgres',
      max: 2,
      connectionTimeoutMillis: 1000,
    });

  it('reports not ready, never throws from ping, and types the failure of a query and a transaction', async () => {
    const db = dead();
    expect(await db.ping(1500)).toBe(false);
    await expect(db.query('select 1')).rejects.toBeInstanceOf(
      DatabaseUnavailableError,
    );
    await expect(
      db.transaction(async (tx) => tx.query('select 1')),
    ).rejects.toBeInstanceOf(DatabaseUnavailableError);
    await expect(db.maybeOne('select 1')).rejects.toBeInstanceOf(
      DatabaseUnavailableError,
    );
    await db.close();
  });

  it('closes twice without complaint and refuses queries afterwards with a typed error', async () => {
    const db = dead();
    await db.close();
    await db.close();
    await expect(db.query('select 1')).rejects.toBeInstanceOf(
      DatabaseUnavailableError,
    );
    expect(await db.ping(500)).toBe(false);
  });
});
