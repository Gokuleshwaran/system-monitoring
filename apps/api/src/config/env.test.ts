import { describe, expect, it } from 'vitest';
import { loadEnv } from './env.js';

const valid = {
  SUPABASE_URL: 'https://example.supabase.co',
  DATABASE_URL:
    'postgresql://smd_api:placeholder-password@127.0.0.1:54322/postgres',
};

function hooks() {
  const reported: string[] = [];
  return {
    reported,
    report: (m: string) => reported.push(m),
    exit: (code: number): never => {
      throw new Error(`exit:${code}`);
    },
  };
}

describe('api loadEnv', () => {
  it('applies defaults and coerces the port to a number', () => {
    const env = loadEnv(valid);
    expect(env.API_PORT).toBe(4000);
    expect(env.NODE_ENV).toBe('development');
  });

  it('exits non-zero naming a missing variable, without printing secrets', () => {
    const h = hooks();
    const { DATABASE_URL: _omit, ...rest } = valid;
    void _omit;
    expect(() => loadEnv(rest, h)).toThrowError('exit:1');
    expect(h.reported[0]).toContain('DATABASE_URL');
  });

  it('fails validation for a non-numeric port', () => {
    const h = hooks();
    expect(() => loadEnv({ ...valid, API_PORT: 'abc' }, h)).toThrowError(
      'exit:1',
    );
    expect(h.reported[0]).toContain('API_PORT');
  });

  it('does not echo the database password when other values are invalid', () => {
    const h = hooks();
    const secret = 'super-secret-database-password';
    expect(() =>
      loadEnv(
        {
          SUPABASE_URL: 'not-a-url',
          DATABASE_URL: `postgresql://smd_api:${secret}@127.0.0.1:5432/postgres`,
        },
        h,
      ),
    ).toThrowError('exit:1');
    expect(h.reported.join('\n')).not.toContain(secret);
  });

  it('parses WEB_ORIGINS into exact origins and defaults to none', () => {
    expect(loadEnv(valid).WEB_ORIGINS).toEqual([]);
    expect(
      loadEnv({
        ...valid,
        WEB_ORIGINS: 'https://dash.example.com, http://localhost:3000',
      }).WEB_ORIGINS,
    ).toEqual(['https://dash.example.com', 'http://localhost:3000']);
  });

  it.each([
    '*',
    'https://dash.example.com/',
    'https://dash.example.com/path',
    'dash.example.com',
    'null',
  ])('refuses the WEB_ORIGINS value %j', (value) => {
    const h = hooks();
    expect(() => loadEnv({ ...valid, WEB_ORIGINS: value }, h)).toThrowError(
      'exit:1',
    );
    expect(h.reported[0]).toContain('WEB_ORIGINS');
  });

  it('validates LOG_LEVEL', () => {
    expect(loadEnv({ ...valid, LOG_LEVEL: 'debug' }).LOG_LEVEL).toBe('debug');
    const h = hooks();
    expect(() => loadEnv({ ...valid, LOG_LEVEL: 'loud' }, h)).toThrowError(
      'exit:1',
    );
  });

  it('accepts the optional legacy JWT secret and refuses a short one without echoing it', () => {
    const secret = 'a-legacy-jwt-secret-that-is-long-enough-123';
    expect(loadEnv(valid).SUPABASE_JWT_SECRET).toBeUndefined();
    expect(
      loadEnv({ ...valid, SUPABASE_JWT_SECRET: secret }).SUPABASE_JWT_SECRET,
    ).toBe(secret);
    const h = hooks();
    expect(() =>
      loadEnv({ ...valid, SUPABASE_JWT_SECRET: 'too-short-secret' }, h),
    ).toThrowError('exit:1');
    expect(h.reported[0]).toContain('SUPABASE_JWT_SECRET');
    expect(h.reported.join('\n')).not.toContain('too-short-secret');
  });

  it('validates the database settings', () => {
    expect(loadEnv(valid).DATABASE_POOL_MAX).toBe(10);
    const h = hooks();
    expect(() =>
      loadEnv({ ...valid, DATABASE_POOL_MAX: '99' }, h),
    ).toThrowError('exit:1');
    expect(h.reported[0]).toContain('DATABASE_POOL_MAX');
  });

  it('requires HTTPS by default in production only, and cannot switch it off there', () => {
    const production = {
      ...valid,
      NODE_ENV: 'production',
      DATABASE_URL:
        'postgresql://smd_api:a-long-random-password@db.example.com:6543/postgres',
    };
    expect(loadEnv(valid).REQUIRE_HTTPS).toBe(false);
    expect(loadEnv(production).REQUIRE_HTTPS).toBe(true);
    expect(loadEnv({ ...valid, REQUIRE_HTTPS: 'true' }).REQUIRE_HTTPS).toBe(
      true,
    );
    expect(loadEnv({ ...valid, REQUIRE_HTTPS: 'false' }).REQUIRE_HTTPS).toBe(
      false,
    );
    const h = hooks();
    expect(() =>
      loadEnv({ ...production, REQUIRE_HTTPS: 'false' }, h),
    ).toThrowError('exit:1');
    expect(h.reported[0]).toContain('REQUIRE_HTTPS');
  });

  it('refuses the development database password in production without printing it', () => {
    const h = hooks();
    expect(() =>
      loadEnv(
        {
          ...valid,
          NODE_ENV: 'production',
          DATABASE_URL:
            'postgresql://smd_api:smd_api_dev_only@db.example.com:6543/postgres',
        },
        h,
      ),
    ).toThrowError('exit:1');
    expect(h.reported[0]).toContain('DATABASE_URL');
    expect(h.reported.join('\n')).not.toContain('smd_api_dev_only');
  });

  it('trusts no proxy by default and accepts only addresses and networks of /16 or smaller', () => {
    expect(loadEnv(valid).TRUSTED_PROXIES).toEqual([]);
    expect(
      loadEnv({ ...valid, TRUSTED_PROXIES: '127.0.0.1, 10.1.0.0/16' })
        .TRUSTED_PROXIES,
    ).toEqual(['127.0.0.1/32', '10.1.0.0/16']);
    for (const bad of [
      '*',
      'true',
      '10.0.0.0/8',
      '0.0.0.0/0',
      'loopback',
      'proxy.example.com',
    ]) {
      const h = hooks();
      expect(
        () => loadEnv({ ...valid, TRUSTED_PROXIES: bad }, h),
        bad,
      ).toThrowError('exit:1');
      expect(h.reported[0]).toContain('TRUSTED_PROXIES');
    }
  });
});
