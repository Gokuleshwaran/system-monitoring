import { describe, expect, it } from 'vitest';
import { loadEnv } from './env.js';

const valid = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'placeholder-service-role-key',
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
    const { SUPABASE_SERVICE_ROLE_KEY: _omit, ...rest } = valid;
    void _omit;
    expect(() => loadEnv(rest, h)).toThrowError('exit:1');
    expect(h.reported[0]).toContain('SUPABASE_SERVICE_ROLE_KEY');
  });

  it('fails validation for a non-numeric port', () => {
    const h = hooks();
    expect(() => loadEnv({ ...valid, API_PORT: 'abc' }, h)).toThrowError(
      'exit:1',
    );
    expect(h.reported[0]).toContain('API_PORT');
  });

  it('does not echo the service-role key when other values are invalid', () => {
    const h = hooks();
    const secret = 'super-secret-service-role-value';
    expect(() =>
      loadEnv(
        {
          SUPABASE_URL: 'not-a-url',
          SUPABASE_SERVICE_ROLE_KEY: secret,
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
});
